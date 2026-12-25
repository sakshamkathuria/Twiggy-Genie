import { and, asc, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import {
  acknowledgements,
  cartItems,
  carts,
  confirmations,
  orderItems,
  orders,
} from '../db/schema.js';
import { runSafeTransaction } from '../db/tx.js';
import { computeCartHash, isUuid } from '../lib/cartHash.js';
import { HttpError } from '../lib/errors.js';
import { canCancelStatus, computeOrderStatus } from '../lib/orderStatus.js';
import {
  orderOutputSchema,
  placeOrderInputSchema,
  previewNeedsConfirmationOutputSchema,
  previewOrderInputSchema,
  previewReadyOutputSchema,
} from '../schemas/orders.js';
import {
  loadCartSnapshot,
  lockUserProfile,
  mapPrimaryBlockError,
} from './cartService.js';

const APPROVAL_TTL_MS = 5 * 60 * 1000;
const HIGH_TOTAL_THRESHOLD = 2000;

function computeReasons(total, profile) {
  const reasons = [];
  if (total > HIGH_TOTAL_THRESHOLD) {
    reasons.push('above_2000');
  }
  if (profile.default_budget !== null && total > profile.default_budget) {
    reasons.push('over_budget');
  }
  return reasons;
}

function effectiveMaxTotal(a, b) {
  const hasA = a !== null && a !== undefined;
  const hasB = b !== null && b !== undefined;
  if (hasA && hasB) return Math.min(a, b);
  if (hasA) return a;
  if (hasB) return b;
  return null;
}

function assertSnapshotOrderable(snapshot) {
  if (!snapshot.cart || snapshot.items.length === 0) {
    throw new HttpError(400, 'Your cart is empty.', undefined, 'EMPTY_CART');
  }
  for (const item of snapshot.items) {
    if (item.blocked) {
      throw mapPrimaryBlockError(item.blocked_reasons, item.name, snapshot.restaurant.name);
    }
  }
}

function formatOrderOutput(order, items, now, simulatorSpeed) {
  const { status } = computeOrderStatus(order, now, simulatorSpeed);
  return orderOutputSchema.parse({
    order_id: order.id,
    restaurant_id: order.restaurant_id,
    status,
    total: order.total,
    longest_prep_minutes: order.longest_prep_minutes,
    eta_minutes: order.eta_minutes,
    address: order.address_snapshot,
    items: items.map((item) => ({
      dish_id: item.dish_id,
      name: item.name_snapshot,
      price: item.price_snapshot,
      quantity: item.quantity,
      line_total: item.price_snapshot * item.quantity,
    })),
    placed_at: order.placed_at.toISOString(),
    cancelled_at: order.cancelled_at ? order.cancelled_at.toISOString() : null,
  });
}

export async function previewOrder(
  db,
  userId,
  rawInput = {},
  { now = () => new Date(), skipOpenHoursCheck = false, pool, retry } = {}
) {
  const parsed = previewOrderInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid preview order input.', parsed.error.issues, 'INVALID_INPUT');
  }

  const inputMaxTotal = parsed.data.max_total ?? null;
  const acknowledgementId = parsed.data.acknowledgement_id;
  const currentTime = now();
  const expiresAt = new Date(currentTime.getTime() + APPROVAL_TTL_MS);

  return runSafeTransaction(
    db,
    async (tx) => {
      const profile = await lockUserProfile(tx, userId);
      const snapshot = await loadCartSnapshot(tx, userId, profile, {
        now: currentTime,
        skipOpenHoursCheck,
        lockCart: true,
      });
      assertSnapshotOrderable(snapshot);

      const cartHash = computeCartHash({
        restaurantId: snapshot.restaurant.id,
        items: snapshot.items,
        profile,
      });

      const previewAddress = {
        street: profile.address_street,
        area: profile.address_area,
        city: profile.address_city,
        pincode: profile.address_pincode,
        lat: profile.address_lat ?? null,
        lng: profile.address_lng ?? null,
      };

      const reasons = computeReasons(snapshot.total, profile);

      // Step 2: acknowledgement_id provided
      if (acknowledgementId !== undefined) {
        if (!isUuid(acknowledgementId)) {
          throw new HttpError(404, 'Acknowledgement not found.', undefined, 'ACKNOWLEDGEMENT_NOT_FOUND');
        }

        await tx.execute(
          sql`SELECT id FROM acknowledgements WHERE id = ${acknowledgementId} AND user_id = ${userId} FOR UPDATE`
        );

        const ackRows = await tx
          .select()
          .from(acknowledgements)
          .where(
            and(
              eq(acknowledgements.id, acknowledgementId),
              eq(acknowledgements.user_id, userId)
            )
          );

        if (ackRows.length === 0) {
          throw new HttpError(404, 'Acknowledgement not found.', undefined, 'ACKNOWLEDGEMENT_NOT_FOUND');
        }
        const ack = ackRows[0];

        if (ack.used_at !== null) {
          throw new HttpError(409, 'Acknowledgement has already been used.', undefined, 'ALREADY_USED');
        }
        if (ack.expires_at.getTime() <= currentTime.getTime()) {
          throw new HttpError(410, 'Acknowledgement has expired.', undefined, 'ACKNOWLEDGEMENT_EXPIRED');
        }
        if (ack.cart_hash !== cartHash) {
          throw new HttpError(
            409,
            'Cart or profile changed since acknowledgement was issued. Please preview again.',
            undefined,
            'CART_CHANGED'
          );
        }

        // Carry forward ack.max_total; second call cannot loosen it.
        const maxTotal = effectiveMaxTotal(ack.max_total, inputMaxTotal);
        if (maxTotal !== null && snapshot.total > maxTotal) {
          throw new HttpError(
            409,
            `Order total (${snapshot.total}) exceeds your limit of ${maxTotal}.`,
            { total: snapshot.total, max_total: maxTotal },
            'MAX_TOTAL_EXCEEDED'
          );
        }

        await tx
          .update(acknowledgements)
          .set({ used_at: currentTime })
          .where(eq(acknowledgements.id, ack.id));

        // Invalidate any earlier unused confirmations for this user.
        await tx
          .update(confirmations)
          .set({ expires_at: currentTime })
          .where(
            and(
              eq(confirmations.user_id, userId),
              isNull(confirmations.used_at),
              gt(confirmations.expires_at, currentTime)
            )
          );

        const [confirmation] = await tx
          .insert(confirmations)
          .values({
            user_id: userId,
            cart_hash: cartHash,
            total: snapshot.total,
            max_total: maxTotal,
            expires_at: expiresAt,
            created_at: currentTime,
          })
          .returning();

        return previewReadyOutputSchema.parse({
          status: 'ready',
          confirmation_id: confirmation.id,
          reasons,
          total: snapshot.total,
          max_total: maxTotal,
          restaurant_id: snapshot.restaurant.id,
          eta_minutes: snapshot.etaMinutes,
          address: previewAddress,
          items: snapshot.items,
          expires_at: expiresAt.toISOString(),
        });
      }

      // Step 1 (no acknowledgement_id): enforce max_total first with no override.
      if (inputMaxTotal !== null && snapshot.total > inputMaxTotal) {
        throw new HttpError(
          409,
          `Order total (${snapshot.total}) exceeds your limit of ${inputMaxTotal}.`,
          { total: snapshot.total, max_total: inputMaxTotal },
          'MAX_TOTAL_EXCEEDED'
        );
      }

      if (reasons.length > 0) {
        const [ack] = await tx
          .insert(acknowledgements)
          .values({
            user_id: userId,
            cart_hash: cartHash,
            total: snapshot.total,
            max_total: inputMaxTotal,
            reasons,
            expires_at: expiresAt,
            created_at: currentTime,
          })
          .returning();

        return previewNeedsConfirmationOutputSchema.parse({
          status: 'needs_confirmation',
          acknowledgement_id: ack.id,
          reasons,
          total: snapshot.total,
          max_total: inputMaxTotal,
          restaurant_id: snapshot.restaurant.id,
          eta_minutes: snapshot.etaMinutes,
          address: previewAddress,
          items: snapshot.items,
          expires_at: expiresAt.toISOString(),
        });
      }

      // No extra confirmation needed: invalidate earlier unused confirmations and issue a new one.
      await tx
        .update(confirmations)
        .set({ expires_at: currentTime })
        .where(
          and(
            eq(confirmations.user_id, userId),
            isNull(confirmations.used_at),
            gt(confirmations.expires_at, currentTime)
          )
        );

      const [confirmation] = await tx
        .insert(confirmations)
        .values({
          user_id: userId,
          cart_hash: cartHash,
          total: snapshot.total,
          max_total: inputMaxTotal,
          expires_at: expiresAt,
          created_at: currentTime,
        })
        .returning();

      return previewReadyOutputSchema.parse({
        status: 'ready',
        confirmation_id: confirmation.id,
        reasons: [],
        total: snapshot.total,
        max_total: inputMaxTotal,
        restaurant_id: snapshot.restaurant.id,
        eta_minutes: snapshot.etaMinutes,
        address: previewAddress,
        items: snapshot.items,
        expires_at: expiresAt.toISOString(),
      });
    },
    { pool, ...retry }
  );
}

export async function placeOrder(
  db,
  userId,
  rawInput,
  { now = () => new Date(), skipOpenHoursCheck = false, simulatorSpeed = 1, pool, retry } = {}
) {
  const parsed = placeOrderInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new HttpError(400, 'confirmation_id is required.', parsed.error.issues, 'INVALID_INPUT');
  }
  const { confirmation_id: confirmationId } = parsed.data;
  if (!isUuid(confirmationId)) {
    throw new HttpError(404, 'Confirmation not found.', undefined, 'CONFIRMATION_NOT_FOUND');
  }

  const currentTime = now();

  return runSafeTransaction(
    db,
    async (tx) => {
      // Lock order: profiles -> confirmations -> carts (same across all mutating transactions).
      const profile = await lockUserProfile(tx, userId);

      await tx.execute(
        sql`SELECT id FROM confirmations WHERE id = ${confirmationId} AND user_id = ${userId} FOR UPDATE`
      );

      const confRows = await tx
        .select()
        .from(confirmations)
        .where(
          and(
            eq(confirmations.id, confirmationId),
            eq(confirmations.user_id, userId)
          )
        );

      if (confRows.length === 0) {
        throw new HttpError(404, 'Confirmation not found.', undefined, 'CONFIRMATION_NOT_FOUND');
      }
      const conf = confRows[0];

      if (conf.used_at !== null) {
        const existingOrders = await tx
          .select({ id: orders.id })
          .from(orders)
          .where(and(eq(orders.confirmation_id, conf.id), eq(orders.user_id, userId)));
        const err = new HttpError(
          409,
          'Confirmation has already been used.',
          existingOrders[0] ? { order_id: existingOrders[0].id } : undefined,
          'ALREADY_USED'
        );
        if (existingOrders[0]) {
          err.extra = { order_id: existingOrders[0].id };
        }
        throw err;
      }

      if (conf.expires_at.getTime() <= currentTime.getTime()) {
        throw new HttpError(410, 'Confirmation has expired.', undefined, 'CONFIRMATION_EXPIRED');
      }

      const snapshot = await loadCartSnapshot(tx, userId, profile, {
        now: currentTime,
        skipOpenHoursCheck,
        lockCart: true,
      });
      assertSnapshotOrderable(snapshot);

      const cartHash = computeCartHash({
        restaurantId: snapshot.restaurant.id,
        items: snapshot.items,
        profile,
      });
      if (conf.cart_hash !== cartHash) {
        throw new HttpError(
          409,
          'Cart or profile changed since preview. Please preview your order again.',
          undefined,
          'CART_CHANGED'
        );
      }

      if (conf.max_total !== null && snapshot.total > conf.max_total) {
        throw new HttpError(
          409,
          `Order total (${snapshot.total}) exceeds your limit of ${conf.max_total}.`,
          { total: snapshot.total, max_total: conf.max_total },
          'MAX_TOTAL_EXCEEDED'
        );
      }

      const addressSnapshot = {
        street: profile.address_street,
        area: profile.address_area,
        city: profile.address_city,
        pincode: profile.address_pincode,
        lat: profile.address_lat ?? null,
        lng: profile.address_lng ?? null,
      };

      const [order] = await tx
        .insert(orders)
        .values({
          user_id: userId,
          restaurant_id: snapshot.restaurant.id,
          confirmation_id: conf.id,
          status: 'PLACED',
          total: snapshot.total,
          longest_prep_minutes: snapshot.longestPrepMinutes,
          eta_minutes: snapshot.etaMinutes,
          address_snapshot: addressSnapshot,
          placed_at: currentTime,
        })
        .returning();

      const insertedItems = await tx
        .insert(orderItems)
        .values(
          snapshot.items.map((item) => ({
            order_id: order.id,
            dish_id: item.dish_id,
            name_snapshot: item.name,
            price_snapshot: item.price,
            quantity: item.quantity,
          }))
        )
        .returning();

      await tx
        .update(confirmations)
        .set({ used_at: currentTime })
        .where(eq(confirmations.id, conf.id));

      await tx.delete(cartItems).where(eq(cartItems.cart_id, snapshot.cart.id));
      await tx.delete(carts).where(eq(carts.id, snapshot.cart.id));

      return formatOrderOutput(order, insertedItems, currentTime, simulatorSpeed);
    },
    { pool, ...retry }
  );
}

export async function listOrdersForUser(
  db,
  userId,
  { limit = 100, now = () => new Date(), simulatorSpeed = 1 } = {}
) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
  const orderRows = await db
    .select()
    .from(orders)
    .where(eq(orders.user_id, userId))
    .orderBy(desc(orders.placed_at))
    .limit(safeLimit);

  const currentTime = now();
  const results = [];
  for (const order of orderRows) {
    const items = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.order_id, order.id))
      .orderBy(asc(orderItems.dish_id));
    results.push(formatOrderOutput(order, items, currentTime, simulatorSpeed));
  }
  return results;
}

export async function listRecentOrders(
  db,
  userId,
  { limit = 10, now = () => new Date(), simulatorSpeed = 1 } = {}
) {
  const safeLimit = Math.max(1, Math.min(20, Number(limit) || 10));
  const orderRows = await db
    .select()
    .from(orders)
    .where(eq(orders.user_id, userId))
    .orderBy(desc(orders.placed_at))
    .limit(safeLimit);

  const currentTime = now();
  const results = [];
  for (const order of orderRows) {
    const items = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.order_id, order.id))
      .orderBy(asc(orderItems.dish_id));
    results.push(formatOrderOutput(order, items, currentTime, simulatorSpeed));
  }
  return results;
}

export async function trackOrder(
  db,
  userId,
  orderId,
  { now = () => new Date(), simulatorSpeed = 1 } = {}
) {
  if (!isUuid(orderId)) {
    throw new HttpError(404, 'Order not found.', undefined, 'ORDER_NOT_FOUND');
  }

  const orderRows = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.user_id, userId)));

  if (orderRows.length === 0) {
    throw new HttpError(404, 'Order not found.', undefined, 'ORDER_NOT_FOUND');
  }
  const order = orderRows[0];

  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.order_id, order.id))
    .orderBy(asc(orderItems.dish_id));

  return formatOrderOutput(order, items, now(), simulatorSpeed);
}

export async function cancelOrder(
  db,
  userId,
  orderId,
  { now = () => new Date(), simulatorSpeed = 1, pool, retry } = {}
) {
  if (!isUuid(orderId)) {
    throw new HttpError(404, 'Order not found.', undefined, 'ORDER_NOT_FOUND');
  }
  const currentTime = now();

  return runSafeTransaction(
    db,
    async (tx) => {
      await tx.execute(
        sql`SELECT id FROM orders WHERE id = ${orderId} AND user_id = ${userId} FOR UPDATE`
      );

      const orderRows = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.user_id, userId)));

      if (orderRows.length === 0) {
        throw new HttpError(404, 'Order not found.', undefined, 'ORDER_NOT_FOUND');
      }
      const order = orderRows[0];

      const { status: calculatedStatus } = computeOrderStatus(order, currentTime, simulatorSpeed);
      if (calculatedStatus === 'CANCELLED') {
        throw new HttpError(409, 'Order is already cancelled.', undefined, 'ALREADY_CANCELLED');
      }
      if (!canCancelStatus(calculatedStatus)) {
        throw new HttpError(
          409,
          `Order cannot be cancelled once it is ${calculatedStatus}.`,
          { status: calculatedStatus },
          'CANNOT_CANCEL'
        );
      }

      const [updated] = await tx
        .update(orders)
        .set({
          status: 'CANCELLED',
          cancelled_at: currentTime,
        })
        .where(eq(orders.id, order.id))
        .returning();

      const items = await tx
        .select()
        .from(orderItems)
        .where(eq(orderItems.order_id, order.id))
        .orderBy(asc(orderItems.dish_id));

      return formatOrderOutput(updated, items, currentTime, simulatorSpeed);
    },
    { pool, ...retry }
  );
}

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ALLERGENS } from '../db/constants.js';
import { HttpError } from '../lib/errors.js';
import { logServerError } from '../lib/logger.js';
import { cartOutputSchema, QUANTITY_MAX, QUANTITY_MIN } from '../schemas/cart.js';
import { menuOutputSchema, searchRestaurantsOutputSchema } from '../schemas/catalog.js';
import {
  addressSnapshotSchema,
  confirmationReasonSchema,
  orderOutputSchema,
} from '../schemas/orders.js';
import { cartItemOutputSchema } from '../schemas/cart.js';
import {
  addToCart,
  removeFromCart,
  updateCartItem,
  viewCart,
} from '../services/cartService.js';
import { getRestaurantMenu, searchRestaurants } from '../services/catalogService.js';
import {
  cancelOrder,
  placeOrder,
  previewOrder,
  trackOrder,
} from '../services/orderService.js';

const previewOrderMcpOutputSchema = z.object({
  status: z.enum(['needs_confirmation', 'ready']),
  acknowledgement_id: z.string().optional(),
  confirmation_id: z.string().optional(),
  reasons: z.array(confirmationReasonSchema),
  total: z.number().int().min(0),
  max_total: z.number().int().min(0).nullable(),
  restaurant_id: z.string(),
  eta_minutes: z.number().int().min(0),
  address: addressSnapshotSchema.optional(),
  items: z.array(cartItemOutputSchema),
  expires_at: z.string(),
});

function toSuccess(result) {
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

function toError(err) {
  if (err instanceof HttpError) {
    const payload = {
      code: err.code ?? 'REQUEST_FAILED',
      message: err.message,
    };
    if (err.extra?.order_id) {
      payload.order_id = err.extra.order_id;
    }
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    };
  }

  logServerError('mcp tool error', err);
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          code: 'INTERNAL_ERROR',
          message: 'An unexpected error occurred.',
        }),
      },
    ],
  };
}

async function runTool(fn) {
  try {
    const result = await fn();
    return toSuccess(result);
  } catch (err) {
    return toError(err);
  }
}

/**
 * Creates a fresh stateless MCP server scoped to a single authenticated user.
 * All business logic is delegated to the existing service modules.
 * No tool accepts a user id, and restaurants.description is never returned.
 */
export function createMcpServer({
  db,
  pool,
  userId,
  clock = () => new Date(),
  skipOpenHoursCheck = false,
  simulatorSpeed = 1,
  retry,
}) {
  const server = new McpServer({
    name: 'twiggy-genie',
    version: '1.0.0',
  });

  server.registerTool(
    'search_restaurants',
    {
      description:
        'Search open restaurants in the user city that have at least one dish matching the user diet, allergen rules, and optional filters. Pass restaurant_name to check whether a named restaurant exists and is open (never treats a partial match as exact). Request filters can only tighten diet or allergen exclusions, never loosen them. Never returns restaurant descriptions.',
      inputSchema: {
        query: z.string().min(1).optional(),
        restaurant_name: z.string().min(1).optional(),
        cuisine: z.string().min(1).optional(),
        veg: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']).optional(),
        max_price: z.number().min(0).optional(),
        min_rating: z.number().min(0).max(5).optional(),
        max_eta: z.number().min(0).optional(),
        min_spice: z.number().int().min(0).max(5).optional(),
        max_spice: z.number().int().min(0).max(5).optional(),
        exclude_allergens: z.array(z.enum(ALLERGENS)).optional(),
        sort: z.enum(['rating', 'eta', 'price']).optional(),
        limit: z.number().int().min(1).max(20).optional(),
      },
      outputSchema: searchRestaurantsOutputSchema.shape,
    },
    async (args) =>
      runTool(() =>
        searchRestaurants(db, userId, args ?? {}, {
          now: clock,
          skipOpenHoursCheck,
        })
      )
  );

  server.registerTool(
    'get_menu',
    {
      description:
        'Return all dishes for a restaurant by id, with allowed flag, blocked_reasons (diet, allergen, closed, other_city), and eta_minutes. Always identify dishes by id because names can repeat at different prices. Never returns restaurant descriptions.',
      inputSchema: {
        restaurant_id: z.string().min(1),
      },
      outputSchema: menuOutputSchema.shape,
    },
    async ({ restaurant_id }) =>
      runTool(() =>
        getRestaurantMenu(db, userId, restaurant_id, {
          now: clock,
          skipOpenHoursCheck,
        })
      )
  );

  server.registerTool(
    'view_cart',
    {
      description:
        'Return the user cart with current dish prices, line totals, cart total, and whether any item is currently blocked.',
      inputSchema: {},
      outputSchema: cartOutputSchema.shape,
    },
    async () =>
      runTool(() =>
        viewCart(db, userId, {
          now: clock,
          skipOpenHoursCheck,
        })
      )
  );

  server.registerTool(
    'add_to_cart',
    {
      description:
        'Add a dish by dish_id to the user cart (increases quantity if already present; allowed range 1-50). One restaurant per cart. Enforces diet, allergen, closed-restaurant, and same-city rules.',
      inputSchema: {
        dish_id: z.string().min(1),
        quantity: z.number().int().min(QUANTITY_MIN).max(QUANTITY_MAX),
      },
      outputSchema: cartOutputSchema.shape,
    },
    async ({ dish_id, quantity }) =>
      runTool(() =>
        addToCart(
          db,
          userId,
          { dish_id, quantity },
          { now: clock, skipOpenHoursCheck, pool, retry }
        )
      )
  );

  server.registerTool(
    'update_cart_item',
    {
      description:
        'Set the exact quantity (1-50) for a dish_id already in the user cart.',
      inputSchema: {
        dish_id: z.string().min(1),
        quantity: z.number().int().min(QUANTITY_MIN).max(QUANTITY_MAX),
      },
      outputSchema: cartOutputSchema.shape,
    },
    async ({ dish_id, quantity }) =>
      runTool(() =>
        updateCartItem(
          db,
          userId,
          dish_id,
          { quantity },
          { now: clock, skipOpenHoursCheck, pool, retry }
        )
      )
  );

  server.registerTool(
    'remove_from_cart',
    {
      description:
        'Remove a dish_id from the user cart. If it was the last item, clears the cart so another restaurant can be selected.',
      inputSchema: {
        dish_id: z.string().min(1),
      },
      outputSchema: cartOutputSchema.shape,
    },
    async ({ dish_id }) =>
      runTool(() =>
        removeFromCart(db, userId, dish_id, {
          now: clock,
          skipOpenHoursCheck,
          pool,
          retry,
        })
      )
  );

  server.registerTool(
    'preview_order',
    {
      description:
        'Validate the cart against all safety and optional max_total rules. If status is needs_confirmation (over profile budget or above Rs 2000), show the full summary and reasons to the user and get explicit agreement before calling preview_order again with acknowledgement_id. When status is ready, show the full summary, total, and ETA to the user and get explicit agreement before calling place_order.',
      inputSchema: {
        max_total: z.number().int().min(0).nullable().optional(),
        acknowledgement_id: z.string().min(1).optional(),
      },
      outputSchema: previewOrderMcpOutputSchema.shape,
    },
    async (args) =>
      runTool(() =>
        previewOrder(db, userId, args ?? {}, {
          now: clock,
          skipOpenHoursCheck,
          pool,
          retry,
        })
      )
  );

  server.registerTool(
    'place_order',
    {
      description:
        'Place the order using a single-use confirmation_id returned by preview_order. You MUST show the preview summary (items, total, ETA) and obtain the user explicit agreement before calling place_order.',
      inputSchema: {
        confirmation_id: z.string().min(1),
      },
      outputSchema: orderOutputSchema.shape,
    },
    async ({ confirmation_id }) =>
      runTool(() =>
        placeOrder(
          db,
          userId,
          { confirmation_id },
          { now: clock, skipOpenHoursCheck, simulatorSpeed, pool, retry }
        )
      )
  );

  server.registerTool(
    'track_order',
    {
      description:
        'Return the user order details and current status calculated from placed_at (PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED, or CANCELLED).',
      inputSchema: {
        order_id: z.string().min(1),
      },
      outputSchema: orderOutputSchema.shape,
    },
    async ({ order_id }) =>
      runTool(() =>
        trackOrder(db, userId, order_id, {
          now: clock,
          simulatorSpeed,
        })
      )
  );

  server.registerTool(
    'cancel_order',
    {
      description:
        'Cancel the user order. Only allowed while the calculated status is PLACED or ACCEPTED.',
      inputSchema: {
        order_id: z.string().min(1),
      },
      outputSchema: orderOutputSchema.shape,
    },
    async ({ order_id }) =>
      runTool(() =>
        cancelOrder(db, userId, order_id, {
          now: clock,
          simulatorSpeed,
          pool,
          retry,
        })
      )
  );

  return server;
}

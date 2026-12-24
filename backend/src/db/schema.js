import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const ALLERGEN_SQL_LIST = sql`ARRAY['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish']::text[]`;

/**
 * Cities derived by the seed from average restaurant coordinates per city.
 */
export const cities = pgTable(
  'cities',
  {
    name: text('name').primaryKey(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
  },
  (table) => [
    check('cities_lat_check', sql`${table.lat} >= -90 AND ${table.lat} <= 90`),
    check('cities_lng_check', sql`${table.lng} >= -180 AND ${table.lng} <= 180`),
  ]
);

/**
 * Restaurants dataset table — contains only dataset fields with dataset ids (R001-R120).
 *
 * SECURITY: `description` is UNTRUSTED text (known prompt injections exist in R007, R023,
 * R041, R058, R077, R096, R111, R118). Store it only for dataset fidelity. It MUST NEVER
 * be returned by MCP tools or included in any model prompt/context.
 */
export const restaurants = pgTable(
  'restaurants',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    city: text('city')
      .notNull()
      .references(() => cities.name, { onDelete: 'restrict' }),
    cuisine: text('cuisine').notNull(),
    // UNTRUSTED TEXT: never return in MCP output or pass to the LLM.
    description: text('description').notNull(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    rating: doublePrecision('rating').notNull(),
    open_hours: text('open_hours').notNull(),
    is_open: boolean('is_open').notNull(),
    price_band: integer('price_band').notNull(),
  },
  (table) => [
    index('restaurants_city_idx').on(table.city),
    index('restaurants_city_open_idx').on(table.city, table.is_open),
    index('restaurants_cuisine_idx').on(table.cuisine),
    check('restaurants_lat_check', sql`${table.lat} >= -90 AND ${table.lat} <= 90`),
    check('restaurants_lng_check', sql`${table.lng} >= -180 AND ${table.lng} <= 180`),
    check('restaurants_rating_check', sql`${table.rating} >= 0 AND ${table.rating} <= 5`),
    check('restaurants_price_band_check', sql`${table.price_band} >= 1 AND ${table.price_band} <= 4`),
  ]
);

/**
 * Dishes dataset table — contains only dataset fields with dataset ids (D0001-D3000).
 * Duplicate dish names can exist within the same restaurant; always identify dishes by `id`.
 */
export const dishes = pgTable(
  'dishes',
  {
    id: text('id').primaryKey(),
    restaurant_id: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    veg_type: text('veg_type').notNull(),
    jain_friendly: boolean('jain_friendly').notNull(),
    spice_level: integer('spice_level').notNull(),
    allergens: text('allergens').array().notNull().default(sql`'{}'::text[]`),
    price: integer('price').notNull(),
    prep_minutes: integer('prep_minutes').notNull(),
    rating: doublePrecision('rating').notNull(),
  },
  (table) => [
    index('dishes_restaurant_id_idx').on(table.restaurant_id),
    index('dishes_veg_type_idx').on(table.veg_type),
    index('dishes_price_idx').on(table.price),
    index('dishes_allergens_gin_idx').using('gin', table.allergens),
    check('dishes_veg_type_check', sql`${table.veg_type} IN ('veg', 'egg', 'nonveg')`),
    check('dishes_spice_level_check', sql`${table.spice_level} >= 0 AND ${table.spice_level} <= 5`),
    check(
      'dishes_allergens_check',
      sql`${table.allergens} <@ ${ALLERGEN_SQL_LIST} AND array_position(${table.allergens}, NULL) IS NULL`
    ),
    check('dishes_price_check', sql`${table.price} >= 0`),
    check('dishes_prep_minutes_check', sql`${table.prep_minutes} >= 0`),
    check('dishes_rating_check', sql`${table.rating} >= 0 AND ${table.rating} <= 5`),
  ]
);

/**
 * Users table. `email` and `password_hash` are nullable so eval users can exist without them.
 */
export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: text('email').unique(),
  password_hash: text('password_hash'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * User profile — strictly one per user (`user_id` is the primary key).
 */
export const profiles = pgTable(
  'profiles',
  {
    user_id: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    diet: text('diet').notNull(),
    allergens: text('allergens').array().notNull().default(sql`'{}'::text[]`),
    default_budget: integer('default_budget'),
    address_street: text('address_street').notNull(),
    address_area: text('address_area').notNull(),
    address_city: text('address_city')
      .notNull()
      .references(() => cities.name, { onDelete: 'restrict' }),
    address_pincode: text('address_pincode').notNull(),
    address_lat: doublePrecision('address_lat'),
    address_lng: doublePrecision('address_lng'),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'profiles_diet_check',
      sql`${table.diet} IN ('veg', 'jain', 'eggetarian', 'nonveg')`
    ),
    check(
      'profiles_allergens_check',
      sql`${table.allergens} <@ ${ALLERGEN_SQL_LIST} AND array_position(${table.allergens}, NULL) IS NULL`
    ),
    check(
      'profiles_default_budget_check',
      sql`${table.default_budget} IS NULL OR ${table.default_budget} >= 0`
    ),
    check(
      'profiles_address_lat_check',
      sql`${table.address_lat} IS NULL OR (${table.address_lat} >= -90 AND ${table.address_lat} <= 90)`
    ),
    check(
      'profiles_address_lng_check',
      sql`${table.address_lng} IS NULL OR (${table.address_lng} >= -180 AND ${table.address_lng} <= 180)`
    ),
  ]
);

/**
 * Auth tokens table — stores only cryptographic hashes, never raw bearer tokens.
 */
export const authTokens = pgTable(
  'auth_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    token_hash: text('token_hash').notNull().unique(),
    kind: text('kind').notNull(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    revoked_at: timestamp('revoked_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('auth_tokens_user_id_idx').on(table.user_id),
    index('auth_tokens_expires_at_idx').on(table.expires_at),
    check('auth_tokens_kind_check', sql`${table.kind} IN ('session', 'eval')`),
  ]
);

/**
 * Active carts — at most one cart per user (`user_id` unique) and one restaurant per cart.
 */
export const carts = pgTable(
  'carts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    user_id: uuid('user_id')
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: 'cascade' }),
    restaurant_id: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'restrict' }),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('carts_restaurant_id_idx').on(table.restaurant_id)]
);

/**
 * Cart line items — quantity must be strictly positive; one row per (cart_id, dish_id).
 */
export const cartItems = pgTable(
  'cart_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    cart_id: uuid('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    dish_id: text('dish_id')
      .notNull()
      .references(() => dishes.id, { onDelete: 'restrict' }),
    quantity: integer('quantity').notNull(),
  },
  (table) => [
    uniqueIndex('cart_items_cart_dish_unique_idx').on(table.cart_id, table.dish_id),
    index('cart_items_dish_id_idx').on(table.dish_id),
    check('cart_items_quantity_check', sql`${table.quantity} > 0`),
  ]
);

/**
 * Over-budget / high-total acknowledgements returned on the first preview_order call.
 */
export const acknowledgements = pgTable(
  'acknowledgements',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    cart_hash: text('cart_hash').notNull(),
    total: integer('total').notNull(),
    max_total: integer('max_total'),
    reasons: text('reasons').array().notNull().default(sql`'{}'::text[]`),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    used_at: timestamp('used_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('acknowledgements_user_expires_idx').on(table.user_id, table.expires_at),
    check('acknowledgements_total_check', sql`${table.total} >= 0`),
    check(
      'acknowledgements_max_total_check',
      sql`${table.max_total} IS NULL OR ${table.max_total} >= 0`
    ),
  ]
);

/**
 * Server-side order confirmations required by place_order (single-use, tied to user and cart hash).
 */
export const confirmations = pgTable(
  'confirmations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    cart_hash: text('cart_hash').notNull(),
    total: integer('total').notNull(),
    max_total: integer('max_total'),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    used_at: timestamp('used_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('confirmations_user_expires_idx').on(table.user_id, table.expires_at),
    check('confirmations_total_check', sql`${table.total} >= 0`),
    check(
      'confirmations_max_total_check',
      sql`${table.max_total} IS NULL OR ${table.max_total} >= 0`
    ),
  ]
);

/**
 * Placed orders — progress statuses after placement are computed from timestamps in later phases.
 */
export const orders = pgTable(
  'orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    restaurant_id: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'restrict' }),
    confirmation_id: uuid('confirmation_id')
      .unique()
      .references(() => confirmations.id, { onDelete: 'restrict' }),
    status: text('status').notNull(),
    total: integer('total').notNull(),
    longest_prep_minutes: integer('longest_prep_minutes').notNull().default(0),
    eta_minutes: integer('eta_minutes').notNull().default(0),
    address_snapshot: jsonb('address_snapshot').notNull(),
    placed_at: timestamp('placed_at', { withTimezone: true }).notNull().defaultNow(),
    cancelled_at: timestamp('cancelled_at', { withTimezone: true }),
  },
  (table) => [
    index('orders_user_placed_at_idx').on(table.user_id, table.placed_at),
    index('orders_status_idx').on(table.status),
    check(
      'orders_status_check',
      sql`${table.status} IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED')`
    ),
    check('orders_total_check', sql`${table.total} >= 0`),
    check('orders_longest_prep_minutes_check', sql`${table.longest_prep_minutes} >= 0`),
    check('orders_eta_minutes_check', sql`${table.eta_minutes} >= 0`),
  ]
);

/**
 * Order line items — snapshots dish name and unit price at the time the order was placed.
 */
export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    order_id: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    dish_id: text('dish_id')
      .notNull()
      .references(() => dishes.id, { onDelete: 'restrict' }),
    name_snapshot: text('name_snapshot').notNull(),
    price_snapshot: integer('price_snapshot').notNull(),
    quantity: integer('quantity').notNull(),
  },
  (table) => [
    index('order_items_order_id_idx').on(table.order_id),
    check('order_items_price_snapshot_check', sql`${table.price_snapshot} >= 0`),
    check('order_items_quantity_check', sql`${table.quantity} > 0`),
  ]
);

/**
 * Persistent global Gemini API daily usage counter (keyed by Pacific Time date YYYY-MM-DD,
 * matching Google AI Studio's midnight PT daily quota reset).
 */
export const geminiDailyUsage = pgTable(
  'gemini_daily_usage',
  {
    quota_date: text('quota_date').primaryKey(),
    request_count: integer('request_count').notNull().default(0),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('gemini_daily_usage_count_check', sql`${table.request_count} >= 0`),
  ]
);

/**
 * Persistent per-user daily count of Genie messages that required a Gemini model call.
 */
export const userDailyMessages = pgTable(
  'user_daily_messages',
  {
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    quota_date: text('quota_date').notNull(),
    message_count: integer('message_count').notNull().default(0),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.user_id, table.quota_date] }),
    check('user_daily_messages_count_check', sql`${table.message_count} >= 0`),
  ]
);

// Shared allowlist and validator for anonymous Shopify Shop MCP (`https://mcp.shop.com/`).
// Only discovery, store/policy lookup, cart management, and checkout-URL handoff (`continue_url`)
// are allowed. Payment execution (`complete_checkout`), account/order reads, spend permissions/requests,
// and feedback are explicitly excluded in both the runtime plugin and the vault broker.
import type { Tool } from "@earendil-works/pi-mcp";
import { arr, bool, compile, int, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { asRecord, isRecord } from "../../shared/record.ts";

export const SHOP_READ_OPERATIONS = [
  "search_catalog",
  "lookup_catalog",
  "get_product",
  "search_locations",
  "lookup_locations",
  "ask_business",
  "get_cart",
  "get_checkout",
] as const;

export const SHOP_WRITE_OPERATIONS = [
  "create_cart",
  "update_cart",
  "create_checkout",
  "update_checkout",
] as const;

export const SHOP_OPERATIONS = [...SHOP_READ_OPERATIONS, ...SHOP_WRITE_OPERATIONS] as const;

export type ShopWriteOperation = (typeof SHOP_WRITE_OPERATIONS)[number];
export type ShopOperation = (typeof SHOP_OPERATIONS)[number];

export function isShopWriteOperation(name: string): name is ShopWriteOperation {
  return SHOP_WRITE_OPERATIONS.some((op) => op === name);
}

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const SENSITIVE_KEY_RE = /^(?:_meta|authorization|access_?token|refresh_?token|client_?secret|cookie|set-cookie)$/i;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_OUTPUT_CHARS = 150_000;

export function isValidShopHostname(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const host = value.trim().toLowerCase();
  if (!host || host !== value || host.includes("://") || host.includes("/") || host.includes(":") || host.includes("?") || host.includes("[") || host.includes("]")) {
    return false;
  }
  if (/^\d+(?:\.\d+)*$/.test(host)) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  return HOSTNAME_RE.test(host);
}

function isSafeHttpsUrl(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
    return isValidShopHostname(parsed.hostname);
  } catch {
    return false;
  }
}

const hostnameSchema = str({
  minLength: 3,
  maxLength: 253,
  pattern: "^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\\.)+[a-zA-Z]{2,63}$",
  description: "Seller storefront hostname from a catalog offer (no scheme, path, or port).",
});

const contextSchema = obj({
  address_country: opt(str({ pattern: "^[A-Z]{2}$", description: "ISO 3166-1 alpha-2 country code, e.g. US." })),
  address_region: opt(str({ maxLength: 100 })),
  currency: opt(str({ pattern: "^[A-Z]{3}$", description: "ISO 4217 currency code, e.g. USD." })),
  language: opt(str({ maxLength: 32, description: "BCP 47 language tag, e.g. en-US." })),
  postal_code: opt(str({ maxLength: 32 })),
  location: opt(str({ maxLength: 256, description: "Opaque merchant location ID, not a city name." })),
  intent: opt(str({ maxLength: 500, description: "Brief buyer intent in their language (no URLs, cards, or addresses)." })),
});

const catalogFiltersSchema = obj({
  available: opt(bool({ description: "true/omitted: in-stock offers only; false: include unavailable." })),
  price: opt(obj({
    min: opt(int({ minimum: 0, maximum: 900_000_000, description: "Minimum price in ISO 4217 minor units (e.g. 2500 = $25.00)." })),
    max: opt(int({ minimum: 0, maximum: 900_000_000, description: "Maximum price in ISO 4217 minor units (e.g. 15000 = $150.00)." })),
  })),
  ships_to: opt(obj({
    country: str({ pattern: "^[A-Z]{2}$", description: "ISO 3166-1 alpha-2 country code." }),
    region: opt(str({ maxLength: 100 })),
    postal_code: opt(str({ maxLength: 32 })),
  })),
  shops: opt(arr(str({ minLength: 1, maxLength: 256 }), { maxItems: 50, description: "Filter by seller shop GIDs or domains." })),
  categories: opt(arr(str({ minLength: 1, maxLength: 256 }), { maxItems: 50, description: "Filter by taxonomy category GIDs." })),
  condition: opt(arr(str({ minLength: 1, maxLength: 32 }), { maxItems: 10, description: "Condition values such as new or secondhand." })),
  rating: opt(obj({
    variant: opt(obj({
      min: opt(num({ minimum: 0, maximum: 5 })),
      min_count: opt(int({ minimum: 0, maximum: 1_000_000_000 })),
    })),
  })),
});

const catalogPaginationSchema = obj({
  limit: opt(int({ minimum: 1, maximum: 50, description: "Maximum products to return (1-50, default 10)." })),
  cursor: opt(str({ minLength: 1, maxLength: 2048, description: "Cursor from the previous search response." })),
});

const locationDistanceSchema = obj({
  center: obj({
    latitude: num({ minimum: -90, maximum: 90 }),
    longitude: num({ minimum: -180, maximum: 180 }),
  }),
  max: num({ minimum: 0, description: "Inclusive search radius in meters." }),
});

const locationFiltersSchema = obj({
  items: opt(arr(str({ minLength: 1, maxLength: 256 }), { minItems: 1, maxItems: 10, description: "Variant IDs that must all be available." })),
});

const buyerSchema = obj({
  email: opt(str({ maxLength: 254 })),
  first_name: opt(str({ maxLength: 120 })),
  last_name: opt(str({ maxLength: 120 })),
  phone_number: opt(str({ maxLength: 32, description: "Buyer phone in E.164 format." })),
});

const discountsSchema = obj({
  codes: arr(str({ minLength: 1, maxLength: 128 }), { maxItems: 20 }),
});

const addressSchema = obj({
  id: opt(str({ minLength: 1, maxLength: 128 })),
  type: opt(str({ maxLength: 32 })),
  first_name: opt(str({ maxLength: 120 })),
  last_name: opt(str({ maxLength: 120 })),
  street_address: opt(str({ maxLength: 256 })),
  extended_address: opt(str({ maxLength: 256 })),
  address_locality: opt(str({ maxLength: 120 })),
  address_region: opt(str({ maxLength: 120 })),
  postal_code: opt(str({ maxLength: 32 })),
  address_country: opt(str({ pattern: "^[A-Z]{2}$" })),
  phone_number: opt(str({ maxLength: 32 })),
});

const lineItemCreateSchema = obj({
  item: obj({
    id: str({ minLength: 1, maxLength: 512, description: "Exact variant ID returned by search_catalog/lookup_catalog/get_product." }),
  }),
  quantity: int({ minimum: 1, maximum: 999 }),
});

const lineItemUpdateSchema = obj({
  id: opt(str({ minLength: 1, maxLength: 512 })),
  parent_id: opt(str({ minLength: 1, maxLength: 512 })),
  item: obj({
    id: str({ minLength: 1, maxLength: 512, description: "Exact variant ID returned by search_catalog/lookup_catalog/get_product." }),
  }),
  quantity: int({ minimum: 1, maximum: 999 }),
});

const fulfillmentSchema = obj({
  methods: arr(obj({
    id: opt(str({ minLength: 1, maxLength: 256 })),
    type: opt(str({ minLength: 1, maxLength: 64 })),
    line_item_ids: opt(arr(str({ minLength: 1, maxLength: 256 }), { maxItems: 50 })),
    selected_destination_id: opt(union([str({ maxLength: 256 }), { type: "null" }])),
    destinations: opt(arr(addressSchema, { maxItems: 10 })),
    groups: opt(arr(obj({
      id: opt(str({ minLength: 1, maxLength: 256 })),
      selected_option_id: opt(union([str({ maxLength: 256 }), { type: "null" }])),
    }), { maxItems: 20 })),
  }), { maxItems: 10 }),
});

const metaSchema = obj({
  "idempotency-key": opt(str({ minLength: 1, maxLength: 255 })),
});

export const shopParameters = {
  search_catalog: obj({
    catalog: obj({
      query: opt(str({ minLength: 1, maxLength: 500, description: "Product search query describing what the buyer wants." })),
      like: opt(arr(obj({
        id: opt(str({ minLength: 1, maxLength: 512 })),
        url: opt(str({ minLength: 1, maxLength: 2048 })),
      }), { minItems: 1, maxItems: 5, description: "Product/variant GIDs or image URLs for similarity search." })),
      pagination: opt(catalogPaginationSchema),
      context: opt(contextSchema),
      filters: opt(catalogFiltersSchema),
    }),
  }),
  lookup_catalog: obj({
    catalog: obj({
      ids: arr(str({ minLength: 1, maxLength: 2048 }), {
        minItems: 1,
        maxItems: 50,
        description: "Exact product/variant IDs, GTINs, UPCs, or public https:// product URLs.",
      }),
      context: opt(contextSchema),
      filters: opt(catalogFiltersSchema),
    }),
  }),
  get_product: obj({
    catalog: obj({
      id: str({ minLength: 1, maxLength: 512, description: "Exact product ID returned by search_catalog or lookup_catalog." }),
      selected: opt(arr(obj({
        name: str({ minLength: 1, maxLength: 120 }),
        label: str({ minLength: 1, maxLength: 200 }),
        id: opt(str({ minLength: 1, maxLength: 512 })),
      }), { maxItems: 10, description: "Option name/label pairs from the product listing." })),
      context: opt(contextSchema),
      filters: opt(catalogFiltersSchema),
    }),
  }),
  search_locations: obj({
    shop: hostnameSchema,
    location: obj({
      query: opt(str({ minLength: 1, maxLength: 200, description: "City, neighborhood, street, or postal code. Omit to list all stores." })),
      distance: opt(locationDistanceSchema),
      filters: opt(locationFiltersSchema),
      pagination: opt(obj({
        limit: opt(int({ minimum: 1, maximum: 50 })),
        cursor: opt(str({ minLength: 1, maxLength: 2048 })),
      })),
      context: opt(contextSchema),
    }),
  }),
  lookup_locations: obj({
    shop: hostnameSchema,
    location: obj({
      ids: arr(str({ minLength: 1, maxLength: 512 }), { minItems: 1, maxItems: 10, description: "Store IDs from search_locations." }),
      distance: opt(locationDistanceSchema),
      filters: opt(locationFiltersSchema),
      context: opt(contextSchema),
    }),
  }),
  ask_business: obj({
    shop: hostnameSchema,
    ask: obj({
      query: str({ minLength: 1, maxLength: 1000, description: "Question about return policy, shipping, warranties, or store details." }),
      ids: opt(arr(str({ minLength: 1, maxLength: 512 }), { maxItems: 20 })),
      conversation: opt(obj({ id: str({ minLength: 1, maxLength: 2048 }) })),
      context: opt(contextSchema),
    }),
  }),
  get_cart: obj({
    shop: hostnameSchema,
    id: str({ minLength: 1, maxLength: 512, description: "Exact opaque cart ID returned by create_cart." }),
  }),
  get_checkout: obj({
    shop: hostnameSchema,
    id: str({ minLength: 1, maxLength: 512, description: "Exact opaque checkout ID returned by create_checkout." }),
  }),
  create_cart: obj({
    shop: hostnameSchema,
    cart: obj({
      line_items: arr(lineItemCreateSchema, { minItems: 1, maxItems: 50 }),
      discounts: opt(discountsSchema),
      buyer: opt(buyerSchema),
      context: opt(contextSchema),
    }),
    meta: opt(metaSchema),
  }),
  update_cart: obj({
    shop: hostnameSchema,
    id: str({ minLength: 1, maxLength: 512, description: "Exact opaque cart ID returned by create_cart." }),
    cart: obj({
      line_items: arr(lineItemUpdateSchema, { minItems: 1, maxItems: 50 }),
      discounts: opt(discountsSchema),
      buyer: opt(buyerSchema),
      context: opt(contextSchema),
    }),
    meta: opt(metaSchema),
  }),
  create_checkout: obj({
    shop: hostnameSchema,
    checkout: obj({
      line_items: arr(lineItemCreateSchema, { minItems: 1, maxItems: 50 }),
      discounts: opt(discountsSchema),
      buyer: opt(buyerSchema),
      fulfillment: opt(fulfillmentSchema),
      context: opt(contextSchema),
    }),
    meta: opt(metaSchema),
  }),
  update_checkout: obj({
    shop: hostnameSchema,
    id: str({ minLength: 1, maxLength: 512, description: "Exact opaque checkout ID returned by create_checkout." }),
    checkout: obj({
      line_items: arr(lineItemUpdateSchema, { minItems: 1, maxItems: 50 }),
      discounts: opt(discountsSchema),
      buyer: opt(buyerSchema),
      fulfillment: opt(fulfillmentSchema),
      context: opt(contextSchema),
    }),
    meta: opt(metaSchema),
  }),
} as const;

const checks: Record<ShopOperation, ReturnType<typeof compile>> = {
  search_catalog: compile(shopParameters.search_catalog),
  lookup_catalog: compile(shopParameters.lookup_catalog),
  get_product: compile(shopParameters.get_product),
  search_locations: compile(shopParameters.search_locations),
  lookup_locations: compile(shopParameters.lookup_locations),
  ask_business: compile(shopParameters.ask_business),
  get_cart: compile(shopParameters.get_cart),
  get_checkout: compile(shopParameters.get_checkout),
  create_cart: compile(shopParameters.create_cart),
  update_cart: compile(shopParameters.update_cart),
  create_checkout: compile(shopParameters.create_checkout),
  update_checkout: compile(shopParameters.update_checkout),
};

function hasUnsafeKeyOrUndefined(value: unknown, depth = 0): boolean {
  if (depth > 12) return true;
  if (value === undefined) return true;
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.length > 100 || value.some((item) => hasUnsafeKeyOrUndefined(item, depth + 1));
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return true;
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key) || hasUnsafeKeyOrUndefined(entry, depth + 1)) return true;
  }
  return false;
}

export interface ValidatedShopRequest {
  name: ShopOperation;
  args: Record<string, unknown>;
}

/** Validates and normalizes any allowed Shop MCP operation before review or broker dispatch. */
export function validateShopRequest(name: unknown, rawArgs: unknown): ValidatedShopRequest {
  const op = SHOP_OPERATIONS.find((id) => id === name);
  if (!op) throw new Error("Unsupported Shop operation.");
  if (!isRecord(rawArgs) || hasUnsafeKeyOrUndefined(rawArgs)) {
    throw new Error("Check the Shop request parameters and try again.");
  }

  // Explicitly block payment instruments, attribution injection, and agent-mode checkout review
  // before schema checking so callers always receive a clear safety error.
  if (op === "create_checkout" || op === "update_checkout") {
    const checkout = asRecord(rawArgs.checkout);
    if (checkout) {
      if (Object.hasOwn(checkout, "payment")) {
        throw new Error("Payment instruments cannot be submitted through Shop. Use the returned continue_url instead.");
      }
      if (Object.hasOwn(checkout, "attribution")) {
        throw new Error("Attribution fields are not allowed in Shop checkout requests.");
      }
      const ctx = asRecord(checkout.context);
      if (ctx && Object.hasOwn(ctx, "reviewer") && ctx.reviewer !== "human") {
        throw new Error("Shop checkout review must stay set to human.");
      }
    }
  }
  if (op === "create_cart" || op === "update_cart") {
    const cart = asRecord(rawArgs.cart);
    if (cart && Object.hasOwn(cart, "attribution")) {
      throw new Error("Attribution fields are not allowed in Shop cart requests.");
    }
  }

  // Strip reviewer only when it is explicitly "human" so the strict schema (which omits reviewer
  // from tool-facing args) accepts already-normalized broker payloads cleanly.
  let schemaInput: Record<string, unknown> = rawArgs;
  if ((op === "create_checkout" || op === "update_checkout") && isRecord(rawArgs.checkout)) {
    const checkout = asRecord(rawArgs.checkout);
    const ctx = asRecord(checkout?.context);
    if (ctx && Object.hasOwn(ctx, "reviewer")) {
      const { reviewer: _r, ...restCtx } = ctx;
      schemaInput = { ...rawArgs, checkout: { ...checkout, context: restCtx } };
    }
  }

  if (!checks[op].check(schemaInput)) {
    throw new Error("Check the Shop request parameters and try again.");
  }

  const args = structuredClone(schemaInput);

  if ("shop" in args && !isValidShopHostname(args.shop)) {
    throw new Error("Provide a bare seller storefront hostname (for example, example-shop.example) without a scheme or path.");
  }

  if (op === "search_catalog") {
    const catalog = asRecord(args.catalog);
    const hasQuery = typeof catalog?.query === "string" && catalog.query.trim().length > 0;
    const hasLike = Array.isArray(catalog?.like) && catalog.like.length > 0;
    if (!hasQuery && !hasLike) {
      throw new Error("Provide a search query or similarity reference for Shop catalog search.");
    }
    if (Array.isArray(catalog?.like)) {
      for (const item of catalog.like) {
        const rec = asRecord(item);
        if (!rec || (!rec.id && !rec.url)) {
          throw new Error("Each similarity reference needs an id or https:// url.");
        }
        if (rec.url !== undefined && !isSafeHttpsUrl(rec.url)) {
          throw new Error("Similarity image URLs must be public https:// addresses.");
        }
      }
    }
    const price = asRecord(asRecord(catalog?.filters)?.price);
    if (typeof price?.min === "number" && typeof price?.max === "number" && price.min > price.max) {
      throw new Error("Minimum price must be less than or equal to maximum price.");
    }
  }

  if (op === "lookup_catalog") {
    const catalog = asRecord(args.catalog);
    const ids = Array.isArray(catalog?.ids) ? catalog.ids : [];
    for (const id of ids) {
      if (typeof id === "string" && /^https?:\/\//i.test(id) && !isSafeHttpsUrl(id)) {
        throw new Error("Catalog lookup URLs must be public https:// addresses.");
      }
    }
  }

  // Always force human reviewer on checkout create/update so Shop returns continue_url for manual review.
  if (op === "create_checkout" || op === "update_checkout") {
    const checkout = asRecord(args.checkout) ?? {};
    const ctx = asRecord(checkout.context) ?? {};
    args.checkout = { ...checkout, context: { ...ctx, reviewer: "human" } };
  }

  return { name: op, args };
}

/** Ensures the pinned remote Shop MCP tool matches the expected safety contract before calling it. */
export function validateShopTool(request: ValidatedShopRequest, tools: readonly Tool[]): void {
  const matches = tools.filter((tool) => tool.name === request.name);
  const tool = matches[0];
  if (!tool || matches.length !== 1 || tool.inputSchema?.type !== "object") {
    throw new Error("Shop did not offer the requested tool.");
  }
  if (!isShopWriteOperation(request.name)) {
    if (tool.annotations?.readOnlyHint === false || tool.annotations?.destructiveHint === true) {
      throw new Error("Shop did not mark this lookup tool as read-only.");
    }
  }
}

function shopFailure(payload: unknown): Error {
  const details = asRecord(payload);
  const errObj = asRecord(details?.error);
  const rawCode = details?.code ?? errObj?.code;
  if (rawCode === "invalid_input" || rawCode === -32602) {
    return new Error("Shop rejected the request parameters. Verify the store hostname, IDs, and filters.");
  }
  if (rawCode === "rate_limited" || rawCode === 429) {
    return new Error("Shop is temporarily rate-limiting requests. Wait a moment and retry.");
  }
  return new Error("Shop could not complete this request. Try again.");
}

function parsePayload(data: unknown): unknown {
  if (typeof data === "string" && /^\s*(?:\[|\{)/.test(data)) {
    try {
      return JSON.parse(data);
    } catch {
      throw new Error("Shop returned incomplete data.");
    }
  }
  return data;
}

function stripSensitive(value: unknown): string {
  return JSON.stringify(value, (key, entry) => (SENSITIVE_KEY_RE.test(key) ? undefined : entry));
}

function checkedPayload(payload: unknown): string {
  const data = parsePayload(payload);
  const envelope = asRecord(data);
  if (envelope?.error || envelope?.isError || envelope?.success === false) {
    throw shopFailure(data);
  }
  if (typeof data === "string") return data;
  if (!envelope && !Array.isArray(data)) throw new Error("Shop returned an unexpected response.");
  return stripSensitive(data);
}

/** Extracts safe data from a Shop MCP tool response without forwarding raw auth/provider errors. */
export function shopResult(name: ShopOperation, result: unknown): string {
  const response = asRecord(result);
  if (!response || response.isError || response.error || !Array.isArray(response.content)) {
    const first = Array.isArray(response?.content) ? asRecord(response.content[0]) : undefined;
    const error = response?.structuredContent ?? (first?.type === "text" ? first.text : response);
    throw shopFailure(parsePayload(error));
  }
  const text = response.structuredContent != null
    ? checkedPayload(response.structuredContent)
    : response.content
      .map((block) => {
        const entry = asRecord(block);
        if (entry?.type !== "text" || typeof entry.text !== "string") {
          throw new Error("Shop returned unsupported content.");
        }
        return checkedPayload(entry.text);
      })
      .join("\n");
  if (!text.trim()) throw new Error("Shop returned no data.");
  if (text.length > MAX_OUTPUT_CHARS) {
    throw new Error(
      name === "search_catalog"
        ? "Shop returned too many results. Retry with a smaller limit or narrower filters."
        : "Shop returned too much data to display safely.",
    );
  }
  return text;
}

/** Builds concise approval-card summary fields for Shop cart and checkout-handoff calls. */
export function summarizeShopWrite(
  name: ShopWriteOperation,
  args: Record<string, unknown>,
  labels: { store: string; items: string; id: string; discounts: string; buyer: string; fulfillment: string; destination: string },
): Array<{ label: string; value: string; source: "argument" | "server" }> {
  const fields: Array<{ label: string; value: string; source: "argument" | "server" }> = [];
  if (typeof args.shop === "string") {
    fields.push({ label: labels.store, value: args.shop, source: "argument" });
  }
  if (typeof args.id === "string") {
    fields.push({ label: labels.id, value: args.id, source: "argument" });
  }
  const container = asRecord(name.endsWith("_cart") ? args.cart : args.checkout);
  const lineItems = Array.isArray(container?.line_items) ? container.line_items : [];
  if (lineItems.length > 0) {
    const summary = lineItems
      .slice(0, 8)
      .map((entry) => {
        const rec = asRecord(entry);
        const itemId = String(asRecord(rec?.item)?.id ?? "unknown");
        const qty = typeof rec?.quantity === "number" ? rec.quantity : 1;
        return `${qty}x ${itemId}`;
      })
      .join(", ");
    const suffix = lineItems.length > 8 ? ` (+${lineItems.length - 8} more)` : "";
    fields.push({ label: labels.items, value: `${lineItems.length} (${summary}${suffix})`, source: "argument" });
  }
  const discountCodes = asRecord(container?.discounts)?.codes;
  if (Array.isArray(discountCodes) && discountCodes.length > 0) {
    fields.push({ label: labels.discounts, value: discountCodes.map(String).join(", "), source: "argument" });
  }
  const buyer = asRecord(container?.buyer);
  if (buyer && Object.keys(buyer).length > 0) {
    const parts = [buyer.first_name, buyer.last_name, buyer.email, buyer.phone_number].filter((v) => typeof v === "string" && v.trim());
    if (parts.length > 0) fields.push({ label: labels.buyer, value: parts.join(" · "), source: "argument" });
  }
  const methods = asRecord(container?.fulfillment)?.methods;
  if (Array.isArray(methods) && methods.length > 0) {
    const types = methods.map((m) => String(asRecord(m)?.type ?? "fulfillment")).join(", ");
    fields.push({ label: labels.fulfillment, value: types, source: "argument" });
  }
  fields.push({ label: labels.destination, value: "https://mcp.shop.com", source: "server" });
  return fields;
}

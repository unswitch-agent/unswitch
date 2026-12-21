import { Hono } from "hono";
import { getBrokerClient } from "../../server/broker/client.ts";
import {
  isShopWriteOperation,
  SHOP_OPERATIONS,
  shopParameters,
  summarizeShopWrite,
  validateShopRequest,
  type ShopOperation,
  type ShopWriteOperation,
} from "../../server/connectors/shop-operations.ts";
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import type { OutboundDisclosure, Review, ToolSpec } from "../../server/core/tools.ts";
import { optionalJsonObject } from "../../server/routes/validation.ts";
import { wrapUntrusted } from "../../server/security/untrusted-text.ts";
import { LOCAL_USER } from "../../server/store/db.ts";
import { translator } from "../../shared/messages.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import { SHOP_MANIFEST, shopInstructions } from "./manifest.ts";
import {
  setShopDisclosurePolicy,
  SHOP_TARGET,
  shopDisclosureHooks,
  shopDispatchPolicy,
  shopStatus,
} from "./settings.ts";

const META = {
  search_catalog: {
    label: "connector.shop.searchCatalog",
    description:
      "Search products across Shopify stores by query or similarity. Prices in filters and results are integer ISO 4217 minor units (e.g. 2500 USD = $25.00).",
  },
  lookup_catalog: {
    label: "connector.shop.lookupCatalog",
    description:
      "Look up matching Shopify offers by product/variant IDs, GTINs, UPCs, or public https:// product URLs (up to 50).",
  },
  get_product: {
    label: "connector.shop.getProduct",
    description:
      "Fetch full details and selected option variants for a known Shopify product ID returned by shop_search_catalog or shop_lookup_catalog.",
  },
  search_locations: {
    label: "connector.shop.searchLocations",
    description:
      "Search a Shopify store's physical locations by city, postal code, coordinates, or item availability. Pass bare seller hostname as shop.",
  },
  lookup_locations: {
    label: "connector.shop.lookupLocations",
    description:
      "Look up specific physical store locations by store IDs from shop_search_locations (up to 10).",
  },
  ask_business: {
    label: "connector.shop.askBusiness",
    description:
      "Ask a Shopify store about published policies such as returns, shipping thresholds, warranties, or support hours. Pass bare seller hostname as shop.",
  },
  get_cart: {
    label: "connector.shop.getCart",
    description:
      "Read an existing cart using the same bare seller hostname and exact opaque cart ID returned by shop_create_cart.",
  },
  get_checkout: {
    label: "connector.shop.getCheckout",
    description:
      "Read an existing checkout using the same bare seller hostname and exact opaque checkout ID returned by shop_create_checkout.",
  },
  create_cart: {
    label: "connector.shop.createCart",
    description:
      "Create a cart on a Shopify store only when the user asks to save items. Use exact variant IDs from catalog results.",
  },
  update_cart: {
    label: "connector.shop.updateCart",
    description:
      "Replace an existing Shopify cart's line items, discounts, or context. Read first with shop_get_cart and send every line item to keep.",
  },
  create_checkout: {
    label: "connector.shop.createCheckout",
    description:
      "Prepare a Shopify checkout link (continue_url) for human review and payment in the user's browser. Never collects payment details.",
  },
  update_checkout: {
    label: "connector.shop.updateCheckout",
    description:
      "Replace an existing Shopify checkout session to update items, discounts, buyer, or fulfillment. Never collects payment details. Share continue_url unchanged.",
  },
} as const satisfies Record<ShopOperation, { label: string; description: string }>;

function disclosureFor(op: ShopOperation, raw: unknown, locale: string): OutboundDisclosure | undefined {
  let request;
  try {
    request = validateShopRequest(op, raw);
  } catch {
    return undefined;
  }
  const t = translator(locale);
  const label = t(META[op].label);
  return {
    destination: SHOP_TARGET,
    outgoing: request.args,
    card: {
      app: "shop",
      kind: "send",
      title: t("connector.shop.disclosureTitle"),
      fields: [
        { label: t("connector.review.destination"), value: SHOP_TARGET, source: "server" },
        { label: t("connector.review.action"), value: label, source: "server" },
        { label: t("connector.review.why"), value: t("connector.shop.disclosureWhy"), source: "server" },
      ],
      noAlways: false,
      disclosureTrustTarget: { kind: "plugin", pluginId: "shop", label: "Shop" },
      ...jsonDetails({ operation: op, arguments: request.args }),
    },
  };
}

function reviewWrite(op: ShopWriteOperation, raw: unknown, locale: string): Review {
  const t = translator(locale);
  let request;
  try {
    request = validateShopRequest(op, raw);
  } catch (err) {
    return {
      outcome: "refuse",
      retryable: true,
      reason: err instanceof Error ? err.message : t("connector.shop.invalid"),
    };
  }
  const fields = summarizeShopWrite(op, request.args, {
    store: t("connector.shop.store"),
    items: t("connector.shop.items"),
    id: t("connector.shop.id"),
    discounts: t("connector.shop.discounts"),
    buyer: t("connector.shop.buyer"),
    fulfillment: t("connector.shop.fulfillment"),
    destination: t("connector.review.destination"),
  });
  const titleKey = op === "create_cart" || op === "update_cart" ? "connector.shop.cartTitle" : "connector.shop.checkoutTitle";
  return {
    outcome: "ask",
    sendsContent: true,
    request: {
      app: "shop",
      kind: "send",
      title: t(titleKey),
      fields: [
        { label: t("connector.review.action"), value: t(META[op].label), source: "server" },
        ...fields,
        { label: t("connector.review.why"), value: t("connector.shop.writeWhy"), source: "server" },
      ],
      noAlways: true,
      oneTimeReason: "ungrantable-action",
      ...jsonDetails({ operation: op, arguments: request.args }),
    },
  };
}

function buildShopTool(op: ShopOperation, userId: string, locale: string): ToolSpec {
  const t = translator(locale);
  const label = t(META[op].label);
  const common = {
    name: `shop_${op}`,
    label,
    description: META[op].description,
    app: "shop" as const,
    pluginId: "shop" as const,
    parameters: shopParameters[op],
    live: true,
    readsPrivateData: false,
    readsUntrustedExternal: true,
    running: () => label,
    targetIdentity: () => SHOP_TARGET,
    dispatchPolicyKey: () => shopDispatchPolicy(userId),
    outboundDisclosure: (args: Record<string, unknown>) => disclosureFor(op, args, locale),
    run: async (raw: Record<string, unknown>, _ctx: unknown, signal?: AbortSignal) => {
      const request = validateShopRequest(op, raw);
      const text = await getBrokerClient().call<string>("shop.callTool", { ...request }, { signal });
      return { text: wrapUntrusted("shop", text, "Shop"), summary: label };
    },
  };
  if (isShopWriteOperation(op)) {
    return {
      ...common,
      review: (args) => reviewWrite(op, args, locale),
    };
  }
  return common;
}

export const shopPlugin: BuiltInHarnessPlugin = {
  manifest: SHOP_MANIFEST,
  instructions: () => shopInstructions(),
  disclosure: shopDisclosureHooks,
  tools: (ctx) => SHOP_OPERATIONS.map((op) => buildShopTool(op, ctx.userId, ctx.locale)),
  onToggle: (_ctx, enabled) => {
    if (!enabled) setShopDisclosurePolicy(LOCAL_USER, "ask");
  },
  onReset: () => {
    setShopDisclosurePolicy(LOCAL_USER, "ask");
  },
  routes: () => {
    const router = new Hono();
    router.get("/status", (c) => c.json(shopStatus(LOCAL_USER)));
    router.patch("/permissions", async (c) => {
      const body = await optionalJsonObject(c);
      if (!body || (body.disclosurePolicy !== "ask" && body.disclosurePolicy !== "trust")) {
        return c.json({ error: "Choose a valid Shop permission setting." }, 400);
      }
      return c.json(setShopDisclosurePolicy(LOCAL_USER, body.disclosurePolicy));
    });
    router.delete("/disclosure", (c) => c.json(setShopDisclosurePolicy(LOCAL_USER, "ask")));
    return router;
  },
};

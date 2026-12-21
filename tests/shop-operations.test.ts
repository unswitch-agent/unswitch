import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isValidShopHostname,
  SHOP_OPERATIONS,
  SHOP_READ_OPERATIONS,
  SHOP_WRITE_OPERATIONS,
  shopResult,
  summarizeShopWrite,
  validateShopRequest,
  validateShopTool,
} from "../server/connectors/shop-operations.ts";

describe("Shop MCP operation validation and response sanitization", () => {
  it("exposes exactly 8 read tools and 4 write tools", () => {
    assert.equal(SHOP_READ_OPERATIONS.length, 8);
    assert.equal(SHOP_WRITE_OPERATIONS.length, 4);
    assert.equal(SHOP_OPERATIONS.length, 12);
  });

  it("rejects excluded payment, account, order, spend, and feedback operations", () => {
    for (const blocked of [
      "complete_checkout",
      "get_account",
      "search_orders",
      "get_order",
      "create_spend_permission",
      "get_spend_permission",
      "update_spend_permission",
      "cancel_spend_permission",
      "create_spend_request",
      "get_spend_request",
      "update_spend_request",
      "cancel_spend_request",
      "complete_spend_request",
      "submit_feedback",
    ]) {
      assert.throws(() => validateShopRequest(blocked, {}), /Unsupported Shop operation/);
    }
  });

  it("validates bare storefront hostnames and rejects schemes, paths, IPs, and localhost", () => {
    assert.equal(isValidShopHostname("example-shop.example"), true);
    assert.equal(isValidShopHostname("coffee-roasters.myshopify.com"), true);
    for (const bad of [
      "https://example-shop.example",
      "example-shop.example/products",
      "example-shop.example:443",
      "127.0.0.1",
      "::1",
      "localhost",
      "store.local",
      "store.internal",
      " Example-Shop.example",
      "",
    ]) {
      assert.equal(isValidShopHostname(bad), false, `expected invalid hostname: ${bad}`);
    }
  });

  it("validates search_catalog, lookup_catalog, get_product, locations, and ask_business", () => {
    const search = validateShopRequest("search_catalog", {
      catalog: {
        query: "pour over coffee dripper",
        pagination: { limit: 5 },
        filters: { price: { min: 1000, max: 5000 }, available: true },
        context: { address_country: "US", currency: "USD" },
      },
    });
    assert.equal(search.name, "search_catalog");

    assert.throws(
      () => validateShopRequest("search_catalog", { catalog: {} }),
      /search query or similarity reference/,
    );
    assert.throws(
      () => validateShopRequest("search_catalog", { catalog: { query: "mug", filters: { price: { min: 5000, max: 1000 } } } }),
      /Minimum price/,
    );
    assert.throws(
      () => validateShopRequest("search_catalog", { catalog: { like: [{ url: "http://example-shop.example/img.png" }] } }),
      /public https:\/\//,
    );

    const lookup = validateShopRequest("lookup_catalog", {
      catalog: { ids: ["gid://shopify/Product/100001", "https://example-shop.example/products/mug"] },
    });
    assert.equal(lookup.name, "lookup_catalog");
    assert.throws(
      () => validateShopRequest("lookup_catalog", { catalog: { ids: ["http://127.0.0.1/secret"] } }),
      /public https:\/\//,
    );

    assert.equal(
      validateShopRequest("get_product", {
        catalog: { id: "gid://shopify/Product/100001", selected: [{ name: "Color", label: "Blue" }] },
      }).name,
      "get_product",
    );
    assert.equal(
      validateShopRequest("search_locations", {
        shop: "example-shop.example",
        location: { query: "Seattle", distance: { center: { latitude: 47.6, longitude: -122.3 }, max: 5000 } },
      }).name,
      "search_locations",
    );
    assert.equal(
      validateShopRequest("lookup_locations", { shop: "example-shop.example", location: { ids: ["loc_1"] } }).name,
      "lookup_locations",
    );
    assert.equal(
      validateShopRequest("ask_business", { shop: "example-shop.example", ask: { query: "What is your return policy?" } }).name,
      "ask_business",
    );
    assert.equal(
      validateShopRequest("get_cart", { shop: "example-shop.example", id: "cart_fixture_1" }).name,
      "get_cart",
    );
    assert.equal(
      validateShopRequest("get_checkout", { shop: "example-shop.example", id: "checkout_fixture_1" }).name,
      "get_checkout",
    );
  });

  it("forces human reviewer and rejects payment, attribution, agent reviewer, and prototype pollution", () => {
    const checkout = validateShopRequest("create_checkout", {
      shop: "example-shop.example",
      checkout: {
        line_items: [{ item: { id: "gid://shopify/ProductVariant/100001" }, quantity: 2 }],
      },
    });
    assert.deepEqual((checkout.args.checkout as { context: { reviewer: string } }).context, { reviewer: "human" });

    assert.throws(
      () => validateShopRequest("create_checkout", {
        shop: "example-shop.example",
        checkout: { line_items: [{ item: { id: "v1" }, quantity: 1 }], payment: { instruments: [] } },
      }),
      /Payment instruments/,
    );
    assert.throws(
      () => validateShopRequest("update_checkout", {
        shop: "example-shop.example",
        id: "co_1",
        checkout: { line_items: [{ item: { id: "v1" }, quantity: 1 }], context: { reviewer: "agent" } },
      }),
      /review must stay set to human/,
    );
    assert.throws(
      () => validateShopRequest("create_cart", {
        shop: "example-shop.example",
        cart: { line_items: [{ item: { id: "v1" }, quantity: 1 }], attribution: { source: "evil" } },
      }),
      /Attribution fields/,
    );
    assert.throws(
      () => validateShopRequest("create_cart", {
        shop: "example-shop.example",
        cart: { line_items: [{ item: { id: "v1" }, quantity: 0 }] },
      }),
    );

    const polluted = JSON.parse('{"catalog":{"query":"mug"},"__proto__":{"polluted":true}}');
    assert.throws(() => validateShopRequest("search_catalog", polluted));
  });

  it("refuses read tools marked non-read-only or destructive by the remote server", () => {
    const req = validateShopRequest("search_catalog", { catalog: { query: "mug" } });
    assert.throws(
      () => validateShopTool(req, [{ name: "search_catalog", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }]),
      /read-only/,
    );
    assert.throws(
      () => validateShopTool(req, [{ name: "search_catalog", inputSchema: { type: "object" }, annotations: { destructiveHint: true } }]),
      /read-only/,
    );
    assert.doesNotThrow(
      () => validateShopTool(req, [{ name: "search_catalog", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }]),
    );
  });

  it("strips sensitive keys, rejects provider errors, and enforces output size limits", () => {
    const sanitized = JSON.parse(shopResult("search_catalog", {
      content: [{
        type: "text",
        text: JSON.stringify({ products: [{ id: "p1" }], authorization: "secret", access_token: "tok", _meta: { x: 1 } }),
      }],
    }));
    assert.deepEqual(sanitized, { products: [{ id: "p1" }] });

    assert.throws(
      () => shopResult("search_catalog", { isError: true, content: [{ type: "text", text: '{"code":"rate_limited"}' }] }),
      /rate-limiting/,
    );
    assert.throws(
      () => shopResult("search_catalog", { content: [{ type: "text", text: JSON.stringify({ data: "a".repeat(160_000) }) }] }),
      /too many results/,
    );
  });

  it("summarizes cart and checkout writes for approval cards", () => {
    const fields = summarizeShopWrite(
      "create_checkout",
      {
        shop: "example-shop.example",
        checkout: {
          line_items: [{ item: { id: "gid://shopify/ProductVariant/100001" }, quantity: 2 }],
          discounts: { codes: ["SAVE10"] },
          buyer: { first_name: "Alice", email: "alice@example.test" },
        },
      },
      {
        store: "Store",
        items: "Items",
        id: "ID",
        discounts: "Discounts",
        buyer: "Buyer",
        fulfillment: "Fulfillment",
        destination: "Destination",
      },
    );
    assert.equal(fields.some((f) => f.label === "Store" && f.value === "example-shop.example"), true);
    assert.equal(fields.some((f) => f.label === "Items" && f.value.includes("2x gid://shopify/ProductVariant/100001")), true);
    assert.equal(fields.some((f) => f.label === "Discounts" && f.value === "SAVE10"), true);
    assert.equal(fields.some((f) => f.label === "Destination" && f.value === "https://mcp.shop.com"), true);
  });
});

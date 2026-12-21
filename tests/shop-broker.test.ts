import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { withProviderAuthority } from "../server/broker/provider-authority.ts";
import { BrokerShop } from "../server/broker/shop.ts";

function makeShopMockFetch(onCall?: (method: string, params: Record<string, unknown>, headers: Headers) => void) {
  const seen: { url: string; method: string; protocol: string | null; mcpMethod: string | null; params?: Record<string, unknown> }[] = [];
  const fetchMock: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as { id?: number; method: string; params?: Record<string, unknown> } : { method: "" };
    seen.push({
      url,
      method: body.method,
      protocol: headers.get("mcp-protocol-version"),
      mcpMethod: headers.get("mcp-method"),
      params: body.params,
    });
    onCall?.(body.method, body.params ?? {}, headers);

    if (body.method === "server/discover") {
      return Response.json({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } },
      });
    }
    if (body.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: body.id ?? 2,
        result: {
          tools: [
            { name: "search_catalog", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: false } },
            { name: "create_checkout", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: true } },
            { name: "complete_checkout", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: true } },
          ],
        },
      });
    }
    if (body.method === "tools/call") {
      const toolName = String(body.params?.name ?? "");
      if (toolName === "search_catalog") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? 3,
          result: {
            content: [{ type: "text", text: JSON.stringify({ products: [{ id: "gid://shopify/p/1", title: "Sample Mug" }] }) }],
          },
        });
      }
      if (toolName === "create_checkout") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? 3,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                id: "gid://shopify/Checkout/fixture_1",
                continue_url: "https://example-shop.example/checkouts/fixture_1",
                status: "ready_for_complete",
              }),
            }],
          },
        });
      }
    }
    return Response.json({ jsonrpc: "2.0", id: body.id ?? 0, error: { code: -32601, message: "Unknown method" } });
  };
  return { fetchMock, seen };
}

describe("BrokerShop", () => {
  it("speaks stateless MCP 2026-07-28 against pinned https://mcp.shop.com/", async () => {
    const { fetchMock, seen } = makeShopMockFetch();
    const shop = new BrokerShop(undefined, fetchMock);
    const out = await withProviderAuthority(async () => {}, () =>
      shop.callTool("search_catalog", { catalog: { query: "coffee mug" } }, AbortSignal.timeout(5000)),
    );
    assert.deepEqual(JSON.parse(out), { products: [{ id: "gid://shopify/p/1", title: "Sample Mug" }] });
    assert.ok(seen.length >= 3);
    for (const call of seen) {
      assert.equal(call.url, "https://mcp.shop.com/");
      assert.equal(call.protocol, "2026-07-28");
      assert.equal(call.mcpMethod, call.method);
      const meta = call.params?._meta as Record<string, unknown> | undefined;
      assert.equal(meta?.["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    }
    shop.close();
  });

  it("forces reviewer: human on create_checkout and rejects excluded operations and missing authority", async () => {
    const { fetchMock, seen } = makeShopMockFetch();
    const shop = new BrokerShop(undefined, fetchMock);

    await assert.rejects(
      () => shop.callTool("search_catalog", { catalog: { query: "mug" } }, AbortSignal.timeout(5000)),
      /provider permission/,
    );
    await assert.rejects(
      () => withProviderAuthority(async () => {}, () =>
        shop.callTool("complete_checkout", { id: "co_1", shop: "example-shop.example" }, AbortSignal.timeout(5000)),
      ),
      /Unsupported Shop operation/,
    );

    const out = await withProviderAuthority(async () => {}, () =>
      shop.callTool(
        "create_checkout",
        {
          shop: "example-shop.example",
          checkout: { line_items: [{ item: { id: "gid://shopify/ProductVariant/100001" }, quantity: 1 }] },
        },
        AbortSignal.timeout(5000),
      ),
    );
    const callReq = seen.find((s) => s.method === "tools/call");
    const sentCheckout = (callReq?.params?.arguments as { checkout?: { context?: { reviewer?: string } } })?.checkout;
    assert.equal(sentCheckout?.context?.reviewer, "human");
    assert.equal(JSON.parse(out).continue_url, "https://example-shop.example/checkouts/fixture_1");
    shop.close();
  });
});

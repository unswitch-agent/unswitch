import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { shopPlugin } from "../plugins/shop/server.ts";
import { currentShopDisclosurePolicy, setShopDisclosurePolicy } from "../plugins/shop/settings.ts";
import { pluginContextFor, registerPlugin } from "../server/core/plugins.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";

const MODEL = { provider: "openai", id: "gpt-5", name: "GPT-5" };

function makeChat(id: string, opts: { privateSources?: string[]; scheduledTaskId?: string } = {}): Chat {
  return {
    id,
    title: id,
    projectId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    model: null,
    pinned: false,
    memoryPaused: false,
    running: false,
    waiting: null,
    preview: "",
    privateSources: opts.privateSources ?? [],
    ...(opts.scheduledTaskId ? { scheduledTaskId: opts.scheduledTaskId } : {}),
  };
}

async function waitForCard(session: RunSession): Promise<ApprovalPart> {
  for (let i = 0; i < 80; i++) {
    const card = session.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    if (card) return card;
    await setImmediate();
  }
  throw new Error("Timed out waiting for pending approval card");
}

describe("Shop built-in plugin", () => {
  it("starts off by default and exposes 12 tools with explicit taint flags", () => {
    resetUser(LOCAL_USER);
    assert.equal(shopPlugin.manifest.defaultEnabled, false);
    assert.equal(shopPlugin.manifest.externalDestination, true);
    const tools = shopPlugin.tools!(pluginContextFor(LOCAL_USER, "shop"));
    assert.equal(tools.length, 12);
    for (const tool of tools) {
      assert.equal(tool.app, "shop");
      assert.equal(tool.readsPrivateData, false);
      assert.equal(tool.readsUntrustedExternal, true);
      assert.equal(typeof tool.outboundDisclosure, "function");
      assert.equal(typeof tool.targetIdentity, "function");
      assert.equal(typeof tool.dispatchPolicyKey, "function");
    }
    assert.equal(tools.some((t) => t.name === "shop_complete_checkout"), false);
    for (const writeName of ["shop_create_cart", "shop_update_cart", "shop_create_checkout", "shop_update_checkout"]) {
      const writeTool = tools.find((t) => t.name === writeName);
      assert.equal(typeof writeTool?.review, "function", `${writeName} must define an explicit review hook`);
    }
  });

  it("reviews private-context read calls with Shop disclosure trust, rejects voice permanent trust, and clears on disable", async (t) => {
    t.after(() => resetUser(LOCAL_USER));
    registerPlugin(shopPlugin);
    const state = resetUser(LOCAL_USER);
    state.enabledExtensions.shop = true;
    const chat = makeChat("shop-private", { privateSources: ["notes"] });
    state.chats.push(chat);
    (state.disclosureEvidence ??= {})[chat.id] = { overflow: true, incomplete: true, tokens: [], results: [] };
    const ctx = pluginContextFor(LOCAL_USER, "shop");
    const searchSpec = shopPlugin.tools!(ctx).find((spec) => spec.name === "shop_search_catalog")!;
    const stubbedSearch = { ...searchSpec, run: async () => ({ text: '{"products":[]}', summary: "ok" }) };
    const session = new RunSession(LOCAL_USER, chat, MODEL, [stubbedSearch]);
    try {
      const firstPromise = session.callTool("s1", "shop_search_catalog", { catalog: { query: "kettle" } }, AbortSignal.timeout(4000));
      const card = await waitForCard(session);
      assert.equal(card.canAlways, true);
      assert.equal(card.remember?.kind, "disclosure-trust");
      assert.equal(card.remember?.kind === "disclosure-trust" && card.remember.target.kind === "plugin" && card.remember.target.pluginId, "shop");
      assert.equal(session.decide({ partId: card.id, decision: "approve", always: true, via: "voice" }), false);
      assert.equal(session.decide({ partId: card.id, decision: "approve", always: true, via: "click" }), true);
      const firstResult = await firstPromise;
      assert.equal(firstResult.isError, false);
      assert.equal(currentShopDisclosurePolicy(LOCAL_USER), "trust");

      const secondResult = await session.callTool("s2", "shop_search_catalog", { catalog: { query: "grinder" } }, AbortSignal.timeout(4000));
      assert.equal(secondResult.isError, false);
      assert.equal(session.current.parts?.filter((p) => p.type === "approval").length, 1);

      await shopPlugin.onToggle?.(ctx, false);
      assert.equal(currentShopDisclosurePolicy(LOCAL_USER), "ask");
    } finally {
      session.stop();
    }
  });

  it("always requires one-time approval for cart and checkout writes even when disclosure is trusted", async (t) => {
    t.after(() => resetUser(LOCAL_USER));
    registerPlugin(shopPlugin);
    const state = resetUser(LOCAL_USER);
    state.enabledExtensions.shop = true;
    setShopDisclosurePolicy(LOCAL_USER, "trust");
    const chat = makeChat("shop-write");
    state.chats.push(chat);
    const ctx = pluginContextFor(LOCAL_USER, "shop");
    const specs = shopPlugin.tools!(ctx)
      .filter((s) => s.name === "shop_create_cart" || s.name === "shop_create_checkout")
      .map((s) => ({ ...s, run: async () => ({ text: '{"id":"fx"}', summary: "ok" }) }));
    const session = new RunSession(LOCAL_USER, chat, MODEL, specs);
    try {
      const checkoutPromise = session.callTool(
        "c1",
        "shop_create_checkout",
        {
          shop: "example-shop.example",
          checkout: { line_items: [{ item: { id: "gid://shopify/ProductVariant/100001" }, quantity: 1 }] },
        },
        AbortSignal.timeout(4000),
      );
      const card = await waitForCard(session);
      assert.equal(card.canAlways, false);
      assert.equal(card.oneTimeReason, "ungrantable-action");
      assert.equal(session.decide({ partId: card.id, decision: "approve", via: "click" }), true);
      assert.equal((await checkoutPromise).isError, false);
    } finally {
      session.stop();
    }

    const schedChat = makeChat("shop-sched", { scheduledTaskId: "daily-task" });
    user(LOCAL_USER).chats.push(schedChat);
    const defaultOffSession = new RunSession(LOCAL_USER, schedChat, MODEL, specs, { unattended: true });
    try {
      const blocked = await defaultOffSession.callTool(
        "c2-off",
        "shop_create_cart",
        {
          shop: "example-shop.example",
          cart: { line_items: [{ item: { id: "gid://shopify/ProductVariant/100001" }, quantity: 1 }] },
        },
        AbortSignal.timeout(4000),
      );
      assert.equal(blocked.isError, true);
      assert.equal(defaultOffSession.stoppedFor, undefined);
    } finally {
      defaultOffSession.stop();
    }

    user(LOCAL_USER).settings.scheduledConnectors = { ...user(LOCAL_USER).settings.scheduledConnectors, shop: true };
    const schedSession = new RunSession(LOCAL_USER, schedChat, MODEL, specs, { unattended: true });
    try {
      const res = await schedSession.callTool(
        "c2",
        "shop_create_cart",
        {
          shop: "example-shop.example",
          cart: { line_items: [{ item: { id: "gid://shopify/ProductVariant/100001" }, quantity: 1 }] },
        },
        AbortSignal.timeout(4000),
      );
      assert.equal(res.isError, true);
      assert.ok(schedSession.stoppedFor);
    } finally {
      schedSession.stop();
    }
  });
});

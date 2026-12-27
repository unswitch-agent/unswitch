import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { BrokerTelebee } from "../server/broker/telebee.ts";
import { TransactionReview } from "../server/broker/transaction.ts";
import { ProviderCheckChannel, withProviderAuthority } from "../server/broker/provider-authority.ts";
import { withChatDispatch, withProviderDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { telebeeServerPlugin } from "../plugins/telebee/server.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { TELEBEE_INBOUND_STATE_KEY, TELEBEE_VAULT_KEY } from "../server/store/vault-paths.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

function tempVault() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-cc-broker-"));
  const vault = new EncryptedVaultStore(dir, { requireOsKeyring: false, driver: null }).markBrokerOwned();
  return { dir, vault, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe("BrokerTelebee & TransactionReview integration", () => {
  it("validates API key, persists masked prefix, polls finalized calls with dedup, and disconnects cleanly", async () => {
    const { dir, vault, cleanup } = tempVault();
    try {
      const seenUrls: string[] = [];
      let callCount = 0;
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        seenUrls.push(url);
        assert.equal(init?.redirect, "error");
        if (url === "https://api.telebee.ai/me") {
          return new Response(JSON.stringify({ id: "usr_fixture_01" }), { status: 200 });
        }
        if (url === "https://api.telebee.ai/me/call-preferences") {
          return new Response(
            JSON.stringify({
              voice: "sarah",
              inbound: { enabled: true, active_reserved_number: "+14155550101" },
            }),
            { status: 200 },
          );
        }
        if (url.startsWith("https://api.telebee.ai/me/calls")) {
          callCount++;
          return new Response(
            JSON.stringify({
              calls: [
                {
                  id: "call_fixture_0001",
                  caller: "Bob Example",
                  from: "+14155550199",
                  outcome: "answered",
                  duration_seconds: 42,
                  finalized_at: "2026-12-21T12:00:00.000Z",
                  summary: "Asked for callback tomorrow.",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      };

      const broker = new BrokerTelebee(vault, dir, fakeFetch);
      const saved = await broker.saveApiKey("telebee_sk_fixture_token_12345", AbortSignal.timeout(5000));
      assert.equal(saved.signedIn, true);
      assert.equal(saved.authMode, "api-key");
      assert.equal(saved.inboundCapable, true);
      assert.equal(saved.reservedNumber, "+14155550101");
      assert.ok(!JSON.stringify(saved).includes("fixture_token_12345"));

      const first = await withProviderAuthority(async () => undefined, () =>
        broker.pollInbound(saved.enrollment, AbortSignal.timeout(5000)),
      );
      assert.equal(first.calls.length, 1);
      assert.equal(first.calls[0]?.id, "call_fixture_0001");

      // Second poll returns 0 calls because seenCallIds are checkpointed in vault.
      const second = await withProviderAuthority(async () => undefined, () =>
        broker.pollInbound(saved.enrollment, AbortSignal.timeout(5000)),
      );
      assert.equal(second.calls.length, 0);
      assert.equal(callCount, 2);

      const legacy = await broker.saveApiKey("clawcall_sk_fixture_legacy_12345", AbortSignal.timeout(5000));
      assert.equal(legacy.signedIn, true);
      assert.equal(legacy.authMode, "api-key");

      // Disconnect erases both vault blobs.
      await broker.disconnect();
      assert.equal(broker.status().signedIn, false);
      assert.equal(vault.readBlob(TELEBEE_VAULT_KEY), undefined);
      assert.equal(vault.readBlob(TELEBEE_INBOUND_STATE_KEY), undefined);
      assert.ok(seenUrls.every((u) => u.startsWith("https://api.telebee.ai/")));
    } finally {
      cleanup();
    }
  });

  it("refreshes X-ClawCall-Guide-Revision once on 409 guide_revision_mismatch (operation_started: false)", async () => {
    const { dir, vault, cleanup } = tempVault();
    try {
      const sentRevs: string[] = [];
      const newRev = "a".repeat(64);
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url === "https://api.telebee.ai/me") return new Response(JSON.stringify({ id: "u1" }), { status: 200 });
        if (url === "https://api.telebee.ai/me/call-preferences") return new Response(JSON.stringify({ inbound: null }), { status: 200 });
        if (url === "https://api.telebee.ai/guides/v1/index.md") {
          return new Response(`Guide revision: \`${newRev}\`.`, { status: 200 });
        }
        if (url === "https://api.telebee.ai/call") {
          const headers = init?.headers as Record<string, string>;
          const rev = headers["X-ClawCall-Guide-Revision"] ?? "";
          sentRevs.push(rev);
          if (sentRevs.length === 1) {
            return new Response(
              JSON.stringify({ error: { code: "guide_revision_mismatch" }, operation_started: false }),
              { status: 409 },
            );
          }
          return new Response(JSON.stringify({ call_id: "call_fixture_0002", status: "queued" }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const broker = new BrokerTelebee(vault, dir, fakeFetch);
      const status = await broker.saveApiKey("telebee_sk_fixture_rev_99999", AbortSignal.timeout(5000));
      const res = await withProviderAuthority(async () => undefined, () =>
        broker.callTool(
          "place_call",
          {
            to: "+14155550123",
            recipient: "Example Clinic",
            on_behalf_of: "Alice Example",
            goal: "Ask office hours.",
            authority: { allow: [] },
          },
          AbortSignal.timeout(5000),
          status.enrollment!,
        ),
      );
      assert.equal((res as { call_id: string }).call_id, "call_fixture_0002");
      assert.equal(sentRevs.length, 2);
      assert.notEqual(sentRevs[0], newRev);
      assert.equal(sentRevs[1], newRev);
    } finally {
      cleanup();
    }
  });

  it("enforces single-use ticket and mandatory host review on replyLookup", async () => {
    const { dir, vault, cleanup } = tempVault();
    try {
      let sentReply = "";
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url === "https://api.telebee.ai/me") return new Response(JSON.stringify({ id: "u1" }), { status: 200 });
        if (url === "https://api.telebee.ai/me/call-preferences") {
          return new Response(JSON.stringify({ inbound: { enabled: true } }), { status: 200 });
        }
        if (url === "https://api.telebee.ai/call/call_live_01/track") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { reply?: { text?: string } };
          if (parsed.reply?.text) {
            sentReply = parsed.reply.text;
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              event: "request",
              pending: { request_id: "req_fixture_01", prompt: "Is Alice free at 3 PM?" },
              caller: "Example Caller",
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      };

      const broker = new BrokerTelebee(vault, dir, fakeFetch);
      const status = await broker.saveApiKey("telebee_sk_fixture_live_12345", AbortSignal.timeout(5000));
      const event = await withProviderAuthority(async () => undefined, () =>
        broker.trackInbound(status.enrollment, "call_live_01", AbortSignal.timeout(5000)),
      );
      assert.equal(event.event, "request");
      assert.ok(event.ticket);
      // Telebee hands out a question again until it is answered. The answer under way must keep its ticket.
      for (let i = 0; i < 70; i++) {
        const again = await withProviderAuthority(async () => undefined, () => broker.trackInbound(status.enrollment, "call_live_01", AbortSignal.timeout(5000)));
        assert.equal(again.ticket, event.ticket);
      }

      let reviewCalled = false;
      await withProviderAuthority(async () => undefined, () =>
        broker.replyLookup(
          status.enrollment,
          event.ticket,
          "Free after 4 PM.",
          AbortSignal.timeout(5000),
          async (_target, text) => {
            reviewCalled = true;
            assert.equal(text, "Free after 4 PM.");
          },
        ),
      );
      assert.equal(reviewCalled, true);
      assert.equal(sentReply, "Free after 4 PM.");

      // Replaying the same ticket MUST fail.
      await assert.rejects(
        () =>
          withProviderAuthority(async () => undefined, () =>
            broker.replyLookup(status.enrollment, event.ticket, "Again", AbortSignal.timeout(5000), async () => undefined),
          ),
        /invalid or expired/i,
      );
    } finally {
      cleanup();
    }
  });

  it("refuses unattended Telebee writes inside TransactionReview", async () => {
    const { vault, cleanup } = tempVault();
    try {
      let confirmed = false;
      const txn = new TransactionReview(
        { revision: 1, confirmTransaction: async () => { confirmed = true; } },
        vault,
        { changed: () => undefined, reviewForTest: async () => "deny" },
      );
      await assert.rejects(
        () =>
          txn.connector(
            "telebee.callTool",
            {
              name: "place_call",
              args: {
                to: "+14155550123",
                recipient: "Example Co",
                on_behalf_of: "Alice Example",
                goal: "Check status",
                authority: { allow: [] },
              },
            },
            AbortSignal.timeout(5000),
            true,
            Date.now() + 30_000,
          ),
        /person/i,
      );
      assert.equal(confirmed, false);
    } finally {
      cleanup();
    }
  });

  it("authorizes paired Telebee Settings routes without prompting and keeps chat/scheduled calls gated", async (t) => {
    registerBuiltInPlugins();
    const state = user(LOCAL_USER);
    const hadEnabled = Object.hasOwn(state.enabledExtensions, "telebee");
    const prevEnabled = state.enabledExtensions.telebee;
    const prevSettings = state.pluginSettings.telebee ? structuredClone(state.pluginSettings.telebee) : undefined;
    state.enabledExtensions.telebee = true;

    const seenRequests: { method: string; url: string; body?: string }[] = [];
    let promptCalls = 0;
    let promptBehavior: "fail" | "deny" = "fail";

    const fakeTelebeeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      seenRequests.push({ method, url, body });
      if (url === "https://api.telebee.ai/me") {
        return new Response(JSON.stringify({ id: "usr_fixture_settings" }), { status: 200 });
      }
      if (url === "https://api.telebee.ai/me/call-preferences") {
        if (method === "PUT") {
          return new Response(JSON.stringify({ voice: "sarah", handoff_mode: "warm", post_bridge_capture: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ voice: "eric", handoff_mode: "warm", post_bridge_capture: true }), { status: 200 });
      }
      if (url === "https://api.telebee.ai/me/contact-groups") {
        if (method === "POST") {
          return new Response(JSON.stringify({ id: "grp_fixture_01", name: "Example Group" }), { status: 200 });
        }
        return new Response(JSON.stringify({ groups: [{ id: "grp_fixture_01", name: "Example Group" }] }), { status: 200 });
      }
      if (url.startsWith("https://api.telebee.ai/me/contact-groups/")) {
        if (method === "PATCH") {
          return new Response(JSON.stringify({ id: decodeURIComponent(url.slice("https://api.telebee.ai/me/contact-groups/".length)), name: "Updated Group" }), { status: 200 });
        }
        if (method === "DELETE") {
          return new Response(JSON.stringify({ deleted: true }), { status: 200 });
        }
      }
      return new Response("not found", { status: 404 });
    };

    const broker = startTestBroker({
      telebeeFetch: fakeTelebeeFetch,
      reviewPermissionForTest: async () => {
        promptCalls++;
        if (promptBehavior === "fail") assert.fail("Telebee Settings route unexpectedly triggered a dispatch permission prompt.");
        return "deny";
      },
      confirmHostPermission: async () => {
        assert.fail("Telebee Settings route unexpectedly triggered a host confirmation prompt.");
      },
    });
    const app = new Hono();
    app.use("/api/*", sameOriginOnly);
    app.use("/api/*", sessionOnly);
    app.route("/api", sessionRoutes);
    app.route("/api/plugins/telebee", telebeeServerPlugin.routes!({
      contextFor: (userId) => ({
        userId,
        locale: "en",
        getSetting: () => undefined,
        setSetting: () => undefined,
        notifyCatalogChanged: () => undefined,
      }),
    }));
    const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());

    t.after(async () => {
      await browser.request("/api/plugins/telebee/connection", { method: "DELETE" }).catch(() => undefined);
      if (hadEnabled) state.enabledExtensions.telebee = prevEnabled!;
      else delete state.enabledExtensions.telebee;
      if (prevSettings) state.pluginSettings.telebee = prevSettings;
      else delete state.pluginSettings.telebee;
      broker.close();
    });

    const saveKeyRes = await browser.request("/api/plugins/telebee/api-key", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "telebee_sk_fixture_settings_12345" }),
    });
    assert.equal(saveKeyRes.status, 200, await saveKeyRes.text());
    const enrollment = state.pluginSettings.telebee?.enrollment as string;
    assert.ok(enrollment);

    // 1. GET /preferences (single + concurrent)
    const prefsRes = await browser.request("/api/plugins/telebee/preferences", { method: "GET" });
    const prefsText = await prefsRes.text();
    assert.equal(prefsRes.status, 200, prefsText);
    assert.equal((JSON.parse(prefsText) as { voice: string }).voice, "eric");

    const [p1, p2] = await Promise.all([
      browser.request("/api/plugins/telebee/preferences", { method: "GET" }),
      browser.request("/api/plugins/telebee/preferences", { method: "GET" }),
    ]);
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);

    // 2. PATCH /preferences
    const patchPrefsRes = await browser.request("/api/plugins/telebee/preferences", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ voice: "sarah" }),
    });
    const patchPrefsText = await patchPrefsRes.text();
    assert.equal(patchPrefsRes.status, 200, patchPrefsText);
    assert.equal((JSON.parse(patchPrefsText) as { voice: string }).voice, "sarah");

    // 3. GET /groups
    const groupsRes = await browser.request("/api/plugins/telebee/groups", { method: "GET" });
    const groupsText = await groupsRes.text();
    assert.equal(groupsRes.status, 200, groupsText);
    assert.equal((JSON.parse(groupsText) as { groups: unknown[] }).groups.length, 1);

    // 4. POST /groups with an 18 KB knowledge_base
    const largeKb = "k".repeat(18 * 1024);
    const postGroupRes = await browser.request("/api/plugins/telebee/groups", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Example Group", knowledge_base: largeKb }),
    });
    assert.equal(postGroupRes.status, 200, await postGroupRes.text());

    // 5. PATCH /groups/:id with URL-encoded ID
    const patchGroupRes = await browser.request("/api/plugins/telebee/groups/grp%20fixture%2001", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Updated Group" }),
    });
    const patchGroupText = await patchGroupRes.text();
    assert.equal(patchGroupRes.status, 200, patchGroupText);
    assert.equal((JSON.parse(patchGroupText) as { id: string }).id, "grp fixture 01");

    // 6. DELETE /groups/:id with URL-encoded ID
    const deleteGroupRes = await browser.request("/api/plugins/telebee/groups/grp%20fixture%2001", {
      method: "DELETE",
    });
    assert.equal(deleteGroupRes.status, 200, await deleteGroupRes.text());
    assert.equal(promptCalls, 0);
    assert.ok(seenRequests.some((r) => r.method === "DELETE" && r.url.endsWith("/me/contact-groups/grp%20fixture%2001")));

    // Fail-closed: direct, chat, and scheduled callTool without a signed Settings request MUST still prompt.
    promptBehavior = "deny";
    await assert.rejects(
      () => withProviderDispatch(() => undefined, undefined, () =>
        broker.client.call("telebee.callTool", { name: "get_call_settings", args: {}, enrollment }),
      ),
      /declined/i,
    );
    await assert.rejects(
      () => withChatDispatch("chat_fixture_01", () =>
        withProviderDispatch(() => undefined, undefined, () =>
          broker.client.call("telebee.callTool", { name: "get_call_settings", args: {}, enrollment }),
        )),
      /declined/i,
    );
    await assert.rejects(
      () => withScheduledDispatch(`task_fixture.${"a".repeat(64)}`, true, () =>
        withProviderDispatch(() => undefined, undefined, () =>
          broker.client.call("telebee.callTool", { name: "get_call_settings", args: {}, enrollment }),
        )),
      /manually to approve|declined|person/i,
    );
    assert.equal(promptCalls, 2);
  });

  it("enforces fail-closed scoping for Telebee Settings intents", async () => {
    const { dir, vault, cleanup } = tempVault();
    try {
      const fakeFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === "https://api.telebee.ai/me") return new Response(JSON.stringify({ id: "u1" }), { status: 200 });
        if (url === "https://api.telebee.ai/me/call-preferences") return new Response(JSON.stringify({ inbound: null }), { status: 200 });
        return new Response("not found", { status: 404 });
      };
      const telebee = new BrokerTelebee(vault, dir, fakeFetch);
      await telebee.saveApiKey("telebee_sk_fixture_scope_12345", AbortSignal.timeout(5000));

      let reviewCalls = 0;
      const txn = new TransactionReview(
        { revision: 1, confirmTransaction: async () => { reviewCalls++; throw new Error("unexpected host review"); } },
        vault,
        { changed: () => undefined, reviewForTest: async () => { reviewCalls++; return "deny"; } },
      );

      const frame = (extra: Record<string, unknown> = {}) => ({
        type: "req" as const,
        id: 1,
        method: "connector.dispatch",
        params: {},
        ...extra,
      });
      const noopChannel = new ProviderCheckChannel(() => undefined);

      // Mint one intent for get_call_settings.
      const commit = txn.authorizeTelebeeSettings("GET", "/api/plugins/telebee/preferences", undefined, true, () => true);
      assert.ok(commit);
      commit();

      // Wrong context (chatId) cannot consume it.
      await assert.rejects(
        () => txn.grants.run(frame({ chatId: "chat_fixture_01" }), noopChannel, AbortSignal.timeout(5000),
          () => txn.connector("telebee.callTool", { name: "get_call_settings", args: {} }, AbortSignal.timeout(5000), false, Date.now() + 30_000)),
        /declined/i,
      );

      // Wrong context (scheduled task) cannot consume it.
      await assert.rejects(
        () => txn.grants.run(frame({ task: `task_fixture.${"a".repeat(64)}`, unattended: true }), noopChannel, AbortSignal.timeout(5000),
          () => txn.connector("telebee.callTool", { name: "get_call_settings", args: {} }, AbortSignal.timeout(5000), true, Date.now() + 30_000)),
        /manually to approve|declined|person/i,
      );

      // Wrong operation cannot consume it.
      await assert.rejects(
        () => txn.grants.run(frame(), noopChannel, AbortSignal.timeout(5000),
          () => txn.connector("telebee.callTool", { name: "list_groups", args: {} }, AbortSignal.timeout(5000), false, Date.now() + 30_000)),
        /declined/i,
      );

      // Exact uncontextualized Settings dispatch succeeds and consumes the single-use intent.
      const before = reviewCalls;
      await txn.grants.run(frame(), noopChannel, AbortSignal.timeout(5000),
        () => txn.connector("telebee.callTool", { name: "get_call_settings", args: {} }, AbortSignal.timeout(5000), false, Date.now() + 30_000));
      assert.equal(reviewCalls, before);

      // Replay MUST fail.
      await assert.rejects(
        () => txn.grants.run(frame(), noopChannel, AbortSignal.timeout(5000),
          () => txn.connector("telebee.callTool", { name: "get_call_settings", args: {} }, AbortSignal.timeout(5000), false, Date.now() + 30_000)),
        /declined/i,
      );

      // clearTelebeeSettings wipes pending intents (used by telebee.disconnect).
      const commit2 = txn.authorizeTelebeeSettings("GET", "/api/plugins/telebee/groups", undefined, true, () => true);
      assert.ok(commit2);
      commit2();
      txn.clearTelebeeSettings();
      await assert.rejects(
        () => txn.grants.run(frame(), noopChannel, AbortSignal.timeout(5000),
          () => txn.connector("telebee.callTool", { name: "list_groups", args: {} }, AbortSignal.timeout(5000), false, Date.now() + 30_000)),
        /declined/i,
      );
    } finally {
      cleanup();
    }
  });
});

import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { setComposioDisclosurePolicies } from "../server/connectors/composio/policy.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";

const manage = "COMPOSIO_MANAGE_CONNECTIONS";
const wait = "COMPOSIO_WAIT_FOR_CONNECTIONS";
const search = "COMPOSIO_SEARCH_TOOLS";
const ctx = { userId: LOCAL_USER, chatId: "fixture", chatTitle: "", projectId: null, memoryAllowed: false };
const current = {
  name: manage,
  description: "Provider supports add, list, rename and remove.",
  inputSchema: { type: "object", properties: {
    toolkits: { type: "array", items: {
      type: "object", required: ["name"], additionalProperties: false, properties: {
        name: { type: "string" }, action: { type: "string", enum: ["add", "rename", "list", "remove"], default: "add" },
        alias: { type: "string" }, account_id: { type: "string" },
      },
    } },
    session_id: { type: "string" },
  } },
};
const legacy = { name: manage, inputSchema: { type: "object", properties: { toolkits: { type: "array", items: { type: "string" } } } } };
const discovery = { name: search, inputSchema: { type: "object", properties: { queries: {}, session: {} } } };
const link = "https://connect.composio.dev/link/ln_meet_example";
const needsAuth = { toolkit: "googlemeet", status: "initiated", accounts: [] };
const activeCalendar = {
  toolkit: "googlecalendar", status: "active", accounts: [
    { id: "googlecalendar_fixture_primary", status: "active", is_default: true,
      user_info: { email: "calendar@example.test" }, account_type: "PRIVATE" },
  ],
};
const result = (results: object) => ({ text: "", structured: { successful: true, error: null, data: { results, summary: {}, message: "Checked." } } });

for (const provider of [current, legacy]) {
  const modern = provider === current;
  it("chat checks and offers only the selected Meet link with " + (modern ? "object" : "string") + " toolkit selectors", async t => {
    const state = resetUser(LOCAL_USER);
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const specs = composioSpecs(LOCAL_USER, [provider, discovery, { ...legacy, name: wait }], async (name, args) => {
      calls.push({ name, args });
      if (name === wait) return result({
        googlecalendar: activeCalendar,
        googlemeet: { toolkit: "googlemeet", status: "active", accounts: [
          { id: "ca_googlemeet_fixture", status: "active", user_info: { email: "meet@example.test" } },
        ] },
      });
      if (calls.length === 1) {
        if (modern) return result({ googlemeet: needsAuth });
        return { text: "", structured: { successful: true, data: { toolkit_connection_statuses: [
          { toolkit: "googlemeet", has_active_connection: false, accounts: [] },
        ] } } };
      }
      return result({
        googlecalendar: activeCalendar,
        unrelated: { toolkit: "unrelated", status: "initiated", redirect_url: "https://connect.composio.dev/link/ln_unrelated" },
        googlemeet: { toolkit: "googlemeet", status: "initiated", redirect_url: link },
      });
    });
    const tool = specs.find(t => t.name === manage)!;
    const args = { toolkits: ["GOOGLEMEET", "googlemeet"], session_id: "untrusted_session", note: "private" };
    const clean = { toolkits: modern ? [{ name: "googlemeet", action: "add" }] : ["googlemeet"] };
    assert.deepEqual(tool.disclosurePayload?.(args, ctx), clean);
    assert.equal(tool.review?.(args, ctx).outcome, "allow");
    const model = { provider: "fixture", id: "demo", name: "Demo" };
    const run = new RunSession(LOCAL_USER, {
      id: ctx.chatId, title: "Connect Google Meet", projectId: null, model, pinned: false,
      memoryPaused: true, createdAt: 1, updatedAt: 1, preview: "", running: false, waiting: null,
    }, model, specs, { requestText: "Connect Google Meet" });
    t.after(() => run.stop());
    const response = await run.callTool("connect", manage, args, AbortSignal.timeout(3500));
    assert.equal(response.isError, false, response.text);
    assert.equal(calls.length, 2);
    if (modern) assert.deepEqual(calls[0], { name: manage, args: { toolkits: [{ name: "googlemeet", action: "list" }] } });
    else assert.equal(calls[0]?.name, search);
    assert.deepEqual(calls[1], { name: manage, args: clean });
    assert.deepEqual(run.current.parts?.filter(p => p.type === "link").map(({ app, url }) => [app, url]), [["google-meet", link]]);
    assert.equal(state.connections.find(c => c.app === "google-calendar")?.state, "needs-setup");
    const pending = run.callTool("finish", wait, { toolkits: ["googlemeet"] }, AbortSignal.timeout(3500));
    await setImmediate();
    const approval = run.current.parts?.find(p => p.type === "approval" && p.status === "pending");
    assert.ok(approval?.type === "approval");
    assert.equal(approval.remember?.kind, "disclosure-trust");
    assert.ok(run.decide({ partId: approval.id, decision: "approve", via: "click" }));
    const finished = await pending;
    assert.equal(finished.isError, false, finished.text);
    assert.deepEqual(calls[2], { name: wait, args: { toolkits: ["googlemeet"] } });
    assert.equal(state.connections.find(c => c.app === "google-meet")?.state, "ready");
    assert.equal(state.connections.find(c => c.app === "google-calendar")?.state, "needs-setup");
  });
}

it("reuses Calendar accounts, keeps list read-only and never initiates missing toolkits in mixed chat batches", async () => {
  resetUser(LOCAL_USER);
  const calls: unknown[] = [];
  const tool = composioSpecs(LOCAL_USER, [current], async (_, args) => {
    calls.push(args);
    return result(calls.length === 1 ? { googlecalendar: activeCalendar, googlemeet: needsAuth } : { googlemeet: needsAuth });
  }).find(t => t.name === manage)!;
  const mixed = await tool.run({ toolkits: ["googlecalendar", "googlemeet"] }, ctx);
  assert.match(mixed.text, /googlecalendar: active/);
  assert.match(mixed.text, /googlemeet: missing/);
  assert.equal(mixed.links, undefined);
  const list = await tool.run({ toolkits: [{ name: "googlemeet", action: "list" }] }, ctx);
  assert.equal(list.links, undefined);
  assert.deepEqual(calls, [
    { toolkits: [{ name: "googlecalendar", action: "list" }, { name: "googlemeet", action: "list" }] },
    { toolkits: [{ name: "googlemeet", action: "list" }] },
  ]);
});

it("restricts chat to scoped connection checks and refuses account mutations before any provider call", async () => {
  const state = resetUser(LOCAL_USER);
  let calls = 0;
  const tool = composioSpecs(LOCAL_USER, [current], async () => { calls++; return result({}); }).find(t => t.name === manage)!;
  assert.doesNotMatch(JSON.stringify([tool.parameters, tool.description]), /remove|rename|account_id|session_id/);
  const args = { toolkits: [{ name: "googlemeet", action: "add" }] };
  assert.deepEqual(tool.scheduledScopes?.(args), ["google-meet"]);
  assert.equal(tool.review?.(args, ctx).outcome, "allow");
  const privateCtx = { ...ctx, privateDataRead: true };
  const ask = tool.review?.(args, privateCtx);
  assert.ok(ask?.outcome === "ask");
  assert.equal(ask.request.disclosureTrustTarget?.kind, "composio");
  assert.deepEqual(JSON.parse(ask.request.details ?? "{}"), args);
  setComposioDisclosurePolicies(LOCAL_USER, { policy: "trust" });
  assert.equal(tool.review?.(args, privateCtx).outcome, "allow");
  const unknown = tool.review?.({ toolkits: [{ name: "unknown_service" }] }, privateCtx);
  assert.ok(unknown?.outcome === "ask" && unknown.request.noAlways);
  for (const action of ["remove", "rename", "DELETE", "invalid"]) {
    for (const input of [
      { ...args, action }, { toolkits: [{ name: "googlemeet", action }] },
      { toolkits: ["googlecalendar", { name: "googlemeet", action, account_id: "ca_meet_fixture" }] },
    ]) {
      assert.equal(tool.review?.(input, ctx).outcome, "refuse");
      await assert.rejects(async () => tool.run(input, ctx));
    }
  }
  const conn = state.connections.find(c => c.app === "google-meet")!;
  conn.userDisabled = true;
  assert.equal(tool.review?.(args, ctx).outcome, "refuse");
  assert.equal(calls, 0);
});

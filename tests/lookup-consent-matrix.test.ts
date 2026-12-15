import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Hono } from "hono";
import { SERVER_PLUGINS } from "../plugins/index.ts";
import { effectiveAccountScope } from "../server/connectors/composio/operations.ts";
import { reviewHealthRead, setHealthReadPolicies } from "../server/connectors/health-consent.ts";
import { reviewPluginRead, setPluginReadPolicy } from "../server/connectors/plugin-consent.ts";
import { commitPluginSettings, lookupDisclosureGranted, mountPluginRoutes, registerPlugin, setLookupDisclosure } from "../server/core/plugins.ts";
import type { ToolSpec } from "../server/core/tools.ts";
import { RunSession } from "../server/engine/session.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import {
  deriveRememberOffer, DISCLOSURE_TRUST_OWNERS, LOOKUP_DISCLOSURE_PLUGINS, PLUGIN_READ_POLICIES,
  type DisclosureTrustTarget, type LookupDisclosurePlugin, type PluginReadPolicyKey,
} from "../shared/consent-registry.ts";
import { APP_IDS, HEALTH_PROVIDERS, type AppId, type ApprovalPart, type Chat } from "../shared/types.ts";

const uid = LOCAL_USER;
const routes = new Hono();
for (const id of LOOKUP_DISCLOSURE_PLUGINS) registerPlugin(SERVER_PLUGINS[id]);
mountPluginRoutes(routes);
routes.route("/api", connectionRoutes);

interface Lookup {
  spec: Pick<ToolSpec, "app" | "pluginId" | "targetIdentity" | "review" | "accountReads">;
  target: Extract<DisclosureTrustTarget, { kind: "plugin" | "connection" }>;
  replace: () => void;
  trusted: () => boolean;
  revoke: () => Response | Promise<Response>;
}

function pluginLookup(id: LookupDisclosurePlugin, scope: PluginReadPolicyKey): Lookup {
  const state = user(uid);
  state.enabledExtensions[id] = true;
  state.pluginSettings[id] = { enrollment: "fixture-profile", accountId: "fixture-profile", readSince: 12 };
  const label = SERVER_PLUGINS[id].manifest.name;
  const [method, path] = DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints[id];
  let generation = 1;
  const targetIdentity = () => "fixture-profile-" + generation;
  if (id === "garmin" || id === "oura") setHealthReadPolicies(uid, id, { readPolicy: "allow" });
  else setPluginReadPolicy(uid, id, "allow", scope);
  return {
    spec: {
      app: id, pluginId: id, targetIdentity,
      review: (_args, ctx) => id === "garmin" || id === "oura" ? reviewHealthRead(id, label, ctx)
        : reviewPluginRead(ctx, id, { title: label, fields: [] }, scope),
    },
    target: { kind: "plugin", pluginId: id, label },
    replace: () => { generation++; },
    trusted: () => lookupDisclosureGranted(state, id, targetIdentity()),
    revoke: () => routes.request("/api" + path, { method }),
  };
}

function connectorLookup(app: AppId): Lookup {
  const conn = user(uid).connections.find(c => c.app === app)!;
  const account = { id: "fixture-local", composioId: conn.connector === "direct" ? undefined : "ca_fixture",
    label: "Fixture", connectedAt: 1, status: "active" as const };
  Object.assign(conn, { state: "ready", live: true, access: "read", readPolicy: "allow", disclosurePolicy: "ask",
    userDisabled: false, uninstalled: false, disconnected: false, accounts: [account] });
  return {
    spec: {
      app, targetIdentity: () => String(account.connectedAt),
      accountReads: args => [{ app, accountId: account.composioId ?? account.id, label: account.label,
        connectedAt: account.connectedAt, providerScope: effectiveAccountScope(app, args), operation: "lookup", args }],
      review: () => ({ outcome: "allow", readOnly: true }),
    },
    target: { kind: "connection", app, label: conn.name },
    replace: () => { account.connectedAt++; },
    trusted: () => conn.disclosurePolicy === "trust",
    revoke: () => routes.request("/api/connections/" + app, { method: "PATCH",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ disclosurePolicy: "ask" }) }),
  };
}

// Exercise the final, post-disclosure card with the actual read gates, permission store and
// HTTP revocations. The transport and verified target are disposable provider fixtures.
async function exercise(lookup: Lookup) {
  const state = user(uid);
  const chat: Chat = { id: "fixture-chat", title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null,
    model: null, running: false, waiting: null, pinned: false, memoryPaused: true, preview: "", privateSources: ["notes"] };
  state.chats.push(chat);
  const token = "fixture_12001";
  const filter = { query: token };
  const overflowFilter = { query: "fixture_untracked" };
  const label = lookup.target.label;
  let calls = 0;
  const tool: ToolSpec = {
    ...lookup.spec, name: "fixture_lookup", label, description: label, live: true, readsPrivateData: true,
    parameters: {}, running: () => label,
    run: () => { calls++; return { text: "Fixture result", summary: label }; },
  };
  const start = () => new RunSession(uid, chat, { provider: "fixture", id: "fixture", name: "Fixture" }, [tool]);
  let run = start();
  const call = (id: string, args: object) => run.callTool(id, tool.name, args, AbortSignal.timeout(4000));
  const prompt = async (id: string, args: { query: string }) => {
    const before = calls;
    const pending = call(id, args);
    await tick();
    assert.equal(calls, before, id);
    const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    assert.ok(card, id);
    assert.equal(card.reason, "read-disclosure");
    assert.equal(card.canAlways, true);
    assert.equal(card.oneTimeReason, undefined);
    assert.deepEqual(card.remember, { kind: "disclosure-trust", target: lookup.target });
    assert.deepEqual(deriveRememberOffer(card), card.remember);
    assert.ok(card.fields.some(f => f.value.includes(args.query)));
    return { card, pending };
  };
  try {
    run.recordPromptSource("notes", false, token);
    const once = await prompt("known private value", filter);
    assert.equal(run.decide({ partId: once.card.id, decision: "approve", via: "voice", always: true }), false);
    assert.ok(run.decide({ partId: once.card.id, decision: "approve", via: "voice" }));
    assert.equal((await once.pending).isError, false);
    assert.equal(once.card.savedConsent, false);
    assert.equal(lookup.trusted(), false);
    const stale = await prompt("replaced during review", filter);
    lookup.replace();
    assert.ok(run.decide({ partId: stale.card.id, decision: "approve", via: "click", always: true }));
    assert.equal((await stale.pending).isError, true);
    assert.equal(stale.card.status, "expired");
    assert.equal(lookup.trusted(), false);
    assert.equal(calls, 1);
    run.stop();

    // Simulate a later turn whose previous results exceeded the identifier tracking limit.
    (state.disclosureEvidence ??= {})[chat.id] = { tokens: [[token, "notes"]], results: [], overflow: true, incomplete: true };
    run = start();
    for (const [index, args] of [{}, { limit: 100 }, { limit: 10, offset: 20 }].entries()) {
      const result = await call("controls-" + index, args);
      assert.equal(result.isError, false, result.text);
    }
    const save = await prompt("untracked private value", overflowFilter);
    assert.ok(run.decide({ partId: save.card.id, decision: "approve", via: "click", always: true }));
    const result = await save.pending;
    assert.equal(result.isError, false, result.text);
    assert.equal(save.card.savedConsent, true);
    assert.equal(lookup.trusted(), true);
    assert.equal((await call("reuse", filter)).isError, false);
    assert.equal(calls, 6);
    assert.equal(await run.gate("queued", tool.name, overflowFilter, AbortSignal.timeout(4000)), null);
    assert.equal((await lookup.revoke()).status, 200);
    assert.equal(lookup.trusted(), false);
    assert.equal((await run.execute("queued", tool.name, overflowFilter)).isError, true);
    const after = await prompt("revoked", overflowFilter);
    assert.ok(run.decide({ partId: after.card.id, decision: "deny", via: "click" }));
    assert.equal((await after.pending).isError, true);
    assert.equal(lookup.trusted(), false);
    assert.equal(calls, 6);
    if (lookup.target.kind === "plugin") {
      const regrant = await prompt("explicit new grant", overflowFilter);
      assert.ok(run.decide({ partId: regrant.card.id, decision: "approve", via: "click", always: true }));
      assert.equal((await regrant.pending).isError, false);
      assert.equal(lookup.trusted(), true);
      lookup.replace();
      assert.equal(lookup.trusted(), false);
      const replacement = await prompt("replacement does not inherit trust", overflowFilter);
      assert.ok(run.decide({ partId: replacement.card.id, decision: "deny", via: "click" }));
      assert.equal((await replacement.pending).isError, true);
      assert.equal(calls, 7);
    }
  } finally { run.stop(); }
}

test("every registered plugin read policy has a lookup disclosure owner", () => {
  assert.deepEqual([...LOOKUP_DISCLOSURE_PLUGINS].sort(), [...Object.keys(PLUGIN_READ_POLICIES), ...HEALTH_PROVIDERS].sort());
});

for (const id of LOOKUP_DISCLOSURE_PLUGINS) {
  const scopes = id === "garmin" || id === "oura" ? ["readPolicy"] as const : PLUGIN_READ_POLICIES[id];
  for (const scope of scopes) {
    test(id + "." + scope + " keeps destination trust available after read permission", async () => {
      resetUser(uid);
      await exercise(pluginLookup(id, scope));
    });
  }
}

for (const app of APP_IDS) {
  test(app + " keeps destination trust available after read permission", async () => {
    resetUser(uid);
    await exercise(connectorLookup(app));
  });
}


test("a replacement account or collection cannot inherit or resurrect a previous lookup grant", () => {
  for (const id of LOOKUP_DISCLOSURE_PLUGINS) {
    const state = resetUser(uid);
    state.enabledExtensions[id] = true;
    const key = id === "garmin" || id === "oura" ? "consentGeneration" : id === "telegram" ? "readSince" : "enrollment";
    const first = key === "readSince" ? 21 : "fixture-first";
    const next = key === "readSince" ? 22 : "fixture-next";
    commitPluginSettings(uid, id, { [key]: first });
    setLookupDisclosure(uid, id, "fixture-target");
    assert.ok(lookupDisclosureGranted(state, id, "fixture-target"), id);
    commitPluginSettings(uid, id, { [key]: next });
    assert.equal(state.pluginSettings[id]?.disclosurePolicy, undefined, id);
    commitPluginSettings(uid, id, { [key]: first });
    assert.equal(lookupDisclosureGranted(state, id, "fixture-target"), false, id);
  }
});

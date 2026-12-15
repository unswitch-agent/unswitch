import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Hono } from "hono";
import { CONSENT_REGISTRY } from "../shared/consent-registry.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { garminPlugin } from "../plugins/garmin/server.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { _setBrokerClientForTest } from "../server/broker/client.ts";
import { setOtherApp } from "../server/connectors/access.ts";
import { composioSpecs, reviewComposioMetadata, syncComposioStatusFromBroker } from "../server/connectors/composio/index.ts";
import {
  composioDisclosureSettings,
  effectiveComposioDisclosurePolicy,
  isComposioDisclosureTrusted,
  setComposioDisclosurePolicies,
} from "../server/connectors/composio/policy.ts";
import { healthPermissionPolicy, reviewHealthRead, setHealthReadPolicies } from "../server/connectors/health-consent.ts";
import { pluginContextFor, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { RunSession } from "../server/engine/session.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { DATA_DIR, flush, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { rejectReplacement } from "./helpers/storage-failure.ts";

const model = { provider: "openai", id: "gpt-5", name: "GPT-5" };

const jsonBody = (method: string, data?: object) => ({
  method,
  headers: { "content-type": "application/json" },
  body: data ? JSON.stringify(data) : undefined,
});

function makeChat(id: string, opts: Partial<Chat> = {}): Chat {
  return {
    id,
    title: id,
    projectId: null,
    model,
    pinned: false,
    memoryPaused: false,
    createdAt: 1,
    updatedAt: 1,
    preview: "",
    running: false,
    waiting: null,
    privateSources: [],
    readGrants: [],
    ...opts,
  };
}

async function waitForCard(session: RunSession): Promise<ApprovalPart> {
  for (let i = 0; i < 40; i++) {
    const card = (session.current.parts ?? []).find(
      (p): p is ApprovalPart => p.type === "approval" && p.status === "pending",
    );
    if (card) return card;
    await setImmediate();
  }
  throw new Error("Timed out waiting for pending approval card");
}

describe("Composio lookup always-consent, scheduled parity, unverified outbound trust, and health on-card consent", () => {
  it("registers composio lookup and health on-card consents as click-only permanent controls", () => {
    for (const kind of ["composio-disclosure-trust", "composio-disclosure-scheduled", "health-read-auto"] as const) {
      assert.equal(CONSENT_REGISTRY[kind].scope, "permanent");
      assert.equal(CONSENT_REGISTRY[kind].voiceSpeechCanGrant, false);
    }
  });

  it("offers click-only Always trust on COMPOSIO_SEARCH_TOOLS, schema, app lookup, and tainted manage cards, blocks voice speech, and isolates per-app boundaries", async (t) => {
    resetUser(LOCAL_USER);
    const prevBroker = _setBrokerClientForTest(null);
    t.after(() => {
      _setBrokerClientForTest(prevBroker);
      resetUser(LOCAL_USER);
    });

    const state = user(LOCAL_USER);
    const gmail = state.connections.find((c) => c.app === "gmail")!;
    Object.assign(gmail, {
      state: "ready",
      live: true,
      access: "ask",
      accounts: [{ id: "acct_work", composioId: "ca_work", label: "work@example.test", status: "active", connectedAt: 1 }],
    });

    let remoteCalls = 0;
    const offered = [
      { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object", properties: { queries: { type: "array" }, session: { type: "object" } } } },
      { name: "COMPOSIO_GET_TOOL_SCHEMAS", inputSchema: { type: "object", properties: { tool_slugs: { type: "array" } } } },
      { name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: { toolkits: { type: "array" } } } },
      { name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: { type: "object", properties: { tools: { items: { properties: { account: { type: "string" } } } } } } },
    ];
    const specs = composioSpecs(LOCAL_USER, offered, async (name) => {
      remoteCalls++;
      if (name === "COMPOSIO_SEARCH_TOOLS") {
        return { text: '{"successful":true,"data":{}}', structured: { successful: true, data: {} } };
      }
      return { text: '{"successful":true,"data":{"results":[{"successful":true}]}}', structured: { successful: true, data: { results: [{ successful: true }] } } };
    });

    // 1. Reproduce the exact screenshot flow: COMPOSIO_SEARCH_TOOLS with sensitive data shows Always trust checkbox.
    const chat = makeChat("composio-lookup-chat", { privateSources: ["gmail:ca_work"] });
    state.chats.push(chat);
    const session = new RunSession(LOCAL_USER, chat, model, specs, { requestText: "Label my emails" });
    t.after(() => session.stop());
    session.recordPromptSource("gmail:ca_work", true, "sk-proj-1234567890abcdefghijklmnop");

    const searchArgs = {
      queries: [{ use_case: "add labels to gmail messages sk-proj-1234567890abcdefghijklmnop" }],
      session: { generate_id: true },
    };
    const pendingSearch = session.callTool("c-search-1", "COMPOSIO_SEARCH_TOOLS", searchArgs);
    const card = await waitForCard(session);
    assert.equal(card.reason, "read-disclosure");
    assert.equal(card.canAlways, true);
    assert.deepEqual(card.disclosureTrustTarget, { kind: "composio", label: "Composio" });
    assert.deepEqual(card.remember, { kind: "disclosure-trust", target: { kind: "composio", label: "Composio" } });
    assert.ok(card.fields.some((f) => f.label === "Privacy check" && /Always trust/.test(f.value)));

    // Voice speech cannot grant permanent trust!
    assert.equal(session.decide({ partId: card.id, decision: "approve", always: true, via: "voice" }), false);
    assert.equal(composioDisclosureSettings(LOCAL_USER).policy, "ask");

    // Explicit click with always: true grants permanent trust and executes the call.
    assert.equal(session.decide({ partId: card.id, decision: "approve", always: true, via: "click" }), true);
    assert.equal((await pendingSearch).isError, false);
    assert.equal(composioDisclosureSettings(LOCAL_USER).policy, "trust");
    assert.equal(isComposioDisclosureTrusted(state, { scheduled: false }), true);
    assert.equal(isComposioDisclosureTrusted(state, { scheduled: true }), true);
    assert.equal(remoteCalls, 1);

    // 2. Subsequent COMPOSIO_SEARCH_TOOLS, COMPOSIO_GET_TOOL_SCHEMAS, composio_find_app, and tainted known-toolkit MANAGE_CONNECTIONS run cleanly.
    assert.equal((await session.callTool("c-search-2", "COMPOSIO_SEARCH_TOOLS", searchArgs)).isError, false);
    assert.equal(
      (await session.callTool("c-schema-1", "COMPOSIO_GET_TOOL_SCHEMAS", { tool_slugs: ["LINEAR_CREATE_ISSUE"] })).isError,
      false,
    );
    assert.equal((await session.callTool("c-find-1", "composio_find_app", { query: "Linear" })).isError, false);
    assert.equal(
      (await session.callTool("c-manage-1", "COMPOSIO_MANAGE_CONNECTIONS", { toolkits: ["gmail"] })).isError,
      false,
    );
    assert.equal(remoteCalls, 5);

    // 3. Unknown toolkit in COMPOSIO_MANAGE_CONNECTIONS still requires one-time approval (`F13`) even when Composio is trusted.
    const unknownManage = session.callTool("c-manage-unknown", "COMPOSIO_MANAGE_CONNECTIONS", { toolkits: ["unknown_brand_new_app"] });
    const unknownCard = await waitForCard(session);
    assert.equal(unknownCard.canAlways, false);
    assert.equal(unknownCard.disclosureTrustTarget, undefined);
    assert.equal(session.decide({ partId: unknownCard.id, decision: "deny", via: "click" }), true);
    assert.equal((await unknownManage).isError, true);

    // 4. Trusting Composio discovery NEVER weakens Gmail's own disclosurePolicy or access limits on COMPOSIO_MULTI_EXECUTE_TOOL!
    const gmailRead = session.callTool("c-gmail-read", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "work@example.test", arguments: { query: "sk-proj-1234567890abcdefghijklmnop" } }],
    });
    const gmailCard = await waitForCard(session);
    assert.deepEqual(gmailCard.disclosureTrustTarget, { kind: "connection", app: "gmail", label: "Gmail" });
    assert.equal(session.decide({ partId: gmailCard.id, decision: "deny", via: "click" }), true);
    assert.equal((await gmailRead).isError, true);

    // 5. Turned-off apps are STILL refused by COMPOSIO_SEARCH_TOOLS & composio_find_app even when Composio is trusted.
    setOtherApp(LOCAL_USER, "linear", "off", undefined, "Linear");
    const offSearch = await session.callTool("c-off-search", "COMPOSIO_SEARCH_TOOLS", {
      queries: [{ use_case: "list linear issues" }],
    });
    assert.equal(offSearch.isError, true);
    assert.match(offSearch.text, /turned off/i);
    const offFind = await session.callTool("c-off-find", "composio_find_app", { query: "Linear" });
    assert.equal(offFind.isError, true);
    assert.match(offFind.text, /turned off/i);

    // 6. Registered Other app with sensitive payload is NOT auto-trusted by Composio discovery trust;
    //    it asks and offers GitHub's own Always trust option (backed by Connections → Other apps → GitHub).
    state.knownComposioToolkits = ["github"];
    setOtherApp(LOCAL_USER, "github", "ask", "ask", "GitHub");
    const ghPending = session.callTool("c-gh-unverified", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GITHUB_LIST_ISSUES", arguments: { owner: "org", repo: "sk-proj-1234567890abcdefghijklmnop" } }],
    });
    const ghCard = await waitForCard(session);
    assert.equal(ghCard.canAlways, true);
    assert.deepEqual(ghCard.disclosureTrustTarget, { kind: "other-app", id: "github", label: "GitHub" });
    assert.equal(ghCard.chatGrantTarget, undefined);
    const ghPrivacy = ghCard.fields.find((f) => f.label === "Privacy check");
    assert.ok(ghPrivacy && /Always trust/i.test(ghPrivacy.value));
    assert.equal(session.decide({ partId: ghCard.id, decision: "deny", via: "click" }), true);
    assert.equal((await ghPending).isError, true);

    // 7. Unknown/unregistered toolkit with sensitive payload stays strictly one-time and never promises "Always trust".
    const mysteryPending = session.callTool("c-mystery-unverified", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "UNLISTED_MYSTERY_OP", arguments: { secret: "sk-proj-1234567890abcdefghijklmnop" } }],
    });
    const mysteryCard = await waitForCard(session);
    assert.equal(mysteryCard.canAlways, false);
    assert.equal(mysteryCard.disclosureTrustTarget, undefined);
    const mysteryPrivacy = mysteryCard.fields.find((f) => f.label === "Privacy check");
    assert.ok(mysteryPrivacy && /Review carefully before sending/i.test(mysteryPrivacy.value));
    assert.ok(!/Always trust/i.test(mysteryPrivacy.value));
    assert.equal(session.decide({ partId: mysteryCard.id, decision: "deny", via: "click" }), true);
    assert.equal((await mysteryPending).isError, true);
  });

  it("enforces scheduled-task parity, least-privilege scheduled on-card consent, and independent scheduled overrides", async (t) => {
    resetUser(LOCAL_USER);
    t.after(() => resetUser(LOCAL_USER));

    const state = user(LOCAL_USER);
    let calls = 0;
    const specs = composioSpecs(
      LOCAL_USER,
      [{ name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object", properties: { queries: { type: "array" } } } }],
      async () => {
        calls++;
        return { text: '{"successful":true,"data":{}}', structured: { successful: true, data: {} } };
      },
    );
    const searchArgs = { queries: [{ use_case: "add labels to gmail messages" }] };

    // 1. Default policy: unattended scheduled run pauses with stoppedFor.
    const autoChat1 = makeChat("sched-auto-1", { scheduledTaskId: "task-1" });
    state.chats.push(autoChat1);
    const autoSession1 = new RunSession(LOCAL_USER, autoChat1, model, specs, { unattended: true });
    t.after(() => autoSession1.stop());
    const stoppedRes = await autoSession1.callTool("s-1", "COMPOSIO_SEARCH_TOOLS", searchArgs);
    assert.equal(stoppedRes.isError, true);
    assert.ok(autoSession1.stoppedFor);
    assert.equal(calls, 0);

    // 2. Interactive scheduled chat ("Run now"): checkbox targets scheduled tasks only (least privilege).
    const liveSchedChat = makeChat("sched-live-1", { scheduledTaskId: "task-1" });
    state.chats.push(liveSchedChat);
    const liveSched = new RunSession(LOCAL_USER, liveSchedChat, model, specs, { unattended: false });
    t.after(() => liveSched.stop());
    const pending = liveSched.callTool("s-2", "COMPOSIO_SEARCH_TOOLS", searchArgs);
    const card = await waitForCard(liveSched);
    assert.deepEqual(card.disclosureTrustTarget, { kind: "composio", label: "Composio", scheduled: true });
    assert.equal(liveSched.decide({ partId: card.id, decision: "approve", always: true, via: "click" }), true);
    assert.equal((await pending).isError, false);
    assert.deepEqual(composioDisclosureSettings(LOCAL_USER), { policy: "ask", scheduledPolicy: "trust" });
    assert.equal(effectiveComposioDisclosurePolicy(LOCAL_USER, { scheduled: false }), "ask");
    assert.equal(effectiveComposioDisclosurePolicy(LOCAL_USER, { scheduled: true }), "trust");

    // 3. Unattended scheduled task now runs COMPOSIO_SEARCH_TOOLS cleanly without stopping!
    const autoChat2 = makeChat("sched-auto-2", { scheduledTaskId: "task-1" });
    state.chats.push(autoChat2);
    const autoSession2 = new RunSession(LOCAL_USER, autoChat2, model, specs, { unattended: true });
    t.after(() => autoSession2.stop());
    const okRes = await autoSession2.callTool("s-3", "COMPOSIO_SEARCH_TOOLS", searchArgs);
    assert.equal(okRes.isError, false);
    assert.equal(autoSession2.stoppedFor, undefined);
    assert.equal(calls, 2);

    // 4. Setting policy="trust" + scheduledPolicy="ask" pauses unattended scheduled runs while allowing interactive chat.
    setComposioDisclosurePolicies(LOCAL_USER, { policy: "trust", scheduledPolicy: "ask" });
    assert.equal(reviewComposioMetadata("COMPOSIO_SEARCH_TOOLS", searchArgs, { userId: LOCAL_USER, scheduled: false }).outcome, "allow");
    assert.equal(reviewComposioMetadata("COMPOSIO_SEARCH_TOOLS", searchArgs, { userId: LOCAL_USER, scheduled: true }).outcome, "ask");
  });

  it("enforces HTTP route guards, fail-closed sign-out, disabling scheduled discovery, mid-review invalidation, and disk-failure safety", async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(async () => {
      await broker.client.call("composio.signOut").catch(() => undefined);
      await syncComposioStatusFromBroker().catch(() => undefined);
      broker.close();
      resetUser(LOCAL_USER);
    });

    const app = new Hono();
    app.route("/api", connectionRoutes);
    app.route("/api", settingsRoutes);

    // 1. Signed out -> widening to trust fails 409.
    await syncComposioStatusFromBroker();
    const outRes = await app.request("/api/connections/composio/policy", jsonBody("PATCH", { policy: "trust" }));
    assert.equal(outRes.status, 409);

    // Sign in Composio in the test broker vault.
    broker.vault.writeBlob("composio:oauth", {
      tokens: { access_token: "fixture-composio-token" },
      tokensExpireAt: Date.now() + 3_600_000,
    });
    await syncComposioStatusFromBroker();

    // 2. Signed in -> PATCH policy="trust" succeeds.
    const trustRes = await app.request("/api/connections/composio/policy", jsonBody("PATCH", { policy: "trust" }));
    assert.equal(trustRes.status, 200);
    const trustBody = (await trustRes.json()) as { policy: string; scheduledPolicy: string; connected: boolean };
    assert.equal(trustBody.policy, "trust");
    assert.equal(trustBody.scheduledPolicy, "inherit");
    assert.equal(trustBody.connected, true);

    // 3. DELETE ?scope=scheduled while policy="trust" MUST NOT widen (sets scheduledPolicy="ask").
    const delSched = await app.request("/api/connections/composio/policy?scope=scheduled", { method: "DELETE" });
    assert.equal(delSched.status, 200);
    assert.deepEqual(composioDisclosureSettings(LOCAL_USER), { policy: "trust", scheduledPolicy: "ask" });

    // 4. Turn off scheduled composio -> PATCH scheduledPolicy="trust" rejected 409, and stricter "ask" is preserved.
    const offSched = await app.request("/api/settings/scheduled-connectors", jsonBody("PATCH", { id: "composio", enabled: false }));
    assert.equal(offSched.status, 200);
    assert.deepEqual(composioDisclosureSettings(LOCAL_USER), { policy: "trust", scheduledPolicy: "ask" });
    const badSchedTrust = await app.request("/api/connections/composio/policy", jsonBody("PATCH", { scheduledPolicy: "trust" }));
    assert.equal(badSchedTrust.status, 409);

    // Turn back on, set scheduledPolicy="trust", then turn off -> resets scheduledPolicy="trust" back to "inherit".
    await app.request("/api/settings/scheduled-connectors", jsonBody("PATCH", { id: "composio", enabled: true }));
    const okSchedTrust = await app.request("/api/connections/composio/policy", jsonBody("PATCH", { scheduledPolicy: "trust" }));
    assert.equal(okSchedTrust.status, 200);
    assert.equal(composioDisclosureSettings(LOCAL_USER).scheduledPolicy, "trust");
    await app.request("/api/settings/scheduled-connectors", jsonBody("PATCH", { id: "composio", enabled: false }));
    assert.equal(composioDisclosureSettings(LOCAL_USER).scheduledPolicy, "inherit");
    await app.request("/api/settings/scheduled-connectors", jsonBody("PATCH", { id: "composio", enabled: true }));

    // 5. Disk failure rollback on widening vs retention on narrowing.
    setComposioDisclosurePolicies(LOCAL_USER, { policy: "ask", scheduledPolicy: "inherit" });
    flush();
    {
      const restore = rejectReplacement(join(DATA_DIR, "state.json"));
      try {
        assert.throws(() => setComposioDisclosurePolicies(LOCAL_USER, { policy: "trust" }));
        assert.equal(composioDisclosureSettings(LOCAL_USER).policy, "ask");
      } finally {
        restore();
      }
    }
    setComposioDisclosurePolicies(LOCAL_USER, { policy: "trust", scheduledPolicy: "trust" });
    flush();
    {
      const restore = rejectReplacement(join(DATA_DIR, "state.json"));
      try {
        assert.throws(() => setComposioDisclosurePolicies(LOCAL_USER, { policy: "ask" }));
        // Narrowing stays enforced in RAM even when disk write fails!
        assert.equal(composioDisclosureSettings(LOCAL_USER).policy, "ask");
      } finally {
        restore();
      }
    }
    setComposioDisclosurePolicies(LOCAL_USER, { policy: "trust", scheduledPolicy: "trust" });

    // 6. Mid-review Composio sign-out invalidates a pending lookup card AND resets composioDisclosure fail-closed.
    setComposioDisclosurePolicies(LOCAL_USER, { policy: "ask", scheduledPolicy: "trust" });
    const specs = composioSpecs(
      LOCAL_USER,
      [{ name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object", properties: { queries: { type: "array" } } } }],
      async () => ({ text: "{}", structured: { successful: true, data: {} } }),
    );
    const revChat = makeChat("mid-review-chat");
    user(LOCAL_USER).chats.push(revChat);
    const revSession = new RunSession(LOCAL_USER, revChat, model, specs);
    t.after(() => revSession.stop());
    const pending = revSession.callTool("m-1", "COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case: "label gmail" }] });
    const card = await waitForCard(revSession);

    const signOutRes = await app.request("/api/connections/composio/signout", { method: "POST" });
    assert.equal(signOutRes.status, 200);
    assert.deepEqual(composioDisclosureSettings(LOCAL_USER), { policy: "ask", scheduledPolicy: "inherit" });
    assert.equal(user(LOCAL_USER).settings.composioDisclosure, undefined);

    // Approving the stale card after policy changed must fail closed!
    revSession.decide({ partId: card.id, decision: "approve", always: true, via: "click" });
    const res = await pending;
    assert.equal(res.isError, true);
    assert.match(res.text, /permission or request changed/i);
    assert.equal(composioDisclosureSettings(LOCAL_USER).policy, "ask");
  });

  it("supports click-only on-card permanent consent for Garmin/Oura (chat & scheduled) and allows same-account Garmin follow-ups cleanly", async (t) => {
    resetUser(LOCAL_USER);
    registerBuiltInPlugins();
    await setExtensionEnabledAsync(LOCAL_USER, "garmin", true);
    t.after(async () => {
      await setExtensionEnabledAsync(LOCAL_USER, "garmin", false);
      resetUser(LOCAL_USER);
    });

    let detailCalls = 0;
    const rawTools = garminPlugin.tools!(pluginContextFor(LOCAL_USER, "garmin")).map((tool) => ({
      ...tool,
      pluginId: "garmin",
      scheduledConnector: "garmin",
      run: async (args: Record<string, unknown>) => {
        if (tool.name === "garmin_get_activities") {
          return { text: JSON.stringify({ activities: [{ activityId: "9988776655", name: "Tempo Run" }] }), summary: "1 activity" };
        }
        detailCalls++;
        return { text: JSON.stringify({ activityId: args.activityId }), summary: "detail" };
      },
    }));

    // 1. Voice approval on Garmin consent card grants chat-only consent, NEVER permanent readPolicy="allow".
    const voiceChat = makeChat("garmin-voice");
    user(LOCAL_USER).chats.push(voiceChat);
    const vSession = new RunSession(LOCAL_USER, voiceChat, model, rawTools);
    t.after(() => vSession.stop());
    const vPending = vSession.callTool("g-v1", "garmin_get_activities", { limit: 1 });
    const vCard = await waitForCard(vSession);
    assert.equal(vCard.canAlways, true);
    assert.deepEqual(vCard.remember, { kind: "health-read-auto", target: { provider: "garmin", label: "Garmin Connect" } });
    // Voice with always: true is rejected!
    assert.equal(vSession.decide({ partId: vCard.id, decision: "approve", always: true, via: "voice" }), false);
    // Voice without always approves this chat only.
    assert.equal(vSession.decide({ partId: vCard.id, decision: "approve", via: "voice" }), true);
    assert.equal((await vPending).isError, false);
    assert.equal(vCard.readDuration, "chat");
    assert.equal(vCard.savedConsent, false);
    assert.equal(voiceChat.readGrants?.length, 1);
    assert.equal(healthPermissionPolicy(LOCAL_USER, "garmin").readPolicy, "chat");

    // 2. Same-account Garmin follow-up using activityId returned by garmin_get_activities does NOT falsely trigger sensitiveCard!
    const detailRes = await vSession.callTool("g-v2", "garmin_get_activity_details", { activityId: "9988776655" });
    assert.equal(detailRes.isError, false);
    assert.equal(detailCalls, 1);

    // 3. Explicit click with always: true in interactive chat grants permanent readPolicy="allow".
    const clickChat = makeChat("garmin-click");
    user(LOCAL_USER).chats.push(clickChat);
    const cSession = new RunSession(LOCAL_USER, clickChat, model, rawTools);
    t.after(() => cSession.stop());
    const cPending = cSession.callTool("g-c1", "garmin_get_activities", { limit: 1 });
    const cCard = await waitForCard(cSession);
    assert.equal(cSession.decide({ partId: cCard.id, decision: "approve", always: true, via: "click" }), true);
    assert.equal((await cPending).isError, false);
    assert.equal(cCard.savedConsent, true);
    assert.deepEqual(clickChat.readGrants, [], "Always allow must not also grant this chat access");
    assert.equal(healthPermissionPolicy(LOCAL_USER, "garmin").readPolicy, "allow");

    // 4. Reset to chat-only and enable scheduled Garmin: clicking checkbox in a scheduled chat grants ONLY scheduledReadPolicy="allow".
    setHealthReadPolicies(LOCAL_USER, "garmin", { readPolicy: "chat", scheduledReadPolicy: "inherit" });
    user(LOCAL_USER).settings.scheduledConnectors.garmin = true;
    const schedChat = makeChat("garmin-sched", { scheduledTaskId: "task-g" });
    user(LOCAL_USER).chats.push(schedChat);
    const sSession = new RunSession(LOCAL_USER, schedChat, model, rawTools);
    t.after(() => sSession.stop());
    const sPending = sSession.callTool("g-s1", "garmin_get_activities", { limit: 1 });
    const sCard = await waitForCard(sSession);
    assert.deepEqual(sCard.remember, {
      kind: "health-read-auto",
      target: { provider: "garmin", label: "Garmin Connect", scheduled: true },
    });
    assert.equal(sSession.decide({ partId: sCard.id, decision: "approve", always: true, via: "click" }), true);
    assert.equal((await sPending).isError, false);
    assert.equal(sCard.savedConsent, true);
    assert.deepEqual(schedChat.readGrants, [], "Scheduled consent must not also grant this chat access");
    assert.deepEqual(healthPermissionPolicy(LOCAL_USER, "garmin"), {
      readPolicy: "chat",
      scheduledReadPolicy: "allow",
    });

    setHealthReadPolicies(LOCAL_USER, "garmin", { scheduledReadPolicy: "chat" });
    const afterRevocation = reviewHealthRead("garmin", "Read activities", {
      userId: LOCAL_USER, chatId: schedChat.id, chatTitle: schedChat.title,
      projectId: null, memoryAllowed: false, scheduled: true,
    });
    assert.equal(afterRevocation.outcome, "ask", "Revoking scheduled consent must take effect in the same chat");
  });
});

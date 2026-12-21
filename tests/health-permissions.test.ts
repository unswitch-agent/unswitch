import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { Hono } from "hono";
import type { Chat, HealthProvider } from "../shared/types.ts";
import { garminPlugin } from "../plugins/garmin/server.ts";
import { clearGarminStatus } from "../plugins/garmin/settings.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { ouraPlugin } from "../plugins/oura/server.ts";
import { clearOuraVault } from "../plugins/oura/settings.ts";
import { _setBrokerClientForTest } from "../server/broker/client.ts";
import {
  effectiveHealthReadPolicy,
  healthPermissionPolicy,
  healthScope,
  reviewHealthRead,
  setHealthReadPolicies,
} from "../server/connectors/health-consent.ts";
import { pluginContextFor, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { registerModelProvider, type ModelProviderAdapter } from "../server/core/providers.ts";
import { onRunCompleted } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { runScheduledTaskNow } from "../server/schedules/runner.ts";
import { createSchedule } from "../server/schedules/store.ts";
import { DATA_DIR, flush, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { toolsFor } from "../server/tools/resolve.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { rejectReplacement } from "./helpers/storage-failure.ts";

const jsonBody = (method: string, data?: object) => ({
  method,
  headers: { "content-type": "application/json" },
  body: data ? JSON.stringify(data) : undefined,
});

const model = { provider: "health-perm-local", id: "test", name: "Local Health Test" };

function registerFakeModel(runTurn: ModelProviderAdapter["runTurn"]) {
  registerModelProvider({
    id: model.provider,
    displayName: model.name,
    order: -98,
    runTurn,
    allModels: () => [model],
    modelInfo: () => model,
    completeOnce: async () => "",
    removeKey: async () => {},
    verify: async () => ({ ok: true }),
    listInfo: async () => ({
      id: model.provider,
      name: model.name,
      product: "",
      tagline: "",
      routes: [],
      status: "ready",
      models: [model],
    }),
  });
}

function nextCompletion() {
  return new Promise<void>((resolve) => {
    const off = onRunCompleted(() => {
      off();
      resolve();
    });
  });
}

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

function reviewOutcome(provider: HealthProvider, chatId: string, scheduled = false) {
  return reviewHealthRead(provider, "Read summary", {
    userId: LOCAL_USER,
    chatId,
    chatTitle: chatId,
    projectId: null,
    memoryAllowed: false,
    scheduled,
  }).outcome;
}

describe("Garmin and Oura read-consent and scheduled read permissions", () => {
  beforeEach(() => {
    resetUser(LOCAL_USER);
    clearGarminStatus();
  });

  it("enforces fail-closed defaults, per-provider isolation, widening guards, reconnect/disconnect resets, and disabled revocation", async (t) => {
    registerBuiltInPlugins();
    const broker = startTestBroker({
      providerFetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.hostname.includes("garmin")) {
          if (url.pathname.includes("token")) {
            return new Response(JSON.stringify({ access_token: "garmin-jwt-1", expires_in: 3600 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify([{ calendarDate: "2026-12-07", totalSteps: 9100 }]), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ email: "athlete@example.test", data: [{ day: "2026-12-07", score: 88 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const prevBroker = _setBrokerClientForTest(broker.client);
    t.after(async () => {
      await clearOuraVault();
      clearGarminStatus();
      _setBrokerClientForTest(prevBroker);
      broker.close();
      resetUser(LOCAL_USER);
    });

    const app = new Hono();
    app.route("/api", connectionRoutes);
    app.route("/api", settingsRoutes);
    const runtimeFor = (id: string) =>
      ({ contextFor: () => pluginContextFor(LOCAL_USER, id) }) as Parameters<NonNullable<typeof garminPlugin.routes>>[0];
    app.route("/api/plugins/garmin", garminPlugin.routes!(runtimeFor("garmin")));
    app.route("/api/plugins/oura", ouraPlugin.routes!(runtimeFor("oura")));

    // 1. Defaults are fail-closed: ask once per chat, inherit for scheduled, scheduled access off.
    assert.deepEqual(healthPermissionPolicy(LOCAL_USER, "garmin"), { readPolicy: "chat", scheduledReadPolicy: "inherit" });
    assert.deepEqual(healthPermissionPolicy(LOCAL_USER, "oura"), { readPolicy: "chat", scheduledReadPolicy: "inherit" });
    assert.equal(reviewOutcome("garmin", "chat_1", false), "ask");
    assert.equal(reviewOutcome("oura", "chat_1", false), "ask");
    assert.equal(reviewOutcome("garmin", "chat_1", true), "ask");
    assert.equal(reviewOutcome("oura", "chat_1", true), "ask");

    // 2. Widening while plugin is disabled returns 403.
    const disabledWiden = await app.request("/api/connections/health/garmin/policy", jsonBody("PATCH", { readPolicy: "allow" }));
    assert.equal(disabledWiden.status, 403);

    // 3. Enable plugins, but while disconnected widening returns 409.
    await setExtensionEnabledAsync(LOCAL_USER, "garmin", true);
    await setExtensionEnabledAsync(LOCAL_USER, "oura", true);
    const disconnectedWiden = await app.request("/api/connections/health/garmin/policy", jsonBody("PATCH", { readPolicy: "allow" }));
    assert.equal(disconnectedWiden.status, 409);
    const disconnectedOura = await app.request("/api/connections/health/oura/policy", jsonBody("PATCH", { readPolicy: "allow" }));
    assert.equal(disconnectedOura.status, 409);

    // 4. Connect Garmin & Oura via their real routes.
    const gConnect = await app.request(
      "/api/plugins/garmin/config",
      jsonBody("POST", { region: "global", key: "garmin-personal-key-0001" }),
    );
    assert.equal(gConnect.status, 200);
    const gStatus = (await gConnect.json()) as { connected: boolean; readPolicy: string; scheduledReadPolicy: string };
    assert.equal(gStatus.connected, true);
    assert.equal(gStatus.readPolicy, "chat");
    assert.equal(gStatus.scheduledReadPolicy, "inherit");

    const oConnect = await app.request(
      "/api/plugins/oura/token",
      jsonBody("POST", { token: "oura-access-token-00000001" }),
    );
    assert.equal(oConnect.status, 200);
    const oStatus = (await oConnect.json()) as { connected: boolean; readPolicy: string; scheduledReadPolicy: string };
    assert.equal(oStatus.connected, true);
    assert.equal(oStatus.readPolicy, "chat");
    assert.equal(oStatus.scheduledReadPolicy, "inherit");

    // 5. Auto-granting Garmin does not affect Oura (independent per provider).
    const gAllow = await app.request("/api/connections/health/garmin/policy", jsonBody("PATCH", { readPolicy: "allow" }));
    assert.equal(gAllow.status, 200);
    assert.equal(reviewOutcome("garmin", "fresh_chat_1", false), "allow");
    assert.equal(reviewOutcome("oura", "fresh_chat_1", false), "ask");

    // 6. Setting scheduledReadPolicy="allow" while scheduled access is OFF is rejected (409).
    const schedOff = await app.request(
      "/api/connections/health/oura/policy",
      jsonBody("PATCH", { scheduledReadPolicy: "allow" }),
    );
    assert.equal(schedOff.status, 409);

    // 7. Turn Oura scheduled access ON, set scheduledReadPolicy="allow" while keeping chat="chat".
    assert.equal(
      (await app.request("/api/settings/scheduled-connectors", jsonBody("PATCH", { id: "oura", enabled: true }))).status,
      200,
    );
    const oSchedAllow = await app.request(
      "/api/connections/health/oura/policy",
      jsonBody("PATCH", { scheduledReadPolicy: "allow" }),
    );
    assert.equal(oSchedAllow.status, 200);
    assert.equal(reviewOutcome("oura", "chat_interactive", false), "ask");
    assert.equal(reviewOutcome("oura", "chat_scheduled", true), "allow");

    // 8. Turning Oura scheduled access OFF clears scheduledReadPolicy="allow" back to "inherit" (fail-closed).
    assert.equal(
      (await app.request("/api/settings/scheduled-connectors", jsonBody("PATCH", { id: "oura", enabled: false }))).status,
      200,
    );
    assert.equal(healthPermissionPolicy(LOCAL_USER, "oura").scheduledReadPolicy, "inherit");

    // 9. Turning Garmin scheduled access OFF preserves an explicit stricter "chat" override when readPolicy="allow".
    assert.equal(
      (await app.request("/api/settings/scheduled-connectors", jsonBody("PATCH", { id: "garmin", enabled: true }))).status,
      200,
    );
    assert.equal(
      (await app.request("/api/connections/health/garmin/policy", jsonBody("PATCH", { scheduledReadPolicy: "chat" }))).status,
      200,
    );
    assert.equal(effectiveHealthReadPolicy(LOCAL_USER, "garmin", { scheduled: false }), "allow");
    assert.equal(effectiveHealthReadPolicy(LOCAL_USER, "garmin", { scheduled: true }), "chat");
    assert.equal(
      (await app.request("/api/settings/scheduled-connectors", jsonBody("PATCH", { id: "garmin", enabled: false }))).status,
      200,
    );
    assert.equal(healthPermissionPolicy(LOCAL_USER, "garmin").scheduledReadPolicy, "chat");

    // 10. DELETE ?scope=scheduled while readPolicy="allow" never widens scheduled access.
    assert.equal(
      (await app.request("/api/connections/health/garmin/policy?scope=scheduled", { method: "DELETE" })).status,
      200,
    );
    assert.equal(effectiveHealthReadPolicy(LOCAL_USER, "garmin", { scheduled: true }), "chat");

    // 11. Disabling plugin revokes chat grants, forbids widening (403), but allows DELETE revocation.
    const state = user(LOCAL_USER);
    const grantChat = makeChat("chat_grant_1", { readGrants: [healthScope(LOCAL_USER, "oura")] });
    state.chats.push(grantChat);
    assert.equal(
      (await app.request("/api/connections/health/oura/policy", jsonBody("PATCH", { readPolicy: "allow" }))).status,
      200,
    );
    await setExtensionEnabledAsync(LOCAL_USER, "oura", false);
    assert.deepEqual(grantChat.readGrants, []);
    assert.equal(
      (await app.request("/api/connections/health/oura/policy", jsonBody("PATCH", { scheduledReadPolicy: "allow" }))).status,
      403,
    );
    const delOura = await app.request("/api/connections/health/oura/policy", { method: "DELETE" });
    assert.equal(delOura.status, 200);
    assert.deepEqual(healthPermissionPolicy(LOCAL_USER, "oura"), { readPolicy: "chat", scheduledReadPolicy: "inherit" });

    // 12. Reconnecting Garmin or Oura resets both readPolicy and scheduledReadPolicy to defaults.
    await setExtensionEnabledAsync(LOCAL_USER, "oura", true);
    assert.equal(
      (await app.request("/api/settings/scheduled-connectors", jsonBody("PATCH", { id: "garmin", enabled: true }))).status,
      200,
    );
    assert.equal(
      (
        await app.request(
          "/api/connections/health/garmin/policy",
          jsonBody("PATCH", { readPolicy: "allow", scheduledReadPolicy: "allow" }),
        )
      ).status,
      200,
    );
    const gReconnect = await app.request(
      "/api/plugins/garmin/config",
      jsonBody("POST", { region: "global", key: "garmin-personal-key-0002" }),
    );
    assert.equal(gReconnect.status, 200);
    assert.deepEqual(healthPermissionPolicy(LOCAL_USER, "garmin"), { readPolicy: "chat", scheduledReadPolicy: "inherit" });

    assert.equal(
      (await app.request("/api/settings/scheduled-connectors", jsonBody("PATCH", { id: "oura", enabled: true }))).status,
      200,
    );
    assert.equal(
      (
        await app.request(
          "/api/connections/health/oura/policy",
          jsonBody("PATCH", { readPolicy: "allow", scheduledReadPolicy: "allow" }),
        )
      ).status,
      200,
    );
    const oDisconnect = await app.request("/api/plugins/oura/connection", { method: "DELETE" });
    assert.equal(oDisconnect.status, 200);
    assert.deepEqual(healthPermissionPolicy(LOCAL_USER, "oura"), { readPolicy: "chat", scheduledReadPolicy: "inherit" });

    // 13. Disk-failure rollback on widening vs fail-closed retention on tightening, plus restart persistence.
    const restoreWidenFail = rejectReplacement(join(DATA_DIR, "state.json"));
    try {
      assert.throws(() => setHealthReadPolicies(LOCAL_USER, "garmin", { readPolicy: "allow" }), /could not be saved/);
      assert.equal(healthPermissionPolicy(LOCAL_USER, "garmin").readPolicy, "chat", "failed widening must roll back");
    } finally {
      restoreWidenFail();
    }

    setHealthReadPolicies(LOCAL_USER, "garmin", { readPolicy: "allow", scheduledReadPolicy: "allow" });
    const restoreTightenFail = rejectReplacement(join(DATA_DIR, "state.json"));
    try {
      assert.throws(
        () => setHealthReadPolicies(LOCAL_USER, "garmin", { readPolicy: "chat", scheduledReadPolicy: "inherit" }),
        /could not be saved/,
      );
      assert.deepEqual(
        healthPermissionPolicy(LOCAL_USER, "garmin"),
        { readPolicy: "chat", scheduledReadPolicy: "inherit" },
        "failed tightening must retain stricter policy in memory",
      );
    } finally {
      restoreTightenFail();
    }

    setHealthReadPolicies(LOCAL_USER, "garmin", { readPolicy: "allow", scheduledReadPolicy: "allow" });
    flush();
    const persisted = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "-e",
          'import { healthPermissionPolicy } from "./server/connectors/health-consent.ts"; import { LOCAL_USER } from "./server/store/db.ts"; console.log(JSON.stringify(healthPermissionPolicy(LOCAL_USER, "garmin")))',
        ],
        { env: { ...process.env, UNSWITCH_DATA_DIR: DATA_DIR }, encoding: "utf8" },
      ),
    ) as { readPolicy: string; scheduledReadPolicy: string };
    assert.deepEqual(persisted, { readPolicy: "allow", scheduledReadPolicy: "allow" });
  });

  it("governs unattended scheduled runs and interactive RunSession dispatch for Garmin and Oura", { timeout: 10000 }, async (t) => {
    registerBuiltInPlugins();
    const broker = startTestBroker({
      providerFetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.hostname.includes("garmin")) {
          if (url.pathname.includes("token")) {
            return new Response(JSON.stringify({ access_token: "garmin-jwt-sched", expires_in: 3600 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ calendarDate: "2026-12-07", sleepTimeSeconds: 28800 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ email: "sched@example.test", data: [{ day: "2026-12-07", score: 91 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const prevBroker = _setBrokerClientForTest(broker.client);
    t.after(async () => {
      await clearOuraVault();
      clearGarminStatus();
      _setBrokerClientForTest(prevBroker);
      broker.close();
      resetUser(LOCAL_USER);
    });

    await setExtensionEnabledAsync(LOCAL_USER, "garmin", true);
    await setExtensionEnabledAsync(LOCAL_USER, "oura", true);
    const runtimeFor = (id: string) =>
      ({ contextFor: () => pluginContextFor(LOCAL_USER, id) }) as Parameters<NonNullable<typeof garminPlugin.routes>>[0];
    assert.equal(
      (
        await garminPlugin
          .routes!(runtimeFor("garmin"))
          .request("/config", jsonBody("POST", { region: "global", key: "garmin-sched-key-9999" }))
      ).status,
      200,
    );
    assert.equal(
      (await ouraPlugin.routes!(runtimeFor("oura")).request("/token", jsonBody("POST", { token: "oura-sched-token-999999" }))).status,
      200,
    );

    const state = user(LOCAL_USER);
    state.settings.defaultModel = model;

    // 1. While scheduled connectors are OFF (default), tools are excluded from scheduled discovery even if readPolicy="allow".
    setHealthReadPolicies(LOCAL_USER, "garmin", { readPolicy: "allow" });
    const schedChatOff = makeChat("sched_off_1", { scheduledTaskId: "task_1" });
    const toolsWhenOff = (await toolsFor(LOCAL_USER, schedChatOff)).map((spec) => spec.name);
    assert.equal(toolsWhenOff.includes("garmin_get_sleep"), false);
    assert.equal(toolsWhenOff.includes("oura_get_daily_summary"), false);

    // 2. Enable Oura in scheduled tasks while keeping chat="chat" and scheduledReadPolicy="inherit":
    //    automatic run MUST stop with needs-approval.
    assert.equal(
      (
        await settingsRoutes.request(
          "/settings/scheduled-connectors",
          jsonBody("PATCH", { id: "oura", enabled: true }),
        )
      ).status,
      200,
    );
    let lastToolError = false;
    registerFakeModel(async ({ session }) => {
      const res = await (session as RunSession).callTool("oura-call-1", "oura_get_daily_summary", { date: "2026-12-07" });
      lastToolError = res.isError;
      return { failure: null };
    });
    const task = createSchedule(LOCAL_USER, {
      name: "Morning Oura brief",
      prompt: "Check my Oura readiness",
      schedule: { kind: "daily", time: "07:00" },
      model,
    });
    const done1 = nextCompletion();
    runScheduledTaskNow(LOCAL_USER, task.id);
    await done1;
    assert.equal(task.lastRunStatus, "needs-approval");
    assert.equal(lastToolError, true);

    // 3. Grant Oura scheduledReadPolicy="allow" while keeping interactive readPolicy="chat":
    //    automatic scheduled run completes cleanly AND marks privateSources/untrustedContentRead,
    //    while interactive chat STILL asks for consent.
    setHealthReadPolicies(LOCAL_USER, "oura", { scheduledReadPolicy: "allow" });
    // Only a manual run can establish the task's independent broker permission.
    const manual = nextCompletion();
    runScheduledTaskNow(LOCAL_USER, task.id, { manual: true });
    await manual;
    assert.equal(lastToolError, false);
    const done2 = nextCompletion();
    const autoRun = runScheduledTaskNow(LOCAL_USER, task.id);
    await done2;
    assert.equal(task.lastRunStatus, "ok");
    assert.equal(lastToolError, false);
    assert.ok(autoRun.chat.privateSources?.includes("oura"));
    assert.equal(autoRun.chat.untrustedContentRead, true);
    assert.equal(reviewOutcome("oura", "interactive_chat_still_asks", false), "ask");

    // 4. Interactive RunSession with Garmin readPolicy="allow" runs without an approval card,
    //    and mid-flight tightening back to "chat" invalidates dispatch before execution.
    const liveChat = makeChat("live_garmin_auto");
    state.chats.push(liveChat);
    const liveTools = await toolsFor(LOCAL_USER, liveChat);
    const liveSession = new RunSession(LOCAL_USER, liveChat, model, liveTools);
    const res = await liveSession.callTool("g-auto-1", "garmin_get_sleep", { date: "2026-12-07" });
    assert.equal(res.isError, false);
    assert.ok(liveChat.privateSources?.includes("garmin"));
    assert.equal(liveChat.untrustedContentRead, true);

    const gated = await liveSession.gate("g-auto-2", "garmin_get_sleep", { date: "2026-12-07" });
    assert.equal(gated, null);
    setHealthReadPolicies(LOCAL_USER, "garmin", { readPolicy: "chat" });
    const afterTighten = await liveSession.execute("g-auto-2", "garmin_get_sleep", { date: "2026-12-07" });
    assert.equal(afterTighten.isError, true);
    assert.match(afterTighten.text, /permission changed|Review/i);
    liveSession.stop();
  });
});

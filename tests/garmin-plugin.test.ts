import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Hono } from "hono";
import { startTestBroker, type TestBrokerHarness } from "./helpers/broker-harness.ts";

const tempDir = mkdtempSync(join(tmpdir(), "unswitch-garmin-test-"));
process.env.UNSWITCH_DATA_DIR = tempDir;
process.env.NODE_ENV = "test";

function fakeJwt(expSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "garmin-user", exp: expSeconds })).toString("base64url");
  return `${header}.${payload}.signature`;
}

const VALID_KEY = "gpak_valid_personal_key_1234567890abcd";
const CN_KEY = "gpak_china_personal_key_9876543210wxyz";
const OVERSIZE_KEY = "gpak_oversize_personal_key_555555efgh";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const OVERSIZED_BODY = "x".repeat(MAX_RESPONSE_BYTES + 1);
const AT_LIMIT_BODY = JSON.stringify({ pad: "x".repeat(MAX_RESPONSE_BYTES - 10) });

let tokenExchangeCalls = 0;
let expireFirstDataCallOnce = false;
let hrvReturns404 = false;
let endlessStreamPulls = 0;
let endlessStreamCancelled = false;
/** Every request the plugin made through the stubbed fetch, in order. */
const fetchLog: { url: string; method: string; redirect: RequestInit["redirect"]; credential: boolean }[] = [];

describe("Garmin Connect Personal API plugin", () => {
  let apiMod: typeof import("../plugins/garmin/api.ts");
  let serverMod: typeof import("../plugins/garmin/server.ts");
  let pluginsCore: typeof import("../server/core/plugins.ts");
  let pluginsIndex: typeof import("../plugins/index.ts");
  let dbMod: typeof import("../server/store/db.ts");
  let app: Hono;
  let harness: TestBrokerHarness;

  before(async () => {
    apiMod = await import("../plugins/garmin/api.ts");
    serverMod = await import("../plugins/garmin/server.ts");
    pluginsCore = await import("../server/core/plugins.ts");
    pluginsIndex = await import("../plugins/index.ts");
    dbMod = await import("../server/store/db.ts");

    pluginsIndex.registerBuiltInPlugins();
    app = new Hono();
    pluginsCore.mountPluginRoutes(app);

    const expFuture = Math.floor(Date.now() / 1000) + 24 * 3600;
    const globalToken = fakeJwt(expFuture);
    const cnToken = fakeJwt(expFuture);

    const mockFetch: typeof fetch = async (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl);
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";
      fetchLog.push({ url: url.href, method: init?.method ?? "GET", redirect: init?.redirect, credential: auth.length > 0 });

      // Token exchange endpoint
      if (url.pathname === "/personalapitoken-service/personal-api/personal-api-key/token") {
        tokenExchangeCalls++;
        if (auth === `ApiKey ${OVERSIZE_KEY}`) return new Response(OVERSIZED_BODY, { status: 200 });
        if (url.origin === "https://personal.connectapi.garmin.com" && auth === `ApiKey ${VALID_KEY}`) {
          // Garmin returns raw plain-text JWT string directly in body
          return new Response(globalToken, { status: 200, headers: { "content-type": "text/plain" } });
        }
        if (url.origin === "https://personal.connectapi.garmin.cn" && auth === `ApiKey ${CN_KEY}`) {
          // Also verify JSON-wrapped token fallback support
          return new Response(JSON.stringify({ token: cnToken, expires_in: 86400 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("Unauthorized", { status: 401 });
      }

      // Authenticated GET endpoints
      const expectedBearer = url.origin.endsWith(".cn") ? `Bearer ${cnToken}` : `Bearer ${globalToken}`;
      if (auth !== expectedBearer) return new Response("Unauthorized", { status: 401 });
      if (expireFirstDataCallOnce) {
        expireFirstDataCallOnce = false;
        return new Response("Token expired", { status: 401 });
      }

      if (url.pathname === "/activitylist-service/activities/search/activities") {
        return Response.json([
          {
            activityId: 987654321,
            activityName: "Morning Tempo Run",
            activityType: { typeKey: "running" },
            startTimeLocal: "2026-11-23 07:15:00",
            distance: 10040,
            duration: 2740,
            averageHR: 158,
            maxHR: 174,
            elevationGain: 92,
            calories: 640,
            hugeIrrelevantField: "ignored",
          },
        ]);
      }

      if (url.pathname === "/activity-service/activity/987654321") {
        return Response.json({
          activityId: 987654321,
          activityName: "Morning Tempo Run",
          summaryDTO: { distance: 10040, duration: 2740, averageHR: 158 },
        });
      }

      // Response-size cases: one byte over the 2 MB cap, exactly at it, and a body that never ends.
      if (url.pathname === "/activity-service/activity/424242") {
        return new Response(OVERSIZED_BODY, { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.pathname === "/activity-service/activity/313131") {
        return new Response(AT_LIMIT_BODY, { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.pathname === "/activity-service/activity/525252") {
        const endless = new ReadableStream<Uint8Array>({
          pull(controller) {
            endlessStreamPulls++;
            controller.enqueue(new Uint8Array(512 * 1024));
          },
          cancel() {
            endlessStreamCancelled = true;
          },
        });
        return new Response(endless, { status: 200, headers: { "content-type": "application/json" } });
      }

      if (url.pathname === "/usersummary-service/v2/dailysummaries") {
        return Response.json([
          { calendarDate: url.searchParams.get("startDate"), totalSteps: 11240, restingHeartRate: 48, averageStressLevel: 26 },
        ]);
      }

      if (url.pathname.startsWith("/usersummary-service/stats/steps/daily/")) {
        return Response.json([{ calendarDate: "2026-11-23", totalSteps: 11240 }]);
      }

      if (url.pathname === "/sleep-service/sleep/dailySleep") {
        return Response.json({
          dailySleepDTO: { calendarDate: url.searchParams.get("date"), sleepTimeSeconds: 28200, sleepScores: { overall: { value: 86 } } },
        });
      }

      if (url.pathname === "/sleep-service/sleep/dailySleepSummariesByDate") {
        return Response.json([{ calendarDate: url.searchParams.get("startDate"), sleepScore: 84 }]);
      }

      if (url.pathname.startsWith("/hrv-service/hrv/")) {
        if (hrvReturns404) return new Response("Not Found", { status: 404 });
        return Response.json({ hrvSummary: { status: "BALANCED", weeklyAvg: 64 } });
      }

      if (url.pathname === "/wellness-service/wellness/bodyBattery/reports/daily") {
        return Response.json([{ date: url.searchParams.get("startDate"), charged: 74, drained: 58 }]);
      }

      if (url.pathname.startsWith("/metrics-service/metrics/maxmet/daily/")) {
        return Response.json([{ calendarDate: "2026-11-23", generic: { vo2MaxPreciseValue: 54.2 } }]);
      }

      if (url.pathname.startsWith("/weight-service/weight/range/")) {
        return Response.json({ dailyWeightSummaries: [{ summaryDate: "2026-11-23", latestWeight: { weight: 74200 } }] });
      }

      return new Response("Not Found", { status: 404 });
    };
    harness = startTestBroker({ dataDir: tempDir, providerFetch: mockFetch });
  });

  after(() => {
    harness?.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("normalizes Personal API Keys and validates YYYY-MM-DD date ranges", () => {
    assert.equal(apiMod.normalizeGarminApiKey(`  "ApiKey ${VALID_KEY}"\n`), VALID_KEY);
    assert.equal(apiMod.normalizeGarminApiKey(`Bearer ${VALID_KEY}`), VALID_KEY);
    assert.equal(apiMod.validateIsoDate("2026-11-23", "date"), "2026-11-23");
    assert.throws(() => apiMod.validateIsoDate("2026-02-30", "date"), /not a valid calendar date/);
    assert.throws(() => apiMod.validateIsoDate("11/23/2026", "date"), /YYYY-MM-DD/);
    assert.throws(
      () => apiMod.resolveDateRange({ startDate: "2026-11-25", endDate: "2026-11-20" }, 7, 90),
      /cannot be after/,
    );
    assert.throws(
      () => apiMod.resolveDateRange({ startDate: "2026-01-01", endDate: "2026-06-01" }, 7, 90),
      /cannot exceed 90 days/,
    );
  });

  it("registers as opt-in with needsSetup, guided instructions, and pt-BR overlay", async () => {
    const extBefore = pluginsCore.listExtensions(dbMod.LOCAL_USER).find((p) => p.id === "garmin");
    assert.ok(extBefore);
    assert.equal(extBefore.state, "available");
    assert.equal(extBefore.hasSettings, true);
    assert.equal(extBefore.needsSetup, undefined);
    assert.ok(serverMod.garminPlugin.manifest.locales?.["pt-BR"]?.name);

    const enabled = await pluginsCore.setExtensionEnabledAsync(dbMod.LOCAL_USER, "garmin", true);
    assert.ok(enabled);
    assert.equal(enabled.state, "ready");
    assert.equal(enabled.needsSetup, true);
    assert.match(enabled.instructions ?? "", /connect\.garmin\.com/);
    assert.match(enabled.instructions ?? "", /Personal API Key/);
  });

  it("verifies, stores, tests, switches region, and removes the Garmin Personal API Key via routes", async () => {
    // Reject invalid key cleanly
    const badRes = await app.request("/api/plugins/garmin/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ region: "global", key: "gpak_invalid_key_0000000000000" }),
    });
    assert.equal(badRes.status, 400);
    const badBody = (await badRes.json()) as { error: string };
    assert.match(badBody.error, /rejected that Personal API Key/i);

    // Save valid Global key (with accidental ApiKey prefix to test normalization)
    const okRes = await app.request("/api/plugins/garmin/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ region: "global", key: `ApiKey ${VALID_KEY}` }),
    });
    assert.equal(okRes.status, 200);
    const status = (await okRes.json()) as { connected: boolean; region: string; keyHint?: string; tokenExpiresAt?: number };
    assert.equal(status.connected, true);
    assert.equal(status.region, "global");
    assert.equal(status.keyHint, "••••abcd");
    assert.ok(typeof status.tokenExpiresAt === "number" && status.tokenExpiresAt > Date.now());

    // Catalog now reports needsSetup=false and switches to connected tool instructions
    const extReady = pluginsCore.listExtensions(dbMod.LOCAL_USER).find((p) => p.id === "garmin");
    assert.equal(extReady?.needsSetup, false);
    assert.match(extReady?.instructions ?? "", /garmin_get_activities/);

    // Test connection endpoint works
    const testRes = await app.request("/api/plugins/garmin/test", { method: "POST" });
    assert.equal(testRes.status, 200);

    // Switch to China region with CN key (JSON-wrapped token response)
    const cnRes = await app.request("/api/plugins/garmin/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ region: "cn", key: CN_KEY }),
    });
    assert.equal(cnRes.status, 200);
    assert.equal(((await cnRes.json()) as { region: string }).region, "cn");

    // Restore Global key for tool tests below
    const restoreRes = await app.request("/api/plugins/garmin/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ region: "global", key: VALID_KEY }),
    });
    assert.equal(restoreRes.status, 200);
  });

  it("refuses encoded dot segments, parser-rewritten paths, and unknown stat metrics before any request is sent", async () => {
    const ctx = pluginsCore.pluginContextFor(dbMod.LOCAL_USER, "garmin");
    const byName = new Map(serverMod.garminPlugin.tools!(ctx).map((t) => [t.name, t]));
    const guardCtx = { userId: dbMod.LOCAL_USER, chatId: "chat_guard", chatTitle: "Garmin guard", projectId: null, memoryAllowed: false };
    const requestsBefore = fetchLog.length;

    // The API layer itself refuses paths the URL parser would rewrite into a different endpoint.
    const unsafePaths = [
      "/usersummary-service/stats/%2e%2e/%2e%2e/activity-service/activity/987654321",
      "/usersummary-service/stats/%2E%2E/daily/2026-11-20/2026-11-23",
      "/usersummary-service/stats/.%2e/daily/2026-11-20/2026-11-23",
      "/usersummary-service/stats/%2e/daily/2026-11-20/2026-11-23",
      "/usersummary-service/stats/../activity-service/activity/987654321",
      "/activity-service/activity/98765%2e4321",
      "/activity-service/activity/98765%2E4321",
      "/activity-service\\activity/987654321",
      "/hrv-service/hrv/.\t./activity-service/activity/987654321",
      "/hrv-service/hrv/2026-11-23\n",
      "/sleep-service/sleep/dailySleep?date=2026-11-23",
      "/sleep-service/sleep/dailySleep#fragment",
    ];
    for (const path of unsafePaths) {
      await assert.rejects(
        async () => apiMod.garminGet("global", path),
        (err: unknown) => err instanceof apiMod.GarminApiError && /Invalid Garmin API path/.test(err.message),
        `garminGet must refuse ${JSON.stringify(path)}`,
      );
    }
    await assert.rejects(async () => apiMod.garminGet("global", "//evil.example/steal"), /outside Garmin Personal API origin/);

    // The stats path is built in the API layer from a fixed set of metrics, never from the raw argument.
    assert.equal(
      apiMod.garminDailyStatsPath("steps", "2026-11-20", "2026-11-23"),
      "/usersummary-service/stats/steps/daily/2026-11-20/2026-11-23",
    );
    for (const metric of ["bogus", "", "STEPS", "%2e%2e", "../steps", "steps/../../activity-service", 5, undefined, ["steps"]]) {
      assert.throws(
        () => apiMod.garminDailyStatsPath(metric, "2026-11-20", "2026-11-23"),
        /Unsupported Garmin daily stat/,
        `garminDailyStatsPath must refuse ${JSON.stringify(metric)}`,
      );
    }
    assert.throws(() => apiMod.garminDailyStatsPath("steps", "2026-11-20/..", "2026-11-23"), /YYYY-MM-DD/);

    // The tool refuses a metric outside the set even when schema validation is bypassed, without fetching anything.
    for (const includeStats of ["%2e%2e/%2e%2e/activity-service/activity/987654321?", "bogus"]) {
      await assert.rejects(
        async () => byName.get("garmin_get_daily_summary")!.run({ startDate: "2026-11-20", endDate: "2026-11-23", includeStats }, guardCtx),
        /Unsupported Garmin daily stat/,
      );
    }

    assert.equal(fetchLog.length, requestsBefore, "No request may be sent for a refused path or metric");
  });

  it("refuses responses larger than 2 MB with a fixed message and stops reading them", async () => {
    const tooLarge = (err: unknown) => err instanceof apiMod.GarminApiError && err.message === "Garmin Connect returned a response that was too large to read.";

    await assert.rejects(async () => apiMod.garminGet("global", "/activity-service/activity/424242"), tooLarge);

    // A body that never ends is cut off shortly after the cap instead of being buffered.
    await assert.rejects(async () => apiMod.garminGet("global", "/activity-service/activity/525252"), tooLarge);
    assert.equal(endlessStreamCancelled, true, "The oversized body must be cancelled");
    assert.ok(endlessStreamPulls <= 8, `Read ${endlessStreamPulls} chunks of 512 KB; expected to stop just past 2 MB`);

    // Exactly 2 MB is still accepted.
    const atLimit = await apiMod.garminGet<{ pad: string }>("global", "/activity-service/activity/313131");
    assert.equal(atLimit.pad.length, MAX_RESPONSE_BYTES - 10);

    // The token exchange (which sends the Personal API Key) is capped as well.
    const oversizeRes = await app.request("/api/plugins/garmin/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ region: "global", key: OVERSIZE_KEY }),
    });
    assert.equal(oversizeRes.status, 400);
    assert.deepEqual(await oversizeRes.json(), { error: "Garmin Connect returned a response that was too large to read." });

    // And the failure surfaces as a tool error rather than as data.
    const ctx = pluginsCore.pluginContextFor(dbMod.LOCAL_USER, "garmin");
    const details = serverMod.garminPlugin.tools!(ctx).find((t) => t.name === "garmin_get_activity_details")!;
    const guardCtx = { userId: dbMod.LOCAL_USER, chatId: "chat_guard", chatTitle: "Garmin guard", projectId: null, memoryAllowed: false };
    await assert.rejects(async () => details.run({ activityId: "424242" }, guardCtx), tooLarge);
  });

  it("consent card and manifest state what approval grants and where the data goes", async () => {
    const ctx = pluginsCore.pluginContextFor(dbMod.LOCAL_USER, "garmin");
    const tools = serverMod.garminPlugin.tools!(ctx);
    const cardCtx = { userId: dbMod.LOCAL_USER, chatId: "chat_card", chatTitle: "Garmin card", projectId: null, memoryAllowed: false };
    const otherChatCtx = { ...cardCtx, chatId: "chat_card_other" };

    const grants = new Set<string>();
    for (const tool of tools) {
      const review = tool.review!({}, cardCtx);
      assert.equal(review.outcome, "ask");
      if (review.outcome !== "ask") continue;
      const { title, fields } = review.request;
      const text = fields.map((f) => `${f.label}: ${f.value}`).join("\n");
      assert.match(title, /Garmin health data in this chat/);
      // The first field (also the one-line summary once the card is resolved) is the grant, not the tool that asked.
      assert.match(fields[0].value, /any of your Garmin health and fitness data for the rest of this chat/);
      assert.match(fields[0].value, /without asking again/);
      assert.notEqual(fields[0].value, tool.label);
      assert.ok(fields.some((f) => f.value === tool.label), "The tool that asked is still named");
      assert.match(text, /Sent to: Your chosen AI model provider/);
      assert.match(text, /Saved in: This chat's local history on this computer \(state\.json\)/);
      grants.add(fields[0].value);
    }
    assert.equal(grants.size, 1, "Every Garmin tool shows the same grant");

    // The wording matches the behaviour: one approved read covers every Garmin tool in that chat, and only that chat.
    await tools.find((t) => t.name === "garmin_get_activities")!.run({ limit: 1 }, cardCtx);
    assert.equal(tools[0].review!({}, cardCtx).outcome, "ask", "execution alone cannot create consent");
    const { RunSession } = await import("../server/engine/session.ts");
    const chat = { id: cardCtx.chatId, title: cardCtx.chatTitle, createdAt: 1, updatedAt: 1, projectId: null,
      pinned: false, preview: "", running: false, waiting: null, model: null, memoryPaused: false };
    dbMod.user(cardCtx.userId).chats.push(chat);
    const session = new RunSession(cardCtx.userId, chat, { id: "test", name: "Test", provider: "test" }, tools);
    const run = session.callTool("health-read", "garmin_get_activities", { limit: 1 });
    await new Promise<void>(resolve => setImmediate(resolve));
    const pending = session.current.parts?.find(part => part.type === "approval" && part.status === "pending");
    assert.ok(pending);
    assert.ok(session.decide({ partId: pending.id, decision: "approve" }));
    assert.equal((await run).isError, false);
    for (const tool of tools) {
      assert.equal(tool.review!({}, cardCtx).outcome, "allow", `${tool.name} is covered after one approval in the same chat`);
      assert.equal(tool.review!({}, otherChatCtx).outcome, "ask", `${tool.name} still asks in another chat`);
    }

    // The manifest states both facts: nothing sits between this computer and Garmin, and the data does go to the model provider.
    const about = serverMod.garminPlugin.manifest.about ?? "";
    assert.doesNotMatch(about, /no third-party intermediary/i);
    assert.match(about, /connection to Garmin goes straight from this computer, with no intermediary service/);
    assert.match(about, /sent to your chosen AI model provider and saved in your local chat history/);
    const aboutPtBr = serverMod.garminPlugin.manifest.locales?.["pt-BR"]?.about ?? "";
    assert.doesNotMatch(aboutPtBr, /sem terceiros/);
    assert.match(aboutPtBr, /sem serviços intermediários/);
    assert.match(aboutPtBr, /enviados ao provedor de modelo de IA escolhido e salvos no histórico local/);
  });

  it("runs all 6 read-only Garmin tools with cached JWT, 401 refresh retry, and partial-data resilience", async () => {
    const ctx = pluginsCore.pluginContextFor(dbMod.LOCAL_USER, "garmin");
    const tools = serverMod.garminPlugin.tools!(ctx);
    assert.equal(tools.length, 6);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const fakeToolCtx = { userId: dbMod.LOCAL_USER, chatId: "chat_1", chatTitle: "Garmin test", projectId: null, memoryAllowed: false };

    // 0. Every Garmin health tool requires per-chat review consent with click-only permanent opt-in target.
    for (const tool of tools) {
      assert.equal(typeof tool.review, "function", `${tool.name} must expose review()`);
      const ask = tool.review!({}, fakeToolCtx);
      assert.equal(ask.outcome, "ask");
      if (ask.outcome === "ask") {
        assert.equal(ask.request.app, "garmin");
        assert.equal(ask.request.kind, "share");
        assert.equal(ask.request.noAlways, false);
        assert.deepEqual(ask.request.healthReadTarget, { provider: "garmin", label: "Garmin Connect" });
      }
    }

    // 1. Activities (uses cached JWT — no extra token POST)
    const callsBefore = tokenExchangeCalls;
    const acts = await byName.get("garmin_get_activities")!.run({ limit: 5, activityType: "running" }, fakeToolCtx);
    assert.equal(tokenExchangeCalls, callsBefore, "Should reuse cached 24h Bearer token");
    assert.match(acts.text, /Morning Tempo Run/);
    assert.equal(acts.text.includes("hugeIrrelevantField"), false, "Should compact activity summary");

    // 2. Activity details + automatic 401 token refresh retry once + strict ID check
    expireFirstDataCallOnce = true;
    const detail = await byName.get("garmin_get_activity_details")!.run({ activityId: "987654321" }, fakeToolCtx);
    assert.equal(tokenExchangeCalls, callsBefore + 1, "Should mint a fresh token once on 401");
    assert.match(detail.text, /Morning Tempo Run/);
    await assert.rejects(
      async () => byName.get("garmin_get_activity_details")!.run({ activityId: "../secret" }, fakeToolCtx),
      /numeric Garmin activity ID/,
    );

    // 3. Daily summary + optional steps stats
    const daily = await byName.get("garmin_get_daily_summary")!.run(
      { startDate: "2026-11-20", endDate: "2026-11-23", includeStats: "steps" },
      fakeToolCtx,
    );
    assert.match(daily.text, /11240/);

    // 4. Sleep (single night + multi-day range)
    const sleepOne = await byName.get("garmin_get_sleep")!.run({ date: "2026-11-23" }, fakeToolCtx);
    assert.match(sleepOne.text, /28200/);
    const sleepRange = await byName.get("garmin_get_sleep")!.run({ startDate: "2026-11-17", endDate: "2026-11-23" }, fakeToolCtx);
    assert.match(sleepRange.text, /sleepScore/);

    // 5. Recovery (HRV 404 still returns Body Battery cleanly)
    hrvReturns404 = true;
    const recovery = await byName.get("garmin_get_recovery")!.run({ startDate: "2026-11-17", endDate: "2026-11-23" }, fakeToolCtx);
    hrvReturns404 = false;
    assert.match(recovery.text, /No data recorded/);
    assert.match(recovery.text, /"charged": 74/);

    // 6. Metrics (VO2 max + weight)
    const metrics = await byName.get("garmin_get_metrics")!.run({ startDate: "2026-11-01", endDate: "2026-11-23" }, fakeToolCtx);
    assert.match(metrics.text, /54\.2/);
    assert.match(metrics.text, /74200/);

    // Removing the key returns needsSetup=true and makes tools emit guided setup error
    const delRes = await app.request("/api/plugins/garmin/key", { method: "DELETE" });
    assert.equal(delRes.status, 200);
    assert.equal(((await delRes.json()) as { connected: boolean }).connected, false);
    assert.equal(pluginsCore.listExtensions(dbMod.LOCAL_USER).find((p) => p.id === "garmin")?.needsSetup, true);
    await assert.rejects(
      async () => byName.get("garmin_get_activities")!.run({}, fakeToolCtx),
      /Skills & Plugins → Garmin Connect/,
    );
  });

  it('sends every credential-bearing request with redirect: "error"', async () => {
    // Re-connect the Global key (removed by the previous test), then run an explicit exchange and read.
    const reconnect = await app.request("/api/plugins/garmin/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ region: "global", key: VALID_KEY }),
    });
    assert.equal(reconnect.status, 200);
    await apiMod.garminGet("global", "/activity-service/activity/987654321");

    const tokenPosts = fetchLog.filter((call) => call.method === "POST" && call.url.endsWith("/personal-api-key/token"));
    const dataGets = fetchLog.filter((call) => call.method === "GET");
    assert.ok(tokenPosts.length > 0, "Expected Personal API Key exchanges in the log");
    assert.ok(dataGets.length > 0, "Expected Bearer-token reads in the log");
    assert.equal(tokenPosts.length + dataGets.length, fetchLog.length);
    for (const call of fetchLog) {
      assert.equal(call.credential, true, `${call.method} ${call.url} carries an Authorization header`);
      assert.equal(call.redirect, "error", `${call.method} ${call.url} must not follow redirects`);
    }
  });
});

import type { Chat } from "../shared/types.ts";
import { providerAuthority } from "../server/broker/provider-authority.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Hono } from "hono";
import type { ModelProviderAdapter } from "../server/core/providers.ts";
import type { BrokerFrame } from "../server/broker/protocol.ts";
import { startTestBroker, type TestBrokerHarness } from "./helpers/broker-harness.ts";
import { pairTestBrowser, type PairedTestBrowser } from "./helpers/signed-request.ts";

const tempDir = mkdtempSync(join(tmpdir(), "unswitch-voice-sched-test-"));
process.env.UNSWITCH_DATA_DIR = tempDir;
process.env.NODE_ENV = "test";

let rejectPcm = false;
let app: Hono;
let host: string;
let origin: string;
let browser: PairedTestBrowser;
let harness: TestBrokerHarness;

const VALID_KEY = "sk_test_elevenlabs_1234567890abcdef";
const SCOPED_TTS_ONLY_KEY = "sk_test_elevenlabs_tts_only_scoped_1234";
const SCOPED_NO_TTS_KEY = "sk_test_elevenlabs_no_tts_scoped_5678";
const FLAGGED_KEY = "sk_test_elevenlabs_flagged_unusual_9012";
const PCM_BYTES = Uint8Array.from([0x00, 0x10, 0xff, 0x0f, 0x20, 0x00, 0x80, 0x01]);
const MP3_BYTES = Uint8Array.from([0xff, 0xfb, 0x90, 0x00, 0x01, 0x02]);
let rejectFirstTtsCandidate = false;
let return429Once = false;
const seenTtsModelIds: string[] = [];
const seenTtsText: string[] = [];

before(async () => {
  // Deterministic mock for ElevenLabs API requests routed through the real Vault Broker proxy.
  const mockElevenLabsFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    if (url.origin !== "https://api.elevenlabs.io") {
      throw new Error(`Unexpected outbound fetch in voice test: ${rawUrl}`);
    }
    const headers = new Headers(init?.headers);
    const key = headers.get("xi-api-key") ?? "";

    if (key === FLAGGED_KEY) {
      return new Response(
        JSON.stringify({
          detail: {
            status: "detected_unusual_activity",
            message: "Unusual activity detected. Free Tier usage disabled.",
          },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }

    const isKnownKey = key === VALID_KEY || key === SCOPED_TTS_ONLY_KEY || key === SCOPED_NO_TTS_KEY;
    if (!isKnownKey) {
      return new Response(JSON.stringify({ detail: { status: "invalid_api_key", message: "Invalid API key" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    if ((init?.method ?? "GET") === "GET" && url.pathname === "/v1/voices") {
      if (key === SCOPED_TTS_ONLY_KEY || key === SCOPED_NO_TTS_KEY) {
        return new Response(
          JSON.stringify({
            detail: {
              status: "missing_permissions",
              message: "The API key you used is missing the permission voices_read to execute this operation.",
            },
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          voices: [
            { voice_id: "g7LVvkPWALzPxOQbF6OE", name: "Jade", category: "premade", labels: { description: "upbeat" } },
            { voice_id: "cjVigY5qzO86Huf0OWal", name: "Eric", category: "premade", labels: { accent: "american" } },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (init?.method === "POST" && url.pathname.startsWith("/v1/text-to-speech/")) {
      if (typeof init.body === "string") {
        const payload = JSON.parse(init.body) as { model_id?: string; text?: string };
        if (typeof payload.text === "string") seenTtsText.push(payload.text);
        if (payload.model_id) seenTtsModelIds.push(payload.model_id);
      }
      if (key === SCOPED_NO_TTS_KEY) {
        return new Response(
          JSON.stringify({
            detail: {
              status: "missing_permissions",
              message: "The API key you used is missing the permission text_to_speech to execute this operation.",
            },
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }
      if (rejectFirstTtsCandidate && url.pathname.includes("/g7LVvkPWALzPxOQbF6OE")) {
        return new Response(
          JSON.stringify({ detail: { status: "voice_not_found", message: "Voice not found" } }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }
      if (return429Once) {
        return429Once = false;
        return new Response(
          JSON.stringify({ detail: { status: "too_many_concurrent_requests", message: "Slow down" } }),
          { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "0.05" } },
        );
      }
      const fmt = url.searchParams.get("output_format");
      if (fmt === "pcm_24000" && rejectPcm) {
        return new Response(JSON.stringify({ detail: { status: "pcm_restricted" } }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (fmt === "pcm_24000") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(PCM_BYTES.subarray(0, 4));
            controller.enqueue(PCM_BYTES.subarray(4));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/octet-stream" } });
      }
      return new Response(MP3_BYTES, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  if (process.env.UNSWITCH_TEST_REVIEW_WEIGHTS) {
    const dir = join(tempDir, "broker-private", "reviewer-models", "unsloth", "Qwen3.5-4B-GGUF");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    copyFileSync(process.env.UNSWITCH_TEST_REVIEW_WEIGHTS, join(dir, "Qwen3.5-4B-Q4_K_M.gguf"), (await import("node:fs")).constants.COPYFILE_FICLONE);
  }
  harness = startTestBroker({ dataDir: tempDir, providerFetch: mockElevenLabsFetch });

  const { registerPiProviders } = await import("../server/engine/models.ts");
  registerPiProviders();

  const gate = await import("../server/security/gate.ts");
  const { sessionRoutes } = await import("../server/routes/session.ts");
  const { voiceRoutes } = await import("../server/voice/index.ts");
  const { scheduleRoutes } = await import("../server/routes/schedules.ts");
  const { chatRoutes } = await import("../server/routes/chats.ts");

  host = `127.0.0.1:${gate.PORT}`;
  origin = `http://${host}`;

  app = new Hono();
  app.use("/api/*", gate.sameOriginOnly);
  app.use("/api/*", gate.sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api/voice", voiceRoutes);
  app.route("/api", scheduleRoutes);
  app.route("/api", chatRoutes);

  const launchKey = harness.broker.mintPairingToken();
  browser = await pairTestBrowser(app, origin, launchKey);
});

after(() => {
  harness?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const req = (path: string, init: RequestInit = {}) => browser.request(path, init);
const reqJson = (method: string, path: string, body?: unknown) =>
  browser.request(path, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

it("removes /api/voice/correct and analyzes conversations into repeatable scheduled task drafts with privacy and provenance preservation", async (t) => {
  const { getModelProvider } = await import("../server/core/providers.ts");
  const { user, LOCAL_USER } = await import("../server/store/db.ts");
  const { RunSession } = await import("../server/engine/session.ts");
  const { runScheduledTaskNow } = await import("../server/schedules/runner.ts");
  const { stopRun } = await import("../server/engine/run.ts");
  const { deleteSchedule } = await import("../server/schedules/store.ts");
  const { buildScheduleDraftInstructions } = await import("../server/disclosure/auxiliary-input.ts");
  const state = user(LOCAL_USER);
  const adapter = getModelProvider("anthropic")!;
  const model = adapter.allModels()[0];
  const project = { id: "proj_morning", name: "Morning", description: "", instructions: "", personality: null, tint: "indigo" as const, createdAt: 1, updatedAt: 1 };
  state.projects.push(project);
  t.after(() => { state.projects = state.projects.filter(p => p !== project); });

  // Speech correction endpoint is removed
  assert.equal((await reqJson("POST", "/api/voice/correct", { text: "Hello" })).status, 404);

  // Missing, empty, and running chats return clear 404/400/409 errors
  assert.equal((await reqJson("POST", "/api/chats/missing-chat/schedule-draft", {})).status, 404);

  const emptyChat: Chat = {
    id: "draft-empty-chat", title: "New chat", model, createdAt: 1, updatedAt: 1, projectId: null,
    pinned: false, memoryPaused: false, privateSources: [], running: false, waiting: null, preview: "",
  };
  const runningChat: Chat = {
    id: "draft-running-chat", title: "Running", model, createdAt: 1, updatedAt: 1, projectId: null,
    pinned: false, memoryPaused: false, privateSources: [], running: true, waiting: null, preview: "",
  };
  const multiTurnChat: Chat = {
    id: "draft-multi-chat", title: "AI news podcast", model, createdAt: 1, updatedAt: 1, projectId: project.id,
    pinned: false, memoryPaused: false, privateSources: [], running: false, waiting: null, preview: "",
  };
  state.chats.push(emptyChat, runningChat, multiTurnChat);
  state.messages[emptyChat.id] = [];
  state.messages[runningChat.id] = [{ id: "rm1", chatId: runningChat.id, role: "user", createdAt: 1, text: "Check mail", status: "done" }];
  state.messages[multiTurnChat.id] = [
    { id: "m1", chatId: multiTurnChat.id, role: "user", createdAt: 1, text: "Find top AI news from yesterday and make a 5 min podcast.", status: "done" },
    {
      id: "m2", chatId: multiTurnChat.id, role: "assistant", createdAt: 2, status: "done",
      parts: [
        { type: "activity", id: "a1", app: "web", tool: "web_search", label: "Search AI news", status: "done" },
        { type: "text", id: "t1", text: "Here is your 5-minute podcast summary." },
      ],
    },
    { id: "m3", chatId: multiTurnChat.id, role: "user", createdAt: 3, text: "Actually make it weekdays at 7am, keep it under 3 minutes, and include sources.", status: "done" },
  ];
  t.after(() => {
    state.chats = state.chats.filter(c => ![emptyChat, runningChat, multiTurnChat].includes(c));
    delete state.messages[emptyChat.id];
    delete state.messages[runningChat.id];
    delete state.messages[multiTurnChat.id];
    delete state.disclosureEvidence?.[multiTurnChat.id];
  });

  assert.equal((await reqJson("POST", `/api/chats/${emptyChat.id}/schedule-draft`, {})).status, 400);
  assert.equal((await reqJson("POST", `/api/chats/${runningChat.id}/schedule-draft`, {})).status, 409);

  // "no-model" fallback when no model is selected and no provider is connected
  const noModelChat: Chat = {
    id: "draft-no-model-chat", title: "Daily summary", model: null, createdAt: 1, updatedAt: 1, projectId: null,
    pinned: false, memoryPaused: false, privateSources: [], running: false, waiting: null, preview: "",
  };
  state.chats.push(noModelChat);
  state.messages[noModelChat.id] = [{ id: "nm1", chatId: noModelChat.id, role: "user", createdAt: 1, text: "Summarize my day every evening.", status: "done" }];
  t.after(() => {
    state.chats = state.chats.filter(c => c !== noModelChat);
    delete state.messages[noModelChat.id];
  });
  const prevDefaultModel = state.settings.defaultModel;
  state.settings.defaultModel = null;
  const noModelRes = await reqJson("POST", `/api/chats/${noModelChat.id}/schedule-draft`, {});
  assert.equal(noModelRes.status, 200);
  const noModelBody = (await noModelRes.json()) as Record<string, unknown>;
  assert.equal(noModelBody.generated, false);
  assert.equal(noModelBody.fallbackReason, "no-model");
  assert.match(String(noModelBody.prompt), /Summarize my day every evening/);
  state.settings.defaultModel = prevDefaultModel;

  // Analyzes multi-turn conversation and normalizes fenced JSON output
  let reply = "```json\n" + JSON.stringify({
    name: "Weekday AI podcast briefing",
    prompt: "Find today's top AI news, summarize it concisely in a 3-minute podcast episode, and include source links.",
    schedule: { kind: "weekdays", time: "07:00" },
    timeoutMinutes: 60,
  }) + "\n```";
  const draftCalls: { id: string; instructions: string; prompt: string }[] = [];
  t.mock.method(adapter, "completeOnce", (async (id: string, instructions: string, prompt: string, options) => {
    draftCalls.push({ id, instructions, prompt });
    assert.ok(options?.signal instanceof AbortSignal);
    return reply;
  }) as ModelProviderAdapter["completeOnce"]);

  const draftRes = await reqJson("POST", `/api/chats/${multiTurnChat.id}/schedule-draft`, {});
  assert.equal(draftRes.status, 200);
  const drafted = (await draftRes.json()) as {
    name: string;
    prompt: string;
    schedule: { kind: string; time?: string };
    model: { provider: string; id: string } | null;
    projectId: string | null;
    timeoutMinutes: number;
    sourceChatId: string;
    generated: boolean;
  };
  assert.equal(drafted.generated, true);
  assert.equal(drafted.name, "Weekday AI podcast briefing");
  assert.match(drafted.prompt, /3-minute podcast/);
  assert.deepEqual(drafted.schedule, { kind: "weekdays", time: "07:00" });
  assert.deepEqual(drafted.model, model);
  assert.equal(drafted.projectId, project.id);
  assert.equal(drafted.timeoutMinutes, 60);
  assert.equal(drafted.sourceChatId, multiTurnChat.id);
  assert.equal(draftCalls.length, 1);
  assert.equal(draftCalls[0].id, model.id);
  assert.equal(draftCalls[0].instructions, buildScheduleDraftInstructions(state.settings.locale));
  assert.match(draftCalls[0].prompt, /\[Tool: web — Search AI news\]/);
  assert.match(draftCalls[0].prompt, /weekdays at 7am/);

  // Invalid model JSON falls back gracefully to local user-message prompt
  reply = "Sorry, I cannot output JSON right now.";
  const invalidRes = await reqJson("POST", `/api/chats/${multiTurnChat.id}/schedule-draft`, {});
  assert.equal(invalidRes.status, 200);
  const invalidBody = (await invalidRes.json()) as { generated: boolean; fallbackReason?: string; prompt: string };
  assert.equal(invalidBody.generated, false);
  assert.equal(invalidBody.fallbackReason, "error");
  assert.match(invalidBody.prompt, /Find top AI news from yesterday/);
  assert.match(invalidBody.prompt, /weekdays at 7am/);

  // Private chat enforcement + stillAllowed live check + schedule provenance preservation across deletion
  const privateChat: Chat = {
    id: "reopened-draft-chat", title: "Booking digest", model, createdAt: 1, updatedAt: 1, projectId: project.id,
    pinned: false, memoryPaused: false, running: false, waiting: null, preview: "",
  };
  const previousDisclosure = state.settings.modelDisclosure;
  state.chats.push(privateChat);
  state.messages[privateChat.id] = [
    { id: "pm1", chatId: privateChat.id, role: "user", createdAt: 1, text: "Track booking TR66257 updates every morning.", status: "done" },
  ];
  t.after(() => {
    state.settings.modelDisclosure = previousDisclosure;
    state.chats = state.chats.filter(c => c !== privateChat);
    delete state.messages[privateChat.id];
    delete state.disclosureEvidence?.[privateChat.id];
  });
  const run = new RunSession(LOCAL_USER, privateChat, model, []);
  run.recordPromptSource("gmail:work", true, "Booking reference TR66257");
  run.stop();

  const sent: string[] = [];
  let beforeSend = () => {};
  const pi = (harness.broker as unknown as { piModels: { getModel: () => object; completeSimple: (model: object, ctx: { prompt: string }) => Promise<object> } }).piModels;
  t.mock.method(pi, "getModel", () => model);
  t.mock.method(pi, "completeSimple", async (_model: object, ctx: { prompt: string }) => { sent.push(ctx.prompt); return {}; });
  const read = harness.vault.read.bind(harness.vault);
  t.mock.method(harness.vault, "read", async (id: string) => {
    if (id !== model.provider) return read(id);
    beforeSend();
    return { type: "api_key", key: "fixture-only" };
  });
  t.mock.method(adapter, "completeOnce", async (_id: string, _instructions: string, text: string) => {
    await harness.client.call("llm.completeSimple", { providerId: model.provider, modelId: model.id, context: { prompt: text } });
    return JSON.stringify({ name: "Booking updates", prompt: "Check updates for booking TR66257.", schedule: { kind: "daily", time: "09:00" } });
  });

  state.settings.modelDisclosure = { tools: "allow", sensitive: "ask" };
  const privDraftRes = await reqJson("POST", `/api/chats/${privateChat.id}/schedule-draft`, {});
  const privDraft = (await privDraftRes.json()) as { generated: boolean; fallbackReason?: string; privateContext: boolean };
  assert.equal(privDraft.generated, false);
  assert.equal(privDraft.fallbackReason, "privacy");
  assert.equal(privDraft.privateContext, true);
  assert.equal(sent.length, 0);

  state.settings.modelDisclosure = { tools: "allow", sensitive: "trust" };
  const trustedDraftRes = await reqJson("POST", `/api/chats/${privateChat.id}/schedule-draft`, {});
  const trustedDraft = (await trustedDraftRes.json()) as { generated: boolean; name: string; prompt: string };
  assert.equal(trustedDraft.generated, true);
  assert.equal(sent.length, 1);

  state.settings.modelDisclosure = { tools: "ask", sensitive: "trust" };
  const toolsAskRes = await reqJson("POST", `/api/chats/${privateChat.id}/schedule-draft`, {});
  assert.equal(((await toolsAskRes.json()) as { fallbackReason?: string }).fallbackReason, "privacy");
  assert.equal(sent.length, 1);

  // Mid-flight model swap blocks dispatch via stillAllowed
  state.settings.modelDisclosure = { tools: "allow", sensitive: "trust" };
  const defaultBefore = state.settings.defaultModel;
  try {
    state.settings.defaultModel = { provider: "different", id: "new-default" };
    beforeSend = () => { privateChat.model = null; };
    const swappedRes = await reqJson("POST", `/api/chats/${privateChat.id}/schedule-draft`, {});
    const swapped = (await swappedRes.json()) as { generated: boolean; fallbackReason?: string };
    assert.equal(swapped.generated, false);
    assert.equal(swapped.fallbackReason, "error");
    assert.equal(sent.length, 1);
  } finally {
    beforeSend = () => {};
    privateChat.model = model;
    state.settings.defaultModel = defaultBefore;
  }

  // POST /api/schedules rejects missing sourceChatId and preserves provenance across source chat deletion
  assert.equal(
    (await reqJson("POST", "/api/schedules", {
      name: "Missing source",
      prompt: "Run daily",
      sourceChatId: "deleted-chat",
      schedule: { kind: "daily", time: "08:00" },
    })).status,
    404,
  );

  const createdFromPrivateRes = await reqJson("POST", "/api/schedules", {
    name: trustedDraft.name,
    prompt: trustedDraft.prompt,
    projectId: project.id,
    sourceChatId: privateChat.id,
    schedule: { kind: "daily", time: "09:00" },
  });
  assert.equal(createdFromPrivateRes.status, 201);
  const createdFromPrivate = (await createdFromPrivateRes.json()) as { id: string; privateContext?: boolean; externalUntrustedRead?: boolean };
  assert.equal(createdFromPrivate.privateContext, true);
  assert.equal(createdFromPrivate.externalUntrustedRead, true);
  assert.deepEqual(state.scheduleEvidence?.[createdFromPrivate.id]?.tokens, ["TR66257"]);
  assert.deepEqual(state.scheduleEvidence?.[createdFromPrivate.id]?.sources, ["gmail:work"]);

  // Delete source chat, then verify runScheduledTaskNow carries over retained evidence onto the spawned chat
  await reqJson("DELETE", `/api/chats/${privateChat.id}`);
  assert.equal(state.chats.some(c => c.id === privateChat.id), false);
  const spawned = runScheduledTaskNow(LOCAL_USER, createdFromPrivate.id, { manual: true });
  stopRun(spawned.chat.id);
  assert.deepEqual(state.disclosureEvidence?.[spawned.chat.id]?.tokens, [["TR66257", null]]);
  assert.equal(spawned.chat.untrustedContentRead, true);
  assert.deepEqual(spawned.chat.privateSources, ["gmail:work"]);
  delete state.disclosureEvidence?.[spawned.chat.id];
  state.chats = state.chats.filter(c => c.id !== spawned.chat.id);
  deleteSchedule(LOCAL_USER, createdFromPrivate.id);
});

describe("Voice TTS provider settings (Kokoro default + ElevenLabs streaming)", () => {
  it("defaults to Kokoro, validates ElevenLabs key, streams PCM 24kHz, falls back to MP3 on 403, and resets on key removal", { timeout: 10_000 }, async t => {
    const initial = await req("/api/voice/settings");
    assert.equal(initial.status, 200);
    const s0 = (await initial.json()) as { provider: string; elevenLabs: { connected: boolean } };
    assert.equal(s0.provider, "kokoro");
    assert.equal(s0.elevenLabs.connected, false);

    // Rejects switching to ElevenLabs without a key
    const noKey = await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs" });
    assert.equal(noKey.status, 400);

    // Rejects bad key
    const badKey = await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs", apiKey: "sk_wrong_key_1234567890" });
    assert.equal(badKey.status, 400);

    // Accepts valid key & persists encrypted in vault.enc
    const saved = await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs", apiKey: VALID_KEY, voiceId: "cjVigY5qzO86Huf0OWal" });
    assert.equal(saved.status, 200);
    const s1 = (await saved.json()) as { ok: boolean; status: { provider: string; elevenLabs: { connected: boolean; voiceId: string } } };
    assert.equal(s1.ok, true);
    assert.equal(s1.status.provider, "elevenlabs");
    assert.equal(s1.status.elevenLabs.connected, true);
    assert.equal(s1.status.elevenLabs.voiceId, "cjVigY5qzO86Huf0OWal");

    // /api/voice/status reflects active ElevenLabs streaming mode
    const statusRes = await req("/api/voice/status");
    assert.equal(statusRes.status, 200);
    const vst = (await statusRes.json()) as { provider: string; streaming: boolean; voice: string };
    assert.equal(vst.provider, "elevenlabs");
    assert.equal(vst.streaming, true);
    assert.equal(vst.voice, "cjVigY5qzO86Huf0OWal");

    const { user, LOCAL_USER } = await import("../server/store/db.ts");
    const state = user(LOCAL_USER);
    const chat: Chat = { id: "playback", model: null, title: "Voice", createdAt: 1, updatedAt: 1, projectId: null,
      pinned: false, memoryPaused: true, privateSources: [], running: true, waiting: null, preview: "" };
    state.chats.push(chat);
    const reply = { chatId: chat.id, messageId: "reply" };
    const words = "Hello streaming world! Fallback MP3 test. Queued sentence. Queued after dispatch. My password is fixture-secret. Booking TR66257. Key sk-proj-1234567890abcdefghijklmnop.";
    state.messages[chat.id] = [{ role: "assistant", id: reply.messageId, chatId: chat.id, createdAt: 1, parts: [{ type: "text", id: "words", text: words }] }];
    const playback = (text: string) => reqJson("POST", "/api/voice/speak", { ...reply, text });
    t.after(() => { state.chats = state.chats.filter(c => c !== chat); delete state.messages[chat.id]; });
    const reviewer = (harness.broker as unknown as { reviewer: { assess(input: string): Promise<string> } }).reviewer;
    let semanticRisk = "low";
    let reviewerCalls = 0;
    t.mock.method(reviewer, "assess", async () => { reviewerCalls++; return semanticRisk; });
    const beforeReviews = seenTtsModelIds.length;
    const firstSentence = seenTtsText.length;
    for (const question of ["Allow access to the displayed folder?", "Permitir acesso à pasta exibida?"]) {
      chat.waiting = "approval";
      assert.equal((await playback(question)).headers.get("x-voice-provider"), "device");
      chat.waiting = null;
      assert.equal((await playback(question)).headers.get("x-voice-provider"), "device");
    }
    // Under Ask first, structural secrets fall back locally before reviewer.assess, while prose goes through reviewer.assess.
    const callsBeforeSecret = reviewerCalls;
    assert.equal((await playback("Key sk-proj-1234567890abcdefghijklmnop.")).status, 204);
    assert.equal(reviewerCalls, callsBeforeSecret);
    semanticRisk = "high";
    assert.equal((await playback("My password is fixture-secret.")).status, 204);
    assert.equal(reviewerCalls, callsBeforeSecret + 1);
    const evidence = state.disclosureEvidence ??= {};
    evidence[chat.id] = { tokens: [["TR66257", "mail"]], results: [], overflow: false, incomplete: false };
    semanticRisk = "low";
    const tokenBlocked = await playback("Booking TR66257.");
    assert.equal(tokenBlocked.status, 204);
    assert.equal(tokenBlocked.headers.get("x-voice-provider"), "device");
    assert.equal(tokenBlocked.headers.get("x-voice-fallback-reason"), "privacy");
    assert.equal((await reqJson("POST", "/api/voice/speak", { text: "Hello streaming world!" })).status, 204);
    for (const risk of ["high", "medium", "uncertain"]) {
      semanticRisk = risk;
      const blocked = await playback("Hello streaming world!");
      assert.equal(blocked.headers.get("x-voice-provider"), "device");
      assert.equal(blocked.headers.get("x-voice-fallback-reason"), "privacy");
    }
    semanticRisk = "low";
    assert.equal(seenTtsModelIds.length, beforeReviews);
    const { VOICE_PREVIEW_TEXT } = await import("../shared/voice.ts");
    const previousLocale = state.settings.locale;
    for (const locale of ["en", "pt-BR"] as const) {
      state.settings.locale = locale;
      const preview = (text: string) => reqJson("POST", "/api/voice/speak", { provider: "elevenlabs", preview: true, text });
      assert.equal((await preview(words)).status, 204);
      assert.equal((await preview(VOICE_PREVIEW_TEXT[locale])).status, 200);
    }
    state.settings.locale = previousLocale;
    assert.equal(seenTtsModelIds.length, beforeReviews + 2);
    // Streams raw PCM 24kHz chunks cleanly
    rejectPcm = false;
    const pcmRes = await playback("Hello streaming world!");
    assert.equal(pcmRes.status, 200);
    assert.equal(pcmRes.headers.get("content-type"), "audio/pcm");
    assert.equal(pcmRes.headers.get("x-sample-rate"), "24000");
    assert.equal(pcmRes.headers.get("x-voice-provider"), "elevenlabs");
    assert.deepEqual(new Uint8Array(await pcmRes.arrayBuffer()), PCM_BYTES);

    // Automatically falls back to MP3 when PCM returns 403
    rejectPcm = true;
    const mp3Res = await playback("Fallback MP3 test.");
    assert.equal(mp3Res.status, 200);
    assert.equal(mp3Res.headers.get("content-type"), "audio/mpeg");
    assert.deepEqual(new Uint8Array(await mp3Res.arrayBuffer()), MP3_BYTES);
    rejectPcm = false;

    // Pause the client after the speech request is prepared, before its dispatch frame.
    for (const [provider, retry, reselect] of [["none", false, false], ["kokoro", true, false], ["none", true, true]] as const) {
      await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs" });
      rejectPcm = retry;
      let notify!: () => void, release!: () => void;
      const prepared = new Promise<void>(r => { notify = r; });
      const resume = new Promise<void>(r => { release = r; });
      let hold = false;
      const send = harness.client.sendFrame.bind(harness.client);
      const frameHook = t.mock.method(harness.client, "sendFrame", (frame: BrokerFrame) => {
        if (frame.type === "req" && frame.method === "connector.prepare" && frame.params?.method === "http.elevenlabs") {
          const path = (frame.params.payload as { path: string }).path;
          if (path.includes(retry ? "mp3_44100_128" : "pcm_24000")) hold = true;
        } else if (hold && frame.type === "req" && frame.method === "connector.dispatch") {
          hold = false;
          notify();
          void resume.then(() => send(frame));
          return;
        }
        send(frame);
      });
      try {
        const count = seenTtsModelIds.length;
        const speaking = playback("Queued sentence.");
        await prepared;
        assert.equal((await reqJson("PUT", "/api/voice/settings", { provider })).status, 200);
        if (reselect) assert.equal((await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs" })).status, 200);
        release();
        assert.equal((await speaking).status, 502);
        assert.equal(seenTtsModelIds.length - count, Number(retry), "only the previously authorized format was sent");
      } finally { release(); frameHook.mock.restore(); rejectPcm = false; }
    }
    // The broker already accepted these requests. Hold its credential lookup before the provider receives any text.
    for (const change of ["provider", "evidence", "assistantMessages", "newToken", "newTokenInSentence", "none"]) {
      assert.equal((await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs" })).status, 200);
      let reached!: () => void, resume!: () => void;
      const waiting = new Promise<void>(resolve => { reached = resolve; });
      const release = new Promise<void>(resolve => { resume = resolve; });
      const lookup = harness.vault.readSecret.bind(harness.vault);
      let hold = true;
      const hook = t.mock.method(harness.vault, "readSecret", async (id: string) => {
        const value = await lookup(id);
        if (id === "elevenlabs" && providerAuthority() && hold) { hold = false; reached(); await release; }
        return value;
      });
      const prevEvidence = evidence[chat.id];
      try {
        const count = seenTtsModelIds.length;
        const pending = playback("Queued after dispatch.");
        await waiting;
        if (change === "provider") assert.equal((await reqJson("PUT", "/api/voice/settings", { provider: "none" })).status, 200);
        if (change === "evidence") evidence[chat.id] = { ...prevEvidence, overflow: true };
        if (change === "assistantMessages") {
          evidence[chat.id] = { ...prevEvidence, assistantMessages: [["digest-1", "openai"]] };
        }
        if (change === "newToken") {
          evidence[chat.id] = { ...prevEvidence, tokens: [...prevEvidence.tokens, ["SECRET99", "mail"]] };
        }
        if (change === "newTokenInSentence") {
          evidence[chat.id] = { ...prevEvidence, tokens: [...prevEvidence.tokens, ["after dispatch", "mail"]] };
        }
        resume();
        const res = await pending;
        // What the turn read meanwhile is compared with the sentence too, and only a match keeps it on this computer.
        const expectedStatus = change === "provider" ? 502 : (change === "evidence" || change === "newTokenInSentence") ? 204 : 200;
        const expectedSent = expectedStatus === 200;
        assert.equal(res.status, expectedStatus);
        assert.equal(seenTtsModelIds.length - count, Number(expectedSent));
      } finally {
        evidence[chat.id] = prevEvidence;
        resume();
        hook.mock.restore();
      }
    }
    for (const provider of ["none", "kokoro"]) {
      const switchProvider = await reqJson("PUT", "/api/voice/settings", { provider });
      assert.equal(switchProvider.status, 200);
      const sent = seenTtsModelIds.length;
      const stale = await reqJson("POST", "/api/voice/speak", { provider: "elevenlabs", text: "An older session's reply." });
      assert.equal(stale.status, 409);
      assert.equal(seenTtsModelIds.length, sent);
    }

    assert.deepEqual(seenTtsText.slice(firstSentence), [
      VOICE_PREVIEW_TEXT.en, VOICE_PREVIEW_TEXT["pt-BR"], "Hello streaming world!",
      "Fallback MP3 test.", "Fallback MP3 test.", "Queued sentence.", "Queued sentence.", "Queued after dispatch.", "Queued after dispatch.", "Queued after dispatch.",
    ]);

    // After a consent prompt plays locally, streaming sentences (headings, colons+newlines, URLs) + mid-turn
    // assistantMessages persistence continue playing via ElevenLabs instead of staying on local playback.
    assert.equal((await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs" })).status, 200);
    const { SpeechSegmenter } = await import("../shared/voice-speech.ts");
    const streamChat: Chat = {
      id: "stream-after-consent", model: null, title: "Voice Stream", createdAt: 1, updatedAt: 1,
      projectId: null, pinned: false, memoryPaused: true, privateSources: [], modelMetadataSources: [],
      running: true, waiting: "approval", preview: "",
    };
    state.chats.push(streamChat);
    evidence[streamChat.id] = { tokens: [], results: [], overflow: false, incomplete: false };
    t.after(() => {
      state.chats = state.chats.filter(c => c !== streamChat);
      delete state.messages[streamChat.id];
      delete evidence[streamChat.id];
    });
    const consentPromptRes = await reqJson("POST", "/api/voice/speak", { text: "Open this web address?" });
    assert.equal(consentPromptRes.status, 204);
    assert.equal(consentPromptRes.headers.get("x-voice-provider"), "device");
    assert.equal(consentPromptRes.headers.get("x-voice-fallback-reason"), null);

    streamChat.waiting = null;
    const streamMsg = {
      role: "assistant" as const,
      id: "stream-reply-1",
      chatId: streamChat.id,
      createdAt: 2,
      status: "streaming" as "streaming" | "done",
      parts: [{ type: "text" as const, id: "t1", text: "" }],
    };
    state.messages[streamChat.id] = [streamMsg];
    const seg = new SpeechSegmenter("en");
    const chunks = [
      "## Site summary\n",
      "## Site summary\nHere is what I found:\n\n",
      "## Site summary\nHere is what I found:\n\nVisit https://example.com. Next step is ready.",
    ];
    for (let i = 0; i < chunks.length; i++) {
      const done = i === chunks.length - 1;
      streamMsg.parts[0].text = chunks[i];
      if (done) streamMsg.status = "done";
      evidence[streamChat.id] = {
        ...evidence[streamChat.id],
        assistantMessages: [[`digest-${i}`, "openai"]],
      };
      const sentences = seg.push(chunks[i], done);
      for (const sentence of sentences) {
        const res = await reqJson("POST", "/api/voice/speak", { chatId: streamChat.id, messageId: streamMsg.id, text: sentence });
        assert.equal(res.status, 200, `Expected ElevenLabs for streamed sentence "${sentence}"`);
        assert.equal(res.headers.get("x-voice-provider"), "elevenlabs");
        await res.arrayBuffer();
      }
    }

    // Underscore emphasis and inline HTML tags spanning periods stay monotonic during streaming
    // and never fall back locally as a sentence mismatch.
    const syntaxMsg = {
      role: "assistant" as const,
      id: "stream-reply-syntax",
      chatId: streamChat.id,
      createdAt: 3,
      status: "streaming" as "streaming" | "done",
      parts: [{ type: "text" as const, id: "t-syn", text: "" }],
    };
    state.messages[streamChat.id].push(syntaxMsg);
    const syntaxSeg = new SpeechSegmenter("en");
    const syntaxChunks = [
      "Check _this sentence. ",
      "Check _this sentence. And this one._ ",
      "Check _this sentence. And this one._ See <b>first. Second.</b> Done.",
    ];
    for (let i = 0; i < syntaxChunks.length; i++) {
      const done = i === syntaxChunks.length - 1;
      syntaxMsg.parts[0].text = syntaxChunks[i];
      if (done) syntaxMsg.status = "done";
      for (const sentence of syntaxSeg.push(syntaxChunks[i], done)) {
        const res = await reqJson("POST", "/api/voice/speak", { chatId: streamChat.id, messageId: syntaxMsg.id, text: sentence });
        assert.equal(res.status, 200, `Expected ElevenLabs for syntax-span sentence "${sentence}"`);
        assert.equal(res.headers.get("x-voice-provider"), "elevenlabs");
        await res.arrayBuffer();
      }
    }

    // Transient ElevenLabs 429 rate-limit retries once and stays on ElevenLabs without switching to Kokoro.
    return429Once = true;
    const retry429Res = await reqJson("POST", "/api/voice/speak", {
      chatId: streamChat.id,
      messageId: syntaxMsg.id,
      text: "Check this sentence.",
    });
    assert.equal(return429Once, false);
    assert.equal(retry429Res.status, 200);
    assert.equal(retry429Res.headers.get("x-voice-provider"), "elevenlabs");
    await retry429Res.arrayBuffer();

    // RunSession.recordModelMetadata initializes disclosureEvidence so chatDisclosureEvidence stays allowed.
    const { RunSession } = await import("../server/engine/session.ts");
    const metaChat: Chat = {
      id: "meta-init-chat", model: null, title: "Meta", createdAt: 1, updatedAt: 1,
      projectId: null, pinned: false, memoryPaused: true, privateSources: [], running: true, waiting: null, preview: "",
    };
    state.chats.push(metaChat);
    delete evidence[metaChat.id];
    const metaSession = new RunSession(LOCAL_USER, metaChat, { provider: "openai", id: "gpt-6.1", name: "GPT" }, []);
    t.after(() => {
      state.chats = state.chats.filter(c => c !== metaChat);
      delete evidence[metaChat.id];
    });
    metaSession.recordModelMetadata("connected-tools");
    assert.ok(evidence[metaChat.id]);
    const { chatDisclosureEvidence } = await import("../server/disclosure/model-transfer.ts");
    assert.equal(chatDisclosureEvidence(state, metaChat, true).allowed(), true);

    // Voice playback disclosurePolicy: validation, semantic trust, mandatory credentials, revocation, and key reset
    assert.equal((await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs", disclosurePolicy: "invalid" })).status, 400);
    const trustSave = await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs", disclosurePolicy: "trust" });
    assert.equal(trustSave.status, 200);
    assert.equal((await (await req("/api/voice/settings")).json()).elevenLabs.disclosurePolicy, "trust");
    const trustedAssessBefore = reviewerCalls;
    semanticRisk = "high";
    const trustedSpeak = await playback("Key sk-proj-1234567890abcdefghijklmnop.");
    assert.equal(trustedSpeak.status, 204);
    assert.equal(trustedSpeak.headers.get("x-voice-provider"), "device");
    assert.equal(reviewerCalls, trustedAssessBefore);
    const delegatedReply = state.messages[chat.id]!.find(message => message.id === reply.messageId)!;
    delegatedReply.liveDelegation = { task: "Summarize the sample inbox." };
    const held = await playback("Hello streaming world!");
    assert.equal(held.status, 204);
    assert.equal(held.headers.get("x-voice-provider"), "device");
    delete delegatedReply.liveDelegation;
    semanticRisk = "low";

    // Replacing the ElevenLabs key resets disclosurePolicy back to "ask"
    assert.equal((await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs", apiKey: VALID_KEY })).status, 200);
    assert.equal((await (await req("/api/voice/settings")).json()).elevenLabs.disclosurePolicy, "ask");
    assert.equal((await playback("Key sk-proj-1234567890abcdefghijklmnop.")).status, 204);

    // Re-trust then remove key -> resets disclosurePolicy to "ask" and rejects "trust" without a key
    assert.equal((await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs", disclosurePolicy: "trust" })).status, 200);
    const delRes = await reqJson("DELETE", "/api/voice/elevenlabs-key");
    assert.equal(delRes.status, 200);
    const s2 = (await delRes.json()) as { provider: string; elevenLabs: { connected: boolean; disclosurePolicy: string } };
    assert.equal(s2.provider, "kokoro");
    assert.equal(s2.elevenLabs.connected, false);
    assert.equal(s2.elevenLabs.disclosurePolicy, "ask");
    assert.equal((await reqJson("PUT", "/api/voice/settings", { provider: "kokoro", disclosurePolicy: "trust" })).status, 400);
  });

  it("accepts scoped TTS-only keys without voices_read, normalizes pasted keys, and explains missing permissions & unusual activity", async () => {
    const { ELEVENLABS_VOICE_MODEL } = await import("../server/voice/elevenlabs.ts");
    assert.equal(ELEVENLABS_VOICE_MODEL, "eleven_v4_turbo");
    assert.ok(seenTtsModelIds.length > 0 && seenTtsModelIds.every((id) => id === "eleven_v4_turbo"));

    // 1. Scoped TTS-only key (GET /v1/voices returns 401 missing_permissions for voices_read)
    //    AND requested candidate voice missing (404) -> falls back to next working voice automatically!
    rejectFirstTtsCandidate = true;
    const scopedRes = await reqJson("PUT", "/api/voice/settings", {
      provider: "elevenlabs",
      apiKey: `  "${SCOPED_TTS_ONLY_KEY}"  `,
      voiceId: "g7LVvkPWALzPxOQbF6OE",
    });
    rejectFirstTtsCandidate = false;
    assert.equal(scopedRes.status, 200);
    const scopedBody = (await scopedRes.json()) as { ok: boolean; status: { provider: string; elevenLabs: { connected: boolean; voiceId: string } } };
    assert.equal(scopedBody.ok, true);
    assert.equal(scopedBody.status.provider, "elevenlabs");
    assert.equal(scopedBody.status.elevenLabs.connected, true);
    assert.equal(scopedBody.status.elevenLabs.voiceId, "cgSgspJ2msm6clMCkdW9");

    const { podcastPlugin } = await import("../plugins/podcast/server.ts");
    const { pluginContextFor } = await import("../server/core/plugins.ts");
    const podcastSettings = podcastPlugin.routes!({ contextFor: () => pluginContextFor("local", "podcast") } as Parameters<NonNullable<typeof podcastPlugin.routes>>[0]);
    const podcastSave = await podcastSettings.request("/voice", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ quality: "hyper", key: `xi-api-key: ${SCOPED_TTS_ONLY_KEY}` }) });
    assert.equal(podcastSave.status, 200, await podcastSave.text());

    // 2. Scoped key missing text_to_speech permission -> clear, actionable permission message
    const noTtsRes = await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs", apiKey: SCOPED_NO_TTS_KEY });
    assert.equal(noTtsRes.status, 400);
    const noTtsBody = (await noTtsRes.json()) as { error: string };
    assert.match(noTtsBody.error, /Text to Speech permission/i);

    // 3. Unusual activity 401 -> surfaces real account notice instead of generic invalid key
    const flaggedRes = await reqJson("PUT", "/api/voice/settings", { provider: "elevenlabs", apiKey: FLAGGED_KEY });
    assert.equal(flaggedRes.status, 400);
    const flaggedBody = (await flaggedRes.json()) as { error: string };
    assert.match(flaggedBody.error, /unusual activity/i);

    // Clean up key after test
    await reqJson("DELETE", "/api/voice/elevenlabs-key");
  });
});

describe("Scheduled Tasks cron math, CRUD routes, runner, and tools", () => {
  it("computes accurate next runs across daily, weekdays, weekly, monthly clamping, interval, once, and 5-field cron", async () => {
    const { computeNextRun, normalizeScheduleSpec } = await import("../server/schedules/cron.ts");

    // Friday 2026-01-30 10:00 local time
    const friMorning = new Date(2026, 0, 30, 10, 0, 0, 0).getTime();

    // Daily at 08:00 -> next day (Saturday Jan 31 08:00)
    const dailyNext = new Date(computeNextRun({ kind: "daily", time: "08:00" }, friMorning)!);
    assert.equal(dailyNext.getDate(), 31);
    assert.equal(dailyNext.getHours(), 8);
    assert.equal(dailyNext.getMinutes(), 0);

    // Weekdays at 08:00 -> skips Sat & Sun, lands on Monday Feb 2 08:00
    const weekdayNext = new Date(computeNextRun({ kind: "weekdays", time: "08:00" }, friMorning)!);
    assert.equal(weekdayNext.getDay(), 1);
    assert.equal(weekdayNext.getMonth(), 1);
    assert.equal(weekdayNext.getDate(), 2);

    // Monthly day 31 from Jan 31 12:00 -> clamps to Feb 28 2026 09:00
    const jan31Noon = new Date(2026, 0, 31, 12, 0, 0, 0).getTime();
    const monthlyNext = new Date(computeNextRun({ kind: "monthly", dayOfMonth: 31, time: "09:00" }, jan31Noon)!);
    assert.equal(monthlyNext.getMonth(), 1);
    assert.equal(monthlyNext.getDate(), 28);
    assert.equal(monthlyNext.getHours(), 9);

    // Interval 30 minutes
    const intNext = computeNextRun({ kind: "interval", intervalMinutes: 30 }, friMorning)!;
    assert.equal(intNext - friMorning, 30 * 60_000);

    // Once in past returns null
    assert.equal(computeNextRun({ kind: "once", runAt: friMorning - 1000 }, friMorning), null);

    // 5-field cron: every 15 minutes during 10:00 on weekdays
    const cronNext = new Date(computeNextRun({ kind: "cron", cron: "*/15 10 * * 1-5" }, friMorning)!);
    assert.equal(cronNext.getHours(), 10);
    assert.equal(cronNext.getMinutes(), 15);

    // Rejects invalid specs
    assert.throws(() => normalizeScheduleSpec({ kind: "daily", time: "25:99" }));
    assert.throws(() => normalizeScheduleSpec({ kind: "interval", intervalMinutes: 1 }));
    assert.throws(() => normalizeScheduleSpec({ kind: "weekly", time: "08:00", daysOfWeek: [] }));
    assert.throws(() => normalizeScheduleSpec({ kind: "cron", cron: "* * *" }));
  });

  it("supports full /api/schedules CRUD, per-task model selection, tick execution, and approval-gated tools", async () => {
    const { tickSchedules } = await import("../server/schedules/runner.ts");
    const { buildScheduleTools } = await import("../server/schedules/tools.ts");
    const { LOCAL_USER, user } = await import("../server/store/db.ts");

    // Create task with explicit Gemini model
    const createRes = await reqJson("POST", "/api/schedules", {
      name: "Morning briefing",
      prompt: "Summarize my unread emails",
      model: { provider: "google", id: "gemini-2.5-flash" },
      schedule: { kind: "weekdays", time: "08:00" },
      enabled: true,
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      id: string;
      name: string;
      model: { provider: string; id: string } | null;
      nextRunAt: number | null;
    };
    assert.equal(created.name, "Morning briefing");
    assert.deepEqual(created.model, { provider: "google", id: "gemini-2.5-flash" });
    assert.ok(created.nextRunAt && created.nextRunAt > Date.now());

    // Update schedule to one-time in the near future & verify PATCH
    const dueAt = Date.now() + 2_000;
    const patchRes = await reqJson("PATCH", `/api/schedules/${created.id}`, { schedule: { kind: "once", runAt: dueAt } });
    assert.equal(patchRes.status, 200);

    // Tick at dueAt + 1000: fires the task, creates chat with the task's model, disables one-time schedule
    const fired = tickSchedules(LOCAL_USER, dueAt + 1_000);
    assert.equal(fired, 1);

    const state = user(LOCAL_USER);
    const updatedTask = state.schedules.find((t) => t.id === created.id)!;
    assert.equal(updatedTask.runCount, 1);
    assert.equal(updatedTask.enabled, false);
    assert.equal(updatedTask.nextRunAt, null);
    assert.ok(updatedTask.lastRunChatId);

    const createdChat = state.chats.find((c) => c.id === updatedTask.lastRunChatId)!;
    assert.equal(createdChat.title, "Morning briefing");
    assert.deepEqual(createdChat.model, { provider: "google", id: "gemini-2.5-flash" });
    // Automatic extraction follows the durable scheduled-task marker. The ordinary per-chat pause remains available.
    assert.equal(createdChat.scheduledTaskId, updatedTask.id);
    assert.equal(createdChat.memoryPaused, false);

    // Assistant tools enforce mandatory confirmation on create & delete
    const tools = buildScheduleTools(LOCAL_USER);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const dummyCtx = {
      userId: LOCAL_USER,
      chatId: createdChat.id,
      chatTitle: createdChat.title,
      projectId: null,
      memoryAllowed: true,
    };
    const listOut = await byName.get("schedules_list")!.run({}, dummyCtx);
    assert.match(listOut.text, /Morning briefing/);

    const createReview = byName.get("schedules_create")!.review!(
      { name: "Evening check", prompt: "Check tasks", kind: "daily", time: "18:00" },
      dummyCtx,
    );
    assert.equal(createReview.outcome, "ask");
    assert.equal(createReview.request.noAlways, true);
    assert.equal(createReview.request.app, "schedules");

    const delReview = byName.get("schedules_delete")!.review!({ id: created.id }, dummyCtx);
    assert.equal(delReview.outcome, "ask");
    assert.equal(delReview.request.noAlways, true);
    assert.equal(delReview.request.kind, "delete");

    // Delete via HTTP
    const delRes = await reqJson("DELETE", `/api/schedules/${created.id}`);
    assert.equal(delRes.status, 200);
    assert.equal(user(LOCAL_USER).schedules.length, 0);
  });

  it("defaults automatic timeout to 30 minutes, supports per-task 1-180 min config, and surfaces explicit timeout errors", async (t) => {
    const { DEFAULT_SCHEDULE_TIMEOUT_MINUTES, resolveScheduleTimeoutMinutes } = await import("../shared/types.ts");
    const { runScheduledTaskNow } = await import("../server/schedules/runner.ts");
    const { buildScheduleTools } = await import("../server/schedules/tools.ts");
    const { getModelProvider } = await import("../server/core/providers.ts");
    const { onRunCompleted } = await import("../server/engine/run.ts");
    const { LOCAL_USER, user } = await import("../server/store/db.ts");

    assert.equal(DEFAULT_SCHEDULE_TIMEOUT_MINUTES, 30);
    assert.equal(resolveScheduleTimeoutMinutes(undefined), 30);
    assert.equal(resolveScheduleTimeoutMinutes({ timeoutMinutes: 45 }), 45);
    assert.equal(resolveScheduleTimeoutMinutes({ timeoutMinutes: 0 }), 30);

    // Reject invalid timeout values (0, 181, fractional)
    for (const bad of [0, -5, 181, 12.5, "abc"]) {
      const badRes = await reqJson("POST", "/api/schedules", {
        name: "Invalid timeout",
        prompt: "Run check",
        schedule: { kind: "daily", time: "08:00" },
        timeoutMinutes: bad,
      });
      assert.equal(badRes.status, 400, `expected HTTP 400 for timeoutMinutes=${String(bad)}`);
    }

    // Create default task (omits timeoutMinutes -> resolves to 30) and custom 60m task
    const defaultRes = await reqJson("POST", "/api/schedules", {
      name: "Default timeout task",
      prompt: "Summarize news",
      model: { provider: "google", id: "gemini-2.5-flash" },
      schedule: { kind: "daily", time: "08:00" },
    });
    assert.equal(defaultRes.status, 201);
    const defaultTask = (await defaultRes.json()) as { id: string; timeoutMinutes?: number };
    assert.equal(defaultTask.timeoutMinutes, undefined);
    assert.equal(resolveScheduleTimeoutMinutes(defaultTask), 30);

    const customRes = await reqJson("POST", "/api/schedules", {
      name: "Podcast brief",
      prompt: "Create podcast",
      model: { provider: "google", id: "gemini-2.5-flash" },
      schedule: { kind: "daily", time: "07:30" },
      timeoutMinutes: 60,
    });
    assert.equal(customRes.status, 201);
    const customTask = (await customRes.json()) as { id: string; timeoutMinutes?: number };
    assert.equal(customTask.timeoutMinutes, 60);

    // PATCH updates timeoutMinutes and allows resetting to default via null
    const patchRes = await reqJson("PATCH", `/api/schedules/${customTask.id}`, { timeoutMinutes: 90 });
    assert.equal(patchRes.status, 200);
    assert.equal(((await patchRes.json()) as { timeoutMinutes?: number }).timeoutMinutes, 90);

    const resetPatchRes = await reqJson("PATCH", `/api/schedules/${customTask.id}`, { timeoutMinutes: null });
    assert.equal(resetPatchRes.status, 200);
    assert.equal("timeoutMinutes" in ((await resetPatchRes.json()) as Record<string, unknown>), false);

    // Assistant schedules_create tool exposes timeout_minutes cleanly
    const tools = buildScheduleTools(LOCAL_USER);
    const createTool = tools.find((x) => x.name === "schedules_create")!;
    const reviewRes = createTool.review!(
      { name: "Long podcast", prompt: "Generate podcast", kind: "daily", time: "07:00", timeout_minutes: 45 },
      { userId: LOCAL_USER, chatId: "chat-t", chatTitle: "t", projectId: null, memoryAllowed: true },
    );
    assert.equal(reviewRes.outcome, "ask");
    assert.ok(reviewRes.request.fields.some((f) => f.label === "Timeout" && f.value === "45 min"));
    const toolOut = await createTool.run(
      { name: "Long podcast", prompt: "Generate podcast", kind: "daily", time: "07:00", timeout_minutes: 45 },
      { userId: LOCAL_USER, chatId: "chat-t", chatTitle: "t", projectId: null, memoryAllowed: true },
    );
    assert.match(toolOut.text, /Long podcast/);
    const createdByTool = user(LOCAL_USER).schedules.find((s) => s.name === "Long podcast");
    assert.equal(createdByTool?.timeoutMinutes, 45);

    // Automatic timeout surfaces an explicit localized error card in chat AND in task.lastError
    const google = getModelProvider("google")!;
    t.mock.method(google, "runTurn", ({ session }: { session: unknown }) =>
      new Promise<{ failure: string | null }>((resolve) => {
        (session as { onStop(fn: () => void): void }).onStop(() => resolve({ failure: null }));
      }),
    );

    const donePromise = new Promise<{ status: string; error?: string }>((resolve) => {
      const off = onRunCompleted((info) => {
        if (info.chatId === runChat.id) {
          off();
          resolve(info);
        }
      });
    });

    const { task: ranTask, chat: runChat } = runScheduledTaskNow(LOCAL_USER, customTask.id, {
      manual: false,
      timeoutMs: 40,
    });
    const completed = await donePromise;
    assert.equal(completed.status, "error");
    assert.equal(ranTask.lastRunStatus, "error");
    assert.match(ranTask.lastError ?? "", /time limit|tempo limite/i);

    const assistantMsg = user(LOCAL_USER).messages[runChat.id]?.find((m) => m.role === "assistant");
    assert.equal(assistantMsg?.status, "error");
    assert.equal(assistantMsg?.error?.title, "Scheduled task timed out");
    assert.equal(assistantMsg?.error?.action, "retry");
    assert.match(assistantMsg?.error?.detail ?? "", /1 s time limit/);
    assert.match(assistantMsg?.error?.detail ?? "", /Increase the task's timeout in Scheduled tasks/);

    // Clean up schedules
    for (const s of Array.from(user(LOCAL_USER).schedules)) {
      await reqJson("DELETE", `/api/schedules/${s.id}`);
    }
  });
});

it("checks the complete schedule-draft privacy path within the shared deadline in both languages", async t => {
  const { getModelProvider } = await import("../server/core/providers.ts");
  const { LOCAL_USER, user } = await import("../server/store/db.ts");
  const { buildScheduleDraftInstructions, auxiliaryOutgoing } = await import("../server/disclosure/auxiliary-input.ts");
  const { SCHEDULE_DRAFT_TIMEOUT_MS } = await import("../server/schedules/draft.ts");
  const { setTimeout: delay } = await import("node:timers/promises");
  const state = user(LOCAL_USER);
  const adapter = getModelProvider("google")!, model = adapter.allModels()[0];
  const chat: Chat = { id: "timed-schedule-draft", model, title: "Garden", createdAt: 1, updatedAt: 1,
    projectId: null, pinned: false, memoryPaused: false, preview: "", running: false, waiting: null, privateSources: ["memory"] };
  state.chats.push(chat);
  const previous = state.settings.modelDisclosure;
  const prevLocale = state.settings.locale;
  state.settings.modelDisclosure = { memory: "allow" };
  (state.disclosureEvidence ??= {})[chat.id] = { overflow: false, incomplete: false, tokens: [], results: [] };
  t.after(() => {
    state.settings.modelDisclosure = previous;
    state.settings.locale = prevLocale;
    state.chats = state.chats.filter(c => c !== chat);
    delete state.messages[chat.id];
    delete state.disclosureEvidence?.[chat.id];
  });
  const reviewed: string[] = [];
  if (process.env.UNSWITCH_TEST_REVIEW_WEIGHTS) {
    const until = Date.now() + 45_000;
    while (await harness.client.call("disclosure.status") !== "ready") {
      assert.ok(Date.now() < until, "Pinned reviewer failed to initialize");
      await delay(100);
    }
  } else {
    const reviewer = (harness.broker as unknown as { reviewer: { assess(payload: string): Promise<string> } }).reviewer;
    t.mock.method(reviewer, "assess", async (payload: string) => {
      reviewed.push(JSON.parse(payload).outgoing);
      return "low";
    });
  }
  const sent: string[] = [];
  t.mock.method(adapter, "completeOnce", async (_id: string, instructions: string, prompt: string) => {
    assert.equal(instructions, buildScheduleDraftInstructions(state.settings.locale));
    sent.push(prompt);
    return JSON.stringify({ name: "Plants reminder", prompt: "Water the plants.", schedule: { kind: "daily", time: "08:00" } });
  });
  for (const [loc, text] of [["en", "Water the plants tomorrow."], ["pt-BR", "Regue as plantas amanhã."]] as const) {
    state.settings.locale = loc;
    state.messages[chat.id] = [{ id: "m1", chatId: chat.id, role: "user", createdAt: 1, text, status: "done" }];
    const start = performance.now();
    const response = await reqJson("POST", `/api/chats/${chat.id}/schedule-draft`, {});
    const body = (await response.json()) as { generated: boolean };
    assert.equal(body.generated, true);
    const ms = Math.round(performance.now() - start);
    assert.ok(ms < SCHEDULE_DRAFT_TIMEOUT_MS, "Schedule draft exceeded deadline: " + ms);
    if (process.env.UNSWITCH_TEST_REVIEW_WEIGHTS) console.log("Signed schedule-draft through pinned reviewer and recording model:", ms, "ms");
  }
  assert.equal(sent.length, 2);
  if (!process.env.UNSWITCH_TEST_REVIEW_WEIGHTS) assert.deepEqual(reviewed, sent);
  assert.deepEqual(
    auxiliaryOutgoing("schedule-draft", buildScheduleDraftInstructions("en") + " extra", "words", "en"),
    { systemPrompt: buildScheduleDraftInstructions("en") + " extra", prompt: "words" },
  );
  const secret = "-----BEGIN PRIVATE KEY-----";
  state.messages[chat.id] = [{ id: "m1", chatId: chat.id, role: "user", createdAt: 1, text: secret, status: "done" }];
  const secretRes = (await (await reqJson("POST", `/api/chats/${chat.id}/schedule-draft`, {})).json()) as { generated: boolean; fallbackReason?: string };
  assert.equal(secretRes.generated, false);
  assert.equal(secretRes.fallbackReason, "privacy");
  assert.equal(sent.length, 2);

  // Clean chat with structural secret stops locally under Ask first; Always trust permits sending.
  const cleanChat: Chat = { id: "clean-schedule-draft", model, title: "Clean", createdAt: 1, updatedAt: 1,
    projectId: null, pinned: false, memoryPaused: false, preview: "", running: false, waiting: null, privateSources: [] };
  state.chats.push(cleanChat);
  t.after(() => {
    state.chats = state.chats.filter(c => c !== cleanChat);
    delete state.messages[cleanChat.id];
    delete state.disclosureEvidence?.[cleanChat.id];
  });
  state.settings.modelDisclosure = { tools: "allow", memory: "allow", sensitive: "ask" };
  const sentClean: string[] = [];
  t.mock.method(adapter, "completeOnce", async (_id: string, _instructions: string, prompt: string) => {
    sentClean.push(prompt);
    return JSON.stringify({ name: "Key reminder", prompt: "Handle clean task.", schedule: { kind: "daily", time: "08:00" } });
  });
  const secretUtterance = `my key is ${["sk", "proj", "1234567890abcdefghij"].join("-")}`;
  state.messages[cleanChat.id] = [{ id: "cm1", chatId: cleanChat.id, role: "user", createdAt: 1, text: secretUtterance, status: "done" }];
  const blocked = (await (await reqJson("POST", `/api/chats/${cleanChat.id}/schedule-draft`, {})).json()) as { generated: boolean; fallbackReason?: string };
  assert.equal(blocked.generated, false);
  assert.equal(blocked.fallbackReason, "privacy");
  assert.equal(sentClean.length, 0);

  state.settings.modelDisclosure = { tools: "allow", memory: "allow", sensitive: "trust" };
  const trusted = (await (await reqJson("POST", `/api/chats/${cleanChat.id}/schedule-draft`, {})).json()) as { generated: boolean };
  assert.equal(trusted.generated, false);
  assert.equal(sentClean.length, 0);
});

it("reports contextual timeout stages, maps folder pin waits, survives startup broker stalls, and captures stoppedFor in chat", async (t) => {
  const { buildScheduleTimeoutError, runScheduledTaskNow } = await import("../server/schedules/runner.ts");
  const { registerToolProvider } = await import("../server/core/tools.ts");
  const { friendlyRunError } = await import("../server/engine/errors.ts");
  const { getModelProvider } = await import("../server/core/providers.ts");
  const { onRunCompleted, retry } = await import("../server/engine/run.ts");
  const { RunSession } = await import("../server/engine/session.ts");
  const { LOCAL_USER, user } = await import("../server/store/db.ts");

  let approvalFixtureActive = true;
  t.after(() => {
    approvalFixtureActive = false;
  });
  registerToolProvider({
    id: "voice-sched-approval-fixture",
    tools: () =>
      approvalFixtureActive
        ? [
            {
              name: "sched_fixture_send",
              app: "notes",
              scheduledConnector: "notes",
              label: "Send test digest",
              description: "Fixture",
              parameters: {},
              running: () => "Sending test digest",
              review: () => ({
                outcome: "ask",
                request: {
                  kind: "write",
                  app: "notes",
                  title: "Save morning digest note",
                  noAlways: true, oneTimeReason: "sensitive-file-write",
                  account: "Fixture account",
                  fields: [{ label: "Notebook", value: "Morning digest" }],
                },
              }),
              run: () => ({ text: "Saved", summary: "Saved" }),
            },
          ]
        : [],
  });

  // 1. Unit tests for buildScheduleTimeoutError across startup, active tool, and model wait (en + pt-BR).
  for (const locale of ["en", "pt-BR"] as const) {
    const startup = buildScheduleTimeoutError(
      { kind: "starting", startedAt: 1_000, stepsCompleted: 0 },
      30 * 60_000,
      locale,
      61_000,
    );
    const tool = buildScheduleTimeoutError(
      { kind: "running-tool", startedAt: 1_000, stepsCompleted: 2, activeToolLabel: "Creating podcast" },
      30 * 60_000,
      locale,
      1_000 + 120_000,
    );
    const modelWait = buildScheduleTimeoutError(
      { kind: "waiting-for-model", label: "Claude", startedAt: 1_000, stepsCompleted: 1 },
      30 * 60_000,
      locale,
      61_000,
    );

    const expectedTitle = locale === "pt-BR" ? "A tarefa agendada atingiu o tempo limite" : "Scheduled task timed out";
    for (const err of [startup, tool, modelWait]) {
      assert.equal(err.title, expectedTitle);
      assert.equal(err.action, "retry");
      assert.equal(err.secondaryAction, "schedules");
      assert.ok(err.stage && err.stage.length > 0);
      assert.ok(err.hint && err.hint.length > 0);
    }
    assert.notEqual(startup.stage, tool.stage);
    assert.notEqual(tool.stage, modelWait.stage);
    assert.notEqual(startup.stage, modelWait.stage);
    assert.match(tool.stage ?? "", /Creating podcast/);
    assert.match(tool.stage ?? "", /2 min/);
    assert.match(modelWait.stage ?? "", /Claude/);
    if (locale === "pt-BR") {
      assert.match(startup.stage ?? "", /inicialização/i);
      assert.match(startup.hint ?? "", /manualmente/i);
    } else {
      assert.match(startup.stage ?? "", /startup/i);
      assert.match(startup.hint ?? "", /manually/i);
    }
  }

  // 2. Unit test for friendlyRunError folder pin wait mapping.
  const folderErr = friendlyRunError(
    "Google",
    'macOS is waiting for permission to access "Obsidian" ("/tmp/Obsidian"). Check this computer for a system permission dialog.',
  );
  assert.equal(folderErr.title, "macOS folder permission is waiting");
  assert.equal(folderErr.stage, "Waiting on macOS permission for “Obsidian”");
  assert.equal(folderErr.action, "run-manual");
  assert.equal(folderErr.secondaryAction, "folders");
  assert.ok(folderErr.hint && folderErr.hint.length > 0);

  // 3. Integration: stalled sandbox.codeStatus times out at 50 ms during startup without hanging,
  // preserves user prompt in transcript, and manual retry recovers cleanly.
  const state = user(LOCAL_USER);
  const taskRes = await reqJson("POST", "/api/schedules", {
    name: "Startup stall regression",
    prompt: "Summarize morning emails",
    model: { provider: "google", id: "gemini-2.5-flash" },
    schedule: { kind: "daily", time: "07:30" },
  });
  assert.equal(taskRes.status, 201);
  const task = (await taskRes.json()) as { id: string };

  let stallCodeStatus = true;
  const origCall = harness.client.call.bind(harness.client);
  t.mock.method(
    harness.client,
    "call",
    async <T = unknown>(method: string, params?: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<T> => {
      if (method === "sandbox.codeStatus" && stallCodeStatus) {
        return new Promise<T>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("Request was cancelled.")), { once: true });
        });
      }
      return origCall<T>(method, params, opts);
    },
  );

  const google = getModelProvider("google")!;
  let turnBehavior: "ok" | "needs-approval" = "ok";
  const seenRetries: { type: string; transcriptRoles: string[] }[] = [];
  t.mock.method(google, "runTurn", async ({ session }: { session: unknown }, mode: { type: string; content: string }) => {
    const s = session as InstanceType<typeof RunSession>;
    const tr = (state.transcripts[s.chatId] ?? []) as { role: string }[];
    seenRetries.push({ type: mode.type, transcriptRoles: tr.map((m) => m.role) });
    if (turnBehavior === "needs-approval") {
      (state.transcripts[s.chatId] ??= []).push(
        { role: "user", content: mode.content, timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc_sched_1", name: "sched_fixture_send", arguments: {} }],
          api: "google-generative-ai",
          provider: "google",
          model: "gemini-2.5-flash",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: 2,
        },
      );
      await s.callTool("call_sched_1", "sched_fixture_send", {}, new AbortController().signal);
      return { failure: null };
    }
    s.textDelta("Interactive manual run succeeded.");
    return { failure: null };
  });

  const waitCompletion = (chatId: string) =>
    new Promise<{ status: string; error?: string; stoppedFor?: unknown }>((resolve) => {
      const off = onRunCompleted((info) => {
        if (info.chatId === chatId) {
          off();
          resolve(info);
        }
      });
    });

  const t0 = Date.now();
  const { task: timedOutTask, chat: stallChat } = runScheduledTaskNow(LOCAL_USER, task.id, {
    manual: false,
    timeoutMs: 50,
  });
  const stalledResult = await waitCompletion(stallChat.id);
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 1500, `expected timeout to unwind promptly, took ${elapsedMs}ms`);
  assert.equal(stalledResult.status, "error");
  assert.equal(timedOutTask.lastRunStatus, "error");

  const stallAssistant = state.messages[stallChat.id]?.find((m) => m.role === "assistant");
  assert.equal(stallAssistant?.error?.stage, "Held during startup · 0 steps ran");
  assert.ok(stallAssistant?.error?.hint && stallAssistant.error.hint.length > 0);
  assert.equal(stallAssistant?.error?.secondaryAction, "schedules");

  const savedTranscript = state.transcripts[stallChat.id] as { role?: string; content?: unknown }[] | undefined;
  assert.equal(savedTranscript?.length, 1);
  assert.equal(savedTranscript?.[0]?.role, "user");
  assert.equal(savedTranscript?.[0]?.content, "Summarize morning emails");

  // Unstall sandbox and retry manually -> resumes cleanly with "continue".
  stallCodeStatus = false;
  const doneAfterContinue = waitCompletion(stallChat.id);
  assert.deepEqual(retry(LOCAL_USER, stallChat.id), { ok: true });
  assert.equal((await doneAfterContinue).status, "done");
  assert.equal(seenRetries[0]?.type, "continue");
  assert.deepEqual(seenRetries[0]?.transcriptRoles, ["user"]);

  // Simulate legacy startup-timeout chat with empty transcript -> retry chooses "prompt".
  const lastMsg = state.messages[stallChat.id]?.at(-1);
  assert.ok(lastMsg);
  lastMsg.status = "error";
  lastMsg.parts = [];
  lastMsg.error = { title: "Scheduled task timed out", detail: "Timed out", action: "retry", secondaryAction: "schedules" };
  state.transcripts[stallChat.id] = [];
  const doneAfterPromptRetry = waitCompletion(stallChat.id);
  assert.deepEqual(retry(LOCAL_USER, stallChat.id), { ok: true });
  assert.equal((await doneAfterPromptRetry).status, "done");
  assert.equal(seenRetries[1]?.type, "prompt");

  // 4. Integration: unattended stopForApproval sets ChatMessage.stoppedFor matching task.stoppedFor,
  // and retry() strips the dangling trailing assistant/toolCall message before retrying.
  turnBehavior = "needs-approval";
  const { task: approvalTask, chat: approvalChat } = runScheduledTaskNow(LOCAL_USER, task.id, { manual: false });
  const approvalDone = await waitCompletion(approvalChat.id);
  assert.equal(approvalDone.status, "stopped");
  assert.equal(approvalTask.lastRunStatus, "needs-approval");
  const approvalAssistant = state.messages[approvalChat.id]?.find((m) => m.role === "assistant");
  assert.ok(approvalAssistant?.stoppedFor);
  assert.deepEqual(approvalAssistant.stoppedFor, approvalTask.stoppedFor);

  turnBehavior = "ok";
  const doneAfterApprovalRetry = waitCompletion(approvalChat.id);
  assert.deepEqual(retry(LOCAL_USER, approvalChat.id), { ok: true });
  assert.equal((await doneAfterApprovalRetry).status, "done");
  const lastRetry = seenRetries.at(-1);
  assert.equal(lastRetry?.type, "continue");
  assert.deepEqual(lastRetry?.transcriptRoles, ["user"]);

  await reqJson("DELETE", `/api/schedules/${task.id}`);
});

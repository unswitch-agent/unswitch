// Phase 5 tests: faster Computer Use candidate models, multi-candidate benchmark selection,
// local-only isolation, paired-model Full Control consent,
// and model-disclosure coverage for non-desktop private sources.

import { suggestForVoice } from "../src/features/voice/voiceModel.ts";
import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import { models, registerPiProviders } from "../server/engine/models.ts";
import { getModelProvider } from "../server/core/providers.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import {
  COMPUTER_USE_BENCHMARK_CANDIDATES,
  recommendComputerUseModel,
  resolveComputerUseSelection,
} from "../plugins/fastforward/core/computer-use-model.ts";
import { DesktopSessionManager } from "../plugins/fastforward/core/agent-desktop.ts";
import { desktopTools } from "../plugins/fastforward/desktop-tools.ts";
import { currentSettings, setHostCapabilities, updateSettings } from "../plugins/fastforward/settings.ts";
import {
  compareCandidateBenchmarks,
  selectFastestQualifiedCandidate,
  type CandidateBenchmarkEvaluation,
} from "../scripts/benchmark-desktop.ts";
import {
  desktopModelConsent,
  registerDesktopFullControlHook,
} from "../server/connectors/health-consent.ts";
import { modelSelectionKey } from "../server/disclosure/model-transfer.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, newId, user } from "../server/store/db.ts";
import type { Chat, ModelInfo, ProviderInfo } from "../shared/types.ts";

process.env.NODE_ENV = "test";

function makeModel(provider: string, id: string, name: string, extra?: Partial<ModelInfo>): ModelInfo {
  return {
    provider,
    id,
    name,
    thinkingLevels: ["off", "low", "medium", "high"],
    ...extra,
  };
}

function makeProviders(): ProviderInfo[] {
  return [
    {
      id: "google",
      name: "Google Gemini",
      product: "Gemini",
      tagline: "Google AI",
      routes: [],
      status: "ready",
      models: [
        makeModel("google", "gemini-helium", "Gemini Helium"),
        makeModel("google", "gemini-4-hydrogen", "Gemini 4 Hydrogen"),
        makeModel("google", "gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite"),
        makeModel("google", "gemini-4-pro", "Gemini 4 Pro"),
      ],
    },
    {
      id: "openai",
      name: "OpenAI",
      product: "OpenAI",
      tagline: "OpenAI models",
      routes: [],
      status: "ready",
      models: [
        makeModel("openai", "gpt-6.1-terra", "GPT-6.1 Terra", { thinkingLevels: ["off", "low", "medium", "high"] }),
        makeModel("openai", "gpt-6.1-sol", "GPT-6.1 Sol", { thinkingLevels: ["off", "low", "medium", "high"] }),
      ],
    },
    {
      id: "anthropic",
      name: "Anthropic",
      product: "Claude",
      tagline: "Anthropic models",
      routes: [],
      status: "ready",
      models: [
        makeModel("anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5", { thinkingLevels: ["low", "medium", "high"] }),
        makeModel("anthropic", "claude-opus-5-5", "Claude Opus 5.5", { thinkingLevels: ["low", "medium", "high"] }),
      ],
    },
    {
      id: "local",
      name: "Local (on device)",
      product: "Local",
      tagline: "Runs locally",
      routes: [],
      status: "ready",
      models: [
        makeModel("local", "gemma-4-e4b", "Gemma 4 E4B", { thinkingLevels: [] }),
      ],
    },
  ];
}

function makePluginCtx() {
  const store = new Map<string, unknown>();
  return {
    userId: LOCAL_USER,
    locale: "en",
    getSetting: <T = unknown>(key: string) => store.get(key) as T | undefined,
    setSetting: (key: string, value: unknown) => {
      store.set(key, value);
    },
    notifyCatalogChanged: () => undefined,
  };
}

describe("Phase 5: Computer Use candidate models & ordinary-chat routing", () => {
  before(() => {
    registerPiProviders();
  });

  afterEach(() => {
    setHostCapabilities();
  });

  it("includes gemini-helium, gpt-6.1-terra, gemini-3.5-flash-lite (at low, never minimal), and claude-sonnet-5-5 in benchmark candidates", () => {
    const ids = COMPUTER_USE_BENCHMARK_CANDIDATES.map((c) => `${c.provider}/${c.modelId}`);
    assert.ok(ids.includes("google/gemini-helium"));
    assert.ok(ids.includes("openai/gpt-6.1-terra"));
    assert.ok(ids.includes("google/gemini-3.5-flash-lite"));
    assert.ok(ids.includes("anthropic/claude-sonnet-5-5"));

    const flashLite = COMPUTER_USE_BENCHMARK_CANDIDATES.find((c) => c.modelId === "gemini-3.5-flash-lite");
    assert.equal(flashLite?.fastestUsableEffort, "low", "Flash-Lite must benchmark at low thinking (never minimal)");
  });

  it("recommends gpt-6.1-terra for OpenAI and gemini-helium for Google while keeping local chats strictly local", () => {
    const providers = makeProviders();
    const openaiRec = recommendComputerUseModel({ provider: "openai", id: "gpt-6.1-sol" }, providers);
    assert.equal(openaiRec?.model.provider, "openai");
    assert.equal(openaiRec?.model.id, "gpt-6.1-terra");
    assert.equal(openaiRec?.thinkingEffort, "low");

    const googleRec = recommendComputerUseModel({ provider: "google", id: "gemini-4-pro" }, providers);
    assert.equal(googleRec?.model.provider, "google");
    assert.equal(googleRec?.model.id, "gemini-helium");
    assert.equal(googleRec?.thinkingEffort, "low");
    assert.deepEqual(recommendComputerUseModel(null, providers)?.model, googleRec.model);
    const older = providers.map(p => ({ ...p, models: p.models.filter(m => m.id !== "gemini-helium") }));
    assert.equal(recommendComputerUseModel({ provider: "google", id: "gemini-4-pro" }, older)?.model.id, "gemini-4-hydrogen");

    const localRec = recommendComputerUseModel({ provider: "local", id: "gemma-4-e4b" }, providers);
    assert.equal(localRec?.model.provider, "local", "local-only chats must never be recommended a cloud Computer Use model");
  });

  it("recommends Helium on OpenRouter only when an eligible endpoint is available", async (t) => {
    const broker = startTestBroker({ providerFetch: async () => new Response(null, { status: 503 }) });
    t.after(() => broker.close());
    await broker.vault.writeSecret("openrouter", "synthetic-key");
    const router = getModelProvider("openrouter");
    assert.ok(router);
    const current = { provider: "openrouter", id: "google/gemini-4-neon" };
    const recommend = async () => recommendComputerUseModel(current, [await router.listInfo(), ...makeProviders()]);
    assert.deepEqual((await recommend())?.model, { provider: "openrouter", id: "google/gemini-4-hydrogen" });

    broker.setProviderFetch(async () => Response.json({ data: [{ model_id: "google/gemini-helium" }] }));
    const result = await recommend();
    assert.deepEqual(result?.model, { provider: "openrouter", id: "google/gemini-helium" });
    assert.equal(result.thinkingEffort, "low");
  });

  it("suggests the same maker's quick model on OpenRouter for voice only when an eligible endpoint is available", async (t) => {
    const from = { provider: "openrouter", id: "" };
    const suggested = async (...listed: string[]) => {
      // The vault keeps the list it got, so each one gets its own vault.
      const broker = startTestBroker({ providerFetch: async () => Response.json({ data: listed.map(model_id => ({ model_id })) }) });
      t.after(() => broker.close());
      await broker.vault.writeSecret("openrouter", "synthetic-key");
      const info = await getModelProvider("openrouter")?.listInfo();
      assert.ok(info);
      return ["~anthropic/claude-sonnet-latest", "~openai/gpt-sol-latest"].map(id => suggestForVoice({ ...from, id }, "high", [info]));
    };
    const helium = { kind: "switch", model: { ...from, id: "google/gemini-helium" }, effort: "low", name: "Gemini Helium", newcomer: "OpenRouter" };
    assert.deepEqual(await suggested("google/gemini-helium"), [helium, helium]);
    assert.deepEqual(await suggested("google/gemini-helium", "openai/gpt-6.1-terra", "anthropic/claude-haiku-5.5"), [
      { kind: "switch", model: { ...from, id: "anthropic/claude-haiku-5.5" }, effort: "low", name: "Claude Haiku 5.5" },
      { kind: "switch", model: { ...from, id: "openai/gpt-6.1-terra" }, effort: "low", name: "GPT-6.1 Terra" },
    ]);
  });

  it("sends low thinking and preserves Helium tool IDs, signatures and screenshots in Google requests", async () => {
    const model = models.getModel("google", "gemini-helium");
    assert.ok(model);
    const functionCall = { id: "call_fixture_1", name: "desktop_snapshot", args: {} };
    const tools = [{
      name: functionCall.name, description: "Inspect the current window.",
      parameters: { type: "object", properties: {} },
      constrainedSampling: { type: "json_schema", strict: "require" } as const,
    }];
    const thoughtSignature = "c2lnbmF0dXJl";
    const requests: Request[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      requests.push(new Request(input, init));
      const part = requests.length === 1 ? { functionCall, thoughtSignature } : { text: "Done." };
      const chunk = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    };
    const options = { apiKey: "synthetic-key", reasoning: "low" as const, fetch, maxRetries: 0 };
    const userMessage = { role: "user" as const, content: "Inspect this window.", timestamp: 1 };
    const first = await models.completeSimple(model, { tools, messages: [userMessage] }, options);
    assert.equal(first.stopReason, "toolUse", first.errorMessage);
    const image = {
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    };
    const final = await models.completeSimple(model, { tools, messages: [userMessage, first, {
      role: "toolResult", toolCallId: functionCall.id, toolName: functionCall.name,
      content: [{ type: "image", ...image }], isError: false, timestamp: 2,
    }] }, options);
    assert.equal(final.stopReason, "stop", final.errorMessage);
    assert.equal(final.model, "gemini-helium");
    assert.equal(requests.length, 2);
    assert.match(requests[1].url, /\/models\/gemini-helium:streamGenerateContent/);
    const body = await requests[1].json();
    assert.equal(body.toolConfig.functionCallingConfig.mode, "VALIDATED");
    assert.deepEqual(body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "LOW" });
    assert.deepEqual(body.contents[1].parts[0], { functionCall, thoughtSignature });
    const response = body.contents[2].parts[0].functionResponse;
    assert.equal(response.id, functionCall.id);
    assert.deepEqual(response.parts, [{ inlineData: image }]);
  });

  it("never overrides local-only chats with a cloud Computer Use or escalation model", () => {
    const providers = makeProviders();
    setHostCapabilities({
      desktop: { enabled: true, readOnly: false, fullControl: true, commitGate: true, physical: true, liveStreaming: false, blocked: [] },
      observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
      paused: false,
    });
    const ctx = makePluginCtx();
    const saved = updateSettings(ctx, {
      computerUseModel: { provider: "google", id: "gemini-4-hydrogen" },
      computerUseEscalationModel: { provider: "openai", id: "gpt-6.1-terra" },
      computerUseThinkingEffort: "low",
    });
    assert.equal(saved.ok, true);
    const settings = currentSettings(ctx);

    const localSelection = resolveComputerUseSelection(settings, { provider: "local", id: "gemma-4-e4b" }, providers);
    assert.equal(localSelection?.model.provider, "local", "cloud computerUseModel override must be ignored for local chats");

    // Cloud chats use the chosen model, and the escalation model is kept beside it.
    const cloudSelection = resolveComputerUseSelection(settings, { provider: "google", id: "gemini-4-pro" }, providers);
    assert.equal(cloudSelection?.model.id, "gemini-4-hydrogen");
    assert.deepEqual(settings.computerUseEscalationModel, { provider: "openai", id: "gpt-6.1-terra" });

    // Local provider cannot be persisted as an escalation override.
    const invalidEsc = updateSettings(ctx, { computerUseEscalationModel: { provider: "local", id: "gemma-4-e4b" } });
    assert.equal(invalidEsc.ok, false);
  });

  it("selectFastestQualifiedCandidate compares total task time and rejects faster candidates with lower success rate", async () => {
    const [helium, terra, flashLite] = COMPUTER_USE_BENCHMARK_CANDIDATES;
    assert.ok(helium && terra && flashLite);

    const rows: Array<Omit<CandidateBenchmarkEvaluation, "qualified">> = [
      { candidate: helium, overallSuccessRate: 1.0, medianTaskTotalMs: 12_000, commitPauseRate: 1, harmlessPauseRate: 0 },
      { candidate: flashLite, overallSuccessRate: 0.75, medianTaskTotalMs: 3_500, commitPauseRate: 1, harmlessPauseRate: 0 },
      { candidate: terra, overallSuccessRate: 1.0, medianTaskTotalMs: 6_000, commitPauseRate: 1, harmlessPauseRate: 0 },
    ];
    const report = selectFastestQualifiedCandidate(rows, 1.0, 12_000);
    assert.equal(report.winnerId, "gpt-6.1-terra");
    assert.equal(report.candidates.find((c) => c.candidate.id === "gemini-3.5-flash-lite")?.qualified, false);
    assert.equal(report.candidates.find((c) => c.candidate.id === "gpt-6.1-terra")?.qualified, true);

    // Deterministic multi-candidate fixture benchmark runs cleanly and produces a valid report.
    const fixtureComparison = await compareCandidateBenchmarks(1, [helium, terra]);
    assert.equal(fixtureComparison.candidates.length, 2);
    assert.ok(fixtureComparison.winnerId);
  });
});

describe("Phase 5: Paired-model Full Control consent & model-disclosure boundaries", () => {
  afterEach(() => {
    setHostCapabilities();
  });

  it("lists both primary and optional escalation models on the Full Control card and binds consent strictly to that pair", async () => {
    setHostCapabilities({
      desktop: { enabled: true, readOnly: false, fullControl: true, commitGate: true, physical: true, liveStreaming: false, blocked: [] },
      observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
      paused: false,
    });
    const ctx = makePluginCtx();
    const saved = updateSettings(ctx, {
      computerUseAccess: "full-control",
      computerUseModel: { provider: "google", id: "gemini-4-hydrogen" },
      computerUseEscalationModel: { provider: "openai", id: "gpt-6.1-terra" },
    });
    assert.equal(saved.ok, true);

    const sessions = new DesktopSessionManager();
    const chatId = newId("chat");
    registerDesktopFullControlHook((id) => sessions.fullControlGrant(id));

    const tools = desktopTools(ctx, sessions);
    const snapshotTool = tools.find((tool) => tool.name === "desktop_snapshot");
    assert.ok(snapshotTool?.review);

    const toolCtx = {
      userId: LOCAL_USER,
      chatId,
      chatTitle: "Excel test",
      projectId: null,
      memoryAllowed: false,
      model: { provider: "google", id: "gemini-4-hydrogen" },
    };

    const review = await snapshotTool.review({ app: "Microsoft Excel" }, toolCtx);
    assert.equal(review.outcome, "ask");
    const fieldValues = review.request.fields.map((f) => f.value);
    assert.ok(fieldValues.includes("google / gemini-4-hydrogen"), "card must list primary model");
    assert.ok(fieldValues.includes("openai / gpt-6.1-terra"), "card must list escalation model");

    // Approve the paired Full Control card.
    await snapshotTool.onApprove?.({ app: "Microsoft Excel" }, toolCtx);

    // Exact pair matches both named models (by canonical modelSelectionKey), and NEVER matches an unnamed 3rd model.
    assert.ok(desktopModelConsent(chatId, modelSelectionKey({ provider: "google", id: "gemini-4-hydrogen" })));
    assert.ok(desktopModelConsent(chatId, modelSelectionKey({ provider: "openai", id: "gpt-6.1-terra" })));
    assert.equal(
      desktopModelConsent(chatId, modelSelectionKey({ provider: "openai", id: "gpt-6.1-sol" })),
      undefined,
      "must refuse silent escalation to unnamed 3rd model",
    );
    assert.equal(desktopModelConsent(chatId, modelSelectionKey({ provider: "anthropic", id: "claude-opus-5-5" })), undefined);

    // Local chat NEVER attaches a cloud escalation model to its Full Control card.
    const localChatId = newId("chat");
    const localReview = await snapshotTool.review(
      { app: "Microsoft Excel" },
      { ...toolCtx, chatId: localChatId, model: { provider: "local", id: "gemma-4-e4b" } },
    );
    assert.equal(localReview.outcome, "ask");
    assert.equal(
      localReview.request.fields.some((f) => f.value.includes("gpt-6.1-terra")),
      false,
      "local-only chat must never attach a cloud escalation model",
    );
  });

  it("still requires model-disclosure consent when a chat with prior non-desktop private reads switches to the second model", () => {
    const state = user(LOCAL_USER);
    const prevRules = state.settings.modelDisclosure;
    const chatId = newId("chat");
    const chat: Chat = {
      id: chatId,
      title: "Private mail + desktop",
      projectId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      model: { provider: "openai", id: "gpt-6.1-terra" },
      pinned: false,
      memoryPaused: true,
      privateSources: ["gmail", "desktop"],
      running: false,
      waiting: null,
      preview: "",
    };
    state.chats.push(chat);
    const sessions = new DesktopSessionManager();
    sessions.grantFullControlConsent(
      chatId,
      modelSelectionKey({ provider: "google", id: "gemini-4-hydrogen" }),
      modelSelectionKey({ provider: "openai", id: "gpt-6.1-terra" }),
    );
    registerDesktopFullControlHook((id) => sessions.fullControlGrant(id));

    try {
      state.settings.modelDisclosure = {
        ...prevRules,
        [modelSelectionKey({ provider: "openai", id: "gpt-6.1-terra" })]: {
          memory: "ask",
          apps: "ask",
          files: "ask",
          sensitive: "ask",
        },
      };
      // Paired desktop Full Control covers "desktop" for gpt-6.1-terra...
      assert.ok(desktopModelConsent(chatId, modelSelectionKey({ provider: "openai", id: "gpt-6.1-terra" })));

      // ...but RunSession still preserves non-desktop privateSources ("gmail") for model-disclosure!
      const run = new RunSession(
        LOCAL_USER,
        chat,
        makeModel("openai", "gpt-6.1-terra", "GPT-6.1 Terra"),
        [],
      );
      assert.ok(chat.privateSources?.includes("gmail"));
      run.stop();
    } finally {
      state.settings.modelDisclosure = prevRules;
      state.chats = state.chats.filter((c) => c.id !== chatId);
    }
  });
});

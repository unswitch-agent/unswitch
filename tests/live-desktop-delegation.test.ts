import assert from "node:assert/strict";
import { test } from "node:test";
import type { Chat } from "../shared/types.ts";
import { _setBrokerClientForTest, type BrokerClient } from "../server/broker/client.ts";
import { buildGeminiLiveSetupMessage } from "../server/broker/gemini-live-protocol.ts";
import { judge } from "../server/connectors/access.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { getLiveAgentBridge, executeLiveAgentDelegation } from "../server/desktop/live-agent-bridge.ts";
import { LIVE_DESKTOP_FUNCTION_DECLARATIONS, unavailableHooks, isLiveDesktopCallAllowed } from "../server/desktop/live-stream-tools.ts";
import { registerLiveDesktopAgentBridge } from "../server/engine/live-agent-registration.ts";
import { retry } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { sanitizeMessagesForChat } from "../server/store/data-transfer-sanitize.ts";

test("Live offers no undeclared capability, app inventory or delegated desktop permission", () => {
  const setup = (allowDelegation: boolean) => JSON.stringify(buildGeminiLiveSetupMessage({
    allowDelegation, selectedApps: ["Reader"], thinkingLevel: "minimal",
    functionDeclarations: LIVE_DESKTOP_FUNCTION_DECLARATIONS, systemInstructions: "CONNECTED APPS: Fixture Mail",
  }));
  assert.doesNotMatch(setup(false), /run_agent_task|Fixture Mail|Helium/);
  const enabled = setup(true);
  assert.match(enabled, /Google Gemini Helium via run_agent_task/);
  assert.match(enabled, /Ask Google Gemini Helium to run a task/);
  assert.equal(isLiveDesktopCallAllowed({
    id: "bad", name: "run_agent_task", args: { task: "Read", allow_desktop_control: true },
  }), false);
});

test("Live proposals never prove user intent, including after a failed capture. Return sharing is independent of chat trust", async t => {
  const state = user(LOCAL_USER);
  const original = { provider: "fixture", id: "other-chat-model" };
  state.settings.defaultModel = original;
  state.settings.modelDisclosure = { sensitive: "trust", files: "allow", tools: "allow", memory: "allow" };
  state.settings.memoryEnabled = true;
  const chat: Chat = {
    id: "chat_live_delegation", title: "New chat", projectId: null, createdAt: 1, updatedAt: 1, pinned: false,
    preview: "", running: false, waiting: null, model: original, memoryPaused: false, privateSources: [],
  };
  state.chats.push(chat);
  state.transcripts[chat.id] = [{ role: "user", content: "Earlier ordinary chat", timestamp: 1 }];
  state.messages[chat.id] = [];
  const url = "https://directory.example/public";
  const task = "Read " + url;
  const answer = "The fixture has blue tulips.";
  const model = { provider: "google", id: "gemini-helium", name: "Gemini Helium" };
  const seen: { modelId: string; session: RunSession; hasPicture: boolean; request: string; content: string }[] = [];
  let failed = false;
  let deltas = 0;
  let risk = "low";
  let reviews = 0;
  const previous = _setBrokerClientForTest({ call: async (method: string) => {
    if (method === "disclosure.assess") { reviews++; return risk; }
    return false;
  } } as BrokerClient);
  t.after(() => { _setBrokerClientForTest(previous); });
  registerModelProvider({
    id: "google", displayName: "Fixture", order: 1, allModels: () => [model], modelInfo: () => model,
    listInfo: async () => ({ id: "google", name: "Google", product: "Fixture", tagline: "", routes: [], models: [model], status: "ready" }),
    verify: async () => ({ ok: true }), removeKey: async () => {},
    completeOnce: async () => { deltas++; return "{}"; },
    runTurn: async ({ session }, mode, modelId) => {
      if (!(session instanceof RunSession)) throw new Error("Expected RunSession");
      seen.push({ session, modelId, request: mode.request, content: mode.content, hasPicture: Boolean(mode.images?.length) });
      session.recordPromptSource("gmail", true);
      if (failed) return { failure: "Fixture private failure details" };
      session.textDelta(answer);
      return { failure: null };
    },
  });
  registerLiveDesktopAgentBridge();
  const capabilities = await getLiveAgentBridge()!.describeCapabilities(chat.id) ?? "";
  assert.match(capabilities, /Google Gemini Helium/);
  assert.doesNotMatch(capabilities, /Gmail|CONNECTED APPS/i);
  const run = (shareResults: boolean, includeScreen?: boolean, capture = false) => executeLiveAgentDelegation({
    chatId: chat.id, selectedApps: ["Reader"], shareResults, signal: new AbortController().signal,
    canDispatch: () => true,
    onPromptWaiting() {},
    call: { id: "one", name: "run_agent_task", args: { task, ...(includeScreen === undefined ? {} : { include_screen: includeScreen }) } },
    hooks: { ...unavailableHooks, captureFreshRedactedFrame: async () => {
      if (!capture) throw new Error("Fixture capture failure");
      return { ok: true, redacted: true, prePostVerified: true, app: "Reader", windowTitle: "Fixture", jpegBase64: "fixture-picture" };
    } },
  });
  for (const result of [await run(false), await run(false, false), await run(false, true)]) {
    assert.ok(result.ok);
    assert.doesNotMatch(JSON.stringify(result), /tulips|directory/);
  }
  assert.equal(reviews, 0);
  assert.equal(seen.length, 3);
  assert.ok(chat.privateSources?.includes("desktop"));
  assert.equal(chat.untrustedContentRead, true);
  for (const item of seen) {
    assert.equal(item.modelId, model.id);
    assert.equal(item.hasPicture, false);
    assert.equal(item.request, "");
    assert.match(item.content, /live-delegation/);
    assert.equal(item.session.ctx.userRequestText, "");
    assert.equal(item.session.ctx.memoryAllowed, false);
    assert.ok(!item.session.ctx.userPromptUrls?.length);
    assert.equal([...item.session.specs.keys()].some(key => /^(desktop_|remember|recall|schedules_|search_chats)/.test(key)), false);
    assert.equal(judge(LOCAL_USER, [{ slug: "COMPOSIO_SEARCH_FETCH_URL_CONTENT", args: { urls: [url] } }], item.session.ctx)[0]?.verdict, "ask");
  }
  assert.ok(state.messages[chat.id]!.every(m => m.role === "assistant" && m.liveDelegation?.task === task));
  const restored = sanitizeMessagesForChat(state.messages[chat.id], chat.id, new Map(), new Map(), new Set());
  assert.equal(restored.length, 3);
  assert.ok(restored.every(m => m.role === "assistant" && m.liveDelegation?.task === task && m.model?.id === model.id));
  assert.equal(chat.title, "New chat");
  assert.equal(retry(LOCAL_USER, chat.id).ok, false);
  assert.equal((await run(true, true, true)).output, answer);
  assert.equal(seen.at(-1)?.hasPicture, true);
  assert.equal(reviews, 1);
  risk = "high";
  assert.doesNotMatch((await run(true)).output, /tulips/);
  assert.equal(reviews, 2);
  failed = true;
  const failure = await run(true);
  assert.equal(failure.ok, false);
  assert.doesNotMatch(JSON.stringify(failure), /Fixture private failure details|directory|tulips/);
  assert.equal(deltas, 0);
  assert.deepEqual(chat.model, original);
  assert.deepEqual(state.transcripts[chat.id], [{ role: "user", content: "Earlier ordinary chat", timestamp: 1 }]);
  assert.doesNotMatch(JSON.stringify(state.messages[chat.id]), /fixture-picture/);
});

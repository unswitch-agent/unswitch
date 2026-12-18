// A Live session is a separate destination. Chat-model category grants and Always trust
// are deliberately never consulted when returning an answer to Gemini Live.
import { GEMINI_LIVE_MODEL } from "../broker/gemini-live-protocol.ts";
import { registerLiveAgentBridge, type LiveAgentDelegationInput, type LiveAgentDelegationResult } from "../desktop/live-agent-bridge.ts";
import { liveChatProblem } from "../desktop/live-eligibility.ts";
import { LIVE_DELEGATE_DISPLAY_NAME } from "../desktop/live-models.ts";
import { chatDisclosureEvidence } from "../disclosure/model-transfer.ts";
import { assessDisclosure } from "../disclosure/policy.ts";
import { findChat, LOCAL_USER, user } from "../store/db.ts";
import { modelCategoriesForSource, modelDisclosureBinding } from "../store/model-context.ts";
import { runDelegatedLiveTurn } from "./run.ts";

const MAX_RETURN_ANSWER_CHARS = 6_000;
const CHAT_ONLY = "The task finished. Tell the user to read the result in Unswitch.";
const FAILED = "The task could not be completed. Check Unswitch for details.";

// Fixed status on every failure path, including provider errors and cancellations.
// A truncated answer could omit a qualification, so leave large answers in chat too.
async function runLiveDelegatedTask(input: LiveAgentDelegationInput): Promise<LiveAgentDelegationResult> {
  const state = user(LOCAL_USER);
  const chat = findChat(state, input.chatId);
  const failure = { ok: false, output: FAILED, summary: "Delegation failed", isError: true };
  if (!chat || input.signal.aborted || liveChatProblem(input.chatId)) return failure;
  const result = await runDelegatedLiveTurn({
    userId: LOCAL_USER,
    chatId: input.chatId,
    task: input.task,
    screen: input.screen,
    onPromptWaiting: input.onPromptWaiting,
    signal: input.signal,
  }).catch(() => undefined);
  if (!result?.ok || input.signal.aborted) return failure;
  const done = { ok: true, output: CHAT_ONLY, summary: "Completed in Unswitch" };
  if (!input.shareResults || !result.answer || result.answer.length > MAX_RETURN_ANSWER_CHARS) return done;
  const policy = modelDisclosureBinding(state);
  const evidence = chatDisclosureEvidence(state, chat);
  if (!evidence.allowed() || evidence.sources.some(source => !modelCategoriesForSource(source))) return done;
  const risk = await assessDisclosure({
    operation: "tool-result",
    destination: "google / " + GEMINI_LIVE_MODEL,
    intent: "",
    outgoing: result.answer,
    sources: evidence.sources,
  }, false, input.signal, evidence.privateTokens).catch(() => "uncertain");
  if (risk !== "low" || input.signal.aborted || !evidence.allowed() ||
      policy !== modelDisclosureBinding(state) || liveChatProblem(input.chatId)) return done;
  return { ...done, output: result.answer };
}

export function registerLiveDesktopAgentBridge(): void {
  registerLiveAgentBridge({
    // No connection names, account identifiers or tool inventory in Live setup.
    describeCapabilities: async () => `Delegated tasks use ${LIVE_DELEGATE_DISPLAY_NAME}. No desktop, chat history, memories or schedules.`,
    runTask: runLiveDelegatedTask,
  });
}

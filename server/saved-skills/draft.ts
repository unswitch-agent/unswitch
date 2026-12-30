// Writes the first version of a skill from a chat, with one question to the chat's own model and the same privacy rules as
// any message in it. Without a model the person starts from their own messages. Nothing is saved here.
import { canBecomeSkill, MAX_SKILL_NAME, MAX_SKILL_TEXT, type SkillDraft, type SkillText } from "../../shared/saved-skills.ts";
import { asRecord } from "../../shared/record.ts";
import { translator } from "../../shared/messages.ts";
import type { ChatMessage } from "../../shared/types.ts";
import { completeOnce, firstConnectedModel, ModelConsentRequired } from "../core/providers.ts";
import { buildSkillDraftInstructions } from "../disclosure/auxiliary-input.ts";
import { effectiveChatModel, modelSelectionKey } from "../disclosure/model-transfer.ts";
import { buildConversationDigest } from "../schedules/draft.ts";
import { findChat, user } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { cleanSkill, skillProblem } from "./check.ts";

const PATIENCE = 45_000;

export class SkillDraftError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

/** Reads the model's answer. Whatever else it says is left out. */
function readAnswer(raw: string): SkillText | undefined {
  const start = raw.indexOf("{"), end = raw.lastIndexOf("}");
  if (start < 0 || end < start) return;
  let answer: Record<string, unknown> | undefined;
  try {
    answer = asRecord(JSON.parse(raw.slice(start, end + 1)));
  } catch {
    return undefined;
  }
  if (typeof answer?.name !== "string" || typeof answer.text !== "string") return;
  const { name, text } = cleanSkill({ name: answer.name, text: answer.text });
  return text ? { name: name.slice(0, MAX_SKILL_NAME).trim(), text: text.slice(0, MAX_SKILL_TEXT).trim() } : undefined;
}

/** The first line of what they asked for, cut at a word. */
function shortName(text: string): string {
  const line = text.split("\n")[0]?.replace(/\s+/g, " ").trim() ?? "";
  return line.length <= 60 ? line : line.slice(0, 60).replace(/\s+\S*$/, "");
}

function withProblem(draft: SkillText, rest: Omit<SkillDraft, "name" | "text" | "problem">): SkillDraft {
  const problem = skillProblem(draft);
  // Nobody could see what this leaves out, so there is nothing to ask about it.
  if (problem?.code === "hidden" && problem.without) return withProblem({ ...draft, text: problem.without }, rest);
  return { ...draft, ...rest, ...(problem && problem.code !== "name" ? { problem } : {}) };
}

export async function draftSkill(userId: string, chatId: string, signal?: AbortSignal): Promise<SkillDraft> {
  const state = user(userId), chat = findChat(state, chatId);
  const say = translator(state.settings.locale);
  if (!chat) throw new SkillDraftError(404, "That chat no longer exists.");
  if (!canBecomeSkill(chat)) throw new SkillDraftError(409, say("skill.notThisChat"));
  if (chat.running) throw new SkillDraftError(409, say("skill.wait"));
  const messages: ChatMessage[] = state.messages[chat.id] ?? [];
  // Once a chat has read mail, files or the web, its replies may carry what someone else wrote.
  const { digest, fallbackPrompt, userMessageCount } = buildConversationDigest(messages, 16_000, { ownWords: chat.untrustedContentRead === true });
  if (!userMessageCount) throw new SkillDraftError(400, say("skill.empty"));

  const own = cleanSkill({ name: chat.title && chat.title !== "New chat" ? shortName(chat.title) : shortName(fallbackPrompt), text: fallbackPrompt });
  const selection = () => effectiveChatModel(state, chat), before = modelSelectionKey(selection());
  const model = selection() ?? await firstConnectedModel();
  if (!model) return withProblem(own, { generated: false, reason: "no-model" });
  try {
    const timeout = AbortSignal.timeout(PATIENCE);
    const answer = readAnswer(await completeOnce(model, buildSkillDraftInstructions(state.settings.locale), `<conversation>\n${digest}\n</conversation>`, {
      purpose: "skill-draft", userId, chat, maxTokens: 1400, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      stillAllowed: () => before === modelSelectionKey(selection()),
    }));
    if (answer) return withProblem({ ...answer, name: answer.name || own.name }, { generated: true });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof ModelConsentRequired) return withProblem(own, { generated: false, reason: "privacy" });
    console.warn("[skills] A draft could not be written:", scrubLogMessage(error));
  }
  return withProblem(own, { generated: false, reason: "failed" });
}

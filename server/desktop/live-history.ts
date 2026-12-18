import {
  LIVE_DESKTOP_HISTORY_LIMIT, LIVE_DESKTOP_ISSUES,
  type ChatMessage, type LiveDesktopActivity, type LiveDesktopHistory, type LiveDesktopIssue,
} from "../../shared/types/chat.ts";
import { emit, findChat, LOCAL_USER, newId, touchChat, user } from "../store/db.ts";
import type { LiveDesktopToolExecOutcome, LiveToolName } from "./live-stream-tools.ts";

// This is also the allowlist for chat history. Never copy a model-supplied name,
// tab title, arguments, transcript, raw error or snapshot into the activity log.
const ACTIONS = {
  desktop_list_windows: "list", desktop_snapshot: "inspect", desktop_look: "look", desktop_find: "find",
  desktop_select_cell: "selectCell", desktop_click: "click", desktop_type: "type", desktop_fill_fields: "fill",
  desktop_press: "press", desktop_scroll: "scroll", desktop_act_batch: "batch", desktop_switch_app: "switchApp",
  run_agent_task: "delegate",
} satisfies Record<LiveToolName, LiveDesktopActivity["action"]>;

/** Trusted guidance is kept separate from untrusted screen and tool output. */
export function liveFailureGuidance(step: LiveDesktopActivity): string | undefined {
  switch (step.issue) {
    case "changed":
      return step.action === "tab"
        ? "The tab reference changed. No permission was denied. Use desktop_list_windows once to find the intended tab again. Never replay the old click."
        : "The target changed. Inspect the current window before using a new reference. This is not a permission denial.";
    case "commit": return "Stop here. Leave this step to the user. Do not retry or use another method.";
    case "unverifiedControl": return "Live could not verify the control. Report any steps already completed and stop. Do not retry or change permissions.";
    case "cellNotFound": return "No unique Excel cell matched. Nothing was clicked. Ask the user to make the cell visible and confirm its address. Do not guess coordinates or type.";
    case "protected":
      return "This target or shortcut is protected. For another browser tab use desktop_list_windows and its verified tab ref. Never operate the Unswitch tab.";
    case "unselected": return "This app is outside the session. Use only exact selected app names or the listed window and tab refs.";
    case "invalid": return "Check the tool name and declared arguments. No permission was denied.";
    case "declined": return "The action was not approved. Do not retry.";
    case "failed":
    case "unavailable": return "Report the failed step. No specific missing permission was confirmed.";
    default: return;
  }
}

export class LiveHistory {
  readonly id = newId("msg");
  private readonly history: LiveDesktopHistory = { steps: [], omitted: 0 };
  private readonly chat;

  constructor(chatId: string) {
    this.chat = findChat(user(LOCAL_USER), chatId);
  }

  get last() { return this.history.steps.at(-1); }

  record(name: string, outcome: Pick<LiveDesktopToolExecOutcome, "ok" | "tabSwitch" | "tabAttempt" | "targetChanged" | "issue">) {
    const action = outcome.tabSwitch || outcome.tabAttempt ? "tab" :
      Object.hasOwn(ACTIONS, name) ? ACTIONS[name as LiveToolName] : "unknown";
    const issue: LiveDesktopIssue | undefined = outcome.ok ? undefined :
      LIVE_DESKTOP_ISSUES.find(code => code === outcome.issue) ?? (outcome.targetChanged ? "changed" : "failed");
    const step: LiveDesktopActivity = { action, at: Date.now(), ...(issue ? { issue } : {}) };
    this.history.steps.push(step);
    if (this.history.steps.length > LIVE_DESKTOP_HISTORY_LIMIT) {
      this.history.steps.shift();
      this.history.omitted++;
    }
    return step;
  }

  /** One display-only message per completed session. No replay or memory input. */
  finish(): void {
    const chat = this.chat;
    if (!chat) return;
    const state = user(LOCAL_USER);
    if (findChat(state, chat.id) !== chat) return;
    const messages = state.messages[chat.id] ??= [];
    const message: ChatMessage = {
      id: this.id, chatId: chat.id, role: "assistant", createdAt: Date.now(), status: "done",
      liveDesktop: this.history,
    };
    messages.push(message);
    emit(LOCAL_USER, { type: "message.upsert", chatId: chat.id, message });
    touchChat(LOCAL_USER, chat, {
      updatedAt: message.createdAt,
      ...(chat.title === "New chat" ? { title: "Live Desktop" } : {}),
    });
  }
}

// Who sees an open question of the broker, and whose answer to it counts.
import type { DispatchChoice, DispatchPermission, LivePermission } from "../../shared/dispatch-permissions.ts";
import type { LiveReviewer } from "./live-owner-leases.ts";

/** Who signed an answer: which paired browser, and whether it runs on this computer. */
export type Answerer = { browserId?: string; local?: boolean };
/** `live`: a task that Live Desktop delegated asks. Only the tab that started Live may see and answer that.
 * It is set as the request arrives, so if the tab goes away before the question comes up, nobody else gets to see it. */
export type Question = { permission: DispatchPermission; live?: LiveReviewer };

export type PermissionUI = {
  /** Everyone gets `permission`. `live` has the full question for the one tab it belongs to, and `permission` then stands in for it. */
  changed: (permission: DispatchPermission | null, live?: LivePermission) => void;
  live?: (chatId: string | undefined) => LiveReviewer | undefined;
  /** Stops sound and pictures to Live while a question of its own is open. */
  holdLive?: (pending: boolean) => void;
  reviewForTest?: (permission: DispatchPermission) => Promise<DispatchChoice>;
};

/** What every paired device may know about the open question. */
export function shownToAll(question: Question | undefined): DispatchPermission | null {
  if (!question) return null;
  const { permission: { id, chatId }, live } = question;
  return live ? { id, provider: "Unswitch", purpose: "Live", category: "Live Desktop", chatId, hidden: true } : question.permission;
}

/** Live is paused before anyone hears of a question of its own, and goes on once that is answered. */
export function announce(ui: PermissionUI, question: Question | undefined): void {
  const { live, permission } = question ?? {};
  ui.holdLive?.(live !== undefined);
  ui.changed(shownToAll(question), live && permission && { browserId: live.browserId, owner: live.owner, sessionId: live.sessionId, permission });
}

/** `owner` is the token that only the page with Live's own event stream has. */
export function mayAnswer({ permission, live }: Question, action: unknown, owner: unknown, by: Answerer): action is DispatchChoice {
  if (action !== "once" && action !== "always" && action !== "deny") return false;
  if (permission.onceOnly && !permission.changes && action === "always") return false;
  if (live) return by.local === true && by.browserId === live.browserId && owner === live.owner && live.valid();
  return !permission.computer || action === "deny" || by.local === true;
}

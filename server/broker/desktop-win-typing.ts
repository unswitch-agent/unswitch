import type { ADResult } from "../desktop/agent-desktop-parse.ts";
import { scrubCardNumbers } from "../desktop/guardrails.ts";
import type { LIVE_TARGET_NOTICES } from "../desktop/window-title.ts";
import type { WinLiveFailure, WinLiveInspection } from "./win-host-bridge.ts";

/** The launcher takes at most 200 characters at once. Between two parts a stop takes effect and the focus is checked again. */
const PART_CHARS = 160;
const MAX_TYPED_CHARS = 10_000;
/** Deep enough for web apps. agent-desktop stops at 10 levels by default, and chat boxes often sit below 25. */
export const WIN_SNAPSHOT_DEPTH = "50";

export interface WinTypingHost {
  /** The focused control, read by the launcher. */
  inspect(): Promise<WinLiveInspection | WinLiveFailure>;
  type(text: string, toEnd: boolean, focusedId: string): Promise<{ ok: true } | WinLiveFailure>;
  focusRef(ref: string): Promise<ADResult>;
  /** Check newline commits on the actual destination after changing focus. */
  checkCommit(): Promise<string | undefined>;
  stale(notice: keyof typeof LIVE_TARGET_NOTICES): never;
}

export type WinTypingResult =
  /** Not a page editor, so giving the box a new value is enough and replaces what it holds. */
  | { outcome: "set-value" }
  | { outcome: "typed"; chars: number; keptText: boolean }
  | { outcome: "blocked"; immediateResult: string }
  | { outcome: "failed"; code: string; message: string };

function parts(text: string): string[] {
  const out: string[] = [];
  let part = "";
  for (const char of text) {
    if (part.length + char.length > PART_CHARS) {
      out.push(part);
      part = "";
    }
    part += char;
  }
  return part ? [...out, part] : out;
}

const FAILURES: Record<string, string> = {
  SECURE_FIELD: "Refused typing into a password or secure field.",
  KEYS_HELD: "A modifier key such as Ctrl or Shift is being held down. Release it, then try again.",
  INPUT_BLOCKED: "Windows blocked the keystrokes.",
  INSPECTION_FAILED: "Could not check which field has the keyboard focus.",
};
const NOT_IN_FRONT = new Set(["WINDOW_MISMATCH", "WINDOW_NOT_FOUND", "WINDOW_OFF_SPACE"]);

/**
 * Types with real keystrokes in one verified Live window. With a ref it first moves the focus into that field.
 * Without one it types where the focus already is, for boxes that show up on screen but not as a control.
 */
export async function typeInWinLiveWindow(
  host: WinTypingHost,
  raw: string,
  field?: { ref: string; label?: string },
): Promise<WinTypingResult> {
  const text = raw.replace(/\r\n?/g, "\n");
  if (!text || text.length > MAX_TYPED_CHARS || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text)) {
    return { outcome: "failed", code: "INVALID_ARGS", message: `Type between 1 and ${MAX_TYPED_CHARS} ordinary characters.` };
  }
  const inspectionFailed = (code = "INSPECTION_FAILED"): WinTypingResult => {
    if (NOT_IN_FRONT.has(code)) return host.stale("unfocused");
    return { outcome: "failed", code: "BLOCKED_ACTION", message: FAILURES[code] ?? FAILURES.INSPECTION_FAILED! };
  };
  const before = await host.inspect();
  if (!before.ok) return inspectionFailed(before.errorCode);
  if (!before.focused || before.dialogOpen) return host.stale("unfocused");
  if (before.focusedIsSecure) return inspectionFailed("SECURE_FIELD");
  if (field) {
    const focused = await host.focusRef(field.ref);
    if (!focused.ok) {
      if (["STALE_REF", "SNAPSHOT_NOT_FOUND", "ELEMENT_NOT_FOUND"].includes(focused.errorCode ?? "")) return host.stale("changed");
      return inspectionFailed();
    }
  }
  const now = field ? await host.inspect() : before;
  if (!now.ok) return inspectionFailed(now.errorCode);
  if (!now.focused || now.dialogOpen) return host.stale("unfocused");
  if (now.focusedIsSecure) return inspectionFailed("SECURE_FIELD");
  if (now.focusedIsSecure !== false || !now.focusedId || !now.focusedText) return inspectionFailed();
  if (field?.label && scrubCardNumbers(now.focusedLabel ?? "").trim() !== field.label.trim()) return host.stale("changed");
  const blocked = await host.checkCommit();
  if (blocked) return { outcome: "blocked", immediateResult: blocked };
  if (field && now.focusedText === "plain") return { outcome: "set-value" };
  const keptText = now.focusedText === "rich";
  const toEnd = Boolean(field && keptText && now.focusedId !== before.focusedId);
  let typed = 0;
  for (const part of parts(text)) {
    const sent = await host.type(part, toEnd && typed === 0, now.focusedId);
    if (!sent.ok) {
      if (typed === 0 && !sent.partial && NOT_IN_FRONT.has(sent.errorCode)) return host.stale("unfocused");
      const reason = FAILURES[sent.errorCode] ?? "The window changed or could not be checked.";
      const progress = typed || sent.partial
        ? ` About ${typed} of ${text.length} characters were typed. Check the box before typing again.`
        : " Nothing was typed.";
      return { outcome: "failed", code: sent.errorCode === "SECURE_FIELD" ? "BLOCKED_ACTION" : "ACTION_FAILED", message: reason + progress };
    }
    typed += part.length;
  }
  return { outcome: "typed", chars: typed, keptText };
}

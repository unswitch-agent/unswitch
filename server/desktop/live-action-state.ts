import { cleanText, scrubCardNumbers } from "./guardrails.ts";

/** What one Live window shows after an action. Labels only: field contents are never part of it. */
export interface LiveActionState {
  title: string;
  focused: boolean;
  dialogOpen: boolean;
  /** Secure Input is on, so nothing about the focused field was read. */
  passwordFocused: boolean;
  field?: { role: string; label: string };
}

/** Validate a broker reply. Anything unexpected means the state is unknown, never that the action worked. */
export function parseLiveActionState(raw: unknown): LiveActionState | null {
  if (!raw || typeof raw !== "object" || !("title" in raw) || typeof raw.title !== "string" || !raw.title) return null;
  if (!("focused" in raw) || !("dialogOpen" in raw) || !("passwordFocused" in raw)) return null;
  const { title, focused, dialogOpen, passwordFocused } = raw;
  if (typeof focused !== "boolean" || typeof dialogOpen !== "boolean" || typeof passwordFocused !== "boolean") return null;
  const field = "field" in raw ? raw.field : undefined;
  const named = field && typeof field === "object" && "role" in field && "label" in field &&
    typeof field.role === "string" && typeof field.label === "string"
    ? { role: field.role, label: field.label }
    : undefined;
  return { title, focused, dialogOpen, passwordFocused, ...(named ? { field: named } : {}) };
}

export function describeLiveActionState(state: LiveActionState): string {
  const clean = (text: string, max: number) => scrubCardNumbers(cleanText(text, max));
  const parts = [`Window now: "${clean(state.title, 120)}"${state.focused ? "" : " (not in front)"}.`];
  if (state.dialogOpen) parts.push("A dialog is open in it.");
  if (state.passwordFocused) parts.push("A password field is active. Ask the user to type it.");
  else if (state.field) {
    const role = clean(state.field.role.replace(/^AX/, ""), 40).toLowerCase();
    const label = clean(state.field.label, 60);
    parts.push(`Focus: ${role}${label ? ` "${label}"` : ""}.`);
  }
  return parts.join(" ");
}

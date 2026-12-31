// Pure shared helpers for Phase 4 interruptible local voice barge-in while desktop actions run.
// Security invariant: barge-in audio can ONLY stop or redirect work — it NEVER approves anything.

import type { Part } from "./types.ts";

/** Standalone stop/cancel utterances in every language of the app. */
const STOP_PHRASES = new Set([
  // English
  "stop",
  "cancel",
  "abort",
  "halt",
  "stop it",
  "stop that",
  "stop now",
  "please stop",
  "wait stop",
  "hold on stop",
  "cancel that",
  "cancel it",
  // Portuguese (pt-BR)
  "parar",
  "pare",
  "para",
  "cancelar",
  "cancele",
  "cancela",
  "pare agora",
  "para agora",
  "por favor pare",
  "pare por favor",
  "pode parar",
  "chega",
  // Bulgarian (bg)
  "спри",
  "стоп",
  "откажи",
  "прекрати",
  "спри веднага",
  "моля спри",
  "спри моля",
  "отмени",
  // French (fr)
  "arrête", "arrete", "arrêtez", "arretez", "arrêter", "arrête ça", "arrête-toi", "arrête tout", "arrête maintenant", "arrête s'il te plaît", "arrêtez s'il vous plaît",
  "stoppe", "annule", "annulez", "annuler", "annule ça", "ça suffit",
  // German (de)
  "stopp", "stoppe", "stoppen", "stopp jetzt", "sofort stopp", "bitte stopp", "stopp bitte", "anhalten", "halt an", "aufhören", "hör auf", "hören sie auf",
  "abbrechen", "abbruch", "brich ab", "brich das ab",
  // Italian (it)
  "ferma", "fermati", "fermo", "ferma tutto", "fermalo", "fermati subito", "alt", "basta", "basta così", "smetti", "smettila", "interrompi", "annulla", "annullare",
  // Spanish (es)
  "para ya", "para eso", "para todo", "por favor para", "para por favor", "páralo", "detente", "detén", "deténgase", "deténlo", "alto", "cancélalo", "cancela eso", "ya basta",
]);

/** Common non-speech Whisper artifacts emitted on background noise, silence, or media audio. */
const NOISE_MARKER_RE = /^(?:\[[^\]]{1,40}\]|\([^)]{1,40}\)|[*♪♫.,!?;:\-–—…\s])+$/u;

/** Qualified `agent-desktop` element refs (`@<snap>:eN`) invalidated when `endRun` closes the session. */
const DESKTOP_REF_RE = /@[A-Za-z0-9]+:[A-Za-z0-9_-]+/g;

function normalizePhrase(raw: string): string {
  return raw
    .trim()
    .normalize("NFC")
    .toLowerCase()
    .replace(/^[.,!?;:…"'«»„“”‘’¡¿\-\s]+|[.,!?;:…"'«»„“”‘’\-\s]+$/gu, "")
    .replace(/’/g, "'")
    .replace(/\s+/g, " ");
}

/** True when a local Whisper transcript is empty or a non-speech noise marker (hold should release). */
export function isNoiseTranscript(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (NOISE_MARKER_RE.test(trimmed)) return true;
  const cleaned = normalizePhrase(trimmed);
  return cleaned.length === 0;
}

/** True only for explicit standalone stop/cancel commands, in any language of the app. */
export function isVoiceStopCommand(raw: string): boolean {
  const phrase = normalizePhrase(raw);
  if (!phrase) return false;
  return STOP_PHRASES.has(phrase);
}

/** Strips invalidated `@<snap>:eN` qualified refs before starting a fresh turn (e.g. Claude Code). */
export function stripInvalidDesktopRefs(text: string): string {
  return text.replace(DESKTOP_REF_RE, "element");
}

/** Collects concise completed desktop activity step descriptions from a streaming assistant message. */
export function summarizeCompletedDesktopSteps(parts: readonly Part[] | undefined, maxSteps = 12): string[] {
  if (!parts?.length) return [];
  const out: string[] = [];
  for (const part of parts) {
    if (part.type !== "activity") continue;
    const isDesktop = part.app === "desktop" || part.tool.startsWith("desktop_");
    if (!isDesktop) continue;
    if (part.status !== "done" && part.status !== "error") continue;
    const label = (part.label || part.tool).trim();
    const summary = part.summary?.trim();
    const line = summary && summary.toLowerCase() !== label.toLowerCase() ? `${label}: ${summary}` : label;
    if (line) out.push(line.slice(0, 140));
  }
  return out.slice(-maxSteps);
}

/**
 * Formats a voice barge-in redirection prompt combining what desktop actions already completed
 * with the user's new spoken instruction.
 */
export function buildVoiceRedirectPrompt(
  instruction: string,
  completedSteps: readonly string[],
  opts: { stripRefs?: boolean } = {},
): string {
  const cleanInstruction = instruction.trim();
  const formattedSteps = completedSteps
    .map((step) => (opts.stripRefs ? stripInvalidDesktopRefs(step) : step).trim())
    .filter(Boolean);

  if (!formattedSteps.length) {
    if (opts.stripRefs) {
      return `[The user interrupted the previous desktop run and started a redirection. Any earlier desktop element refs are no longer valid; take a fresh desktop_list_windows or desktop_snapshot if needed.]\n\n${cleanInstruction}`;
    }
    return cleanInstruction;
  }

  const refNote = opts.stripRefs
    ? "\nThe previous desktop session ended when interrupted, so earlier element refs are no longer valid; inspect the window again before using element refs."
    : "";
  const list = formattedSteps.map((s) => `- ${s}`).join("\n");
  return `[The user interrupted while desktop actions were running. Already completed:\n${list}${refNote}]\n\nNew instruction from the user: ${cleanInstruction}`;
}

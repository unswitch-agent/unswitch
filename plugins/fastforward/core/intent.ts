// Task intent prompt, strict JSON parser, grounding verification, and unseen-name detection (Section 5.1).
// Pure TypeScript with zero OS dependencies.

import { buildEpisodeSearchText, type Episode, findScreenShowing, normalizeAlphaNum } from "./episode.ts";
import { cleanText } from "../../../server/desktop/guardrails.ts";

export interface GuessField {
  name: string;
  value: string;
  screen?: number;
}

export interface IntentGuess {
  brief: string;
  task: string;
  confidence: number;
  source: string;
  destination: string;
  doneWhen: string;
  data: GuessField[];
  screens: number[];
  alternative: string;
}

export interface GroundedIntentResult {
  guess: IntentGuess;
  /** Field names whose values failed screen grounding and were cleared. */
  removed: string[];
  /** Capitalized/numeric words in `task` not found anywhere in the recorded episode. */
  unseenNames: string[];
  /** True when confidence < 0.5 or unseen names were detected. */
  uncertain: boolean;
  /** Display title (prefixed with "Not sure: " when uncertain). */
  displayTitle: string;
}

/**
 * Deliberately contains ZERO worked examples so small/fast models cannot hallucinate or copy
 * example names, companies, or tasks (Section 5.1).
 */
export const INTENT_SYSTEM_PROMPT = `You observe a short chronological sequence of a person's recent desktop screens and actions. The person paused partway through a workflow so an assistant can take over and finish the entire job.

Your goal is to extrapolate the COMPLETE end-to-end action the person intends to accomplish — not merely summarize or wrap up the partial steps they already did.

Return ONLY one valid JSON object matching this exact schema (no markdown fences, no commentary):
{
  "brief": "Actionable instructions for an assistant to finish the whole intended job: state the full end-to-end goal, briefly note what the person already started so it is not duplicated, and clearly specify all remaining fields, items, or steps to complete",
  "task": "Entire intended end-to-end job in 12 words or fewer starting with a verb",
  "confidence": 0.0,
  "from": "Source app/window/document or empty string",
  "where": "Destination app/window/page or empty string",
  "done_when": "Visible completion state once the entire intended job is finished, not just the partial start",
  "data": [
    { "name": "Field label", "value": "Exact text copied verbatim from a screen", "screen": 1 }
  ],
  "screens": [1, 2],
  "alternative": "Alternative reading of their broader intent, or empty string"
}

Rules:
- Treat the recorded actions as the beginning of a larger task. Look across all screens — including source material on earlier screens and remaining unfilled fields, items, or next steps visible on the destination screen — to infer the whole action the person wants completed. Never narrow "task", "brief", or "done_when" to only what was already typed or clicked.
- In "data", extract ALL relevant verbatim details visible across the screens that are needed to finish the entire job (especially remaining details not yet entered in the destination), not only the piece the person already started.
- Extrapolate the scope of the intended task and remaining steps, but stay strictly grounded on facts: only use concrete names, dates, numbers, and text that actually appear on the screens or in the recorded actions. Never guess or invent missing values; if remaining fields or steps require details not shown on the captured screens, do not fabricate them in "data" — note in "brief" what remaining information still needs to be looked up or filled in.
- Every item in "data" must contain exact verbatim text from the cited screen number.
- When redacted keyframe images are attached alongside the screen text, use them for visual layout, icons, button/toggle states, selected rows, and click targets (a red ring marks where the person clicked), while preferring the OCR text for exact verbatim strings in "data". Password fields appear masked in black.
- Set "confidence" between 0.0 and 1.0 honestly; use < 0.5 when the screens are ambiguous or unrelated.
- Keep "task" concrete, action-oriented, focused on the complete intended job, and 12 words or fewer.`;

function parseJsonObjectString(candidate: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(candidate.trim());
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function scanBalancedJsonObjects(text: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  let restarts = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"" && depth > 0) {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        const parsed = parseJsonObjectString(text.slice(start, i + 1));
        if (parsed) {
          found.push(parsed);
          if (found.length >= 20) break;
        }
        start = -1;
      }
    }
    if (i === text.length - 1 && depth > 0 && start !== -1 && restarts < 32) {
      restarts++;
      i = start;
      depth = 0;
      inString = false;
      escaped = false;
      start = -1;
    }
  }
  return found;
}

function pickPreferredIntentObject(candidates: readonly Record<string, unknown>[]): Record<string, unknown> | null {
  const withTask = candidates.find((obj) => typeof obj.task === "string" && obj.task.trim().length > 0);
  return withTask ?? candidates[0] ?? null;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const direct = parseJsonObjectString(trimmed);
  if (direct) return direct;

  // Try greedy outermost fence first so embedded ``` inside JSON string values cannot truncate the object.
  const firstFence = trimmed.match(/```(?:json)?\s*\n?/i);
  if (firstFence && firstFence.index !== undefined) {
    const bodyStart = firstFence.index + firstFence[0].length;
    const lastFence = trimmed.lastIndexOf("```");
    if (lastFence > bodyStart) {
      const greedy = parseJsonObjectString(trimmed.slice(bodyStart, lastFence));
      if (greedy) return greedy;
    }
  }

  const fenceCandidates: Record<string, unknown>[] = [];
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const parsed = parseJsonObjectString(match[1]);
    if (parsed) fenceCandidates.push(parsed);
  }
  if (fenceCandidates.length > 0) return pickPreferredIntentObject(fenceCandidates);

  return pickPreferredIntentObject(scanBalancedJsonObjects(trimmed));
}

/** Parses and sanitizes a model's JSON intent response with all length/count limits from Section 5.1. */
export function parseIntentGuess(raw: string): IntentGuess | null {
  const obj = extractJsonObject(raw);
  if (!obj) return null;

  const strField = (key: string, max: number) => (typeof obj[key] === "string" ? cleanText(obj[key] as string, max) : "");
  const task = strField("task", 120);
  if (!task) return null;

  const rawConf = typeof obj.confidence === "number" ? obj.confidence : Number(obj.confidence);
  const confidence = Number.isFinite(rawConf) ? Math.min(1, Math.max(0, rawConf)) : 0.5;

  const rawData = Array.isArray(obj.data) ? obj.data : [];
  const data: GuessField[] = [];
  for (const item of rawData.slice(0, 25)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? cleanText(rec.name, 40) : "";
    const value = typeof rec.value === "string" ? cleanText(rec.value, 400) : "";
    const screenNum = typeof rec.screen === "number" && Number.isInteger(rec.screen) && rec.screen >= 1 ? rec.screen : undefined;
    if (!name) continue;
    data.push({ name, value, ...(screenNum ? { screen: screenNum } : {}) });
  }

  const rawScreens = Array.isArray(obj.screens) ? obj.screens : [];
  const screens = [...new Set(rawScreens.map((s) => Number(s)).filter((n) => Number.isInteger(n) && n >= 1))].slice(0, 12);

  return {
    brief: strField("brief", 1500).replace(/(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.)[^\s<>]+/gi, "").replace(/\s+/g, " ").trim(),
    task,
    confidence,
    source: strField("from", 120) || strField("source", 120),
    destination: strField("where", 80) || strField("destination", 80),
    doneWhen: strField("done_when", 320) || strField("doneWhen", 320),
    data,
    screens,
    alternative: strField("alternative", 120),
  };
}

/**
 * Flags capitalized words after index 0 or digit-containing tokens (len >= 3, stripping possessive 's)
 * in `task` that never appear anywhere in the recorded episode (Section 5.1).
 */
export function detectUnseenNames(task: string, episode: Episode): string[] {
  const searchText = episode.searchText ?? buildEpisodeSearchText(episode);
  const hayNorm = normalizeAlphaNum(searchText);
  const hayLower = searchText.toLowerCase();

  const words = task.split(/\s+/).filter(Boolean);
  const unseen: string[] = [];
  const seenFlagged = new Set<string>();

  for (let i = 0; i < words.length; i++) {
    const stripped = words[i]
      .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "")
      .replace(/['\u2019]s$/i, "");
    const norm = normalizeAlphaNum(stripped);
    if (norm.length < 3) continue;
    const isCapitalizedLater = i > 0 && /^[A-Z]/.test(stripped);
    const hasDigit = /\d/.test(stripped);
    if (!isCapitalizedLater && !hasDigit) continue;

    if (!hayLower.includes(stripped.toLowerCase()) && !hayNorm.includes(norm)) {
      if (!seenFlagged.has(norm)) {
        seenFlagged.add(norm);
        unseen.push(stripped);
      }
    }
  }
  return unseen;
}

/**
 * Deduplicates `data` by normalized name, verifies every non-empty value against the actual recorded
 * screens (clearing hallucinated values to "" and recording them in `removed`), and checks for unseen names.
 */
export function verifyIntentGrounding(guess: IntentGuess, episode: Episode): GroundedIntentResult {
  const deduped: GuessField[] = [];
  const seenNames = new Set<string>();
  const removed: string[] = [];

  for (const field of guess.data) {
    const key = normalizeAlphaNum(field.name);
    if (!key || seenNames.has(key)) continue;
    seenNames.add(key);

    if (!field.value) {
      deduped.push({ name: field.name, value: "" });
      continue;
    }

    const verifiedScreen = findScreenShowing(episode, field.value, field.screen);
    if (verifiedScreen === null) {
      removed.push(field.name);
      deduped.push({ name: field.name, value: "" });
    } else {
      deduped.push({ name: field.name, value: field.value, screen: verifiedScreen });
    }
  }

  const verifiedGuess: IntentGuess = { ...guess, data: deduped };
  const unseenNames = detectUnseenNames(verifiedGuess.task, episode);
  const uncertain = verifiedGuess.confidence < 0.5 || unseenNames.length > 0;
  const displayTitle = uncertain && !/^not sure:/i.test(verifiedGuess.task) ? `Not sure: ${verifiedGuess.task}` : verifiedGuess.task;

  return {
    guess: verifiedGuess,
    removed,
    unseenNames,
    uncertain,
    displayTitle,
  };
}

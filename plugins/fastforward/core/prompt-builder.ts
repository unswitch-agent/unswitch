// Converts a verified, grounded IntentGuess into an editable, ready-to-run Unswitch chat prompt.
// Pure TypeScript with zero OS dependencies.

import type { ComputerUseModelSelection } from "./computer-use-model.ts";
import type { GroundedIntentResult, GuessField } from "./intent.ts";

export interface FastForwardProposal {
  id: string;
  createdAt: number;
  sourceMode: "observer" | "accessibility-fallback";
  screenCount: number;
  eventCount: number;
  keyframeCount?: number;
  title: string;
  task: string;
  brief: string;
  confidence: number;
  source: string;
  destination: string;
  doneWhen: string;
  /** Only verified (screen-grounded) data fields with non-empty values. */
  data: GuessField[];
  /** Field names stripped because they could not be verified on recorded screens. */
  removedFields: string[];
  unseenNames: string[];
  uncertain: boolean;
  alternative: string;
  /** Ready-to-edit prompt pre-filled in Unswitch's composer. */
  prompt: string;
  /** Optional prepared prompt for the alternative interpretation. */
  alternativePrompt?: string;
  /** Resolved Computer Use execution model & thinking effort to select when this prompt is placed. */
  computerUseSelection?: ComputerUseModelSelection;
}

/**
 * Formats a concise, natural, human-editable Unswitch prompt from the verified intent and data fields.
 * Intentionally readable so the user can tweak a word or hit Enter immediately.
 */
export function buildPreparedPrompt(opts: {
  task: string;
  brief?: string;
  source?: string;
  destination?: string;
  doneWhen?: string;
  data: GuessField[];
}): string {
  const lines: string[] = [];
  lines.push(opts.task.trim());

  if (opts.brief?.trim() && opts.brief.trim().toLowerCase() !== opts.task.trim().toLowerCase()) {
    lines.push("", opts.brief.trim());
  }

  const contextLines: string[] = [];
  if (opts.source?.trim()) contextLines.push(`- From: ${opts.source.trim()}`);
  if (opts.destination?.trim()) contextLines.push(`- Destination: ${opts.destination.trim()}`);
  if (opts.doneWhen?.trim()) contextLines.push(`- Done when: ${opts.doneWhen.trim()}`);
  if (contextLines.length) {
    lines.push("", ...contextLines);
  }

  const grounded = opts.data.filter((d) => d.value.trim().length > 0);
  if (grounded.length) {
    lines.push("", "Details from my screen:");
    for (const field of grounded) {
      lines.push(`- ${field.name}: ${field.value}`);
    }
  }

  return lines.join("\n");
}

export function createFastForwardProposal(
  id: string,
  grounded: GroundedIntentResult,
  meta: { sourceMode: "observer" | "accessibility-fallback"; screenCount: number; eventCount: number; keyframeCount?: number },
): FastForwardProposal {
  const { guess, removed, unseenNames, uncertain, displayTitle } = grounded;
  const verifiedData = guess.data.filter((d) => d.value.trim().length > 0);

  const prompt = buildPreparedPrompt({
    task: guess.task,
    brief: guess.brief,
    source: guess.source,
    destination: guess.destination,
    doneWhen: guess.doneWhen,
    data: verifiedData,
  });

  const alternativePrompt = guess.alternative
    ? buildPreparedPrompt({
        task: guess.alternative,
        source: guess.source,
        destination: guess.destination,
        data: verifiedData,
      })
    : undefined;

  return {
    id,
    createdAt: Date.now(),
    sourceMode: meta.sourceMode,
    screenCount: meta.screenCount,
    eventCount: meta.eventCount,
    ...(meta.keyframeCount && meta.keyframeCount > 0 ? { keyframeCount: meta.keyframeCount } : {}),
    title: displayTitle,
    task: guess.task,
    brief: guess.brief,
    confidence: guess.confidence,
    source: guess.source,
    destination: guess.destination,
    doneWhen: guess.doneWhen,
    data: verifiedData,
    removedFields: removed,
    unseenNames,
    uncertain,
    alternative: guess.alternative,
    prompt,
    alternativePrompt,
  };
}

import type { BackgroundGoal } from "@shared/types";

const NEXT_STEP_PREFIX_RE = /^(?:next step|next|próximo passo|proximo passo|следваща стъпка|étape suivante|prochaine étape|nächster schritt|prossimo passo|passaggio successivo|siguiente paso|próximo paso|remaining|waiting on)\s*:\s*(.+)$/i;

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Extracts one crisp line describing the immediate next step for a goal card.
 * Prefers the structured `goal.nextStep` field, falling back cleanly for legacy goals.
 */
export function extractGoalNextStep(goal: BackgroundGoal): string | null {
  if (goal.nextStep?.trim()) return singleLine(goal.nextStep);

  const progress = goal.progress?.trim() ?? "";
  if (progress) {
    const lines = progress.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (const line of lines) {
      const stripped = line.replace(/^[-*•]\s*/, "");
      const match = NEXT_STEP_PREFIX_RE.exec(stripped);
      if (match?.[1]?.trim()) return singleLine(match[1]);
    }
  }

  if (goal.steps.length > 0 && goal.completedSteps < goal.steps.length) {
    const current = goal.steps[goal.completedSteps]?.trim();
    if (current) return singleLine(current);
  }

  if (progress) {
    const firstLine = progress.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
    const firstSentence = firstLine.split(/(?<=[.!?])\s+/)[0]?.trim() || firstLine;
    if (firstSentence) return singleLine(firstSentence);
  }

  return null;
}

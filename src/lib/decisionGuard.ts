// Successive cards can appear beneath the same pointer or immediately after a spoken decision.
// Bind click cooldown to the containing view (so replacing a card cannot turn a double-click into
// two decisions) and bind spoken-decision deduplication to the specific card ID (so clicking a
// different card right after speaking still acts immediately).
const lastDecision = new WeakMap<Element, number>();
let lastSpokenPart: { partId: string; at: number } | null = null;

const COOLDOWN_MS = 700;

export function recordDecisionAction(partId?: string): void {
  if (!partId) return;
  lastSpokenPart = { partId, at: performance.now() };
}

export function clearDecisionAction(partId: string): void {
  if (lastSpokenPart?.partId === partId) lastSpokenPart = null;
}

export function acceptDecisionClick(button: HTMLElement, partId?: string): boolean {
  const view = button.closest('[data-decision-view], [role="dialog"], main') ?? button.ownerDocument.body;
  const now = performance.now();
  const previous = lastDecision.get(view);
  if (previous !== undefined && now - previous < COOLDOWN_MS) return false;
  if (partId && lastSpokenPart?.partId === partId && now - lastSpokenPart.at < COOLDOWN_MS) return false;
  lastDecision.set(view, now);
  return true;
}

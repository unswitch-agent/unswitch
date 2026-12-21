// Independent specification of the two gates a connector change can hit: the
// action permission and the disclosure check on what it sends. When both are
// missing, one card offers both. Flagged data is the exception: it can only earn
// trust, never an action permission. No production imports. Each step is a fresh
// interactive chat.
export type Kind = "write" | "send" | "share" | "invite" | "delete";
export type Approval = "standing" | "sensitive" | "once";
export type Source = "none" | "own" | "foreign";
/** The outgoing-data check while the destination is untrusted. "matched" means it holds a known private value. */
export type Check = "low" | "uncertain" | "high" | "matched";
/**
 * `publishes`: other people can see the result, for example a calendar event or a message in a shared folder.
 * `text`: the request has free text that could hold a private value.
 */
export type Change = { kind: Kind; approval: Approval; publishes: boolean; text: boolean };
export type Context = { source: Source; check: Check };
export type Answer = "deny" | "voice" | "once" | "always";
export type Grants = { action: boolean; trust: boolean };
export type Step = "restart" | "revoke-action" | "revoke-trust" | (Context & { answer: Answer });
export const none: Grants = { action: false, trust: false };

const sources: Source[] = ["none", "own", "foreign"];
const checks: Check[] = ["low", "uncertain", "high"];
/** A matched value always comes from another source, so it only occurs with one. */
export const contexts = ({ text }: Pick<Change, "text">): Context[] => [
  ...sources.flatMap(source => checks.map(check => ({ source, check }))), ...(text ? [{ source: "foreign", check: "matched" } as const] : []),
];

/** Private context leaving in this change needs a decision before any classifier runs. */
function sharesContext({ kind, publishes }: Change, source: Source): boolean {
  if (source === "none") return false;
  if (publishes || kind === "send" || kind === "share") return true;
  return source === "foreign" && kind !== "delete";
}

export type Offer = Approval | "disclosure-trust" | "standing+trust" | "sensitive+trust";

/** The one choice on the card, or undefined when the change runs without a card. */
export function offer(change: Change, { source, check }: Context, held: Grants): Offer | undefined {
  if (change.approval === "once") return "once";
  const needsTrust = !held.trust && (check !== "low" || sharesContext(change, source));
  if (held.action) return needsTrust ? "disclosure-trust" : undefined;
  if (!needsTrust) return change.approval;
  return check === "high" || check === "matched" ? "disclosure-trust" : `${change.approval}+trust`;
}

export function transition(change: Change, held: Grants, step: Step) {
  const next = { ...held };
  if (step === "revoke-action") next.action = false;
  if (step === "revoke-trust") next.trust = false;
  if (typeof step !== "object") return { next, card: undefined, delivers: false };
  const card = offer(change, step, held);
  if (step.answer === "always" && card && card !== "once") {
    if (card !== "disclosure-trust") next.action = true;
    if (card.endsWith("trust")) next.trust = true;
  }
  return { next, card, delivers: !card || step.answer !== "deny" };
}

const same = (a: Grants, b: Grants) => a.action === b.action && a.trust === b.trust;

/** Every reachable grant state, a shortest path to it, and every step out of it. */
export function graph(change: Change) {
  const queue: { held: Grants; path: Step[]; loops: Step[]; moves: Step[] }[] = [{ held: none, path: [], loops: [], moves: [] }];
  for (const { held, path, loops, moves } of queue) {
    const steps: Step[] = ["restart", "revoke-action", "revoke-trust"];
    for (const context of contexts(change)) {
      const card = offer(change, context, held);
      // Without a card there is nothing to answer. A one-time card has no "always".
      const answers: Answer[] = !card ? ["once"] : card === "once" ? ["deny", "voice", "once"] : ["deny", "voice", "once", "always"];
      for (const answer of answers) steps.push({ ...context, answer });
    }
    for (const step of steps) {
      const { next } = transition(change, held, step);
      (same(held, next) ? loops : moves).push(step);
      if (!queue.some(q => same(q.held, next))) queue.push({ held: next, path: [...path, step], loops: [], moves: [] });
    }
  }
  return queue;
}

/** The cards an unchanged request shows when every offered "always" is chosen. */
export function alwaysWalk(change: Change, context: Context, from: Grants = none) {
  const cards: string[] = [];
  for (let held = from; cards.length < 5;) {
    const card = offer(change, context, held);
    if (!card) break;
    cards.push(card);
    if (card === "once") break;
    held = transition(change, held, { ...context, answer: "always" }).next;
  }
  return cards;
}

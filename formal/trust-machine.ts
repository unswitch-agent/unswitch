// Independent specification for a fixed, verified enrollment. No production
// imports. Each step is a fresh interactive chat, so "once" never crosses it.
export type Owner = "account" | "health" | "plugin";
type Answer = "deny" | "voice" | "once" | "always";
const answers: Answer[] = ["deny", "voice", "once", "always"];
export type Event = "restart" | "revoke-read" | "revoke-trust" |
  { sensitive: boolean; read: Answer; disclosure: Answer };
export type State = { read: boolean; trust: boolean };
export const initial = { read: false, trust: false };

function events(owner: Owner, state: State): Event[] {
  const all: Event[] = ["restart", "revoke-read", "revoke-trust"];
  for (const sensitive of [false, true]) {
    // Only branch on responses that can actually be requested. A plugin
    // read card also covers its displayed filter for this one invocation.
    for (const read of state.read ? ["once" as const] : answers) {
      const disclose = sensitive && !state.trust && read !== "deny" && (state.read || owner === "account");
      for (const disclosure of disclose ? answers : ["once" as const]) all.push({ sensitive, read, disclosure });
    }
  }
  return all;
}

export function transition(owner: Owner, state: State, event: Event) {
  const next = { ...state };
  const prompts: { kind: string; answer: Answer }[] = [];
  if (event === "revoke-read") {
    next.read = false;
    // Tightening a health read rotates its collection generation.
    if (owner === "health" && state.read) next.trust = false;
  }
  if (event === "revoke-trust") next.trust = false;
  if (typeof event === "object") {
    if (!state.read) {
      prompts.push({ kind: owner + "-read-auto", answer: event.read });
      next.read = event.read === "always";
    }
    if (event.sensitive && !state.trust && (state.read || owner === "account") && !prompts.some(p => p.answer === "deny")) {
      prompts.push({ kind: "disclosure-trust", answer: event.disclosure });
      next.trust = event.disclosure === "always";
    }
  }
  return { prompts, next, deliveries: Number(typeof event === "object" && !prompts.some(p => p.answer === "deny")) };
}

// Breadth-first to a fixed point, including self-loops. Keep a shortest
// witness from the empty grant set for every reachable source state.
export function graph(owner: Owner) {
  const queue: { state: State; path: Event[] }[] = [{ state: initial, path: [] }];
  const edges: Event[][] = [];
  for (const { state, path } of queue) {
    for (const event of events(owner, state)) {
      const witness = [...path, event];
      edges.push(witness);
      const { next } = transition(owner, state, event);
      if (!queue.some(q => q.state.read === next.read && q.state.trust === next.trust)) {
        queue.push({ state: next, path: witness });
      }
    }
  }
  return { states: queue.length, edges };
}

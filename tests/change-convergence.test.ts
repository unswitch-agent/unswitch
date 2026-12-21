import assert from "node:assert/strict";
import { test } from "node:test";
import { alwaysWalk, contexts, graph, none, offer, type Change } from "../formal/change-machine.ts";
import { connect, replay, subjects, type Subject } from "./helpers/change-replay.ts";

async function walk(subject: Subject) {
  for (const context of contexts(subject.change)) {
    connect(subject);
    let held = none;
    const trace = subject.name + " " + JSON.stringify(context);
    for (const card of alwaysWalk(subject.change, context)) {
      held = await replay(subject, held, { ...context, answer: card === "once" ? "once" : "always" }, trace);
    }
    // Silent now, or the same one-time card again.
    await replay(subject, held, { ...context, answer: "once" }, trace + " settled");
  }
}

const saveable: Change[] = [
  { kind: "write", approval: "standing", publishes: false, text: true },
  ...[true, false].flatMap(publishes => (["write", "send", "share", "invite", "delete"] as const)
    .map(kind => ({ kind, approval: "sensitive" as const, publishes, text: true }))),
];

test("choosing every offered always settles any saveable change without repeating a choice", () => {
  for (const change of saveable) {
    const states = graph(change).map(s => s.held);
    assert.equal(states.length, 4);
    for (const held of states) for (const context of contexts(change)) {
      const cards = alwaysWalk(change, context, held);
      const missing = Number(!held.action) + Number(!held.trust);
      assert.ok(cards.length <= missing, JSON.stringify({ change, held, context, cards }));
      assert.equal(new Set(cards).size, cards.length, JSON.stringify({ change, held, context, cards }));
    }
  }
});

// Flagged data is the one deliberate exception: it can earn trust in the destination,
// never an action permission, so a new action still needs its own choice.
test("one always settles an identical request unless its data was flagged", () => {
  for (const change of saveable) for (const { held } of graph(change)) for (const context of contexts(change)) {
    const flagged = !held.action && !held.trust && (context.check === "high" || context.check === "matched");
    const cards = alwaysWalk(change, context, held);
    assert.equal(cards.length > 1, flagged, JSON.stringify({ change, held, context, cards }));
    if (flagged) assert.deepEqual(cards, ["disclosure-trust", change.approval]);
  }
});

test("every verified connected-app change can be saved", () => {
  for (const { name, change } of subjects) assert.notEqual(change.approval, "once", name);
});

test("a change that needs individual review never offers or saves a permanent choice", () => {
  for (const kind of ["write", "send"] as const) {
    const change: Change = { kind, approval: "once", publishes: false, text: true };
    assert.deepEqual(graph(change).map(s => s.held), [none]);
    for (const context of contexts(change)) assert.equal(offer(change, context, none), "once");
  }
});

for (const subject of subjects) {
  test("always converges as modelled for " + subject.name, () => walk(subject));
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { graph, none } from "../formal/change-machine.ts";
import { connect, replay, subjects } from "./helpers/change-replay.ts";

// One full state graph for each distinct kind of change on each transport.
const representatives = new Map(subjects.toSorted((a, b) => Number(a.change.text) - Number(b.change.text)).map(s =>
  [[s.change.kind, s.change.approval, s.change.publishes ? "publishes" : "private", s.tool].join("/"), s] as const));
for (const [key, subject] of representatives) {
  test("exhaustive change graph for " + key, async t => {
    const states = graph(subject.change);
    assert.equal(states.length, 4);
    let steps = 0;
    for (const { path, loops, moves } of states) {
      // Steps that leave the grants alone run back to back, so none may leak into the next.
      for (const branch of [loops, ...moves.map(step => [step])]) {
        connect(subject);
        let held = none;
        for (const step of [...path, ...branch]) {
          held = await replay(subject, held, step, JSON.stringify({ subject: subject.name, path, step }));
        }
        steps += branch.length;
      }
    }
    t.diagnostic(states.length + " states, " + steps + " edges");
  });
}

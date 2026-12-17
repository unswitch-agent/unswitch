import assert from "node:assert/strict";
import { it } from "node:test";
import { renderSnapshotTree, type ADNode } from "../server/desktop/agent-desktop-parse.ts";
import { describeLiveActionState, parseLiveActionState } from "../server/desktop/live-action-state.ts";
import { describeLiveView, sameLiveView } from "../server/desktop/live-frames.ts";
import { LIVE_TARGET_NOTICES, liveTargetNotice, sameWindowDocument } from "../server/desktop/window-title.ts";

it("window titles match through status text but never across pages or documents", () => {
  const page = (a: string, b: string) => sameWindowDocument(a, b, "Google Chrome", true);
  const file = (a: string, b: string) => sameWindowDocument(a, b, "TextEdit", false);
  for (const [a, b] of [
    ["Orders - Google Chrome", "Orders"],
    ["(2) Orders - Google Chrome", "(13) Orders - Google Chrome"],
    ["Inbox (3) - alex@example.test - Mail - Google Chrome", "Inbox (4) - alex@example.test - Mail - Google Chrome"],
    ["Song - Audio playing - Google Chrome", "Song - Google Chrome"],
    ["Orders - Memory Saver - Google Chrome", "Orders - Google Chrome"],
    ["Orders - Google Chrome – Work", "Orders - Google Chrome"],
    ["Orders - Google Chrome - Personal", "Orders - Google Chrome"],
    ["Orders - Google Chrome — Personal", "Orders - Google Chrome"],
  ] as const) assert.ok(page(a, b), `${a} / ${b}`);
  for (const [a, b] of [
    ["Orders - Google Chrome", "Payments - Google Chrome"],
    ["Order 41 - Google Chrome", "Order 42 - Google Chrome"],
    ["Order (41) - Google Chrome", "Order (42) - Google Chrome"],
    ["Orders - Google Chrome", ""],
    ["(2)", "(3)"],
  ] as const) assert.ok(!page(a, b), `${a} / ${b}`);
  assert.ok(file("Notes.txt — Edited", "Notes.txt"));
  assert.ok(!file("Notes.txt — Edited", "Plan.txt — Edited"));
  assert.ok(!file("(2) Notes.txt", "(3) Notes.txt"), "a number in a file name is part of the name");
});

it("recognises a moved window from error text and nothing else", () => {
  assert.equal(liveTargetNotice(`Broker: ${LIVE_TARGET_NOTICES.changed}`), "changed");
  assert.equal(liveTargetNotice(LIVE_TARGET_NOTICES.dialog), "dialog");
  assert.equal(liveTargetNotice("This desktop target or its permission changed."), undefined);
});

it("marks elements outside the visible window, and claims nothing when positions are unusable", () => {
  const view = { x: 100, y: 50, width: 800, height: 600 };
  const node = (id: string, y: number, height = 20): ADNode =>
    ({ ref_id: id, role: "button", name: id, bounds: { x: 120, y, width: 90, height } });
  const tree = [node("@s1:e1", 80), node("@s1:e2", 1400), node("@s1:e3", 649, 1), { ref_id: "@s1:e4", role: "button", name: "No position" }];
  const { lines, refMap } = renderSnapshotTree(tree, { view });
  assert.deepEqual(lines.map((line) => line.endsWith(" [off-screen]")), [false, true, true, false]);
  assert.equal(refMap.size, 4, "off-screen elements stay usable");
  assert.ok(renderSnapshotTree(tree).lines.every((line) => !line.includes("off-screen")));
  assert.ok(renderSnapshotTree([node("@s1:e1", 2000), node("@s1:e2", 2400)], { view }).lines.every((line) => !line.includes("off-screen")));
});

it("lists a text box even after a page too long to list in full", () => {
  const rows = Array.from({ length: 900 }, (_, i): ADNode => ({ ref_id: `@s1:e${i}`, role: "link", name: `Message ${i}` }));
  const boxes = Array.from({ length: 40 }, (_, i): ADNode => ({ role: "group", children: [{ ref_id: `@s1:b${i}`, role: "textfield", name: `Box ${i}` }] }));
  const { lines, refMap } = renderSnapshotTree([...rows, ...boxes]);
  assert.equal(lines.length, 370);
  assert.match(lines[350]!, /@s1:b0 textfield "Box 0"/);
  assert.ok(refMap.has("@s1:b0") && !refMap.has("@s1:e350"));
});

it("treats an unexpected window state as unknown and describes a valid one without field contents", () => {
  for (const raw of [undefined, null, {}, [], "ok", { title: "Page" }, { title: "", focused: true, dialogOpen: false, passwordFocused: false },
    { title: "Page", focused: "yes", dialogOpen: false, passwordFocused: false }]) {
    assert.equal(parseLiveActionState(raw), null);
  }
  const state = parseLiveActionState({
    title: "Page", focused: false, dialogOpen: false, passwordFocused: false,
    field: { role: "AXTextField", label: "Card 4111 1111 1111 1111", value: "secret" }, extra: "ignored",
  });
  assert.ok(state);
  const text = describeLiveActionState(state);
  assert.match(text, /^Window now: "Page" \(not in front\)\. Focus: textfield "Card \[number\]"\.$/);
  assert.match(describeLiveActionState({ ...state, passwordFocused: true }), /password field is active/);
});

it("describes what the model can see, and why it cannot", () => {
  const orders = { app: "Google Chrome", title: "Orders - Google Chrome", inFront: true };
  assert.equal(describeLiveView(orders), 'The live picture now shows Google Chrome, window "Orders - Google Chrome".');
  assert.match(describeLiveView({ ...orders, inFront: false }), /user is in a different window/);
  assert.match(describeLiveView({ paused: "redaction_unverified" }), /^No live picture right now: the password check/);
  assert.match(describeLiveView({ paused: "anything_else" }), /could not be captured/);
  assert.ok(sameLiveView(orders, { ...orders, title: "(3) Orders - Google Chrome" }));
  assert.ok(sameLiveView(orders, { app: orders.app, title: orders.title }));
  assert.ok(!sameLiveView(orders, { ...orders, title: "Payments - Google Chrome" }));
  assert.ok(!sameLiveView(orders, { paused: "unavailable" }));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { fromDockview, groupsOf, movePanel, panelsOf, toDockview, type LayoutNode, type Side } from "../layout.ts";
import { defaultValues, evaluate, money, setValue, VENUE_COST, type Recipe } from "../recipe.ts";

const START: LayoutNode = { kind: "split", direction: "row", sizes: [0.4, 0.6], children: [
  { kind: "group", id: "group-1", panels: ["chat"], active: "chat" },
  { kind: "split", direction: "column", sizes: [0.5, 0.5], children: [
    { kind: "group", id: "group-2", panels: ["plan", "ideas"], active: "plan" },
    { kind: "group", id: "group-3", panels: ["cost"], active: "cost" },
  ] },
] };
const TITLES = { chat: "Chat", plan: "Plan", ideas: "Ideas", cost: "Venue cost" };

test("the recipe gives the totals from the proposal", () => {
  const totals = (guests: number) => {
    const { metrics } = evaluate(VENUE_COST, setValue(VENUE_COST, defaultValues(VENUE_COST), "guests", guests));
    return [money(metrics.amount ?? 0, "EUR"), money(metrics.left ?? 0, "EUR")];
  };
  assert.deepEqual(totals(18), ["€948", "€252"]);
  assert.deepEqual(totals(24), ["€1,104", "€96"]);
});

test("a control refuses values outside its range or off its step", () => {
  const values = defaultValues(VENUE_COST);
  for (const bad of [5, 37, 18.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => setValue(VENUE_COST, values, "guests", bad));
  assert.throws(() => setValue(VENUE_COST, values, "amount", 1));
});

test("a recipe cannot loop, overflow, reach outside its names or run another operation", () => {
  const values = defaultValues(VENUE_COST);
  const derived = (steps: unknown[]) => ({ ...VENUE_COST, derived: steps, bindings: [], outputs: {} }) as Recipe;
  for (const steps of [
    [{ id: "a", op: "add", args: ["derived.b"] }, { id: "b", op: "add", args: ["derived.a"] }],
    [{ id: "a", op: "add", args: ["derived.a"] }],
    [{ id: "a", op: "add", args: ["constructor"] }],
    [{ id: "a", op: "constructor", args: [] }],
    [{ id: "a", op: "multiply", args: Array(12).fill("inputs.roomMinor") }],
  ]) assert.throws(() => evaluate(derived(steps), values));
});

test("every move keeps every panel once and leaves a tidy tree", () => {
  const tidy = (node: LayoutNode): boolean => node.kind === "group" ? node.panels.includes(node.active)
    : node.children.length > 1 && Math.abs(node.sizes.reduce((a, b) => a + b, 0) - 1) < 1e-9 &&
      node.children.every(child => tidy(child) && !(child.kind === "split" && child.direction === node.direction));
  const all = panelsOf(START);
  let trees: LayoutNode[] = [START];
  for (let depth = 0; depth < 2; depth++) {
    trees = trees.flatMap(tree => all.flatMap(id => all.filter(target => target !== id).flatMap(target =>
      (["left", "right", "above", "below", "tabs"] as Side[]).map(side => movePanel(tree, id, side, target)))));
    for (const tree of trees) {
      assert.deepEqual(panelsOf(tree).toSorted(), all.toSorted());
      assert.equal(new Set(groupsOf(tree).map(group => group.id)).size, groupsOf(tree).length);
      assert.ok(tidy(tree), JSON.stringify(tree));
    }
  }
  assert.equal(trees.length, 3600);
});

test("a layout survives the trip through Dockview's format, and nothing extra comes back", () => {
  const near = (node: LayoutNode): unknown => node.kind === "group" ? node : { ...node, sizes: node.sizes.map(size => size.toFixed(2)), children: node.children.map(near) };
  for (const tree of [START, movePanel(START, "cost", "above", "chat"), movePanel(START, "chat", "tabs", "cost"),
    { kind: "group", id: "group-1", panels: ["chat", "plan"], active: "plan" } as LayoutNode]) {
    const saved = toDockview(tree, 1200, 800, TITLES);
    const extra = { ...saved, panels: { ...saved.panels, chat: { ...saved.panels.chat!, contentComponent: "evil", params: { url: "https://example.test" } } } };
    assert.deepEqual(near(fromDockview(extra)!), near(tree));
  }
});

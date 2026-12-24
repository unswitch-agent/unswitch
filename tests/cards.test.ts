import assert from "node:assert/strict";
import { test } from "node:test";
import { validateTile } from "@unswitch/cards/tiles";
import { answerTile, fileTile, formatCardValue, readableMarkdown } from "../shared/cards.ts";
import type { Artifact } from "../shared/types/chat.ts";
import type { VisualSpec } from "../shared/types/visual.ts";

const file = (rest: Partial<Artifact> & Pick<Artifact, "kind">): Artifact => ({ id: "a", chatId: "c", title: "Runway", createdAt: 0, ...rest });
const visual = (...elements: [type: string, props: Record<string, unknown>][]) => file({
  kind: "visual",
  visual: {
    title: "Runway",
    ui: { root: "root", elements: { root: { type: "Stack", props: {}, children: elements.map((_, i) => `e${i}`) }, ...Object.fromEntries(elements.map(([type, props], i) => [`e${i}`, { type, props }])) } },
  } as VisualSpec,
});

test("numbers read the way a chart label does", () => {
  assert.deepEqual([[950], [86_400], [1_230_000], [12, "%"], [9800, "€"], [14.2, "months"]].map(([value, unit]) => formatCardValue(value as number, unit as string)),
    ["950", "86.4k", "1.2M", "12%", "€9,800", "14.2 months"]);
});

test("Markdown becomes plain words, without its signs, tables, code or pictures", () => {
  assert.deepEqual(readableMarkdown("# Venue *shortlist*\n\n- [ ] **Casa do Rio**, see [the page](https://venue.example)\n\n| a | b |\n|---|---|\n```\nsecret()\n```\n![plan](x.png)\n2. snake_case stays"),
    { title: "Venue shortlist", text: "Casa do Rio, see the page\nsnake_case stays" });
  assert.deepEqual(readableMarkdown(""), { text: "" });
});

test("a chart wins over the numbers around it, and a missing point stays missing", () => {
  assert.deepEqual(fileTile(visual(["MetricCard", { label: "Cash", value: "€1.2M" }], ["LineChart", { title: "Months", labels: ["Oct"], series: [{ name: "Months", values: [12, null, 14.2] }] }])).content,
    { type: "chart", label: "Months", value: "14.2", points: [{ label: "Oct", value: 12 }, { value: null }, { value: 14.2 }] });
  assert.deepEqual(fileTile(visual(["MetricCard", { label: "Cash", value: "€1.2M", delta: "+4%" }])).content, { type: "number", value: "€1.2M", label: "Cash", change: "+4%" });
  assert.equal(fileTile(visual(["Section", {}])).content.type, "file");
});

test("progress always stays between nothing and all of it", () => {
  const { content } = fileTile(visual(["ProgressList", { items: [{ label: "Over", value: 9, max: 3 }, { label: "Under", value: -4 }, { label: "Empty", value: 1, max: 0 }] }]));
  assert.ok(content.type === "progress");
  assert.deepEqual(content.items.map(item => item.progress), [1, 0, 0]);
});

test("a chart whose parts point at each other still ends", () => {
  const looped = { title: "Loop", ui: { root: "a", elements: { a: { type: "Stack", props: {}, children: ["b"] }, b: { type: "Stack", props: {}, children: ["a", "gone"] } } } } as VisualSpec;
  assert.deepEqual(fileTile(file({ kind: "visual", visual: looped })).content, { type: "file", kind: "chart", title: "Loop" });
});

test("every kind of file has a tile that can be saved, even with nothing in it", () => {
  assert.deepEqual(fileTile(file({ kind: "document", markdown: "# Runway\n\nFourteen months." })).content, { type: "note", text: "Fourteen months." }, "the name beneath is not repeated");
  assert.equal(fileTile(file({ kind: "spreadsheet", rows: [["Sensor", "4 weeks"], ["", "x"]] })).content.type, "list");
  assert.deepEqual(fileTile(file({ kind: "audio", audio: { seconds: 312, bytes: 1, transcript: [] } })).content, { type: "audio", seconds: 312 });
  assert.deepEqual(fileTile(file({ kind: "file", title: "plan.PDF" })).content, { type: "file", kind: "pdf", title: "pdf" });
  for (const kind of ["visual", "document", "spreadsheet", "presentation", "audio", "file"] as const) {
    const { content } = fileTile(file({ kind }));
    assert.equal(content.type, "file");
    assert.deepEqual(validateTile(content), content);
  }
});

test("an answer becomes tasks, a list or a note, whichever it already is", () => {
  const tasks = answerTile("Here you go:\n- [x] Book the room\n- [ ] Call Maya\n- [ ] Send the plan");
  assert.ok(tasks.type === "tasks");
  assert.deepEqual(tasks.items.map(({ title, status }) => [title, status]), [["Book the room", "done"], ["Call Maya", "todo"], ["Send the plan", "todo"]]);
  assert.equal(answerTile("1. **One**\n2. Two\n3. Three").type, "list");
  const note = answerTile("Two of these matter.\n\nThe first is cost. The second is time.\n\n- Cost\n- Time");
  assert.ok(note.type === "note" && note.text.includes("- Cost"), "words around a short list are kept");
  for (const content of [tasks, note, answerTile("x".repeat(20_000)), answerTile(Array.from({ length: 900 }, (_, i) => `- Row ${i}`).join("\n"))]) assert.ok(validateTile(content));
});

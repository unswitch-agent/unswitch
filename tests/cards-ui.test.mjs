// The tile of every kind of saved file, drawn by the cards package at every size.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TILE_SIZES } from "@unswitch/cards/tiles";
import { TileFace, TileHost } from "@unswitch/cards/tiles/react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fileTile } from "../shared/cards.ts";

const file = rest => ({ id: "a", chatId: "c", title: "Runway", createdAt: 0, ...rest });
const chart = (type, props) => file({ kind: "visual", visual: { title: "Runway", ui: { root: "e", elements: { e: { type, props } } } } });

test("each file draws at each size, and what is in it is only ever text", () => {
  const files = [
    chart("LineChart", { title: "Flat", series: [{ values: [3, 3, null, 3] }] }), chart("BarChart", { bars: [{ label: "None", value: 0 }] }), chart("Section", {}),
    file({ kind: "document", markdown: "<script>alert(1)</script> and [a link](javascript:alert(1))" }), file({ kind: "document", markdown: "" }),
    file({ kind: "spreadsheet", rows: Array.from({ length: 7 }, (_, i) => [`Row ${i}`, "4 weeks"]) }), file({ kind: "presentation", slides: [{ title: "Launch review" }] }),
    file({ kind: "audio", audio: { seconds: 0, bytes: 1, transcript: [] } }), file({ kind: "file", title: "plan.pdf" }),
  ];
  for (const item of files) for (const size of TILE_SIZES) {
    const face = createElement(TileFace, { content: fileTile(item).content, size, name: "The name" });
    const html = renderToStaticMarkup(createElement(TileHost, { locale: "en", now: 0 }, face));
    assert.doesNotMatch(html, /NaN|Infinity|<script>|javascript:/, `${item.kind} ${size}`);
    assert.match(html, /The name/);
  }
});

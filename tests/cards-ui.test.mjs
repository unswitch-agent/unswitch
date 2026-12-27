// The tile of every kind of saved file, drawn by the cards package at every size, and the visuals that keep what someone types.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TILE_SIZES } from "@unswitch/cards/tiles";
import { TileFace, TileHost } from "@unswitch/cards/tiles/react";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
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

test("another draft in the same place shows its own words, and one that is being changed keeps them", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  for (const key of ["window", "document", "HTMLElement", "Element", "Node", "Event", "MutationObserver", "localStorage", "sessionStorage", "getComputedStyle"]) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: window[key] });
  }
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { validateVisualSpec } = await import("../plugins/visuals/validate.ts");
  const { VisualPanel, VisualVoice } = await import("../plugins/visuals/components/VisualRenderer.tsx");
  const draft = (id, name) => file({ id, kind: "visual", visual: validateVisualSpec({ title: `For ${name}`,
    ui: { type: "DraftCard", props: { to: [`${name}@example.test`], subject: `Hello ${name}`, body: `Dear ${name}` } } }) });
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  const shown = () => [document.querySelector(".uc-chip").textContent, document.querySelector("input").value, document.querySelector("textarea").value];
  for (const View of [VisualPanel, VisualVoice]) {
    const show = artifact => act(async () => root.render(createElement(View, { artifact })));
    await show(draft("art_ana", "ana"));
    assert.deepEqual(shown(), ["ana@example.test", "Hello ana", "Dear ana"]);
    const body = document.querySelector("textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(body, "Changed");
      body.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await show(draft("art_ana", "ana"));
    assert.equal(shown()[2], "Changed");
    await show(draft("art_ben", "ben"));
    assert.deepEqual(shown(), ["ben@example.test", "Hello ben", "Dear ben"], View.name);
  }
});

test("saves charts that open as image files", async () => {
  const { buildVisualExportBundle } = await import("../plugins/visuals/exportBundle.ts");
  const { validateVisualSpec } = await import("../plugins/visuals/validate.ts");
  const { svgs } = await buildVisualExportBundle(validateVisualSpec({ title: "Sales", ui: { type: "LineChart", props: { title: "Trend", labels: ["Jan", "Feb"], series: [{ name: "Price", hue: "blue", values: [100, 112] }] } } }));
  assert.equal(svgs.length, 1);
  // A viewer reads the file as XML, which is stricter than a web page.
  const { DOMParser } = new JSDOM("").window;
  assert.equal(new DOMParser().parseFromString(svgs[0].svg, "image/svg+xml").querySelector("parsererror")?.textContent, undefined);
});

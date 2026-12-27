// Start's tiles in the lit themes: the box that the light draws has to be where the browser puts the words. The graphics chip and the layout are pretended,
// and the library that slides tiles is the real one.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el, useRef } from "react";

const { window } = new JSDOM('<div class="scene"></div><div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
let next = null, drawn = null;
Object.assign(window, { matchMedia: () => ({ matches: false }), requestAnimationFrame: run => { next = run; return 1; }, cancelAnimationFrame: () => { next = null; } });
for (const key of ["window", "document", "Element", "HTMLElement", "HTMLIFrameElement", "Node", "Event", "CustomEvent", "MutationObserver", "AbortController", "DOMRect", "getComputedStyle", "matchMedia", "requestAnimationFrame", "cancelAnimationFrame"]) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: window[key] });
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// It draws nothing, and keeps the numbers of the boxes it was asked to draw.
const chip = { getProgramParameter: () => 1, getActiveUniform: () => null, bufferSubData: (_target, _at, slabs, _from, count) => { drawn = [...slabs.slice(0, count)]; } };
window.HTMLCanvasElement.prototype.getContext = () => new Proxy(chip, { get: (known, name) => known[name] ?? (/^[A-Z]/.test(String(name)) ? 1 : () => ({})) });

const { Room } = await import("../src/features/scene/Room.ts");
const { SLAB_NUMBERS, theLight } = await import("../src/features/scene/light.ts");
const { useFlip } = await import("@unswitch/cards/tiles/react");
const { createRoot } = await import("react-dom/client");

const W = 1000, H = 800, SIDE = 200, GAP = 8;
/** Where the page itself puts something: tiles stand side by side, and everything else fills the window. */
const placeOf = node => {
  const at = node.matches(".uc-tile") ? [...node.parentElement.children].indexOf(node) : -1;
  return at < 0 ? { x: 0, y: 0, w: W, h: H } : { x: at * (SIDE + GAP), y: 0, w: SIDE, h: SIDE };
};
// What moves by itself is seen on its way, at the first step, as it is in a browser in the same frame.
const moving = new Map();
window.Element.prototype.getAnimations = function () { return [...moving.get(this) ?? []]; };
window.Element.prototype.animate = function ([{ transform }]) {
  const all = moving.get(this) ?? moving.set(this, new Set()).get(this), one = { transform, cancel: () => all.delete(one) };
  all.add(one);
  return one;
};
window.Element.prototype.getBoundingClientRect = function () {
  const { x, y, w, h } = placeOf(this), move = [...moving.get(this) ?? []].at(-1)?.transform ?? this.style.transform;
  const [, dx = 0, dy = 0] = /translate\(([-\d.]+)px, ?([-\d.]+)px\)/.exec(move)?.map(Number) ?? [], size = Number(/scale\(([\d.]+)/.exec(move)?.[1] ?? 1);
  return new window.DOMRect(x + dx + (/translate/.test(move) ? 0 : w * (1 - size) / 2), y + dy + (/translate/.test(move) ? 0 : h * (1 - size) / 2), w * size, h * size);
};
Object.defineProperties(window.HTMLElement.prototype, { clientWidth: { get: () => W }, clientHeight: { get: () => H }, offsetHeight: { get() { return placeOf(this).h; } } });

const Wall = ({ order }) => {
  const wall = useRef(null);
  useFlip(wall, order.join());
  return el("ul", { className: "uc-wall", ref: wall }, order.map(name => el("li", { key: name, className: "uc-tile", "data-tile": name, "data-flip": name, "data-tone": "paper" }, name)));
};
const Start = ({ order }) => el("div", { className: "pivot-view" }, el("div", { className: "above" }), el("div", { className: "pivot-pages" }, el("div", { "data-page": "start" },
  el("div", { className: "page-scroll" }, el("div", { className: "page-hold" }, el("div", { className: "page-view" }, el("div", { className: "page-held" }, el(Wall, { order })))), el("div", { className: "page-length" })))));

const $ = query => document.querySelector(query), tile = name => $(`.uc-wall > [data-tile="${name}"]`);
const root = createRoot($("#root"));
const show = order => act(async () => root.render(el(Start, { order })));
let ms = 1000;
/** Lets everything come to rest. */
const rest = () => { for (let i = 0; i < 600 && next; i++) { const run = next; next = null; run(ms += 16); } assert.equal(next, null, "nothing moves any more"); };
/** The left edge and the width of each box in the picture, from left to right. */
const boxes = () => Array.from({ length: drawn.length / SLAB_NUMBERS }, (_, i) => { const at = n => drawn[i * SLAB_NUMBERS + n], wide = at(16) * 2; return [Math.round(at(12) + W / 2 - wide / 2), Math.round(wide)]; }).toSorted(([a], [b]) => a - b);
const words = () => [...document.querySelectorAll(".uc-wall > .uc-tile")].map(node => { const { x, w } = placeOf(node); assert.match(node.style.transform, /^(none)?$/, `${node.dataset.tile} stands where the page puts it`); return [x, w]; });
const carry = (room, name) => { room.lift(tile(name)); room.carry(tile(name), 40, 30, 0.016); for (let i = 0; i < 20 && next; i++) { const run = next; next = null; run(ms += 16); } room.drop(tile(name)); };

describe("the boxes of Start's tiles", () => {
  let room;
  after(async () => { room?.dispose(); await act(async () => root.unmount()); window.close(); });

  it("stay behind their words, however often a tile is moved, and when one is added", async t => {
    await show(["notes", "chat", "files"]);
    $(".scene").append(theLight().canvas);
    room = Room.open($(".above"), "flat-3d");
    rest();
    assert.deepEqual(boxes(), words());

    for (const [i, order] of [["chat", "notes", "files"], ["chat", "files", "notes"], ["notes", "chat", "files"]].entries()) await t.test(`move ${i + 1}`, async () => {
      carry(room, "notes");
      await show(order);
      rest();
      assert.deepEqual(boxes(), words());
    });
    await t.test("one is added", async () => {
      await show(["notes", "goals", "chat", "files"]);
      rest();
      assert.deepEqual(boxes(), words());
    });
    await t.test("tiles slide by themselves again without the light", () => {
      const all = [...document.querySelectorAll(".uc-wall > .uc-tile")];
      assert.ok(all.every(node => node.animate === undefined), "not while the light moves them");
      room.dispose();
      assert.ok(all.every(node => typeof node.animate === "function"));
    });
  });
});

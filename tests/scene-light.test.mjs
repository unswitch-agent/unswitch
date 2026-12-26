// The light of the lit themes while a page scrolls. The graphics chip is pretended, so this checks what it is asked to do and in which order.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { JSDOM } from "jsdom";

const { window } = new JSDOM('<div class="scene"></div><main><div></div></main>', { url: "http://localhost/", pretendToBeVisual: true });
let next = null;
Object.assign(window, { matchMedia: () => ({ matches: false }), requestAnimationFrame: run => { next = run; return 1; }, cancelAnimationFrame: () => { next = null; } });
for (const key of ["window", "document", "HTMLElement", "MutationObserver", "AbortController", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: window[key] });
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
const { Wall } = await import("../src/features/scene/Wall.ts");

const page = document.querySelector("main"), scroller = page.firstElementChild, size = { left: 0, top: 0, width: 1000, height: 800 };
for (const node of [page, document.querySelector(".scene")]) node.getBoundingClientRect = () => size;
Object.defineProperties(scroller, { clientHeight: { value: 800 }, scrollHeight: { value: 90_000 } });

/** Scrolls by `by` pixels in each frame. Gives what happened to the picture in each one. */
function scroll(t, { screen = 2, theme = "daylight", frames = 60, by = 5, long = () => 16 } = {}) {
  window.devicePixelRatio = screen;
  const canvas = document.createElement("canvas"), done = [];
  document.querySelector(".scene").replaceChildren(canvas);
  const wall = Wall.behind({ canvas, prepare() {}, resize: (_width, _height, ratio) => done.push({ ratio }), draw: ({ rush }) => done.push({ rush }) }, page, theme);
  t.after(() => wall.dispose());
  const first = done.splice(0);
  let ms = 1000;
  const frame = (i, move) => {
    scroller.scrollTop += move;
    if (move) scroller.dispatchEvent(new window.Event("scroll"));
    ms += long(i);
    const run = next;
    next = null;
    run?.(ms);
    return done.splice(0);
  };
  return { ratio: first.find(({ ratio }) => ratio)?.ratio, moving: Array.from({ length: frames }, (_, i) => frame(i, by)), rest: () => Array.from({ length: 400 }, (_, i) => frame(i, 0)) };
}
const ratios = frames => frames.flat().flatMap(({ ratio }) => ratio ?? []);

describe("the light while a page scrolls", () => {
  beforeEach(() => { next = null; scroller.scrollTop = 0; });

  it("never leaves an empty picture on the screen when it gets less sharp", t => {
    const { moving } = scroll(t, { long: () => 25 });
    for (const [i, steps] of moving.entries()) assert.ok(steps.length && !("ratio" in steps.at(-1)), `frame ${i} ends with a painted picture`);
    assert.deepEqual(ratios(moving), [1], "a slow device gets a less sharp light, once");
  });

  it("stays sharp when only a few frames are late", t => {
    assert.deepEqual(ratios(scroll(t, { frames: 120, long: i => i % 24 < 5 ? 120 : 16 }).moving), []);
  });

  it("covers whole pixels of any screen, so edges don't shimmer", t => {
    for (const screen of [1, 1.25, 1.5, 2, 2.2, 2.5, 2.625, 3, 3.5]) for (const long of [16, 40]) {
      const { ratio, moving } = scroll(t, { screen, frames: 200, long: () => long });
      for (const each of [ratio, ...ratios(moving)]) {
        assert.ok(Math.abs(screen / each - Math.round(screen / each)) < 1e-9, `${each} on a screen of ${screen}`);
        assert.ok(each >= 1, `${each} on a screen of ${screen} is sharp enough`);
      }
    }
  });

  it("softens the sun on tiles that rush past in Daylight, and brings it back at rest", t => {
    const { moving, rest } = scroll(t, { by: 30 });
    assert.ok(moving.at(-1).at(-1).rush > 0.95);
    assert.equal(rest().flat().at(-1).rush, 0);
    assert.equal(next, null, "nothing is drawn while nothing moves");
    assert.ok(scroll(t, { by: 1 }).moving.at(-1).at(-1).rush < 0.1, "a slow scroll keeps the light as it is");
    assert.equal(scroll(t, { by: 30, theme: "flat-3d" }).moving.at(-1).at(-1).rush, 0);
  });
});

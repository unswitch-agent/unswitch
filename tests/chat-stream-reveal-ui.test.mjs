import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { stepScrollGlide } from "../src/features/chat/useChatScroll.ts";
import { splitStreamTokens, STREAM_REVEAL_SETTLE_MS } from "../src/features/chat/useStreamingReveal.ts";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "Element", "DocumentFragment", "HTMLElement", "Node", "NodeFilter",
    "MutationObserver", "CustomEvent", "Event", "WheelEvent", "KeyboardEvent", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  ]) {
    if (key in window) {
      Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
    }
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

it("splitStreamTokens preserves exact whitespace and word boundaries verbatim", () => {
  const sample = "Hello,  world!\nSecond\tline.";
  const tokens = splitStreamTokens(sample);
  assert.equal(tokens.map((t) => t.value).join(""), sample);
  assert.deepEqual(
    tokens.filter((t) => t.isWord).map((t) => t.value),
    ["Hello,", "world!", "Second", "line."],
  );
});

it("stepScrollGlide converges smoothly without overshoot across frame rates", () => {
  // Single-frame step moves smoothly toward target and never overshoots.
  const s1 = stepScrollGlide(100, 200, 1 / 60, "stream");
  assert.ok(s1.next > 100 && s1.next < 200);
  assert.equal(s1.done, false);

  // Jump mode advances faster per frame than stream mode.
  const j1 = stepScrollGlide(100, 200, 1 / 60, "jump");
  assert.ok(j1.next > s1.next && j1.next < 200);

  // Frame-rate independence: two 120Hz steps equal one 60Hz step.
  const h1 = stepScrollGlide(100, 200, 1 / 120, "stream");
  const h2 = stepScrollGlide(h1.next, 200, 1 / 120, "stream");
  assert.ok(Math.abs(h2.next - s1.next) < 1e-6);

  // Snaps cleanly within sub-pixel epsilon.
  const near = stepScrollGlide(199.5, 200, 1 / 60, "stream");
  assert.deepEqual(near, { next: 200, done: true });
});

it("Markdown keeps non-streaming replies plain, reveals streaming words/lines without remounting prior tokens, and unwraps after settle", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Markdown } = await import("../src/features/chat/Markdown.tsx");

  const container = document.querySelector("#root");
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  // 1. Historical / non-streaming reply has zero stream-reveal wrapper spans.
  await act(async () => {
    root.render(el(Markdown, { text: "Hello **world** with `code` and [link](https://example.com).", streaming: false }));
  });
  assert.equal(container.querySelectorAll(".chat-stream-token").length, 0);
  assert.equal(container.querySelector("strong")?.textContent, "world");
  assert.equal(container.querySelector("a")?.getAttribute("href"), "https://example.com");

  // 2. Active streaming reply wraps words in .chat-stream-token with frozen delays and preserves DOM identity across deltas.
  await act(async () => {
    root.render(el(Markdown, { key: "live", text: "First two words", streaming: true }));
  });
  const initialTokens = [...container.querySelectorAll(".chat-stream-token")];
  assert.deepEqual(initialTokens.map((n) => n.textContent), ["First", "two", "words"]);
  const firstSpan = initialTokens[0];
  const thirdSpan = initialTokens[2];
  const thirdDelayBefore = thirdSpan.style.animationDelay;

  // Append a new delta including bold text, a link, and a fenced code block.
  const expanded = "First two words **bold** [docs](https://example.org)\n\n```ts\nconst a = 1;\nconst b = 2;\n```";
  await act(async () => {
    root.render(el(Markdown, { key: "live", text: expanded, streaming: true }));
  });
  const nextTokens = [...container.querySelectorAll(".chat-stream-token")];
  // Prior words kept the exact same DOM elements and frozen animationDelay (no re-blurring).
  assert.equal(nextTokens[0] === firstSpan, true, "expected first streamed word DOM node to stay mounted");
  assert.equal(nextTokens[2] === thirdSpan, true, "expected third streamed word DOM node to stay mounted");
  assert.equal(nextTokens[2].style.animationDelay, thirdDelayBefore);
  assert.equal(container.querySelector("strong .chat-stream-token")?.textContent, "bold");
  assert.equal(container.querySelector("a .chat-stream-token")?.textContent, "docs");
  const codeLines = [...container.querySelectorAll("pre code .chat-stream-line")];
  assert.equal(codeLines.length, 2);
  assert.equal(codeLines[0].textContent, "const a = 1;\n");
  assert.equal(codeLines[1].textContent, "const b = 2;\n");

  // 3. Finishing stream keeps spans continuously mounted through the settle window, then unwraps cleanly.
  await act(async () => {
    root.render(el(Markdown, { key: "live", text: expanded, streaming: false }));
  });
  assert.equal(container.querySelectorAll(".chat-stream-token")[0] === firstSpan, true, "expected span to stay mounted through settle grace period");
  await act(async () => {
    await pause(STREAM_REVEAL_SETTLE_MS + 80);
  });
  assert.equal(container.querySelectorAll(".chat-stream-token").length, 0);
  assert.equal(container.querySelectorAll(".chat-stream-line").length, 0);
  assert.equal(container.querySelector("strong")?.textContent, "bold");

  // 4. Mounting mid-stream on an already-long reply skips blurring the pre-existing prefix and only animates new words.
  const longPrefix = "word ".repeat(30).trim();
  await act(async () => {
    root.render(el(Markdown, { key: "mid-stream", text: longPrefix, streaming: true }));
  });
  assert.equal(container.querySelectorAll(".chat-stream-token").length, 0);
  await act(async () => {
    root.render(el(Markdown, { key: "mid-stream", text: `${longPrefix} fresh arrival`, streaming: true }));
  });
  assert.deepEqual(
    [...container.querySelectorAll(".chat-stream-token")].map((n) => n.textContent),
    ["fresh", "arrival"],
  );
});

it("useChatScroll snaps on open, glides smoothly on streaming updates, and yields immediately when the user scrolls up", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { useChatScroll } = await import("../src/features/chat/useChatScroll.ts");

  // Run the frame queue deterministically, including browsers that round
  // scrollTop to physical pixels and can discard tiny scroll increments.
  let nextFrame = 0;
  let now = 0;
  const pending = new Map();
  t.mock.method(globalThis, "requestAnimationFrame", (callback) => {
    pending.set(++nextFrame, callback);
    return nextFrame;
  });
  t.mock.method(globalThis, "cancelAnimationFrame", (id) => pending.delete(id));
  const advance = (frames, hz = 60) => {
    for (let i = 0; i < frames && pending.size; i++) {
      now += 1000 / hz;
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback(now);
    }
  };

  let controls;
  function Harness({ chatId, loaded, contentKey }) {
    controls = useChatScroll(chatId, loaded, contentKey);
    return el("div", { ref: controls.scroller, onScroll: controls.onScroll, "data-at-bottom": String(controls.atBottom) });
  }

  const container = document.querySelector("#root");
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  await act(async () => {
    root.render(el(Harness, { chatId: "c1", loaded: true, contentKey: 1 }));
  });
  const scroller = controls.scroller.current;
  let scrollHeight = 1000;
  const clientHeight = 400;
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => clientHeight });
  let top = 0;
  Object.defineProperty(scroller, "scrollTop", { get: () => top, set: (value) => { top = Math.round(value); } });

  // Chat open / loaded snaps straight to bottom (maxTop = 600).
  await act(async () => {
    root.render(el(Harness, { chatId: "c2", loaded: true, contentKey: 1 }));
  });
  assert.equal(scroller.scrollTop, 600);
  assert.equal(controls.atBottom, true);

  // Streaming adds 120px of content -> rAF glide eases downward smoothly instead of teleporting immediately.
  scrollHeight = 1120;
  await act(async () => {
    root.render(el(Harness, { chatId: "c2", loaded: true, contentKey: 2 }));
  });
  assert.equal(scroller.scrollTop, 600);
  advance(2);
  const midTop = scroller.scrollTop;
  assert.ok(midTop > 600 && midTop < 720, `expected smooth partial glide, got ${midTop}`);

  // Upward wheel input immediately cancels the glide and releases sticky follow.
  await act(async () => {
    scroller.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -40 }));
  });
  const pausedTop = scroller.scrollTop;
  assert.equal(controls.atBottom, false);
  assert.equal(pending.size, 0);
  advance(3);
  assert.equal(scroller.scrollTop, pausedTop);

  // Subsequent streaming deltas do NOT pull the reader back down while detached.
  scrollHeight = 1300;
  await act(async () => {
    root.render(el(Harness, { chatId: "c2", loaded: true, contentKey: 3 }));
  });
  advance(3);
  assert.equal(scroller.scrollTop, pausedTop);

  // Clicking jumpToLatest re-engages and glides smoothly all the way to the new bottom (900).
  await act(async () => {
    controls.jumpToLatest();
  });
  assert.equal(controls.atBottom, true);
  advance(60);
  assert.equal(scroller.scrollTop, 900);
  assert.equal(pending.size, 0);

  scrollHeight += 120;
  await act(async () => {
    root.render(el(Harness, { chatId: "c2", loaded: true, contentKey: 4 }));
  });
  advance(120, 120);
  assert.equal(scroller.scrollTop, 1020);
  assert.equal(pending.size, 0);
});

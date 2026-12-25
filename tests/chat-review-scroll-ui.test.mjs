import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

const CHAT = "chat-fixture-1";
const BEFORE = 1000; // Height of the conversation above the card.
const END_PADDING = 24;

/** Renders real messages and cards inside the real scroll hook, with a simple one-card layout. */
async function setup(t, { view = 220, card = 600, reducedMotion = true } = {}) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  window.matchMedia = () => ({ matches: reducedMotion, addEventListener() {}, removeEventListener() {} });
  let resized = () => {};
  globalThis.ResizeObserver = window.ResizeObserver = class {
    constructor(callback) { resized = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  for (const key of ["window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLButtonElement", "Node", "NodeFilter",
    "MutationObserver", "CustomEvent", "Event", "WheelEvent", "KeyboardEvent", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const layout = { view, card, after: 0 };
  let top = 0;
  let reportedTop = 0;
  const isScroller = node => node.id === "scroller";
  const pendingCards = () => [...document.querySelectorAll("#scroller section")];
  const maxTop = () => Math.max(0, BEFORE + (pendingCards().length * layout.card || 30) + layout.after + END_PADDING - layout.view);
  const proto = window.HTMLElement.prototype;
  Object.defineProperty(proto, "clientHeight", { configurable: true, get() { return isScroller(this) ? layout.view : 0; } });
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get() { return isScroller(this) ? maxTop() + layout.view : 0; } });
  Object.defineProperty(proto, "scrollTop", {
    configurable: true,
    get() { return isScroller(this) ? top : 0; },
    set(value) { if (isScroller(this)) top = Math.min(maxTop(), Math.max(0, Math.round(value))); },
  });
  proto.getBoundingClientRect = function () {
    const index = pendingCards().indexOf(this);
    const y = index >= 0 ? BEFORE + index * layout.card - top : 0;
    const height = index >= 0 ? layout.card : isScroller(this) ? layout.view : 0;
    return { x: 0, y, top: y, left: 0, right: 0, width: 0, bottom: y + height, height, toJSON() {} };
  };

  const { createRoot } = await import("react-dom/client");
  const { useChatScroll } = await import("../src/features/chat/useChatScroll.ts");
  const { MessageView } = await import("../src/features/chat/MessageView.tsx");
  let controls;
  function Harness({ message, loaded }) {
    controls = useChatScroll(CHAT, loaded, message);
    return el("div", { id: "scroller", ref: controls.scroller, onScroll: controls.onScroll },
      el("div", null, loaded && el(MessageView, { message })));
  }
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  const settle = () => act(async () => {
    // Browsers report a scroll, including one made by the page itself, before they report a resize.
    top = Math.min(top, maxTop());
    if (top !== reportedTop) document.querySelector("#scroller").dispatchEvent(new window.Event("scroll", { bubbles: true }));
    reportedTop = top;
    resized();
  });
  return {
    layout,
    render: async (parts, loaded = true) => {
      await act(async () => root.render(el(Harness, {
        loaded, message: { id: "msg_fixture_1", chatId: CHAT, role: "assistant", createdAt: 1, status: "streaming", parts },
      })));
      await settle();
    },
    scrollTo: async value => { document.querySelector("#scroller").scrollTop = value; await settle(); },
    resize: settle,
    readFrom: async selector => { await act(async () => controls.readFrom(document.querySelector(selector))); await settle(); },
    jump: async () => { await act(async () => controls.jumpToLatest()); await settle(); },
    cardTop: () => BEFORE - top,
    top: () => top,
    end: maxTop,
    atBottom: () => controls.atBottom,
  };
}

const text = (value = "I will save it.") => ({ type: "text", id: "text_1", text: value });
const approval = (extra = {}) => ({
  type: "approval", id: "card_1", app: "notes", kind: "write", title: "Save this note?",
  fields: [{ label: "Note", value: "Trips/Plan.md" }], body: "Trip plan", canAlways: false, status: "pending", ...extra,
});
const CARDS = {
  "note approval": approval(),
  "model disclosure": approval({ app: "model-provider", kind: "read", title: "Share this chat?", body: undefined }),
  "browser review": approval({ app: "browser", title: "Submit this form?", body: undefined }),
  "connect request": { type: "connect", id: "card_1", app: "gmail", reason: "Connect Gmail to find the booking.", status: "pending" },
};
const inView = top => top >= 0 && top <= 16;

for (const [name, card] of Object.entries(CARDS)) {
  it(`a tall ${name} stops with its top in view when it arrives and when the chat opens`, async t => {
    const chat = await setup(t);
    await chat.render([], false);
    await chat.render([text()]);
    await chat.render([text(), card]);
    assert.ok(inView(chat.cardTop()), `arriving card top is at ${chat.cardTop()}`);
    assert.equal(chat.atBottom(), false);

    await chat.render([], false);
    await chat.render([text(), card]);
    assert.ok(inView(chat.cardTop()), `card top is at ${chat.cardTop()} after opening`);
  });
}

it("a card slightly taller than the view keeps its top in view", async t => {
  const chat = await setup(t, { card: 230 });
  await chat.render([text(), approval()]);
  await chat.resize();
  assert.ok(inView(chat.cardTop()), `card top is at ${chat.cardTop()}`);
});

it("a card that fits, or that has been decided, keeps the chat at the end", async t => {
  const chat = await setup(t, { view: 700 });
  await chat.render([text(), approval()]);
  assert.equal(chat.top(), chat.end());
  assert.equal(chat.atBottom(), true);

  chat.layout.view = 220;
  await chat.render([text(), approval({ status: "approved" })]);
  assert.equal(chat.top(), chat.end());
  assert.equal(chat.atBottom(), true);
});

it("a card that outgrows the view after it arrives shows its top", async t => {
  const chat = await setup(t, { view: 700 });
  await chat.render([text(), approval()]);
  chat.layout.view = 220;
  await chat.resize();
  assert.ok(inView(chat.cardTop()), `card top is at ${chat.cardTop()}`);
});

it("Jump to latest reaches the end and later updates leave it there", async t => {
  const chat = await setup(t);
  await chat.render([text(), approval()]);
  await chat.jump();
  assert.equal(chat.top(), chat.end());
  await chat.render([text("I will save it now."), approval()]);
  assert.equal(chat.top(), chat.end());
  assert.equal(chat.atBottom(), true);
});

it("a reader who scrolled away stays put, and reaching the end by hand is not undone", async t => {
  const chat = await setup(t);
  await chat.render([text()]);
  await chat.scrollTo(200);
  await chat.render([text(), approval()]);
  assert.equal(chat.top(), 200);

  await chat.scrollTo(chat.end());
  await chat.render([text("I will save it now."), approval()]);
  assert.equal(chat.top(), chat.end());
});

it("the chat follows the reply again after the card is decided", async t => {
  const chat = await setup(t);
  await chat.render([text(), approval()]);
  // The receipt and a long reply can land in one update, so no scroll event marks the change.
  chat.layout.after = 900;
  await chat.render([text(), approval({ status: "approved" }), { type: "text", id: "text_2", text: "Saved." }]);
  assert.equal(chat.top(), chat.end());
  assert.equal(chat.atBottom(), true);
});

it("deciding one tall card moves on to the top of the next one", async t => {
  const chat = await setup(t);
  await chat.render([text(), approval(), approval({ id: "card_2" })]);
  assert.ok(inView(chat.cardTop()));
  await chat.render([text(), approval({ status: "approved" }), approval({ id: "card_2" })]);
  assert.ok(inView(chat.cardTop()), `next card top is at ${chat.cardTop()}`);
  assert.equal(chat.atBottom(), false);
});

it("a card opened from another view is held at its top, and deciding it resumes the reply", async t => {
  const chat = await setup(t);
  await chat.render([text(), approval()]);
  await chat.scrollTo(200);
  await chat.readFrom("[data-pending-review]");
  assert.ok(inView(chat.cardTop()), `card top is at ${chat.cardTop()}`);
  await chat.render([text("I will save it now."), approval()]);
  assert.ok(inView(chat.cardTop()), "an update leaves the card where it is");

  chat.layout.after = 900;
  await chat.render([text(), approval({ status: "approved" }), { type: "text", id: "text_2", text: "Saved." }]);
  assert.equal(chat.top(), chat.end());
});

it("the newest message stays in sight at once when the view changes size", async t => {
  const chat = await setup(t, { view: 700, reducedMotion: false });
  await chat.render([], false);
  await chat.render([text()]);
  assert.equal(chat.top(), chat.end());
  chat.layout.view = 300;
  await chat.resize();
  assert.equal(chat.top(), chat.end(), "a resize must not wait for the glide");
});

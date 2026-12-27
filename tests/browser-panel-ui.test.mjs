import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { createInputQueue, textInputEvents, MAX_INSERT_LENGTH } from "../plugins/browser/takeover-input.ts";
import { createTouchInput } from "../plugins/browser/takeover-touch.ts";

it("keeps pointer, paste and key ordering during a slow input request and discards unsent text on disposal", async () => {
  const sent = [];
  const first = Promise.withResolvers();
  const queue = createInputQueue(async (events, signal) => {
    sent.push({ events, signal });
    if (sent.length === 1) await first.promise;
    return { accepted: true };
  }, () => assert.fail("unexpected failure"));
  const move = { kind: "mouse", action: "move", nx: 0.2, ny: 0.3 };
  queue.enqueue([{ ...move, action: "down" }], true);
  queue.enqueue([move], false);
  queue.enqueue([{ ...move, nx: 0.7 }], false);
  const sample = " ".repeat(255) + "🌱" + "z".repeat(260);
  const text = textInputEvents(sample);
  assert.ok(text.every(item => item.text.length <= 256 && item.text.isWellFormed()));
  assert.equal(text.map(item => item.text).join(""), sample);
  assert.throws(() => textInputEvents("x".repeat(MAX_INSERT_LENGTH + 1)), RangeError);
  queue.enqueue(text, true);
  queue.enqueue(textInputEvents("!"), true);
  first.resolve();
  await setImmediate();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].events, [{ ...move, nx: 0.7 }, ...textInputEvents(sample), ...textInputEvents("!")]);
  queue.enqueue(textInputEvents("unsent"), false);
  queue.dispose();
  queue.enqueue(textInputEvents("late"), true);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].signal.aborted);
});

it("adds up scrolling that waits, but never past what one step may scroll", async () => {
  const sent = [];
  const first = Promise.withResolvers();
  const queue = createInputQueue(async events => {
    sent.push(events);
    if (sent.length === 1) await first.promise;
    return { accepted: true };
  }, () => assert.fail("unexpected failure"));
  const wheel = (dy, nx = 0.5, dx = 0) => ({ kind: "wheel", nx, ny: 0.5, dx, dy });
  const key = { kind: "key", action: "press", key: "Tab" };
  queue.enqueue([wheel(10)], true);
  for (const item of [wheel(700), wheel(-100, 0.5, 5), wheel(600), wheel(1), wheel(40, 0.9), key, wheel(40, 0.9)]) queue.enqueue([item], false);
  first.resolve();
  await setImmediate();
  assert.deepEqual(sent, [[wheel(10)], [wheel(1200, 0.5, 5), wheel(1), wheel(40, 0.9), key, wheel(40, 0.9)]]);
  queue.dispose();
});

it("turns a finger into a click, a scroll or a drag", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let sent = [];
  const touch = createTouchInput((item, immediate) => sent.push([item, immediate]));
  // The site is shown at half its size on this page.
  const at = (x, y, id = 1) => ({ id, x, y, nx: x / 200, ny: y / 400, scale: 2 });
  const mouse = (action, x, y) => [{ kind: "mouse", action, nx: x / 200, ny: y / 400, button: "left", ...(action === "move" ? { buttons: 1 } : {}), clickCount: 1, modifiers: 0 }, action !== "move"];
  const wheel = (x, y, dx, dy) => [{ kind: "wheel", nx: x / 200, ny: y / 400, dx, dy }, false];
  const expect = (what, ...events) => { assert.deepEqual(sent, events, what); sent = []; };

  touch.down(at(50, 50));
  touch.move(at(54, 53));
  expect("nothing is pressed before the finger lifts");
  touch.up(at(54, 53));
  expect("a tap clicks where it began", mouse("down", 50, 50), mouse("up", 50, 50));

  touch.down(at(50, 300));
  touch.move(at(50, 280));
  touch.move(at(48, 250));
  touch.move(at(48, 250));
  touch.up(at(48, 250));
  t.mock.timers.tick(1000);
  expect("the page follows the finger, and nothing is clicked", wheel(50, 300, 0, 40), wheel(50, 300, 4, 60));

  touch.down(at(20, 20));
  t.mock.timers.tick(450);
  touch.move(at(90, 20));
  touch.up(at(100, 22));
  expect("a finger held still drags", mouse("down", 20, 20), mouse("move", 90, 20), mouse("up", 100, 22));

  touch.down(at(20, 20));
  touch.down(at(80, 80, 2));
  touch.move(at(80, 120, 2));
  touch.up(at(80, 120, 2));
  expect("a second finger is ignored");
  touch.cancel(1);
  t.mock.timers.tick(1000);
  expect("a zoom presses nothing");

  touch.down(at(20, 20));
  t.mock.timers.tick(450);
  touch.move(at(60, 20));
  touch.cancel(1);
  expect("a drag that is taken over lets go where it was", mouse("down", 20, 20), mouse("move", 60, 20), mouse("up", 60, 20));

  touch.down(at(20, 20));
  touch.dispose();
  t.mock.timers.tick(1000);
  touch.up(at(20, 20));
  expect("a changed page gets nothing from an older finger");
});

it("backs off failed hovers without losing a queued click or retrying unconfirmed input", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const move = { kind: "mouse", action: "move", nx: 0.2, ny: 0.3 };
  const click = [{ ...move, action: "down" }, { ...move, action: "up" }];
  const sent = [];
  const stalled = Promise.withResolvers();
  let warnings = 0;
  const queue = createInputQueue(async events => {
    sent.push(events);
    if (sent.length === 1) return stalled.promise;
    return { accepted: events[0].action === "down" };
  }, () => warnings++);
  queue.enqueue([move], false);
  t.mock.timers.tick(50);
  queue.enqueue([move], false);
  queue.enqueue(click, true);
  stalled.reject(new Error("lost hover response"));
  await setImmediate();
  assert.deepEqual(sent, [[move], click]);
  assert.equal(warnings, 0);
  for (let i = 0; i < 7; i++) {
    queue.enqueue([move], false);
    t.mock.timers.tick(50);
    await setImmediate();
  }
  assert.equal(warnings, 0);
  assert.ok(sent.length <= 3, "failed hover traffic should slow down");
  t.mock.timers.tick(2000);
  const before = sent.length;
  queue.enqueue([move], false);
  t.mock.timers.tick(50);
  await setImmediate();
  assert.equal(sent.length, before + 1);
  assert.deepEqual(sent.at(-1), [move], "new pointer moves still reach the site");
  const entry = textInputEvents("sample", true);
  queue.enqueue(entry, true);
  queue.enqueue(textInputEvents("not sent"), true);
  await setImmediate();
  assert.equal(warnings, 1);
  assert.equal(sent.filter(batch => batch.some(item => item.kind === "text")).length, 1);
  assert.deepEqual(sent.at(-1), entry);
  queue.dispose();
});

it("warns when a stale hover invalidates pending entry or a mixed batch fails", async () => {
  const sent = [];
  const move = { kind: "mouse", action: "move", nx: 0.4, ny: 0.5 };
  let warnings = 0;
  const queue = createInputQueue(async events => {
    sent.push(events);
    return { accepted: false, droppedReason: "page-changed" };
  }, () => warnings++);
  queue.enqueue([move], true);
  queue.enqueue(textInputEvents("discard", true), true);
  await setImmediate();
  assert.deepEqual(sent, [[move]]);
  assert.equal(warnings, 1);
  queue.enqueue([move, { kind: "wheel", nx: 0.4, ny: 0.5, dx: 0, dy: 24 }], true);
  await setImmediate();
  assert.equal(warnings, 2);
  assert.equal(sent.length, 2);
  queue.dispose();
});

it("reviews blocked assets and sends plain text only in takeover, with no implicit submit or retained password", async (t) => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of ["window", "document", "Element", "HTMLElement", "HTMLInputElement", "HTMLFormElement", "Node", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter } = await import("react-router");
  const { BrowserPanel } = await import("../plugins/browser/BrowserPanel.tsx");
  const { handleBrowserPluginEvent } = await import("../plugins/browser/useBrowserSession.ts");
  const { useApp } = await import("../src/lib/store.ts");
  let active = {
    scopeId: "demo", chatId: "browser-chat", currentUrl: "https://portal.example.test/sign-in", mode: "agent", modeEpoch: 1, docEpoch: 3,
    viewport: { width: 1280, height: 800 }, navigationEpoch: 1, approvedOrigins: ["https://portal.example.test"],
    blockedOrigins: [
      { origin: "https://blocked.example.test", reason: "Policy", hardDenied: true, resources: ["image"] },
      { origin: "https://assets.example.test", resourceParent: "https://portal.example.test", reason: "Review", hardDenied: false, resources: ["style", "script"] },
    ],
  };
  const chat = { id: active.chatId, title: "Portal" };
  const other = { id: "other-chat", title: "Another chat", browserTypingAllowed: true };
  useApp.getState().set({ chats: [other, chat] });
  const requests = [];
  const stalls = new Map();
  const defer = path => {
    const request = Promise.withResolvers();
    stalls.set(path, request);
    return request;
  };
  let stream;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const path = url.split("/").at(-1);
    const body = options.body ? JSON.parse(options.body) : {};
    requests.push({ path, body });
    if (path === "browser-chat-typing") {
      assert.equal(options.method, "PATCH");
      assert.equal(url, "/api/settings/browser-chat-typing");
    }
    const waiting = stalls.get(path);
    if (waiting) {
      stalls.delete(path);
      waiting.signal = options.signal;
      return await waiting.promise;
    }
    if (path === "status") return Response.json({ active });
    if (path === "browser-chat-typing") return Response.json({ ok: true });
    if (path === "stream") return new Response(new ReadableStream({ start(controller) {
      stream = controller;
      options.signal.addEventListener("abort", () => controller.error(new Error("Closed")), { once: true });
      controller.enqueue(new TextEncoder().encode("event: state\ndata: " + JSON.stringify({ state: active }) + "\n\n"));
    } }));
    if (path === "session-permission") active = { ...active, permissionRevision: body.revision + 1,
      ...(body.kind === "actions" ? { sessionActions: body.enabled } : { resourceOrigins: body.enabled ? [body.origin] : [] }) };
    if (path === "browser-sites") {
      assert.equal(options.method, "PATCH");
      if (body.permission === "resources") {
        active = { ...active, permissionRevision: active.permissionRevision + 1, resourceOrigins: body.enabled ? [body.origin] : [] };
      }
      return Response.json({ sites: body.enabled ? [{ origin: body.origin, permission: body.permission }] : [] });
    }
    if (path === "takeover") active = { ...active, mode: body.mode, modeEpoch: active.modeEpoch + 1, resumeTakeover: false };
    if (path === "approve-origin") active = { ...active, blockedOrigins: active.blockedOrigins.filter(b => b.origin !== body.origin) };
    if (path === "navigate") active = { ...active, navigationEpoch: active.navigationEpoch + 1,
      docEpoch: active.docEpoch + 1, currentUrl: body.url ?? active.currentUrl };
    if (path === "input") return Response.json({ accepted: true });
    return Response.json(active);
  });
  const narrow = Object.assign(new window.EventTarget(), { matches: false });
  window.matchMedia = () => narrow;
  const resize = matches => act(async () => { narrow.matches = matches; narrow.dispatchEvent(new window.Event("change")); });
  const screen = props => el(MemoryRouter, { initialEntries: ["/chat/browser-chat"] }, el(Tooltip.Provider, null, el(BrowserPanel, props)));
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  await act(async () => root.render(screen()));
  await t.test("on a narrow window the chat stays, and anything it asks brings it back", async () => {
    const say = (part, chatId = chat.id) => act(async () => useApp.setState({ messages: part ? {
      [chatId]: [{ role: "assistant", parts: [{ status: "pending", ...part }] }],
    } : {} }));
    const approval = id => ({ id, type: "approval", app: "model-provider" });
    const full = () => !!document.querySelector("aside canvas");
    const strip = () => document.querySelector("section [data-browser-open]");
    const button = label => [...document.querySelectorAll("button")].find(b => b.textContent === label);
    const open = () => act(async () => strip().click());
    const streamBefore = stream;
    await say(approval("switch"));
    assert.ok(full(), "a wide window keeps the browser alongside the chat");
    assert.equal(button("Back to chat"), undefined);
    await say(null);
    await resize(true);
    assert.equal(full(), false, "a narrow window never starts with the chat covered");
    assert.ok(strip().querySelector("canvas"), "the strip shows the page live");
    assert.match(strip().textContent, /portal\.example\.test.*Agent navigating.*Open/);
    assert.ok(document.querySelector('button[aria-label="Stop the browser"]'));
    await open();
    assert.ok(full());
    await act(async () => button("Back to chat").click());
    assert.equal(full(), false);
    for (const [name, ask] of [
      ["a model review", () => say(approval("disclosure"))],
      ["any other approval", () => say({ id: "send", type: "approval", app: "gmail" })],
      ["a connection", () => say({ id: "link", type: "connect", app: "gmail" })],
      ["a permission", () => act(async () => useApp.setState({ messages: {}, pendingPermission: { id: "ask", chatId: chat.id } }))],
      ["a chat not loaded here", () => act(async () => useApp.setState({ chats: [other, { ...chat, waiting: "approval" }] }))],
    ]) {
      await open();
      assert.ok(full());
      await ask();
      assert.equal(full(), false, name + " needs to be seen");
      await open();
      assert.ok(full(), "the page can still be looked at first");
      assert.match(document.querySelector("aside [role=status]").textContent, /The chat needs your answer/);
      await act(async () => document.querySelector("aside [role=status] button").click());
      assert.equal(full(), false);
      await act(async () => useApp.setState({ messages: {}, pendingPermission: null, chats: [other, chat] }));
      assert.equal(full(), false, "answering must not bring the browser back over the chat");
    }
    await open();
    await say(approval("elsewhere"), other.id);
    assert.ok(full(), "another chat's question leaves this browser alone");
    active = { ...active, blockedOrigins: [...active.blockedOrigins, { origin: "https://next.example.test", navigation: true, hardDenied: false, resources: [] }] };
    await act(async () => button("Back to chat").click());
    await act(async () => handleBrowserPluginEvent("session", { active }));
    assert.match(strip().textContent, /A site needs your OK/);
    active = { ...active, blockedOrigins: active.blockedOrigins.slice(0, -1) };
    await act(async () => handleBrowserPluginEvent("session", { active, takeoverPending: { scopeId: "demo", chatId: chat.id, reason: "Sign in" } }));
    assert.match(strip().textContent, /Needs you on this page/);
    await act(async () => handleBrowserPluginEvent("session", { active }));
    await say(null);
    await resize(false);
    assert.equal(full(), false, "a view that was put away stays away when the window grows");
    await act(async () => button("Show Hosted Browser").click());
    assert.ok(full());
    assert.equal(stream, streamBefore);
  });
  const canvas = document.querySelector("canvas");
  // Status and frame recovery may run between any user actions.
  const commands = () => requests.filter(r => !["status", "stream", "heartbeat"].includes(r.path));
  const inputs = () => requests.filter(r => r.path === "input").map(r => r.body);
  const paste = async (value) => {
    const event = new window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: {
      getData: type => type === "text/plain" ? value : "<b>ignored</b>",
    } });
    await act(async () => { canvas.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  const click = async (label) => {
    const button = [...document.querySelectorAll("button")].find(b => b.textContent.includes(label));
    assert.ok(button, "Missing button " + label);
    await act(async () => button.click());
  };
  assert.equal(await paste("ignored"), false);
  const typing = () => document.querySelector('[role="switch"][aria-label="Allow typing for this chat"]');
  assert.equal(typing().getAttribute("aria-checked"), "false");
  const delayed = defer("browser-chat-typing");
  await act(async () => typing().click());
  assert.deepEqual(commands().at(-1), { path: "browser-chat-typing", body: { chatId: chat.id, enabled: true } });
  assert.equal(typing().disabled, true);
  assert.match(document.querySelector("details").textContent, /Saving typing permission/);
  assert.equal(typing().getAttribute("aria-checked"), "false", "a grant needs a confirmed response or event");
  await act(async () => {
    useApp.getState().upsertChat({ ...chat, browserTypingAllowed: true });
    useApp.getState().upsertChat({ ...chat, browserTypingAllowed: false });
    delayed.resolve(Response.json({ ok: true }));
  });
  assert.equal(typing().getAttribute("aria-checked"), "false", "a late response must not undo a newer revocation");
  assert.equal(typing().disabled, false);
  const failure = defer("browser-chat-typing");
  await act(async () => typing().click());
  await act(async () => failure.resolve(Response.json({ error: "Unchanged" }, { status: 400 })));
  assert.equal(typing().getAttribute("aria-checked"), "false");
  assert.match(useApp.getState().toasts.at(-1).text, /Could not change typing permission/);
  await act(async () => typing().click());
  assert.equal(typing().getAttribute("aria-checked"), "true");
  assert.match(document.querySelector("summary").textContent, /Chat typing allowed/);
  assert.ok(commands().every(command => command.path === "browser-chat-typing"));
  await act(async () => typing().click());
  assert.deepEqual(commands().at(-1).body, { chatId: chat.id, enabled: false });
  assert.equal(useApp.getState().chats.find(c => c.id === other.id).browserTypingAllowed, true);
  await act(async () => useApp.getState().upsertChat({ ...chat, browserTypingAllowed: true }));
  assert.equal(typing().getAttribute("aria-checked"), "true", "follow changes from other paired sessions");
  const changeActions = async () => act(async () => document.querySelector('[role="switch"][aria-label^="Allow actions"]').click());
  await changeActions();
  assert.deepEqual(commands().at(-1), { path: "session-permission", body: {
    scopeId: "demo", origin: "", revision: 0, kind: "actions", enabled: true,
  } });
  assert.match(document.querySelector("summary").textContent, /Actions allowed/);
  const savedActions = () => document.querySelector('[role="switch"][aria-label^="Always let AI click"]');
  assert.equal(savedActions().getAttribute("aria-checked"), "false");
  assert.ok(savedActions().getAttribute("aria-label").includes("https://portal.example.test"));
  const actionGrant = { origin: "https://portal.example.test", permission: "actions" };
  await act(async () => savedActions().click());
  assert.deepEqual(commands().at(-1), { path: "browser-sites", body: { ...actionGrant, enabled: true } });
  assert.equal(savedActions().getAttribute("aria-checked"), "true");
  assert.match(document.querySelector("summary").textContent, /Actions allowed this session.*Actions saved for this site/);
  await changeActions();
  assert.equal(commands().at(-1).body.enabled, false);
  assert.doesNotMatch(document.querySelector("summary").textContent, /Actions allowed this session/);
  assert.match(document.querySelector("summary").textContent, /Actions saved for this site/);
  assert.equal(savedActions().getAttribute("aria-checked"), "true");
  await act(async () => savedActions().click());
  assert.deepEqual(commands().at(-1), { path: "browser-sites", body: { ...actionGrant, enabled: false } });
  assert.doesNotMatch(document.querySelector("summary").textContent, /Actions saved for this site/);
  assert.equal(savedActions().getAttribute("aria-checked"), "false");
  const assets = active.blockedOrigins;
  const destination = { origin: "https://next.example.test", navigation: true, hardDenied: false, resources: [] };
  active = { ...active, blockedOrigins: [destination] };
  await act(async () => handleBrowserPluginEvent("session", { active }));
  assert.match(document.body.textContent, /Opening another site needs approval/);
  assert.match(document.querySelector("li").textContent, /next\.example\.test.*Site resources don’t cover opening this site/);
  assert.doesNotMatch(document.body.textContent, /Allow site resources for session/);
  active = { ...active, blockedOrigins: [...assets, destination] };
  await act(async () => handleBrowserPluginEvent("session", { active }));
  await click("Review blocked sites");
  await click("Allow site resources for session");
  assert.deepEqual(commands().at(-1), { path: "session-permission", body: {
    scopeId: "demo", origin: "https://portal.example.test", revision: 2, kind: "resources", enabled: true,
  } });
  assert.match(document.querySelector("summary").textContent, /Resources allowed/);
  assert.match(document.querySelector("li").textContent, /next\.example\.test/, "a destination still needs approval");
  active = { ...active, blockedOrigins: assets };
  await act(async () => handleBrowserPluginEvent("session", { active }));
  assert.ok(!requests.some(r => r.path === "navigate"));
  const savedResources = () => document.querySelector('[role="switch"][aria-label="Always allow site resources"]');
  assert.equal(savedResources().getAttribute("aria-checked"), "false");
  await act(async () => document.querySelector('[role="switch"][aria-label^="Let https"]').click());
  await click("Always allow site resources");
  const parentGrant = { origin: "https://portal.example.test", permission: "resources" };
  assert.deepEqual(requests.filter(r => r.path === "browser-sites").at(-1).body, { ...parentGrant, enabled: true });
  assert.deepEqual(useApp.getState().settings.browserSitePermissions, [parentGrant]);
  assert.equal(savedResources().getAttribute("aria-checked"), "true");
  assert.match(document.querySelector("summary").textContent, /Resources allowed/);
  assert.ok(!requests.some(r => r.path === "navigate" || r.path === "approve-origin"));
  assert.ok(![...document.querySelectorAll("button")].some(b => b.textContent === "Always allow site resources"));
  await act(async () => savedResources().click());
  assert.deepEqual(requests.filter(r => r.path === "browser-sites").at(-1).body, { ...parentGrant, enabled: false });
  assert.deepEqual(useApp.getState().settings.browserSitePermissions, []);
  assert.doesNotMatch(document.querySelector("summary").textContent, /Resources allowed/);
  await click("Allow site resources for session");
  await click("Review blocked sites");
  assert.match(document.querySelector("li").textContent, /Stylesheet.*Script/);
  assert.equal(document.querySelectorAll("li button").length, 2);
  await click("Allow for session");
  assert.deepEqual(commands().at(-1).body, { scopeId: "demo", origin: "https://assets.example.test" });
  await click("Take control & reload");
  assert.deepEqual(commands().at(-1), { path: "navigate", body: { scopeId: "demo", modeEpoch: 2, docEpoch: 3, direction: "reload" } });
  assert.equal(useApp.getState().voiceSuspendedByPlugin, true);
  canvas.focus();
  for (const init of [{ key: "Meta" }, { key: "v", metaKey: true }, { key: "V", ctrlKey: true }, { key: "Insert", shiftKey: true }]) {
    const key = new window.KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
    canvas.dispatchEvent(key);
    assert.equal(key.defaultPrevented, false);
  }
  assert.equal(await paste(""), true);
  assert.deepEqual(inputs(), []);
  const value = "  🪴 synthetic +%!\nnext line ";
  assert.equal(await paste(value), true);
  assert.deepEqual(inputs(), [{ scopeId: "demo", modeEpoch: 2, docEpoch: 4, seq: 1, events: [{ kind: "text", text: value }] }]);
  assert.ok(!document.body.innerHTML.includes("synthetic"));
  const altGr = { ctrlKey: true, altKey: true, modifierAltGraph: true };
  const beforeKeys = requests.length;
  // The key, then the text or combination the site gets. Null means nothing, and the host page does not act on it either.
  for (const [init, expected] of [
    [{ key: "C", shiftKey: true }, { text: "C" }],
    [{ key: "é" }, { text: "é" }],
    [{ key: "å", altKey: true }, { text: "å" }],
    [{ key: "€", code: "KeyE", ...altGr }, { text: "€" }],
    [{ key: "@", code: "KeyV", ...altGr }, { text: "@" }],
    [{ key: "Tab" }, "Tab"],
    [{ key: "Tab", shiftKey: true }, "Shift+Tab"],
    [{ key: "Enter", shiftKey: true }, "Shift+Enter"],
    [{ key: "ArrowLeft", ctrlKey: true, shiftKey: true }, "Control+Shift+ArrowLeft"],
    [{ key: "ArrowDown", altKey: true }, "Alt+ArrowDown"],
    [{ key: "Backspace", metaKey: true }, "Control+Backspace"],
    [{ key: "a", metaKey: true }, "Control+a"],
    [{ key: "A", ctrlKey: true }, "Control+a"],
    [{ key: "z", metaKey: true, shiftKey: true }, "Control+Shift+Z"],
    [{ key: "я", code: "KeyZ", ctrlKey: true }, "Control+z"],
    [{ key: "+", ctrlKey: true }, "Control++"],
    [{ key: "c", metaKey: true }, null],
    [{ key: "с", code: "KeyC", ctrlKey: true }, null],
    [{ key: "x", ctrlKey: true }, null],
    [{ key: "Delete", shiftKey: true }, null],
    [{ key: "Dead", code: "BracketLeft" }, undefined],
    [{ key: "Process" }, undefined],
    [{ key: "e", isComposing: true }, undefined],
    [{ key: "AltGraph", ...altGr }, undefined],
  ]) {
    const name = JSON.stringify(init);
    const count = inputs().length;
    const key = new window.KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
    await act(async () => { canvas.dispatchEvent(key); });
    const sent = inputs().slice(count).flatMap(input => input.events);
    assert.equal(key.defaultPrevented, expected !== undefined, name);
    assert.deepEqual(sent, !expected ? [] : typeof expected === "string"
      ? [{ kind: "key", action: "press", key: expected }] : [{ kind: "text", ...expected }], name);
  }
  requests.length = beforeKeys;
  const field = document.querySelector("input[type=password]");
  assert.equal(field.type, "password");
  assert.equal(field.autocomplete, "off");
  field.value = "manual";
  await click("Insert");
  assert.equal(field.value, "");
  assert.deepEqual(inputs().at(-1).events, [{ kind: "text", text: "manual" }]);
  field.value = "do not retain";
  active = { ...active, docEpoch: 5 };
  await act(async () => handleBrowserPluginEvent("session", { active }));
  assert.equal(document.querySelector("input[type=password]").value, "");
  const stale = active;
  active = { ...active, mode: "paused", modeEpoch: 3, resumeTakeover: true };
  await act(async () => handleBrowserPluginEvent("session", { active }));
  await act(async () => handleBrowserPluginEvent("session", { active: stale }));
  assert.equal(document.querySelector("input[type=password]"), null);
  assert.equal(useApp.getState().voiceSuspendedByPlugin, true);
  assert.equal(await paste("paused"), false);
  await click("Take control");
  assert.equal(active.mode, "takeover");
  const submit = async (value) => {
    const address = document.querySelector("input[inputmode=url]");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(address, value);
      address.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await click("Go");
  };
  const before = commands().length;
  await submit("javascript:void(0)");
  assert.equal(commands().length, before);
  await submit("other.example.test/path?q=1#results");
  assert.equal(commands().length, before, "new sites need an explicit grant");
  await click("Allow and open");
  assert.deepEqual(commands().at(-1).body, {
    scopeId: "demo", modeEpoch: 4, docEpoch: 5, direction: "open", url: "https://other.example.test/path?q=1#results",
    approvedOrigin: "https://other.example.test",
  });
  for (const [label, direction] of [["Back", "back"], ["Forward", "forward"], ["Reload page", "reload"]]) {
    await act(async () => document.querySelector('button[aria-label="' + label + '"]').click());
    assert.equal(commands().at(-1).body.direction, direction);
  }
  active = { ...active, blockedOrigins: [{ origin: "https://cdn.example.test", resources: ["style"], hardDenied: false }] };
  await act(async () => handleBrowserPluginEvent("session", { active }));
  await click("Allow & reload");
  assert.equal(commands().at(-2).body.origin, "https://cdn.example.test");
  assert.equal(commands().at(-1).body.direction, "reload");
  active = { ...active, blockedOrigins: [{ origin: "https://images.example.test", resources: ["image"], hardDenied: false }] };
  await act(async () => handleBrowserPluginEvent("session", { active }));
  await click("Review blocked sites");
  await click("Always allow");
  assert.deepEqual(commands().at(-1).body, { scopeId: "demo", origin: "https://images.example.test", remember: true });
  active = { ...active, docEpoch: active.docEpoch + 1 };
  await act(async () => handleBrowserPluginEvent("session", { active }));
  assert.match(document.body.textContent, /Reload to retry blocked requests/, "DOM readiness must not dismiss the reload hint");
  active = { ...active, navigationEpoch: active.navigationEpoch + 1, blockedOrigins: [{ ...destination, resources: ["style"] }] };
  await act(async () => handleBrowserPluginEvent("session", { active }));
  assert.doesNotMatch(document.body.textContent, /Reload to retry blocked requests|Allow & reload/);
  assert.match(document.querySelector("li").textContent, /Allow for session/);
  await click("Hand back");
  assert.equal(useApp.getState().voiceSuspendedByPlugin, false);
  assert.equal(await paste("late"), false);
  assert.equal(inputs().length, 2);

  await t.test("a pause releases a stalled takeover and keeps site grants, reload and Stop available", async () => {
    const button = label => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === label);
    const slow = defer("takeover");
    await click("Take control");
    const previous = active;
    const asset = { origin: "https://assets.example.test", resources: ["script"], hardDenied: false };
    active = { ...active, mode: "paused", modeEpoch: active.modeEpoch + 1, blockedOrigins: [
      asset, { ...asset, origin: "https://images.example.test" },
    ] };
    await act(async () => handleBrowserPluginEvent("session", { active }));
    assert.equal(slow.signal.aborted, true);
    if (!button("Allow for session")) await click("Review blocked sites");
    for (const label of ["Resume", "Take control", "Take control & reload", "Allow for session", "Always allow", "Stop"]) {
      assert.equal(button(label)?.disabled, false, label);
    }
    await act(async () => slow.resolve(Response.json({ ...previous, mode: "takeover", modeEpoch: active.modeEpoch + 4 })));
    assert.ok(button("Resume"), "late reply cannot resume a paused VM");
    const grant = defer("approve-origin");
    await click("Allow for session");
    const rows = [...document.querySelectorAll("li")];
    assert.equal(rows[0].querySelector("button").disabled, true);
    assert.equal(rows[1].querySelector("button").disabled, false);
    assert.equal(button("Resume").disabled, false);
    assert.equal(button("Take control & reload").disabled, false);
    const resuming = defer("takeover");
    await click("Resume");
    assert.equal(button("Reconnect").disabled, false);
    assert.equal(button("Stop").disabled, false);
    await click("Reconnect");
    assert.ok(grant.signal.aborted && resuming.signal.aborted);
    assert.equal(button("Resume").disabled, false);
    await act(async () => {
      grant.resolve(Response.json(previous));
      resuming.resolve(Response.json(previous));
    });
    const reload = defer("navigate");
    await click("Take control & reload");
    assert.equal(commands().at(-1).body.direction, "reload");
    assert.equal(active.mode, "takeover");
    active = { ...active, mode: "paused", modeEpoch: active.modeEpoch + 1, resumeTakeover: true };
    await act(async () => handleBrowserPluginEvent("session", { active }));
    assert.equal(reload.signal.aborted, true);
    assert.equal(button("Take control").disabled, false);
    assert.equal(button("Resume"), undefined, "manual input must not resume the agent");
    await act(async () => reload.resolve(Response.json(previous)));
    await click("Take control & reload");
    assert.equal(active.mode, "takeover");
    assert.equal(commands().at(-1).body.direction, "reload");
  });

  await t.test("a closed stream can be reconnected without resuming or replaying navigation", async () => {
    const before = requests.length;
    await act(async () => stream.close());
    assert.match(document.body.textContent, /Live view disconnected/);
    await click("Reconnect");
    assert.doesNotMatch(document.body.textContent, /Live view disconnected/);
    assert.equal(requests.slice(before).filter(r => r.path === "stream").length, 1);
    assert.ok(requests.slice(before).every(r => ["stream", "status", "heartbeat"].includes(r.path)));
  });

  await t.test("hover during a sign-in widget refresh resyncs the page without a field warning", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const warnings = () => useApp.getState().toasts.filter(item => item.text.includes("confirm browser input"));
    const pointer = async (type, buttons = 0) => act(async () => {
      canvas.dispatchEvent(new window.MouseEvent(type, { bubbles: true, buttons }));
      t.mock.timers.tick(50);
    });
    const hover = defer("input");
    await pointer("pointermove");
    assert.equal(inputs().at(-1).events[0].action, "move");
    active = { ...active, docEpoch: active.docEpoch + 1 };
    await act(async () => hover.resolve(Response.json({ accepted: false, droppedReason: "page-changed" })));
    assert.equal(warnings().length, 0);
    await pointer("pointerdown", 1);
    assert.equal(inputs().at(-1).docEpoch, active.docEpoch);
    await pointer("pointerup");
    for (const [type, buttons] of [["pointermove", 1], ["pointerup", 0], ["pointerdown", 1]]) {
      const failure = defer("input");
      await pointer(type, buttons);
      await act(async () => failure.reject(new Error("Connection lost")));
      assert.equal(warnings().length, 1, "one visible warning covers repeated failures, including a drag");
    }
    useApp.getState().dismissToast(warnings()[0].id);
    const failure = defer("input");
    await paste("fixture");
    await act(async () => failure.resolve(Response.json({ accepted: false })));
    assert.equal(warnings().length, 1, "later failures still warn after dismissal");
    useApp.getState().dismissToast(warnings()[0].id);
  });

  await t.test("only the window with the live-view lock subscribes and sends presence", async () => {
    const before = requests.length;
    const lock = Promise.withResolvers();
    let claim;
    t.mock.method(document, "hasFocus", () => true);
    Object.defineProperty(window.navigator, "locks", { configurable: true, value: {
      request: (name, options, enter) => {
        assert.equal(name, "unswitch-browser:demo");
        if (options.steal) {
          claim = true;
          return enter();
        }
        options.signal.addEventListener("abort", () => lock.reject(options.signal.reason), { once: true });
        return lock.promise.then(enter);
      },
    } });
    await act(async () => root.render(screen({ key: "other" })));
    assert.ok(!document.querySelector("canvas"));
    assert.deepEqual(requests.slice(before).map(r => r.path), ["status"]);
    await click("Show Hosted Browser");
    assert.equal(claim, true);
    assert.ok(document.querySelector("canvas"));
    assert.equal(requests.slice(before).filter(r => r.path === "stream").length, 1);
    assert.equal(requests.slice(before).filter(r => r.path === "heartbeat").length, 1);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
    assert.equal(requests.at(-1).body.visible, false);
    assert.equal(document.querySelector("canvas"), null);
    const afterHide = requests.length;
    await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
    assert.equal(requests.length, afterHide, "hidden windows cannot keep pausing another live view");
    delete window.navigator.locks;
    delete document.visibilityState;
    await act(async () => window.dispatchEvent(new window.Event("focus")));
    assert.ok(document.querySelector("canvas"), "focus alone can reclaim a released view when returning to the app");
  });

  await t.test("a command deadline restores controls even if the browser stays in the same mode", async t => {
    const timer = new AbortController();
    const original = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", ms => ms === 12_000 ? timer.signal : original(ms));
    const stalled = defer("takeover");
    await click("Hand back");
    assert.equal(document.querySelector("header button").disabled, true);
    await act(async () => {
      timer.abort(new DOMException("Timed out", "TimeoutError"));
      assert.ok(stalled.signal.aborted);
      stalled.reject(stalled.signal.reason);
    });
    assert.equal(document.querySelector("header button").disabled, false);
    assert.ok(document.querySelector("input[type=password]"));
  });

  await t.test("switching windows restores static pixels only for the confirmed page without reloading or taking control", async t => {
    const draws = [];
    const bitmap = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
    const stalledDecode = Promise.withResolvers();
    Object.defineProperty(globalThis, "createImageBitmap", { configurable: true, value: async blob => {
      const pixels = await blob.text();
      if (pixels === "damaged") await stalledDecode.promise;
      return { pixels, close() {} };
    } });
    t.after(() => {
      if (bitmap) Object.defineProperty(globalThis, "createImageBitmap", bitmap);
      else delete globalThis.createImageBitmap;
      delete document.visibilityState;
    });
    t.mock.method(window.HTMLCanvasElement.prototype, "getContext", function () {
      return { drawImage: image => draws.push({ canvas: this, pixels: image.pixels }) };
    });
    const before = requests.length;
    const visibility = async value => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
    };
    let seq = 0;
    const frame = async (pixels, page = active) => {
      const data = { seq: ++seq, modeEpoch: page.modeEpoch, docEpoch: page.docEpoch, jpegBase64: btoa(pixels) };
      await act(async () => stream.enqueue(new TextEncoder().encode("event: frame\ndata: " + JSON.stringify(data) + "\n\n")));
    };
    const previous = active;
    await frame("manual");
    assert.equal(draws.at(-1)?.pixels, "manual");
    const refocus = async () => act(async () => window.dispatchEvent(new window.Event("focus")));
    const lastHeartbeat = () => requests.filter(r => r.path === "heartbeat").at(-1)?.body;
    const previousCanvas = document.querySelector("canvas");
    await refocus();
    assert.equal(draws.length, 2, "switching apps can discard pixels without hiding the tab");
    assert.equal(draws.at(-1).canvas, previousCanvas);
    assert.equal(lastHeartbeat().requestFrame, true);
    await act(async () => previousCanvas.dispatchEvent(new window.Event("contextrestored")));
    assert.equal(draws.length, 3);
    await visibility("hidden");
    assert.equal(document.querySelector("canvas"), null);
    active = { ...active, mode: "paused", resumeTakeover: true, modeEpoch: active.modeEpoch + 1 };
    await act(async () => handleBrowserPluginEvent("session", { active }));
    await visibility("visible");
    assert.equal(draws.at(-1).canvas, document.querySelector("canvas"));
    assert.equal(draws.at(-1).pixels, "manual", "restore the same document read-only while capture is pending");
    assert.equal(document.querySelector("input[type=password]"), null);
    await refocus();
    assert.equal(lastHeartbeat().lastFrameSeq, 0, "a preview must not acknowledge the new mode");
    assert.equal(lastHeartbeat().requestFrame, true);
    const pausedCount = draws.length;
    await frame("late", previous);
    assert.equal(draws.length, pausedCount, "reject new frames from a prior mode");
    await frame("paused");
    assert.equal(draws.at(-1).canvas, document.querySelector("canvas"));
    assert.equal(draws.at(-1).pixels, "paused");
    assert.equal(document.querySelector("input[type=password]"), null);
    await visibility("hidden");
    await visibility("visible");
    assert.equal(draws.length, pausedCount + 2, "the same page repaints even when the stream only sends state");
    assert.equal(draws.at(-1).canvas, document.querySelector("canvas"));
    assert.equal(draws.at(-1).pixels, "paused");
    await visibility("hidden");
    active = { ...active, docEpoch: active.docEpoch + 1 };
    await visibility("visible");
    assert.equal(draws.length, pausedCount + 2, "an older document cannot be replayed");
    await frame("next");
    assert.equal(draws.at(-1).pixels, "next");
    const settled = { ...active, docEpoch: active.docEpoch + 1 };
    await frame("settled", settled);
    assert.equal(draws.at(-1).pixels, "next", "do not display a new page under the old address");
    active = settled;
    await act(async () => handleBrowserPluginEvent("session", { active }));
    assert.equal(draws.at(-1).pixels, "settled", "navigation can emit its final screenshot before the matching state");
    await frame("damaged");
    await frame("fresh");
    await act(async () => stalledDecode.reject(new Error("Decode failed")));
    assert.equal(draws.at(-1).pixels, "fresh", "a damaged redraw cannot discard a queued fresh capture");
    const count = draws.length;
    active = { ...active, scopeId: "replacement" };
    await act(async () => handleBrowserPluginEvent("session", { active }));
    assert.equal(draws.length, count, "a new session cannot reuse the previous session's pixels");
    assert.ok(requests.slice(before).every(r => ["stream", "status", "heartbeat"].includes(r.path)));
  });
});

import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { createInputQueue, textInputEvents, MAX_INSERT_LENGTH } from "../plugins/browser/takeover-input.ts";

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

it("reviews blocked assets and sends plain text only in takeover, with no implicit submit or retained password", async (t) => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of ["window", "document", "Element", "HTMLElement", "HTMLInputElement", "HTMLFormElement", "Node", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { BrowserPanel } = await import("../plugins/browser/BrowserPanel.tsx");
  const { handleBrowserPluginEvent } = await import("../plugins/browser/useBrowserSession.ts");
  const { useApp } = await import("../src/lib/store.ts");
  let active = {
    scopeId: "demo", currentUrl: "https://portal.example.test/sign-in", mode: "agent", modeEpoch: 1, docEpoch: 3,
    viewport: { width: 1280, height: 800 }, approvedOrigins: ["https://portal.example.test"],
    blockedOrigins: [
      { origin: "https://blocked.example.test", reason: "Policy", hardDenied: true, resources: ["image"] },
      { origin: "https://assets.example.test", reason: "Review", hardDenied: false, resources: ["style", "script"] },
    ],
  };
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
    const waiting = stalls.get(path);
    if (waiting) {
      stalls.delete(path);
      waiting.signal = options.signal;
      return await waiting.promise;
    }
    if (path === "status") return Response.json({ active });
    if (path === "stream") return new Response(new ReadableStream({ start(controller) {
      stream = controller;
      options.signal.addEventListener("abort", () => controller.error(new Error("Closed")), { once: true });
      controller.enqueue(new TextEncoder().encode("event: state\ndata: " + JSON.stringify({ state: active }) + "\n\n"));
    } }));
    if (path === "session-permission") active = { ...active, permissionRevision: body.revision + 1,
      ...(body.kind === "actions" ? { sessionActions: body.enabled } : { resourceOrigins: body.enabled ? [body.origin] : [] }) };
    if (path === "takeover") active = { ...active, mode: body.mode, modeEpoch: active.modeEpoch + 1, resumeTakeover: false };
    if (path === "approve-origin") active = { ...active, blockedOrigins: active.blockedOrigins.filter(b => b.origin !== body.origin) };
    if (path === "navigate") active = { ...active, docEpoch: active.docEpoch + 1, currentUrl: body.url ?? active.currentUrl };
    if (path === "input") return Response.json({ accepted: true });
    return Response.json(active);
  });
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  await act(async () => root.render(el(Tooltip.Provider, null, el(BrowserPanel))));
  const canvas = document.querySelector("canvas");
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
  const changeActions = async () => act(async () => document.querySelector('[role="switch"][aria-label^="Allow actions"]').click());
  await changeActions();
  assert.deepEqual(requests.at(-1), { path: "session-permission", body: {
    scopeId: "demo", origin: "", revision: 0, kind: "actions", enabled: true,
  } });
  assert.match(document.querySelector("summary").textContent, /Actions allowed/);
  await changeActions();
  assert.equal(requests.at(-1).body.enabled, false);
  await click("Review blocked sites");
  await click("Allow site resources for session");
  assert.deepEqual(requests.at(-1), { path: "session-permission", body: {
    scopeId: "demo", origin: "https://portal.example.test", revision: 2, kind: "resources", enabled: true,
  } });
  assert.match(document.querySelector("summary").textContent, /Resources allowed/);
  assert.ok(!requests.some(r => r.path === "navigate"));
  await click("Review blocked sites");
  assert.match(document.querySelector("li").textContent, /Stylesheet.*Script/);
  assert.equal(document.querySelectorAll("li button").length, 2);
  await click("Allow for session");
  assert.deepEqual(requests.at(-1).body, { scopeId: "demo", origin: "https://assets.example.test" });
  await click("Take control & reload");
  assert.deepEqual(requests.at(-1), { path: "navigate", body: { scopeId: "demo", modeEpoch: 2, docEpoch: 3, direction: "reload" } });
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
  const before = requests.length;
  await submit("javascript:void(0)");
  assert.equal(requests.length, before);
  await submit("other.example.test/path?q=1#results");
  assert.equal(requests.length, before, "new sites need an explicit grant");
  await click("Allow and open");
  assert.deepEqual(requests.at(-1).body, {
    scopeId: "demo", modeEpoch: 4, docEpoch: 5, direction: "open", url: "https://other.example.test/path?q=1#results",
    approvedOrigin: "https://other.example.test",
  });
  for (const [label, direction] of [["Back", "back"], ["Forward", "forward"], ["Reload page", "reload"]]) {
    await act(async () => document.querySelector('button[aria-label="' + label + '"]').click());
    assert.equal(requests.at(-1).body.direction, direction);
  }
  active = { ...active, blockedOrigins: [{ origin: "https://cdn.example.test", resources: ["style"], hardDenied: false }] };
  await act(async () => handleBrowserPluginEvent("session", { active }));
  await click("Allow & reload");
  assert.equal(requests.at(-2).body.origin, "https://cdn.example.test");
  assert.equal(requests.at(-1).body.direction, "reload");
  active = { ...active, blockedOrigins: [{ origin: "https://images.example.test", resources: ["image"], hardDenied: false }] };
  await act(async () => handleBrowserPluginEvent("session", { active }));
  await click("Review blocked sites");
  await click("Always allow");
  assert.deepEqual(requests.at(-1).body, { scopeId: "demo", origin: "https://images.example.test", remember: true });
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
    assert.equal(requests.at(-1).body.direction, "reload");
    assert.equal(active.mode, "takeover");
    active = { ...active, mode: "paused", modeEpoch: active.modeEpoch + 1, resumeTakeover: true };
    await act(async () => handleBrowserPluginEvent("session", { active }));
    assert.equal(reload.signal.aborted, true);
    assert.equal(button("Take control").disabled, false);
    assert.equal(button("Resume"), undefined, "manual input must not resume the agent");
    await act(async () => reload.resolve(Response.json(previous)));
    await click("Take control & reload");
    assert.equal(active.mode, "takeover");
    assert.equal(requests.at(-1).body.direction, "reload");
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
    await act(async () => root.render(el(Tooltip.Provider, null, el(BrowserPanel, { key: "other" }))));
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
    await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
    assert.ok(document.querySelector("canvas"));
  });

  await t.test("a command deadline restores controls even if the browser stays in the same mode", async () => {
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
});

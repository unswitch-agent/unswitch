import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { brandCopy } from "../shared/brand.ts";
import { en } from "../src/locales/en.ts";

test("Settings → This computer offers a working switch, says where to confirm, and stays off when the computer says no", async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings", pretendToBeVisual: true });
  const { window } = dom;
  for (const key of ["window", "document", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { ComputerSection } = await import("../src/features/settings/sections/ComputerSection.tsx");
  const { api } = await import("../src/lib/api.ts");
  const { useApp } = await import("../src/lib/store.ts");

  t.mock.method(api, "autostart", async () => ({ available: true, enabled: false }));
  t.mock.method(api, "finderMenu", async () => ({ menu: null }));
  const calls = [];
  t.mock.method(api, "setAutostart", (enabled) => new Promise((resolve, reject) => calls.push({ enabled, resolve, reject })));
  const toasts = [];
  t.mock.method(useApp.getState(), "toast", (text) => toasts.push(text));

  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  await act(async () => root.render(createElement(ComputerSection)));

  const text = (key) => en[key].replaceAll("{brand}", brandCopy("en").name);
  const toggle = () => document.querySelector("[role=switch]");
  const shows = (key) => document.body.textContent.includes(text(key));
  const click = () => act(async () => toggle().click());
  assert.equal(toggle().getAttribute("aria-label"), text("settings.startup.title"));
  assert.equal(toggle().getAttribute("aria-checked"), "false");
  assert.ok(shows("settings.startup.hint"));
  assert.ok(!shows("settings.startup.cliNote"));

  await click();
  assert.ok(shows("settings.startup.confirming"));
  assert.equal(toggle().disabled, true);
  await act(async () => calls[0].reject(new Error("Access was not confirmed on this computer.")));
  assert.equal(toggle().getAttribute("aria-checked"), "false");
  assert.equal(toggle().disabled, false);
  assert.deepEqual(toasts, ["Access was not confirmed on this computer."]);

  await click();
  await act(async () => calls[1].resolve({ available: true, enabled: true }));
  assert.equal(toggle().getAttribute("aria-checked"), "true");

  // Turning it off asks nothing.
  await click();
  assert.ok(!shows("settings.startup.confirming"));
  await act(async () => calls[2].resolve({ available: true, enabled: false }));
  assert.equal(toggle().getAttribute("aria-checked"), "false");
  assert.deepEqual(calls.map((call) => call.enabled), [true, true, false]);
});

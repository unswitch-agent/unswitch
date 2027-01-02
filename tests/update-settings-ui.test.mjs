import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { MemoryRouter } from "react-router";
import { brandCopy } from "../shared/brand.ts";
import { en } from "../src/locales/en.ts";

test("Settings → Help installs an update where the launcher can, and names the command elsewhere", async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings", pretendToBeVisual: true });
  const { window } = dom;
  for (const key of ["window", "document", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { HelpSection } = await import("../src/features/settings/sections/HelpSection.tsx");
  const { api } = await import("../src/lib/api.ts");
  const { useApp } = await import("../src/lib/store.ts");

  const found = { currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true, releaseUrl: "", checkedAt: "" };
  let canInstall = false;
  t.mock.method(api, "checkUpdate", async () => ({ ...found, canInstall }));
  const calls = [];
  t.mock.method(api, "installUpdate", () => new Promise((resolve, reject) => calls.push({ resolve, reject })));
  const toasts = [];
  t.mock.method(useApp.getState(), "toast", (text) => toasts.push(text));

  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(HelpSection))));

  const text = (key) => en[key].replaceAll("{brand}", brandCopy("en").name).replaceAll("{version}", "1.1.0");
  const button = (key) => [...document.querySelectorAll("button")].find((each) => each.textContent === text(key));
  const shows = (key) => document.body.textContent.includes(text(key));
  const click = (key) => act(async () => button(key).click());

  await click("settings.help.checkUpdate");
  assert.ok(shows("settings.help.updateAvailable"));
  assert.equal(button("settings.help.installUpdate"), undefined);

  canInstall = true;
  await click("settings.help.checkUpdate");
  assert.ok(shows("settings.help.updateReady"));
  assert.ok(!shows("settings.help.updateAvailable"));

  await click("settings.help.installUpdate");
  assert.ok(shows("settings.startup.confirming"));
  assert.equal(button("settings.help.installUpdate").disabled, true);
  await act(async () => calls[0].reject(new Error("Access was not confirmed on this computer.")));
  assert.deepEqual(toasts, ["Access was not confirmed on this computer."]);
  assert.ok(shows("settings.help.updateReady"));

  await click("settings.help.installUpdate");
  await act(async () => calls[1].resolve({ ...found }));
  assert.ok(shows("settings.help.updateInstalling"));
});

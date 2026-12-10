import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

test("sharing and changing folder permissions persists the selected scope", async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  const { window } = dom;
  for (const key of ["window", "document", "HTMLElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { FolderShare } = await import("../src/features/folders/FolderShare.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { addVerifiedFolder, patchFolder } = await import("../server/files/grants.ts");
  const { LOCAL_USER, user } = await import("../server/store/db.ts");
  const name = "Quarterly reports", path = "/Documents/" + "Shared materials/".repeat(8) + name;
  t.mock.method(api, "browseFolders", async () => ({ path, parent: null, folders: [], shortcuts: [], shareable: true }));
  t.mock.method(api, "addFolder", async (...args) => addVerifiedFolder(LOCAL_USER, ...args));
  t.mock.method(api, "patchFolder", async (...args) => patchFolder(LOCAL_USER, ...args));
  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  const change = v => act(async () => {
    const select = document.querySelector("select");
    select.value = v;
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  for (const [locale, width] of [["en", 1280], ["pt-BR", 375]]) {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    user(LOCAL_USER).folders = [];
    await act(async () => {
      useApp.getState().set({ folders: [], settings: { ...user(LOCAL_USER).settings, locale } });
      root.render(createElement(Tooltip.Provider, {}, createElement(FolderShare)));
    });
    await act(async () => document.querySelector("button").click());
    const dialog = document.querySelector("[role=dialog]");
    assert.ok(dialog.textContent.includes(path));
    assert.equal(dialog.querySelector("select").value, "ask");
    await change("never");
    const share = [...dialog.querySelectorAll("button")].find(b => /Share this folder|Compartilhar esta pasta/.test(b.textContent));
    await act(async () => share.click());
    assert.equal(user(LOCAL_USER).folders[0].writePolicy, "never");
    for (const [choice, mode, policy] of [["read", "read", "ask"], ["ask", "write", "ask"], ["never", "write", "never"]]) {
      await change(choice);
      assert.equal(user(LOCAL_USER).folders[0].mode, mode);
      assert.equal(user(LOCAL_USER).folders[0].writePolicy, policy);
    }
  }
});

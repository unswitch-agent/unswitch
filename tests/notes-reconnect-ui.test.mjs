import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { SUPPORTED_LOCALES } from "../shared/brand.ts";
import { translate } from "../src/locales/index.ts";
import { deferred } from "./helpers/deferred.ts";

it("keeps Obsidian reconnect available until the vault is readable, including failed checks and HTTP 200 with a vault issue", async (t) => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement", "HTMLInputElement",
    "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { useApp } = await import("../src/lib/store.ts");
  const { NotesPreference } = await import("../src/features/notes/NotesPreference.tsx");
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  const config = { provider: "obsidian", path: "/tmp/ObsidianVault" };
  const folders = [{ id: "fld_test", path: config.path, name: "ObsidianVault", mode: "read", writePolicy: "ask", addedAt: 1 }];
  const workspace = { provider: config.provider, rootPath: config.path, tree: [] };
  const responses = [];
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push([init.method, url, init.body && JSON.parse(init.body)]);
    return responses.shift();
  });

  for (const { code } of SUPPORTED_LOCALES) {
    for (const [width, height] of [[1280, 900], [375, 360]]) {
      Object.assign(window, { innerWidth: width, innerHeight: height });
      const label = key => translate(code, key);
      const button = key => [...document.querySelectorAll("button")].find(b => b.textContent === label(key));
      const reconnect = () => button("notes.reconnectVault");
      const alert = () => document.querySelector('[role="alert"]')?.textContent;
      const settings = { ...useApp.getState().settings, locale: code, notes: config };
      const saved = vaultIssue => Response.json({ settings, folders, memories: [], config, workspace: { ...workspace, vaultIssue } });
      const toasts = [];
      requests.length = 0;
      responses.push(Response.json({ error: "Vault check failed" }, { status: 503 }));
      await act(async () => {
        useApp.getState().set({ settings, folders, toast: (...args) => toasts.push(args) });
        root.render(el(NotesPreference, { key: code + width }));
      });
      assert.equal(alert(), "Vault check failed");
      assert.equal(reconnect().disabled, false);
      assert.ok(document.body.textContent.includes(label("notes.vaultUnavailable")));

      const pending = deferred();
      responses.push(pending.promise);
      await act(async () => reconnect().click());
      assert.equal(reconnect().getAttribute("aria-busy"), "true");
      assert.equal(reconnect().disabled, true);
      assert.equal(button("notes.pref.changeVault").disabled, true);
      assert.equal(alert(), undefined);
      await act(async () => reconnect().click());
      assert.deepEqual(requests, [["GET", "/api/notes", undefined], ["PUT", "/api/notes/config", config]]);

      await act(async () => pending.resolve(saved("unavailable")));
      assert.equal(alert(), label("notes.vaultReconnectFailed"));
      assert.equal(reconnect().disabled, false);
      assert.equal(reconnect().getAttribute("aria-busy"), "false");
      for (const [issue, key] of [["timeout", "notes.vaultTimeoutHint"], ["sandbox", "folders.sandboxBlockedTitle"]]) {
        responses.push(saved(issue));
        await act(async () => reconnect().click());
        assert.equal(alert(), label(key));
        assert.equal(reconnect().disabled, false);
      }
      responses.push(saved("permission"));
      await act(async () => reconnect().click());
      assert.equal(alert(), label("notes.vaultPermissionHint"));
      assert.ok(document.body.textContent.includes(label("notes.vaultPermission")));
      responses.push(Response.json({ error: "Folder request declined" }, { status: 400 }));
      await act(async () => reconnect().click());
      assert.equal(alert(), "Folder request declined");
      assert.deepEqual(toasts, []);

      responses.push(saved());
      await act(async () => reconnect().click());
      assert.equal(alert(), undefined);
      assert.equal(reconnect(), undefined);
      assert.ok(document.body.textContent.includes(label("notes.pref.vaultReady")));
      assert.deepEqual(toasts, [[label("notes.pref.savedToast"), "ok"]]);
      assert.deepEqual(requests.slice(1), Array(6).fill(["PUT", "/api/notes/config", config]));

      // An external change of folder permissions must still trigger a fresh status check.
      responses.push(Response.json({ config, workspace: { ...workspace, vaultIssue: "permission" } }));
      await act(async () => useApp.getState().set({ folders: [] }));
      assert.equal(alert(), label("notes.vaultPermissionHint"));
      assert.equal(reconnect().disabled, false);
      assert.deepEqual(requests.at(-1), ["GET", "/api/notes", undefined]);
    }
  }
});

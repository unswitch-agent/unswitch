import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { CONSENT_REGISTRY } from "../shared/consent-registry.ts";

it("lists only allowed chats and revokes typing without overwriting site grants or newer chat events", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings", pretendToBeVisual: true });
  for (const key of ["window", "document", "HTMLElement", "Node", "MutationObserver", "Event", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { BrowserSection } = await import("../src/features/settings/sections/BrowserSection.tsx");
  const { applyServerEvent } = await import("../src/lib/events.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { uiCatalog } = await import("../src/locales/index.ts");
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });

  const pending = [];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    if (path === "/api/settings/browser-logins") return Response.json({ logins: [] });
    if (path === "/api/settings/browser-cookies") return Response.json({ sites: [], scopeId: null });
    const response = Promise.withResolvers();
    pending.push({ path, method: options.method, body: JSON.parse(options.body), reply: response.resolve });
    return response.promise;
  });
  const registry = CONSENT_REGISTRY["browser-typing-chat"];
  const panel = () => document.querySelector(`[data-consent-control="${registry.settingsUiControlId}"]`);
  const upsert = chat => act(async () => applyServerEvent({ type: "chat.upsert", chat }, useApp.setState, useApp.getState));
  const remove = async chat => {
    const row = [...panel().querySelectorAll("li")].find(item => item.querySelector("bdi").textContent === chat.title);
    const button = row.querySelector("button");
    assert.equal(document.getElementById(button.getAttribute("aria-describedby")).textContent, chat.title);
    await act(async () => button.click());
    assert.ok(button.disabled);
    assert.equal(pending.length, 1);
    const { method, path, body, reply } = pending.shift();
    assert.equal(method + " " + path, registry.revokeEndpoint);
    assert.deepEqual(body, { chatId: chat.id, enabled: false });
    return response => act(async () => reply(response));
  };
  const sites = [{ origin: "https://portal.example.test", permission: "typing" }];
  const first = { id: "chat-a", title: "Project".repeat(11), browserTypingAllowed: true };
  const second = { id: "chat-b", title: "Other project", browserTypingAllowed: true };
  useApp.setState({
    settings: { ...useApp.getState().settings, browserSitePermissions: sites },
    chats: [{ id: "chat-c", title: "No grant" }, { id: "chat-d", title: "Revoked", browserTypingAllowed: false }],
  });
  await act(async () => root.render(createElement(BrowserSection)));
  assert.equal(panel(), null);
  await upsert(first);
  await upsert(second);
  for (const locale of ["en", "pt-BR", "bg"]) {
    await act(async () => useApp.setState(s => ({ settings: { ...s.settings, locale } })));
    assert.equal(panel().querySelector("h2").textContent, uiCatalog(locale)["browser.chatTyping.title"]);
    assert.deepEqual([...panel().querySelectorAll("bdi")].map(el => el.textContent), [second.title, first.title]);
  }
  const failed = await remove(first);
  await failed(Response.json({ ok: false }, { status: 500 }));
  assert.ok(panel().querySelector('[role="alert"]'));
  const retry = await remove(first);
  await retry(Response.json({ ok: true }));
  assert.equal(panel().querySelector('[role="alert"]'), null);
  assert.equal(panel().querySelectorAll("li").length, 1);
  const delayed = await remove(second);
  await upsert({ ...second, browserTypingAllowed: false });
  assert.equal(panel(), null);
  const newer = { ...second, title: "Newer grant" };
  await upsert(newer);
  await delayed(Response.json({ ok: true }));
  assert.match(panel().textContent, /Newer grant/);
  // Even on a disk error the server can emit a live revocation first.
  const unsaved = await remove(newer);
  await upsert({ ...newer, browserTypingAllowed: false });
  await unsaved(Response.json({ ok: false }, { status: 400 }));
  assert.equal(panel().querySelectorAll("li").length, 0);
  await act(async () => panel().querySelector('[role="alert"] button').click());
  assert.deepEqual(pending[0].body, { chatId: newer.id, enabled: false });
  await act(async () => pending.shift().reply(Response.json({ ok: true })));
  assert.equal(panel(), null);
  assert.deepEqual(useApp.getState().settings.browserSitePermissions, sites);
});

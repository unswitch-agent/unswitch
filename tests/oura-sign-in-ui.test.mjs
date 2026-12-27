// Signing in to Oura again while it is still connected.
import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { en } from "../src/locales/en.ts";

it("keeps the Oura form open until the new sign-in is over, and says how it ended", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/skills", pretendToBeVisual: true });
  for (const key of ["window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "HTMLButtonElement", "Node", "NodeFilter",
    "MutationObserver", "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.open = () => null;
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { PluginSettingsSlot } = await import("../src/lib/pluginUi.tsx");
  await import("../plugins/oura/client.tsx");

  let signIn = "idle";
  const status = () => ({ connected: true, authMode: "oauth", hasClientCredentials: true, clientId: "oura_client_id_123456", email: "alice@example.test", hasRefreshToken: true,
    signIn, redirectUri: "http://localhost:8787/oauth/oura/callback", developerPortalUrl: "https://developer.ouraring.com/applications", readPolicy: "chat", scheduledReadPolicy: "inherit" });
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).endsWith("/plugins/oura/status")) return Response.json(status());
    assert.match(String(url), /\/plugins\/oura\/oauth\/start$/);
    signIn = "waiting";
    return Response.json({ authorizeUrl: "https://cloud.ouraring.com/oauth/authorize?state=fixture", redirectUri: status().redirectUri, status: status() });
  });
  const toasts = [];
  useApp.getState().set({ plugins: [{ id: "oura", name: "Oura Ring", state: "ready" }], toast: text => toasts.push(text) });
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  const settle = async change => { await act(async () => { await change?.(); await new Promise(resolve => setTimeout(resolve, 25)); }); };
  const comeBack = () => settle(() => window.dispatchEvent(new window.Event("focus")));
  const press = label => settle(() => [...document.querySelectorAll("button")].find(button => button.textContent.trim() === label).click());
  const form = () => document.body.textContent.includes(en["oura.clientIdLabel"]);
  await settle(() => root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, el(PluginSettingsSlot, { pluginId: "oura" })))));

  assert.equal(form(), false);
  await press(en["oura.reconnect"]);
  await comeBack();
  assert.equal(form(), true, "coming back from Oura's site with the credentials keeps the form");

  await press(en["oura.signInWithSaved"]);
  await comeBack();
  assert.ok(document.body.textContent.includes(en["oura.waitingForBrowser"]));
  assert.deepEqual(toasts, [], "the older connection is not the new sign-in");

  signIn = "failed";
  await comeBack();
  assert.ok(document.querySelector('[role="alert"]').textContent.includes(en["connections.signInIncomplete"]));
  assert.equal(form(), true);

  await press(en["oura.signInWithSaved"]);
  signIn = "idle";
  await comeBack();
  assert.deepEqual(toasts, [en["oura.toastConnected"]]);
  assert.equal(form(), false);
});

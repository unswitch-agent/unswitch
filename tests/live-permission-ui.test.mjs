// Who can answer the vault's card: on a phone, in the tab that started Live Desktop and in every other tab.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { SUPPORTED_LOCALES } from "../shared/brand.ts";
import { translate } from "../src/locales/index.ts";

const page = new JSDOM('<div id="root"></div>', { url: "http://127.0.0.1:8787/", pretendToBeVisual: true });
for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Node", "Event", "getComputedStyle", "localStorage"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: page.window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const { PendingPermission } = await import("../src/features/chat/DispatchPermissions.tsx");
const { api } = await import("../src/lib/api.ts");
const { useApp } = await import("../src/lib/store.ts");
const { applyServerEvent } = await import("../src/lib/events.ts");
const { loadCatalog } = await import("../src/locales/index.ts");

const root = createRoot(document.getElementById("root"));
after(() => act(async () => root.unmount()));
async function show(permission) {
  const receive = event => act(async () => applyServerEvent(event, useApp.setState, useApp.getState));
  await receive({ type: "permissions.changed", pendingPermission: permission });
  await act(async () => root.render(createElement(PendingPermission, { chatId: permission.chatId })));
  return { receive, labels: () => [...document.querySelectorAll("button")].map(el => el.textContent), text: () => document.getElementById("root").textContent };
}

test("a phone shows a desktop action, says where it is approved and can only decline it", async t => {
  const card = { id: "send", provider: "Unswitch", purpose: "Review", category: "Desktop · send", onceOnly: true, computer: true, chatId: "c1" };
  const decided = t.mock.method(api, "decideDispatch", async () => ({ ok: true }));
  for (const url of ["https://my-mac.tail1234.ts.net:8443/", "http://127.0.0.1:8787/"]) {
    page.reconfigure({ url });
    for (const { code: locale } of SUPPORTED_LOCALES) {
      await loadCatalog(locale);
      useApp.setState(s => ({ settings: { ...s.settings, locale } }));
      const phone = url.startsWith("https"), allow = translate(locale, "web.permissions.once"), deny = translate(locale, "web.policy.deny");
      const { labels, text } = await show({ ...card, id: card.id + url + locale });
      assert.match(text(), /Desktop · send/);
      assert.deepEqual(labels(), phone ? [deny] : [allow, deny]);
      assert.equal(text().includes(translate(locale, "dispatch.onComputer")), phone);
    }
  }
  page.reconfigure({ url: "https://my-mac.tail1234.ts.net:8443/" });
  await show(card);
  await act(async () => document.querySelector("button").click());
  assert.deepEqual(decided.mock.calls.map(call => call.arguments), [[card, "deny"]]);
  page.reconfigure({ url: "http://127.0.0.1:8787/" });
});

test("only the tab that started Live Desktop shows its question, until the tab loses Live", async t => {
  useApp.setState(s => ({ settings: { ...s.settings, locale: "en" } }));
  const full = { id: "read", provider: "imap-mail", purpose: "Read", category: "Account data", account: "reader@example.test", chatId: "c1" };
  const standIn = { id: "read", provider: "Unswitch", purpose: "Live", category: "Live Desktop", chatId: "c1", hidden: true };
  const { receive, labels, text } = await show(standIn);
  const waiting = translate("en", "voice.liveDesktop.reviewOnHost");
  const event = { type: "live.desktop", event: { kind: "permission", chatId: "c1", sessionId: "glive_1", permission: full } };
  const elsewhere = () => { assert.equal(text(), waiting); assert.deepEqual(labels(), []); };
  elsewhere();
  await receive(event);
  elsewhere();

  await receive({ type: "hello", liveOwner: "tab-token", pendingPermission: standIn });
  await receive(event);
  assert.match(text(), /reader@example\.test/);
  assert.equal(labels().length, 2);
  // The answer carries what only this page has, or the vault refuses it.
  const sent = [];
  const requests = t.mock.method(globalThis, "fetch", async (path, options) => { sent.push([path, JSON.parse(options.body)]); return Response.json({ ok: true }); });
  await api.decideDispatch(full, "once");
  requests.mock.restore();
  assert.deepEqual(sent, [["/api/permissions/dispatch", { action: "once", permission: full, liveOwner: "tab-token" }]]);
  // A question that came before is not shown for a new one.
  await receive({ type: "permissions.changed", pendingPermission: { ...standIn, id: "next" } });
  elsewhere();
  await receive({ type: "permissions.changed", pendingPermission: standIn });
  await receive({ type: "hello", liveOwner: undefined, pendingPermission: standIn });
  elsewhere();
});

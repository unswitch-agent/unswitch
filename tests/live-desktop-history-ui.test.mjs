import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { LIVE_DESKTOP_ACTIONS, LIVE_DESKTOP_ISSUES } from "../shared/types/chat.ts";

test("Live history distinguishes an actual tab refusal from no call and keeps speech in the owner tab only", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const keys = ["window", "document", "HTMLElement", "Element", "Node", "MutationObserver", "localStorage", "sessionStorage",
    "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"];
  const originals = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, writable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : window[key],
  });
  let root;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });

  const { createRoot } = await import("react-dom/client");
  const { useApp } = await import("../src/lib/store.ts");
  const { MessageView } = await import("../src/features/chat/MessageView.tsx");
  const { applyServerEvent, beginLocalReset, finishLocalReset } = await import("../src/lib/events.ts");
  const { bindLocaleSource } = await import("../src/lib/i18n.ts");
  const { loadCatalog } = await import("../src/locales/index.ts");
  root = createRoot(document.getElementById("root"));
  const chatId = "chat_fixture", sessionId = "live_fixture";
  const receipt = { id: "msg_fixture", chatId, role: "assistant", status: "done", createdAt: 1,
    liveDesktop: { omitted: 0, steps: [{ action: "tab", issue: "changed", at: 2 }] } };
  const deliver = event => applyServerEvent(event, useApp.setState, useApp.getState);
  const event = data => deliver({ type: "live.desktop", event: { chatId, sessionId, ...data } });
  const start = (historyId = receipt.id) => event({ kind: "state", state: { phase: "live", sessionId, chatId, historyId } });
  const end = () => event({ kind: "state", state: { phase: "idle", chatId, sessionId: null } });
  const say = (role, text, finished) => event({ kind: "transcript", role, text, finished });
  const render = message => act(async () => root.render(createElement(MessageView, { message })));
  const text = () => document.body.textContent;
  bindLocaleSource(() => "en", () => () => {});

  start();
  say("user", "Not an owner");
  deliver({ type: "hello", liveOwner: "tab_fixture" });
  start();
  say("user", "Switch to");
  say("assistant", "Checking");
  say("user", " the other tab", true);
  say("assistant", " Chrome.", true);
  say("user", "Stop");
  event({ kind: "interrupted" });
  say("user", "Try again");
  event({ kind: "turnComplete" });
  say("user", "<b>Private fixture</b>");
  event({ kind: "transcript", role: "assistant", text: "Other chat", chatId: "chat_sibling" });
  end();
  say("assistant", "Late output");
  deliver({ type: "message.upsert", chatId, message: receipt });
  await render(useApp.getState().messages[chatId][0]);
  assert.match(text(), /window or tab changed/);
  assert.doesNotMatch(text(), /permission|Other chat|Late output|Not an owner/i);
  assert.ok(document.querySelector("summary"));
  document.querySelector("summary").click();
  assert.equal(document.querySelector("details").open, true);
  assert.deepEqual([...document.querySelectorAll("li p[dir=auto]")].map(p => p.textContent),
    ["Switch to the other tab", "Checking Chrome.", "Stop", "Try again", "<b>Private fixture</b>"]);
  assert.equal(document.querySelector("li b"), null);
  assert.doesNotMatch(JSON.stringify([useApp.getState(), localStorage, sessionStorage]), /Private fixture|Switch to/);
  await render({ ...receipt, id: "another_message", liveDesktop: { omitted: 0, steps: [] } });
  assert.match(text(), /didn’t call any tools/);
  assert.doesNotMatch(text(), /Private fixture/);
  await render({ ...receipt, chatId: "other_chat" });
  assert.doesNotMatch(text(), /Private fixture/);
  await render(receipt);
  await act(async () => deliver({ type: "chat.removed", chatId }));
  assert.doesNotMatch(text(), /Private fixture/);

  await act(async () => {
    start();
    for (let i = 0; i < 90; i++) say("user", "Sentence " + i, true);
    say("assistant", "omitted prefix" + "x".repeat(4100) + "last words");
    end();
  });
  assert.equal(document.querySelectorAll("li p[dir=auto]").length, 80);
  assert.match(text(), /most recent text/);
  assert.match(text(), /last words/);
  assert.doesNotMatch(text(), /Sentence 0|omitted prefix/);
  await act(async () => {
    beginLocalReset();
    deliver({ type: "reset", installId: "fixture_reset" });
    finishLocalReset("fixture_reset");
  });
  assert.doesNotMatch(text(), /last words/);
  await act(async () => { start(); say("user", "Secret before lock"); });
  assert.match(text(), /Secret before lock/);
  await act(async () => useApp.getState().clearSensitiveState());
  assert.doesNotMatch(text(), /Secret before lock/);

  const steps = LIVE_DESKTOP_ACTIONS.map((action, index) => ({ at: index, action, issue: LIVE_DESKTOP_ISSUES[index] }));
  for (const locale of ["en", "pt-BR", "bg"]) {
    await loadCatalog(locale);
    bindLocaleSource(() => locale, () => () => {});
    await render({ ...receipt, liveDesktop: { steps, omitted: 4 } });
    assert.equal(document.querySelectorAll("li").length, steps.length);
    assert.doesNotMatch(text(), /voice\.liveDesktop\.|undefined|\{number\}/);

    await render({ ...receipt, liveDesktop: { omitted: 0, steps: [
      { action: "selectCell", issue: "cellNotFound", at: 1 },
      { action: "batch", issue: "unverifiedControl", at: 2 },
    ] } });
    assert.match(document.querySelector("li").textContent, /Excel/);
    assert.match(document.querySelector("summary").textContent, { en: /manually/, "pt-BR": /manualmente/, bg: /ръчно/ }[locale]);
    assert.doesNotMatch(text(), /cellNotFound|unverifiedControl|Live blocked this step|Couldn’t confirm the result/);
  }
});

import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

it("explains an email that did not go out, and lets the person say what happens next", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of ["window", "document", "Element", "DocumentFragment", "HTMLElement", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter } = await import("react-router");
  const { createRoot } = await import("react-dom/client");
  const { useApp } = await import("../src/lib/store.ts");
  const { AssistantMessage } = await import("../src/features/chat/MessageView.tsx");
  const { voiceReplyDetails } = await import("../src/features/voice/voiceReply.ts");
  const root = createRoot(document.querySelector("#root")), before = useApp.getState();
  t.after(async () => { await act(async () => root.unmount()); useApp.setState(before, true); window.close(); });

  const said = [];
  const show = async (part, { later = [], running = false, locale = "en", inVoice = false } = {}) => {
    const message = { id: "msg_fixture", chatId: "chat_fixture", role: "assistant", createdAt: 1, status: "done", parts: [{ type: "unsent", id: "part_fixture", app: "imap-mail", account: "writer@example.test", subject: "Agenda", ...part }, { type: "text", id: "text_fixture", text: "It did not go out." }] };
    await act(async () => {
      useApp.setState({ settings: { ...before.settings, locale }, chats: [{ id: "chat_fixture", running }], messages: { chat_fixture: [message, ...later] }, send: async (...args) => { said.push(args); return "chat_fixture"; } });
      root.render(el(Tooltip.Provider, null, el(MemoryRouter, null, el(AssistantMessage, { message, inVoice }))));
    });
    return message;
  };
  const card = () => document.querySelector("section");
  const buttons = () => [...card().querySelectorAll("button, a")].map(node => node.textContent);
  const press = name => act(async () => [...card().querySelectorAll("button")].find(node => node.textContent === name).click());

  const message = await show({ problem: "blocked", code: "552 5.7.0" });
  assert.equal(card().getAttribute("aria-label"), "Not sent");
  assert.match(card().textContent, /Agenda\s· writer@example\.test.*blocked this message.*code: 552 5\.7\.0/);
  assert.deepEqual(buttons(), ["Save as draft"], "the same message would be blocked again");
  assert.deepEqual(voiceReplyDetails(message, false, () => false), { show: true, autoOpen: true }, "in voice, the card comes up by itself");
  await press("Save as draft");
  assert.deepEqual(said.pop(), ["chat_fixture", "Save the email “Agenda” as a draft, with its files."]);

  await show({ problem: "unconfirmed" });
  assert.match(card().textContent, /Not confirmed.*Look in Sent Mail.*sends it twice/);
  assert.deepEqual(buttons(), ["Try again", "Save as draft"]);
  await press("Try again");
  assert.deepEqual(said.pop(), ["chat_fixture", "Send the email “Agenda” again, exactly as it was."]);

  await show({ problem: "interrupted", subject: undefined }, { inVoice: true });
  assert.doesNotMatch(card().textContent, /twice/);
  await press("Try again");
  assert.deepEqual(said.pop(), ["chat_fixture", "Send the email “no subject” again, exactly as it was."]);

  await show({ problem: "signIn" });
  assert.deepEqual(buttons(), ["Open Connections"]);
  assert.equal(card().querySelector("a").getAttribute("href"), "/connections?details=imap-mail");

  for (const past of [{ running: true }, { later: [{ id: "msg_later", chatId: "chat_fixture", role: "user", createdAt: 2, text: "Never mind." }] }]) {
    await show({ problem: "unconfirmed" }, past);
    assert.deepEqual(buttons(), [], "the chat went on, so only the reason stays");
    assert.match(card().textContent, /Look in Sent Mail/);
  }
  await show({ app: "proton-mail", problem: "connection" }, { locale: "pt-BR" });
  assert.match(card().textContent, /Não enviado.*Proton Mail Bridge/);
  assert.deepEqual(buttons(), ["Tentar de novo", "Salvar como rascunho"]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { defaultSettings } from "../server/store/seed.ts";
import { bg } from "../src/locales/bg.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";

test("a paired device is told what to paste for each model provider, and when it is wrong", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "https://my-mac.tail1234.ts.net:8788", pretendToBeVisual: true });
  for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "location"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { SignInFlow } = await import("../src/features/models/SignInFlow.tsx");
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });

  const cases = [
    ["openai", "https://auth.openai.com/api/accounts/authorize?state=fixture", "address", "models.pasteAddressRemote", "models.pasteAddressWrong", "http://127.0.0.1…"],
    ["openrouter", "https://openrouter.ai/auth?code_challenge=fixture", "code", "models.pasteCode", "models.pasteCodeWrong", ""],
    // On this computer the browser returns by itself, so pasting stays a fallback.
    ["openrouter", "https://openrouter.ai/auth?callback_url=fixture", undefined, "models.pasteAddress", "models.pasteAddressWrong", "http://localhost…"],
  ];
  for (const [locale, copy, width] of [["en", en, 1280], ["pt-BR", ptBR, 360], ["bg", bg, 320]]) {
    window.innerWidth = width;
    for (const [id, url, paste, ask, wrong, placeholder] of cases) {
      const waiting = (prompt, rejected) => ({ providerId: id, status: "waiting", url, prompt: { id: prompt, kind: "code", message: "Library text", paste, rejected } });
      const answer = t.mock.method(api, "signInAnswer", async () => waiting("second", true));
      await act(async () => {
        useApp.getState().set({ settings: { ...defaultSettings(), locale }, signIns: { [id]: waiting("first", false) } });
        root.render(el(SignInFlow, { id, label: "Sign in", key: locale + id + paste }));
      });
      const input = document.querySelector("form input");
      assert.ok(input.closest("label").textContent.includes(copy[ask]), `${locale} ${id}`);
      assert.equal(input.placeholder, placeholder);
      assert.ok(input.closest("[data-hands]"), "voice control must not fill in or send a sign-in code");
      assert.ok(!document.body.textContent.includes("Library text"));
      assert.equal(document.querySelector("form [role=alert]"), null);
      assert.equal(document.querySelector("a[target=_blank]").href, url);
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, " pasted ");
        input.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      await act(async () => document.querySelector("form button[type=submit]").click());
      assert.deepEqual(answer.mock.calls.at(-1).arguments, [id, "first", "pasted"]);
      assert.equal(document.querySelector("form [role=alert]").textContent, copy[wrong]);
      answer.mock.restore();
    }
  }
});

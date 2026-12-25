import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { SHOP_MANIFEST } from "../plugins/shop/manifest.ts";
import { DISCLOSURE_TRUST_OWNERS } from "../shared/consent-registry.ts";
import { translate } from "../src/locales/index.ts";

const disclosureOwner = DISCLOSURE_TRUST_OWNERS.plugin.settingsUiControlId;

async function setupUI(t) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "https://fixture.example.test/skills", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "EventTarget", "Element", "DocumentFragment", "HTMLElement", "HTMLInputElement", "HTMLFormElement",
    "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame",
    "cancelAnimationFrame", "localStorage",
  ]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  await import("../src/app/plugins.ts");

  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  return { root, useApp, MemoryRouter, Tooltip };
}

test("Shop Settings panel renders disclosure control and toggles Ask/Trust cleanly", async (t) => {
  const { root, useApp, MemoryRouter, Tooltip } = await setupUI(t);
  const { SkillDetails } = await import("../src/features/skills/SkillDetails.tsx");
  const tr = (key) => translate("en", key);
  const plugin = { ...SHOP_MANIFEST, kind: "plugin", source: "built-in", state: "ready" };
  let policy = "ask";
  const calls = [];
  useApp.setState({ settings: { ...useApp.getState().settings, locale: "en" }, plugins: [plugin] });
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push([init.method, path]);
    if (path === "/api/plugins/shop") return Response.json(plugin);
    if (path === "/api/plugins/shop/status") return Response.json({ disclosurePolicy: policy });
    if (init.method === "PATCH" && path === "/api/plugins/shop/permissions") {
      policy = "trust";
      return Response.json({ disclosurePolicy: policy });
    }
    if (init.method === "DELETE" && path === "/api/plugins/shop/disclosure") {
      policy = "ask";
      return Response.json({ disclosurePolicy: policy });
    }
    throw new Error(`Unexpected fetch: ${init.method} ${path}`);
  });

  await act(async () => {
    root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, el(SkillDetails, { plugin, connections: [], onClose() {} }))));
  });
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog?.textContent.includes(tr("shop.title")));
  const section = dialog.querySelector(`[data-consent-control="${disclosureOwner}"]`);
  assert.ok(section);
  const radios = [...section.querySelectorAll('[role="radio"]')];
  assert.equal(radios.length, 2);
  assert.equal(radios[0].getAttribute("aria-checked"), "true");

  await act(async () => {
    radios[1].click();
  });
  assert.equal(policy, "trust");
  assert.equal(calls.some(([m, p]) => m === "PATCH" && p === "/api/plugins/shop/permissions"), true);

  await act(async () => {
    radios[0].click();
  });
  assert.equal(policy, "ask");
  assert.equal(calls.some(([m, p]) => m === "DELETE" && p === "/api/plugins/shop/disclosure"), true);
});

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { UBER_MANIFEST } from "../plugins/uber/manifest.ts";
import { UBER_SIGN_IN_ERRORS } from "../shared/uber.ts";
import { translate } from "../src/locales/index.ts";

test("Uber automatically prepares sign-in, resumes voice, recovers on retry and refreshes stale permissions", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "https://fixture.example.test/skills", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLInputElement", "HTMLFormElement",
    "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame",
    "cancelAnimationFrame", "localStorage",
  ]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { SkillDetails } = await import("../src/features/skills/SkillDetails.tsx");
  await import("../src/app/plugins.ts");
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  const disconnected = { connected: false, readPolicy: "each", setup: { phase: "ready" } };
  const installing = { ...disconnected, setup: { phase: "installing", percent: 42 } };
  const waiting = { ...disconnected, setup: { phase: "waiting" } };
  let poll;
  t.mock.method(window, "setInterval", callback => {
    poll = callback;
    return 1;
  });
  t.mock.method(window, "clearInterval", () => { poll = undefined; });
  const label = "Example".repeat(17);
  let status, plugin, failure, pending;
  const changes = [];
  t.mock.method(globalThis, "fetch", async (path, init) => {
    const body = init.body && JSON.parse(init.body);
    if (init.method !== "GET") changes.push([init.method, path, body]);
    switch (init.method + " " + path) {
      case "GET /api/plugins/uber": return Response.json(plugin);
      case "GET /api/plugins/uber/status":
        if (failure === "load") return Response.json({}, { status: 503 });
        break;
      case "POST /api/plugins/uber/setup":
        status = installing;
        break;
      case "POST /api/plugins/uber/connection":
        if (failure) return Response.json({ code: failure, error: "private_diagnostic" }, { status: 409 });
        if (pending) await pending.promise;
        status = waiting;
        break;
      case "PATCH /api/plugins/uber/permissions":
        if (body.readVersion !== status.readVersion) return Response.json({}, { status: 409 });
        status = { ...status, readPolicy: body.readPolicy };
        break;
      case "DELETE /api/plugins/uber/connection":
        status = disconnected;
        break;
      default: throw new Error("Unexpected API request");
    }
    return Response.json(status);
  });

  for (const [locale, width, height] of [["en", 1280, 800], ["pt-BR", 360, 620], ["bg", 320, 310]]) {
    window.innerWidth = width;
    window.innerHeight = height;
    const tr = key => translate(locale, key);
    const render = state => act(async () => {
      plugin = { ...UBER_MANIFEST, kind: "plugin", state, needsSetup: true };
      useApp.setState({ settings: { ...useApp.getState().settings, locale }, plugins: [plugin] });
      const details = el(SkillDetails, { plugin, connections: [], onClose() {} });
      root.render(el(MemoryRouter, { key: locale }, el(Tooltip.Provider, {}, details)));
    });
    const dialog = () => document.querySelector('[role="dialog"]');
    const button = key => [...dialog().querySelectorAll("button")].find(b => b.textContent.trim() === tr(key));
    const click = key => act(async () => button(key).click());
    const radio = value => dialog().querySelector('[role="radio"][value="' + value + '"]');
    const tick = () => act(async () => { poll(); });
    const focus = () => act(async () => { window.dispatchEvent(new window.Event("focus")); });

    changes.length = 0;
    status = disconnected;
    failure = "load";
    await render("available");
    assert.ok(dialog().textContent.includes(tr("connections.checkError")));
    failure = undefined;
    await click("skills.details.retry");
    assert.ok(dialog().textContent.includes(tr("uber.add")));
    assert.equal(button("uber.signIn"), undefined);
    status = installing;
    await render("ready");
    assert.equal(dialog().querySelector("progress").value, 42);
    assert.ok(dialog().textContent.includes(tr("uber.installing")));
    assert.equal(button("uber.signIn"), undefined);
    assert.deepEqual(changes, [], "Adding Uber already starts setup without an extra install request");
    status = { ...disconnected, setup: { phase: "error", code: "unavailable" } };
    await tick();
    assert.equal(dialog().querySelector('[role="alert"]').textContent, tr("uber.unavailable"));
    assert.equal(poll, undefined);
    await click("skills.details.retry");
    assert.deepEqual(changes.at(-1), ["POST", "/api/plugins/uber/setup", {}]);
    status = disconnected;
    await tick();
    assert.equal(poll, undefined);
    assert.equal(dialog().querySelector("input, code"), null);
    assert.doesNotMatch(dialog().textContent, /uber login|npm install|--profile|uber-cli|agent-browser/i);
    assert.ok(dialog().textContent.includes(tr("uber.host")));
    assert.ok(dialog().textContent.includes(tr("uber.verify")));
    assert.doesNotMatch(dialog().textContent, /trip count|total de viagens|броят пътувания/i);
    assert.ok(dialog().textContent.includes(tr("uber.storage")));
    assert.ok(dialog().querySelector('a[href="https://www.uber.com/legal/"]'));
    for (failure of ["auth", "unavailable", "unsupported", "failed"]) {
      await click("uber.signIn");
      assert.deepEqual(changes.at(-1), ["POST", "/api/plugins/uber/connection", { mode: "signin" }]);
      assert.equal(dialog().querySelector('[role="alert"]').textContent, tr("uber." + failure));
      assert.ok(!dialog().textContent.includes("private_diagnostic"));
      assert.equal(useApp.getState().voiceSuspendedByPlugin, false);
    }
    failure = undefined;
    pending = Promise.withResolvers();
    await click("uber.signIn");
    assert.ok(button("uber.signIn").disabled);
    assert.equal(useApp.getState().voiceSuspendedByPlugin, true);
    await act(async () => pending.resolve());
    pending = undefined;
    assert.ok(dialog().textContent.includes(tr("uber.waiting")));
    assert.equal(button("uber.signIn"), undefined);
    await click("common.cancel");
    assert.deepEqual(changes.at(-1), ["DELETE", "/api/plugins/uber/connection", undefined]);
    assert.equal(poll, undefined);
    assert.equal(useApp.getState().voiceSuspendedByPlugin, false);
    for (const code of UBER_SIGN_IN_ERRORS) {
      await click("uber.signIn");
      assert.deepEqual(changes.at(-1), ["POST", "/api/plugins/uber/connection", { mode: "signin" }]);
      assert.equal(useApp.getState().voiceSuspendedByPlugin, true);
      status = { ...disconnected, setup: { phase: "error", code } };
      if (code === "auth") await focus();
      else await tick();
      const key = code === "verify" ? "uber.verifyFailed" : code === "login-page" ? "uber.loginPage" : "uber." + code;
      assert.equal(dialog().querySelector('[role="alert"]').textContent, tr(key));
      assert.equal(poll, undefined);
      assert.equal(useApp.getState().voiceSuspendedByPlugin, false);
      assert.ok(button("uber.signIn"));
      assert.equal(button("skills.details.retry"), undefined, "Sign-in failures should never reinstall Uber");
    }
    await click("uber.signIn");
    assert.equal(useApp.getState().voiceSuspendedByPlugin, true);
    status = { connected: true, label, readVersion: "fixture_1", readPolicy: "each" };
    await tick();
    assert.equal(poll, undefined);
    assert.equal(useApp.getState().voiceSuspendedByPlugin, false);
    assert.ok(dialog().textContent.includes(label));
    assert.ok(dialog().textContent.includes(tr("uber.money")));
    assert.ok(dialog().textContent.includes(tr("uber.disconnectHint")));
    assert.equal(radio("each").getAttribute("aria-checked"), "true");
    status = { ...status, readVersion: "fixture_2" };
    await act(async () => radio("allow").click());
    assert.equal(radio("each").getAttribute("aria-checked"), "true");
    assert.equal(dialog().querySelector('[role="alert"]').textContent, tr("common.actionFailed"));
    for (const readPolicy of ["chat", "allow", "each"]) {
      await act(async () => radio(readPolicy).click());
      assert.deepEqual(changes.at(-1), ["PATCH", "/api/plugins/uber/permissions", { readPolicy, readVersion: "fixture_2" }]);
      assert.equal(radio(readPolicy).getAttribute("aria-checked"), "true");
    }
    status = { ...status, external: true };
    await focus();
    assert.ok(dialog().textContent.includes(tr("uber.externalHint")));
    await click("connections.disconnect");
    assert.deepEqual(changes.at(-1), ["DELETE", "/api/plugins/uber/connection", undefined]);
    assert.ok(button("uber.signIn"));
    assert.equal(radio("each"), null);
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { SUPPORTED_LOCALES } from "../shared/brand.ts";
import { APP_IDS } from "../shared/types/policy-primitives.ts";
import { sensitiveChanges, supportedChanges, supportsWholeAccount } from "../shared/sensitive-changes.ts";
import { changeAllowedWithoutReview, sensitiveDecision, standingGrant } from "../shared/standing-grants.ts";
import { seedConnections } from "../server/store/seed.ts";
import { loadCatalog, translate } from "../src/locales/index.ts";

// Check the meaning of the translated copy independently of the keys the UI uses.
// Replacing "unless…" with a promise to review every change must fail even if the keys stay the same.
test("each locale explains default exceptions, switch direction and the separate data check", async () => {
  const expectations = {
    en: [/by default/i, /unless|except/i, /allow .*without asking/i, /action permissions unchanged/i],
    "pt-BR": [/por padrão/i, /salvo|exceto/i, /permiti.*sem perguntar/i, /mantém as permissões de ações/i],
    bg: [/по подразбиране/i, /освен/i, /разрешите без питане/i, /запазва разрешенията за действия/i],
    fr: [/par défaut/i, /sauf si/i, /autoriser sans demander/i, /les autorisations d’action .*restent/i],
    de: [/standardmäßig/i, /außer/i, /ohne Nachfrage zu erlauben/i, /bleiben Aktionsberechtigungen .*bestehen/i],
    it: [/di norma/i, /a meno che/i, /consentirla senza chiedere/i, /restano i permessi delle azioni/i],
    es: [/por defecto/i, /salvo que/i, /permitirlo sin preguntar/i, /siguen los permisos de acciones/i],
  };
  for (const { code } of SUPPORTED_LOCALES) {
    await loadCatalog(code);
    assert.ok(expectations[code], `Review the permission wording in ${code}`);
    const [byDefault, exceptions, switchOn, dataCheck] = expectations[code];
    assert.match(translate(code, "connections.access.askDefault"), byDefault);
    assert.match(translate(code, "connections.access.askHint"), exceptions);
    assert.match(translate(code, "connections.exceptionsHint"), switchOn);
    assert.match(translate(code, "disclosure.sensitiveCheckHint"), dataCheck);
  }
});

test("every app exposes one positive control per eligible grant and no control for a blocked or implicit grant", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "https://ui.example.test" });
  for (const key of ["window", "document", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "HTMLButtonElement", "Node", "MutationObserver", "Event", "getComputedStyle", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { api } = await import("../src/lib/api.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { SensitiveChanges } = await import("../src/features/connections/SensitiveChanges.tsx");
  const { accessOptions, changeLabel, effectTitle, ordinaryChangeLabel } = await import("../src/features/connections/shared.tsx");
  const container = document.querySelector("#root");
  const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  const calls = [];
  t.mock.method(api, "setStanding", async (...args) => { calls.push(args); });
  const account = { id: "work", composioId: "ca_fixture_work", status: "active", connectedAt: 12, label: "Work" };
  const render = async conn => act(async () => root.render(createElement(SensitiveChanges, {
    conn, busy: false, save: async request => { await request(); return true; },
  })));
  const seeds = seedConnections();
  for (const { code } of SUPPORTED_LOCALES) {
    await loadCatalog(code);
    await act(async () => useApp.getState().set({ settings: { ...useApp.getState().settings, locale: code } }));
    const tr = key => translate(code, key);
    assert.equal(changeLabel("ask"), tr("connections.access.askDefault"));
    assert.notEqual(changeLabel("ask"), tr("connections.access.ask"), "Defaults with exceptions must differ from mandatory approval");
    for (const app of APP_IDS) {
      const seed = seeds.find(conn => conn.app === app);
      assert.ok(seed, app);
      const base = { ...seed, accounts: [account], state: "ready", live: true, userDisabled: false, standing: [] };
      const choices = accessOptions(base);
      assert.deepEqual(choices.map(o => o.value), ["read", "ask", "write"]);
      assert.deepEqual(choices.map(o => o.label), choices.map(o => changeLabel(o.value)));
      assert.equal(new Set(choices.map(o => o.label)).size, choices.length);
      assert.equal(choices[1].hint, tr("connections.access.askHint"));
      for (const access of ["read", "ask", "write"]) {
        const conn = { ...base, access };
        const context = [code, app, access].join(" ");
        const effects = supportedChanges(app);
        const eligible = [
          ...seed.reviewActions.map(kind => standingGrant(conn, kind, account.id)),
          ...effects.map(effect => standingGrant(conn, sensitiveChanges[effect].kind, account.id, { effect, target: null })),
        ].filter(Boolean);
        if (access !== "read") {
          assert.equal(eligible.filter(g => g.sensitive).length, effects.filter(supportsWholeAccount).length, context);
        }
        const grants = new Map(eligible.map(grant => {
          const title = grant.sensitive ? effectTitle(conn, grant.sensitive.effect, code) : ordinaryChangeLabel(conn, grant.kind);
          return ["Work · " + title + " · " + tr("sensitive.allowAccount"), grant];
        }));
        assert.equal(grants.size, eligible.length, context + " duplicate labels");
        for (const allow of [true, false]) {
          if (!allow && !eligible.length) continue;
          const snapshot = { ...conn, standing: allow ? [] : eligible, disclosurePolicy: allow ? "ask" : "trust" };
          await render(snapshot);
          const switches = [...container.querySelectorAll('[role="switch"]')];
          assert.deepEqual(switches.map(b => b.getAttribute("aria-label")).sort(), [...grants.keys()].sort(), context);
          const targeted = effects.filter(e => sensitiveChanges[e].targeted && (allow || !supportsWholeAccount(e)));
          assert.equal(container.querySelectorAll("button[aria-label]:not([role=switch])").length,
            access === "read" ? 0 : targeted.length, context + " destination editors");
          for (const control of switches) {
            const grant = grants.get(control.getAttribute("aria-label"));
            const { kind, sensitive } = grant;
            const allowed = sensitive ? sensitiveDecision(snapshot, account.id, [{
              effect: sensitive.effect, target: sensitiveChanges[sensitive.effect].targeted ? "fixture" : null,
            }]).allowed : changeAllowedWithoutReview(snapshot, kind, account.id);
            assert.equal(allowed, !allow, context);
            assert.equal(control.getAttribute("aria-checked"), String(allowed), context);
            assert.ok(control.parentElement.textContent.includes(tr(allowed ? "sensitive.covered" : "sensitive.ask")), context);
            await act(async () => control.click());
            assert.deepEqual(calls.splice(0), [[app, grant, allow]], context);
          }
        }
      }
    }
  }
});

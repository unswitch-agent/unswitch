import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { getExtensionDetail, listExtensions } from "../server/core/plugins.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";

test("SkillsPage organizes 65 skills by category, filters by search/status/category, and lazily loads SkillDetails + references", async (t) => {
  registerBuiltInPlugins();
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/skills", pretendToBeVisual: true });
  for (const key of [
    "window",
    "document",
    "HTMLElement",
    "HTMLFormElement",
    "HTMLInputElement",
    "Node",
    "NodeFilter",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { SkillsPage } = await import("../src/features/skills/SkillsPage.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const state = user(LOCAL_USER);
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  const setInput = async (input, value) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  };
  const click = (el) =>
    act(async () => {
      assert.ok(el);
      el.click();
    });

  let failFirstDetail = true;
  const fetchedIds = [];
  t.mock.method(api, "getPluginDetail", async (id) => {
    fetchedIds.push(id);
    if (failFirstDetail) {
      failFirstDetail = false;
      throw new Error("Transient fetch failure");
    }
    const detail = getExtensionDetail(LOCAL_USER, id);
    assert.ok(detail);
    return detail;
  });

  // Exercise English view: category pills, search, status filter, collapse all, empty state, detail modal + retry + references.
  state.settings.locale = "en";
  const enExtensions = listExtensions(LOCAL_USER);
  await act(async () => {
    useApp.getState().set({
      settings: structuredClone(state.settings),
      plugins: enExtensions,
      connections: state.connections,
    });
    root.render(createElement(MemoryRouter, {}, createElement(Tooltip.Provider, {}, createElement(SkillsPage))));
  });

  // 1. Category filter strip renders All + 13 canonical categories + Plugins.
  const catNav = document.querySelector(`nav[aria-label="${en["skills.categoriesAria"]}"]`);
  assert.ok(catNav);
  const pills = [...catNav.querySelectorAll("button")];
  assert.equal(pills.length, 15, "Expected All + 13 categories + Plugins pills");
  assert.ok(pills[0].textContent.includes(en["skills.categoryAll"]));
  assert.ok(pills.some((b) => b.textContent.includes("Documents & Design")));
  assert.ok(pills.some((b) => b.textContent.includes("Notes & Knowledge")));
  assert.ok(pills.some((b) => b.textContent.includes("Small Business")));
  const researchPill = pills.find((b) => b.textContent.includes("Research & Health"));
  assert.ok(researchPill, "Expected Research & Health category pill");
  const generalPill = pills.find((b) => b.textContent.includes("General"));
  assert.ok(generalPill, "Expected General category pill");

  // 2. Clicking a category pill scopes visible skills to that category.
  const notesPill = pills.find((b) => b.textContent.includes("Notes & Knowledge"));
  await click(notesPill);
  assert.ok(document.body.textContent.includes("Structured Markdown & Obsidian notes"));
  assert.ok(document.body.textContent.includes("Visual canvases & mind maps"));
  assert.ok(document.body.textContent.includes("Note trackers & Obsidian Bases"));
  assert.equal(document.body.textContent.includes("Contract review"), false);

  await click(researchPill);
  assert.ok(document.body.textContent.includes("openFDA drug, device & food safety"));
  assert.ok(document.body.textContent.includes("ClinicalTrials.gov search"));
  assert.ok(document.body.textContent.includes("Europe PMC open-access literature"));
  assert.ok(document.body.textContent.includes("PubMed & PMC biomedical search"));
  assert.equal(document.body.textContent.includes("Contract review"), false);

  await click(generalPill);
  assert.ok(document.body.textContent.includes("Unswitch guide & troubleshooting"));
  assert.ok(document.body.textContent.includes("Workflow to skill builder"));
  assert.equal(document.body.textContent.includes("Contract review"), false);

  // 3. Clicking Clear filters resets back to full catalog.
  const clearBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === en["skills.clearFilters"]);
  await click(clearBtn);
  assert.ok(document.body.textContent.includes("Contract review"));

  // 4. Search input matches by keyword/tag and handles empty state cleanly.
  const searchInput = document.querySelector(`input[aria-label="${en["skills.searchPlaceholder"]}"]`);
  assert.ok(searchInput);
  await setInput(searchInput, "redline");
  assert.ok(document.body.textContent.includes("Contract review"));
  assert.equal(document.body.textContent.includes("Theme factory"), false);

  await setInput(searchInput, "zzz-no-such-skill-xyz");
  assert.ok(document.body.textContent.includes(en["skills.noMatchTitle"]));
  const clearEmpty = [...document.querySelectorAll("button")].find((b) => b.textContent === en["skills.clearFilters"]);
  await click(clearEmpty);
  assert.equal(searchInput.value, "");

  // 5. Status filter "Available" shows non-enabled skills & opt-in plugins.
  const availBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === en["skills.status.available"]);
  await click(availBtn);
  assert.ok(document.body.textContent.includes("Inbox triage"));
  assert.equal(document.body.textContent.includes("Word documents (.docx)"), false);
  const allStatusBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === en["skills.status.all"]);
  await click(allStatusBtn);

  // 6. Collapse all / Expand all toggles category groups.
  const collapseBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === en["skills.collapseAll"]);
  await click(collapseBtn);
  assert.equal(document.body.textContent.includes("Contract review"), false);
  const expandBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === en["skills.expandAll"]);
  await click(expandBtn);
  assert.ok(document.body.textContent.includes("Contract review"));

  // 7. Opening SkillDetails lazily fetches full instructions & references, surfaces error + retry cleanly.
  const notesDetailsBtn = document.querySelector(`button[aria-label="${en["skills.readMoreAria"].replace("{name}", "Structured Markdown & Obsidian notes")}"]`);
  await click(notesDetailsBtn);
  const dialog = () => document.querySelector("[role=dialog]");
  assert.ok(dialog());
  assert.ok(dialog().textContent.includes(en["skills.details.loadFailed"]));
  assert.ok(dialog().textContent.includes("MIT"));

  // Click retry -> succeeds and loads instructions + 3 bundled references (callouts.md, embeds.md, properties.md).
  const retryBtn = [...dialog().querySelectorAll("button")].find((b) => b.textContent.includes(en["skills.details.retry"]));
  await click(retryBtn);
  assert.ok(fetchedIds.filter((id) => id === "notes-markdown").length >= 2);
  assert.ok(dialog().textContent.includes("Unswitch Built-in Notes"));
  assert.ok(dialog().textContent.includes(en["skills.details.referencesTitle"].replace("{count}", "3")));
  assert.ok(dialog().textContent.includes("callouts.md"));
  assert.ok(dialog().textContent.includes("embeds.md"));
  assert.ok(dialog().textContent.includes("properties.md"));

  const closeBtn = dialog().querySelector(`button[aria-label="${en["common.close"]}"]`);
  await click(closeBtn);
  assert.equal(dialog(), null);

  // 8. Exercise semantic search strip states (idle -> download click -> downloading -> error -> ready).
  let downloadCalls = 0;
  t.mock.method(api, "downloadSemanticModel", async () => {
    downloadCalls++;
    return {
      enabled: false,
      stage: "downloading",
      progress: 0.42,
      downloadMb: 129,
      downloaded: false,
      indexed: null,
    };
  });

  await act(async () => {
    useApp.getState().set({
      memorySearch: {
        enabled: false,
        stage: "off",
        progress: 0,
        downloadMb: 129,
        downloaded: false,
        indexed: null,
      },
    });
  });
  const region = () => document.querySelector(`[role="region"][aria-label="${en["skills.semantic.title"]}"]`);
  assert.ok(region());
  assert.ok(region().textContent.includes(en["skills.semantic.idle"].replace("{mb}", "129")));
  const downloadBtn = [...region().querySelectorAll("button")].find((b) =>
    b.textContent.includes(en["skills.semantic.download"].replace("{mb}", "129")),
  );
  await click(downloadBtn);
  assert.equal(downloadCalls, 1);

  const progressBar = region().querySelector('[role="progressbar"]');
  assert.ok(progressBar);
  assert.equal(progressBar.getAttribute("aria-valuenow"), "42");
  assert.ok(
    region().textContent.includes(
      en["skills.semantic.downloading"].replace("{mb}", "129").replace("{percent}", "42"),
    ),
  );

  await act(async () => {
    useApp.getState().set({
      memorySearch: {
        enabled: false,
        stage: "error",
        progress: 0,
        downloadMb: 129,
        downloaded: false,
        indexed: null,
        error: "Network offline",
      },
    });
  });
  assert.ok(region().textContent.includes("Network offline"));
  assert.ok([...region().querySelectorAll("button")].some((b) => b.textContent.includes(en["skills.semantic.retry"])));

  await act(async () => {
    useApp.getState().set({
      memorySearch: {
        enabled: false,
        stage: "off",
        progress: 1,
        downloadMb: 129,
        downloaded: true,
        indexed: null,
      },
    });
  });
  assert.ok(region().textContent.includes(en["skills.semantic.readyBadge"]));
  assert.ok(region().textContent.includes(en["skills.semantic.ready"]));

  // 9. Exercise pt-BR view with accent-insensitive search ("orcamento" / "revisao") and localized semantic status.
  state.settings.locale = "pt-BR";
  const ptExtensions = listExtensions(LOCAL_USER);
  await act(async () => {
    useApp.getState().set({
      settings: structuredClone(state.settings),
      plugins: ptExtensions,
      connections: state.connections,
    });
    root.render(createElement(MemoryRouter, {}, createElement(Tooltip.Provider, {}, createElement(SkillsPage))));
  });
  assert.ok(document.body.textContent.includes(ptBR["skills.semantic.title"]));
  assert.ok(document.body.textContent.includes(ptBR["skills.semantic.ready"]));
  const ptSearch = document.querySelector(`input[aria-label="${ptBR["skills.searchPlaceholder"]}"]`);
  assert.ok(ptSearch);
  await setInput(ptSearch, "revisao contrato");
  assert.ok(document.body.textContent.includes("Revisão de contratos"));
});

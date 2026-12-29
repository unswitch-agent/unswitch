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
    "EventTarget",
    "Element",
    "DocumentFragment",
    "HTMLElement",
    "HTMLFormElement",
    "HTMLInputElement",
    "Node",
    "NodeFilter",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "PointerEvent",
    "KeyboardEvent",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.HTMLElement.prototype.scrollIntoView ??= () => {};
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
  const picker = document.querySelector("select[aria-label='" + en["skills.categoriesAria"] + "']");
  assert.equal(picker.options.length, pills.length);
  await setInput(searchInput, "meeting");
  assert.match(document.querySelector("h3 button").textContent, /meeting/i);
  await setInput(searchInput, "redline");
  assert.ok(document.body.textContent.includes("Contract review"));
  assert.equal(document.body.textContent.includes("Theme factory"), false);

  await setInput(searchInput, "zzz-no-such-skill-xyz");
  assert.ok(document.body.textContent.includes(en["skills.noMatchTitle"]));
  const clearEmpty = [...document.querySelectorAll("button")].find((b) => b.textContent === en["skills.clearFilters"]);
  assert.equal([...document.querySelectorAll("button")].filter(b => b.textContent === en["skills.clearFilters"]).length, 1);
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
  const notesDetailsBtns = document.querySelectorAll(`button[aria-label="${en["skills.readMoreAria"].replace("{name}", "Structured Markdown & Obsidian notes")}"]`);
  assert.equal(notesDetailsBtns.length, 1);
  await click(notesDetailsBtns[0]);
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

  // Installed configurable plugins render an explicit Configure button; available plugins render Details + Add.
  const visualsConfigureBtns = document.querySelectorAll(`button[aria-label="${en["skills.configureAria"].replace("{name}", "Visuals")}"]`);
  assert.equal(visualsConfigureBtns.length, 1);
  assert.equal(visualsConfigureBtns[0].textContent, en["skills.configure"]);
  await click(visualsConfigureBtns[0]);
  assert.ok(dialog());
  assert.ok(dialog().textContent.includes("Visuals"));
  await click(dialog().querySelector(`button[aria-label="${en["common.close"]}"]`));
  assert.equal(dialog(), null);

  const telegramDetailsBtns = document.querySelectorAll(`button[aria-label="${en["skills.readMoreAria"].replace("{name}", "Telegram")}"]`);
  assert.equal(telegramDetailsBtns.length, 1);
  assert.equal(telegramDetailsBtns[0].textContent, en["connections.details"]);
  assert.ok(document.querySelector(`button[aria-label="${en["skills.addAria"].replace("{name}", "Telegram")}"]`));
  await click(telegramDetailsBtns[0]);
  assert.ok(dialog());
  assert.ok(dialog().textContent.includes("Telegram"));
  await click(dialog().querySelector(`button[aria-label="${en["common.close"]}"]`));
  assert.equal(dialog(), null);

  // A missing provider opens a choice, and a ready equivalent removes the prompt on both surfaces.
  const choose = async (trigger, name) => {
    assert.ok(trigger);
    await act(async () => trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const options = [...document.querySelectorAll("[role=menuitem]")];
    const option = options.find(el => el.textContent.startsWith(name));
    assert.ok(option, "expected provider " + name);
    await click(option);
    return options.map(el => el.textContent);
  };
  const openSkill = name => click([...document.querySelectorAll("h3 button")].find(el => el.textContent === name));
  const refresh = async () => act(async () => useApp.getState().set({
    plugins: listExtensions(LOCAL_USER), connections: structuredClone(state.connections), connectApp: null,
  }));
  await setInput(searchInput, "proton mail triage");
  assert.ok(document.body.textContent.includes("Inbox triage"));
  assert.ok(document.querySelector('[title="Email"]'));
  await openSkill("Inbox triage");
  assert.ok(dialog().textContent.includes(en["skills.anyProvider"]));
  assert.doesNotMatch(dialog().textContent, /Gmail/i);
  const mailOptions = await choose(dialog().querySelector('button[aria-label="Connect your email"]'), "IMAP / SMTP");
  assert.equal(mailOptions.length, 6);
  assert.ok(mailOptions.includes("OutlookConnect"));
  assert.equal(useApp.getState().connectApp, "imap-mail");
  assert.equal(dialog(), null);

  state.enabledExtensions["meeting-prep"] = true;
  state.connections.find(c => c.app === "imap-mail").state = "ready";
  state.connections.find(c => c.app === "icloud-calendar").state = "disabled";
  state.connections.find(c => c.app === "caldav-calendar").state = "needs-attention";
  await refresh();
  await setInput(searchInput, "meeting prep");
  assert.ok(!document.querySelector('button[aria-label="Connect your email"]'));
  const calendarOptions = await choose(document.querySelector('button[aria-label="Connect your calendar"]'), "CalDAV");
  assert.equal(calendarOptions.length, 5);
  assert.ok(calendarOptions.includes("iCloud Calendar" + en["common.turnOn"]));
  assert.ok(calendarOptions.includes("CalDAV" + en["connections.reconnect"]));
  assert.equal(useApp.getState().connectApp, "caldav-calendar");
  await refresh();
  await openSkill("Meeting prep");
  assert.ok(dialog().textContent.includes("IMAP / SMTP"));
  assert.equal(dialog().querySelectorAll('button[aria-haspopup="menu"]').length, 1);
  state.connections.find(c => c.app === "caldav-calendar").state = "ready";
  await refresh();
  assert.ok(dialog().textContent.includes("CalDAV"));
  assert.doesNotMatch(dialog().textContent, /Gmail|Google Calendar/);
  assert.equal(dialog().querySelectorAll('button[aria-haspopup="menu"]').length, 0);
  await click(dialog().querySelector(`button[aria-label="${en["common.close"]}"]`));
  await setInput(searchInput, "");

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
  // It is a sheet only while open, with the class that its words take their colors from.
  const fold = () => region().closest("details");
  const sheet = () => [fold().open, fold().classList.contains("bg-surface")];
  const press = async () => {
    await click(fold().querySelector("summary"));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  };
  assert.deepEqual(sheet(), [false, false]);
  await press();
  assert.deepEqual(sheet(), [true, true]);
  await press();
  assert.deepEqual(sheet(), [false, false]);
  const downloadBtn = [...region().querySelectorAll("button")].find((b) =>
    b.textContent.includes(en["skills.semantic.download"].replace("{mb}", "129")),
  );
  await click(downloadBtn);
  assert.equal(downloadCalls, 1);

  const progressBar = region().querySelector('[role="progressbar"]');
  assert.ok(progressBar);
  assert.equal(progressBar.getAttribute("aria-valuenow"), "42");
  assert.deepEqual(sheet(), [true, true], "a download opens it");
  await press();
  await act(async () => useApp.getState().set({ memorySearch: { ...useApp.getState().memorySearch, progress: 0.42001 } }));
  assert.deepEqual(sheet(), [false, false], "progress doesn't open it again");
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

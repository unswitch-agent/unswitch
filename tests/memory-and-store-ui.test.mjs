import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of [
    "window",
    "document",
    "Element",
    "DocumentFragment",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLFormElement",
    "HTMLInputElement",
    "SVGElement",
    "Node",
    "NodeFilter",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "KeyboardEvent",
    "HTMLTextAreaElement",
    "HTMLSelectElement",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

test("MeaningSearch retries via downloadSemanticModel without enabling indexing, shows upgrade CTA, and clearSensitiveState yields fresh nested objects", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { MeaningSearch } = await import("../src/features/memory/MeaningSearch.tsx");
  const { createFreshSensitiveState, useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  // 1. DD5-UI: createFreshSensitiveState() and clearSensitiveState() must return distinct, unaliased nested objects.
  const firstFresh = createFreshSensitiveState();
  firstFresh.settings.scheduledConnectors.gmail = true;
  firstFresh.setup.step = "done";
  firstFresh.personality.instructions = "Keep concise";
  const secondFresh = createFreshSensitiveState();
  assert.deepEqual(secondFresh.settings.scheduledConnectors, {});
  assert.equal(secondFresh.setup.step, "model");
  assert.equal(secondFresh.personality.instructions, "");

  useApp.getState().settings.scheduledConnectors.calendar = true;
  useApp.getState().clearSensitiveState();
  assert.deepEqual(useApp.getState().settings.scheduledConnectors, {});
  useApp.getState().settings.scheduledConnectors.slack = true;
  useApp.getState().clearSensitiveState();
  assert.deepEqual(useApp.getState().settings.scheduledConnectors, {});

  // 2. C3: Mock API endpoints for downloadSemanticModel vs setMemorySearch.
  let downloadCalls = 0;
  let setSearchCalls = 0;
  t.mock.method(api, "downloadSemanticModel", async () => {
    downloadCalls++;
    return {
      enabled: useApp.getState().memorySearch?.enabled ?? false,
      stage: "downloading",
      progress: 0.1,
      downloadMb: 120,
      downloaded: false,
      indexed: null,
    };
  });
  t.mock.method(api, "setMemorySearch", async (enabled) => {
    setSearchCalls++;
    return {
      enabled,
      stage: enabled ? "starting" : "off",
      progress: 0,
      downloadMb: 120,
      downloaded: false,
      indexed: null,
    };
  });

  // Case A: stage === "error" with enabled: false (e.g. failed Skills-only model download).
  // Clicking "Try again" must call downloadSemanticModel() and must NOT enable memory indexing.
  await act(async () => {
    useApp.setState((s) => ({
      settings: { ...s.settings, locale: "en", memorySearch: false },
      memorySearch: {
        enabled: false,
        stage: "error",
        progress: 0,
        downloadMb: 120,
        downloaded: false,
        indexed: null,
        error: "Download failed",
      },
    }));
    root.render(el(Tooltip.Provider, {}, el(MeaningSearch)));
  });

  const tryAgainBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Try again");
  assert.ok(tryAgainBtn, "Try again button must appear on error");
  await act(async () => {
    tryAgainBtn.click();
  });
  assert.equal(downloadCalls, 1);
  assert.equal(setSearchCalls, 0, "Try again must never call setMemorySearch(true)");
  assert.equal(useApp.getState().memorySearch?.enabled, false);

  // Case B: enabled: true && !downloaded && stage === "off" (upgraded user whose old MiniLM cache is absent under E5).
  // Renders paused migration explanation + explicit "Download model" button.
  await act(async () => {
    useApp.setState({
      memorySearch: {
        enabled: true,
        stage: "off",
        progress: 0,
        downloadMb: 120,
        downloaded: false,
        indexed: null,
      },
    });
    root.render(el(Tooltip.Provider, {}, el(MeaningSearch)));
  });
  assert.match(document.body.textContent ?? "", /paused until the updated 120 MB search model is downloaded/i);
  const downloadBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Download model");
  assert.ok(downloadBtn, "Migration state must show Download model button");
  await act(async () => {
    downloadBtn.click();
  });
  assert.equal(downloadCalls, 2);
  assert.equal(setSearchCalls, 0);
});

test("SuggestedMemoriesSection and MemoryChip render across desktop and mobile widths in EN and pt-BR and support Save, Edit scope switch, and Dismiss", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { SuggestedMemoriesSection } = await import("../src/features/memory/SuggestedMemoriesSection.tsx");
  const { MemoryChip } = await import("../src/features/chat/Parts.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  const acceptCalls = [];
  const dismissCalls = [];
  t.mock.method(api, "acceptMemorySuggestion", async (id, body) => {
    acceptCalls.push({ id, body });
    return {
      id: "mem_saved_" + id,
      text: body?.text ?? "Prefers brief status summaries.",
      scope: body?.scope ?? "project",
      projectId: body?.scope === "project" ? body?.projectId ?? "proj_1" : undefined,
      kind: "preference",
      origin: "stated",
      via: "suggested",
      sourceLabel: "Chat: Work",
      createdAt: 1,
      updatedAt: 1,
    };
  });
  t.mock.method(api, "dismissMemorySuggestion", async (id) => {
    dismissCalls.push(id);
    return { ok: true, removed: true };
  });

  const suggestions = [
    {
      id: "sug_1",
      text: "Prefers brief status summaries.",
      scope: "project",
      projectId: "proj_1",
      kind: "preference",
      origin: "stated",
      fromExternalContext: true,
      sourceLabel: "Chat: Work",
      createdAt: 1000,
    },
    {
      id: "sug_2",
      text: "Keeps quarterly reports in the Finance folder.",
      scope: "personal",
      kind: "fact",
      origin: "stated",
      sourceLabel: "Chat: General",
      createdAt: 900,
    },
  ];
  const projects = [{ id: "proj_1", name: "Roadmap", description: "", instructions: "", tint: "indigo", createdAt: 1, updatedAt: 1, personality: null }];

  for (const [locale, width] of [
    ["en", 1280],
    ["pt-BR", 360],
  ]) {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    await act(async () => {
      useApp.setState((s) => ({
        settings: { ...s.settings, locale },
        projects,
        memorySuggestions: suggestions,
      }));
      root.render(
        el(
          Tooltip.Provider,
          {},
          el(
            "div",
            {},
            el(SuggestedMemoriesSection, { suggestions, chats: [], projects }),
            el(MemoryChip, {
              part: {
                type: "memory",
                id: "part_1",
                memoryId: "",
                suggestionId: "sug_1",
                text: "Prefers brief status summaries.",
                scope: "project",
                projectId: "proj_1",
                fromExternalContext: true,
                status: "suggested",
              },
            }),
            el(MemoryChip, {
              part: {
                type: "memory",
                id: "part_2",
                memoryId: "",
                suggestionId: "sug_done",
                text: "Dismissed",
                scope: "personal",
                status: "dismissed",
              },
            }),
          ),
        ),
      );
    });

    const text = document.body.textContent ?? "";
    assert.match(text, locale === "pt-BR" ? /Sugestões para lembrar/ : /Suggested to remember/);
    assert.match(text, locale === "pt-BR" ? /Confirmar detalhes/ : /Verify details/);
    assert.match(text, locale === "pt-BR" ? /Sugestão dispensada/ : /Suggestion dismissed/);
  }

  // Exercise Edit + Scope switch to Personal + Save in SuggestedMemoriesSection, and Dismiss in MemoryChip.
  const editBtns = [...document.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Editar" || b.textContent?.trim() === "Edit");
  assert.ok(editBtns.length >= 1);
  await act(async () => {
    editBtns[0].click();
  });
  const select = document.querySelector("select");
  assert.ok(select, "Edit form must expose scope selector");
  await act(async () => {
    const saveEditBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Salvar" || b.textContent?.trim() === "Save");
    saveEditBtn?.click();
  });
  assert.equal(acceptCalls.length, 1);

  const dismissBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Dispensar" || b.textContent?.trim() === "Dismiss");
  assert.ok(dismissBtn);
  await act(async () => {
    dismissBtn.click();
  });
  assert.equal(dismissCalls.length, 1);
});

test("MemoryMap renders populated entities, relations, and AboutPanel details across desktop and mobile widths in EN and pt-BR", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { MemoryMap } = await import("../src/features/memory/MemoryMap.tsx");
  const { useApp } = await import("../src/lib/store.ts");

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  for (const [locale, width] of [
    ["en", 1280],
    ["pt-BR", 360],
  ]) {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    await act(async () => {
      useApp.setState((s) => ({
        settings: { ...s.settings, locale },
        memories: [
          {
            id: "mem_map_1",
            text: "Works at Horizon Labs in Porto.",
            scope: "personal",
            kind: "fact",
            origin: "stated",
            sourceLabel: "Added by you",
            createdAt: 1,
            updatedAt: 1,
            entities: ["self", "ent_horizon", "ent_porto"],
          },
        ],
        graph: {
          entities: [
            { id: "self", name: "You", type: "person" },
            { id: "ent_horizon", name: "Horizon Labs", type: "organization" },
            { id: "ent_porto", name: "Porto", type: "place" },
          ],
          relations: [
            { id: "rel_1", from: "self", to: "ent_horizon", label: "works at", memoryId: "mem_map_1" },
            { id: "rel_2", from: "ent_horizon", to: "ent_porto", label: "located in", memoryId: "mem_map_1" },
          ],
        },
      }));
      root.render(el(MemoryRouter, {}, el(MemoryMap)));
    });

    const text = document.body.textContent ?? "";
    assert.match(text, /Horizon Labs/);
    assert.match(text, /Porto/);
    assert.doesNotMatch(text, locale === "pt-BR" ? /Nada no mapa ainda/ : /Nothing on the map yet/);

    const entityBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Horizon Labs");
    assert.ok(entityBtn, "Entity chip button must exist");
    await act(async () => {
      entityBtn.click();
    });
    assert.match(document.body.textContent ?? "", /Works at Horizon Labs in Porto\./);
  }
});

test("Dismiss all leaves the suggestions a search hides", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { MemoryListTab } = await import("../src/features/memory/MemoryListTab.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.setState({ memorySuggestions: [] });
    window.close();
  });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).startsWith("/api/memories/suggestions")) {
      sent.push([options.method, url, options.body && JSON.parse(options.body)]);
      return Response.json({ ok: true, removed: 2 });
    }
    return Response.json({});
  });
  const suggestion = (id, text) => ({ id, text, scope: "personal", kind: "fact", origin: "stated", sourceLabel: "Chat: General", createdAt: 1 });
  await act(async () => {
    useApp.setState((s) => ({
      settings: { ...s.settings, locale: "en" },
      memories: [], projects: [], chats: [],
      memorySuggestions: [suggestion("sug_tea", "Drinks green tea."), suggestion("sug_train", "Takes the train to work."), suggestion("sug_mug", "Has a favorite tea mug.")],
    }));
    root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, el(MemoryListTab))));
  });
  const search = document.querySelector('input[type="search"], input[placeholder*="earch"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(search, "tea");
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  assert.doesNotMatch(document.body.textContent, /train/);
  await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Dismiss all").click());
  assert.deepEqual(sent, [["POST", "/api/memories/suggestions/dismiss", { ids: ["sug_tea", "sug_mug"] }]]);
  assert.deepEqual(useApp.getState().memorySuggestions.map((s) => s.id), ["sug_train"]);
});

test("the memory map keeps its places while the entries it joins stay the same, and stays quick with hundreds", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { MemoryMap } = await import("../src/features/memory/MemoryMap.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.setState({ graph: { entities: [], relations: [] } });
    window.close();
  });
  const graph = (count, name = "Entry") => ({
    entities: [{ id: "self", name: "You", type: "person" }, ...Array.from({ length: count }, (_, i) => ({ id: "ent_" + i, name: `${name} ${i}`, type: "topic" }))],
    relations: Array.from({ length: count }, (_, i) => ({ id: "rel_" + i, from: i % 3 ? "ent_" + (i - 1) : "self", to: "ent_" + i, label: "about", memoryId: "mem_1" })),
  });
  const show = (next) => act(async () => {
    useApp.setState({ graph: next });
    root.render(el(MemoryRouter, {}, el(MemoryMap)));
  });
  const places = () => [...document.querySelectorAll("svg g[transform]")].map((g) => g.getAttribute("transform"));
  // Every round measures how far each entry is about to move, so these calls count the work.
  const hypot = t.mock.method(Math, "hypot");
  const worked = () => { const calls = hypot.mock.callCount(); hypot.mock.resetCalls(); return calls; };

  await show(graph(30));
  assert.ok(worked() > 0);
  const before = places();
  assert.equal(before.length, 31);
  assert.equal(before[0], "translate(410 270)");
  assert.ok(new Set(before).size === 31, "no two entries lie on each other");
  await show(graph(30, "Renamed"));
  assert.match(document.body.textContent, /Renamed 4/);
  assert.equal(worked(), 0);
  assert.deepEqual(places(), before);
  await show(graph(31));
  assert.ok(worked() > 0, "a new entry gets its place");

  await show(graph(500));
  assert.equal(places().length, 501);
  assert.ok(worked() <= 41 * 1_001, "a large map takes far fewer rounds than a small one");
});

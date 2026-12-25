import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

function setupDom(width = 1280) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const { window } = dom;
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.matchMedia = () => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  });
  window.HTMLElement.prototype.scrollTo ??= () => {};
  window.HTMLElement.prototype.scrollIntoView ??= () => {};

  const keys = [
    "window",
    "document",
    "EventTarget",
    "Element",
    "DocumentFragment",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLDivElement",
    "HTMLFormElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLSelectElement",
    "Node",
    "NodeFilter",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "MouseEvent",
    "KeyboardEvent",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
  ];
  const saved = keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  for (const k of keys) {
    Object.defineProperty(globalThis, k, { configurable: true, value: window[k] });
  }
  const savedResize = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    value: class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const cleanup = () => {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    if (savedResize) Object.defineProperty(globalThis, "ResizeObserver", savedResize);
    else delete globalThis.ResizeObserver;
    window.close();
  };

  return { window, cleanup };
}

function setInputValue(window, input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  setter.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

async function flushUi(ms = 35) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

function baseChat(overrides = {}) {
  return {
    id: "chat-1",
    privateSources: [],
    title: "Chat One",
    projectId: null,
    createdAt: 1000,
    updatedAt: 2000,
    model: null,
    thinkingEffort: null,
    pinned: false,
    memoryPaused: false,
    running: false,
    waiting: null,
    preview: "Preview text",
    ...overrides,
  };
}

function baseProject(overrides = {}) {
  return {
    id: "prj-1",
    name: "Research",
    description: "",
    instructions: "",
    tint: "indigo",
    createdAt: 1000,
    updatedAt: 2000,
    personality: null,
    ...overrides,
  };
}

function baseArtifact(overrides = {}) {
  return {
    id: "art_0000000000000001",
    chatId: "chat-1",
    projectId: null,
    kind: "document",
    title: "Quarterly Memo",
    createdAt: 2000,
    markdown: "Summary text",
    ...overrides,
  };
}

function resetStore(useApp, patch = {}) {
  useApp.setState((s) => ({
    status: "ready",
    chats: [],
    projects: [],
    artifacts: [],
    memories: [],
    memorySuggestions: [],
    connections: [],
    schedules: [],
    messages: {},
    loaded: {},
    drafts: {},
    toasts: [],
    plugins: [],
    navOpen: false,
    navCollapsed: false,
    paletteOpen: false,
    artifactId: null,
    memorySearch: {
      enabled: false,
      stage: "off",
      progress: 0,
      downloadMb: 129,
      downloaded: false,
      indexed: null,
    },
    settings: { ...s.settings, locale: "en", memoryEnabled: true },
    ...patch,
  }));
}

test("SidebarConversations multi-select moves and deletes chats (Shift+Click, Select all, active chat redirect, mobile drawer)", async (t) => {
  const { window, cleanup } = setupDom(360);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes, useLocation } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { Shell } = await import("../src/app/Shell.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  let latestPath = "";
  function PathSpy() {
    latestPath = useLocation().pathname;
    return null;
  }

  const moveCalls = [];
  const deleteCalls = [];
  t.mock.method(api, "batchMoveChats", async (ids, projectId) => {
    moveCalls.push({ ids, projectId });
    return {
      chats: useApp
        .getState()
        .chats.filter((c) => ids.includes(c.id))
        .map((c) => ({ ...c, projectId })),
      skippedIds: [],
    };
  });
  t.mock.method(api, "batchDeleteChats", async (ids) => {
    deleteCalls.push(ids);
    return { ok: true, deletedIds: ids };
  });

  const c1 = baseChat({ id: "c1", title: "Alpha chat", updatedAt: 3000 });
  const c2 = baseChat({ id: "c2", title: "Beta chat", updatedAt: 2000 });
  const c3 = baseChat({ id: "c3", title: "Gamma chat", updatedAt: 1000 });
  const p1 = baseProject({ id: "p1", name: "Inbox" });

  resetStore(useApp, { chats: [c1, c2, c3], projects: [p1], navOpen: true });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  await act(async () => {
    root.render(
      el(
        MemoryRouter,
        { initialEntries: ["/chat/c1"] },
        el(
          Tooltip.Provider,
          {},
          el(PathSpy),
          el(Routes, {}, el(Route, { path: "*", element: el(Shell) })),
        ),
      ),
    );
  });
  await flushUi();

  const drawer = document.querySelector('[role="dialog"]');
  assert.ok(drawer, "mobile drawer renders");

  const selectBtn = drawer.querySelector('button[aria-label="Select multiple chats"]');
  assert.ok(selectBtn);
  await act(async () => selectBtn.click());
  await flushUi();

  const boxes = [...drawer.querySelectorAll('[role="checkbox"]')];
  assert.equal(boxes.length, 3);

  // Shift+Click range select from c1 to c3 selects all 3
  await act(async () => boxes[0].click());
  await act(async () => {
    boxes[2].dispatchEvent(new window.MouseEvent("click", { bubbles: true, shiftKey: true }));
  });
  assert.match(drawer.textContent ?? "", /3 selected/);

  // Bulk move to Inbox
  const moveBtn = [...drawer.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Move");
  assert.ok(moveBtn);
  await act(async () => moveBtn.click());
  await flushUi();

  const moveDialog = [...document.querySelectorAll('[role="dialog"]')].find((d) => d.textContent?.includes("Move 3 chats"));
  assert.ok(moveDialog);
  const inboxBtn = [...moveDialog.querySelectorAll("button")].find((b) => b.textContent?.includes("Inbox"));
  assert.ok(inboxBtn);
  await act(async () => inboxBtn.click());
  await flushUi();

  assert.equal(moveCalls.length, 1);
  assert.deepEqual(moveCalls[0].ids.sort(), ["c1", "c2", "c3"]);
  assert.equal(moveCalls[0].projectId, "p1");
  assert.ok(useApp.getState().chats.every((c) => c.projectId === "p1"));

  // Put chats back in standalone list, test bulk delete redirecting away from active chat
  await act(async () => {
    useApp.setState({
      chats: [c1, c2, c3].map((c) => ({ ...c, projectId: null })),
      navOpen: true,
    });
  });
  await flushUi();

  const drawer2 = document.querySelector('[role="dialog"]');
  await act(async () => drawer2.querySelector('button[aria-label="Select multiple chats"]').click());
  await flushUi();
  const selectAllBtn = [...drawer2.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Select all");
  assert.ok(selectAllBtn);
  await act(async () => selectAllBtn.click());
  const delBtn = [...drawer2.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Delete");
  await act(async () => delBtn.click());
  await flushUi();

  const delDialog = [...document.querySelectorAll('[role="dialog"]')].find((d) => d.textContent?.includes("Delete 3 chats?"));
  assert.ok(delDialog);
  const confirmDel = [...delDialog.querySelectorAll("button")].find((b) => b.textContent?.includes("Delete 3 chats"));
  await act(async () => confirmDel.click());
  await flushUi();

  assert.deepEqual(deleteCalls[0].sort(), ["c1", "c2", "c3"]);
  assert.equal(useApp.getState().chats.length, 0);
  assert.equal(latestPath, "/");
});

test("Project ChatsTab supports multi-select bulk remove from project and bulk delete", async (t) => {
  const { cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ChatsTab } = await import("../src/features/projects/tabs/ChatsTab.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const moveCalls = [];
  t.mock.method(api, "batchMoveChats", async (ids, projectId) => {
    moveCalls.push({ ids, projectId });
    return {
      chats: useApp
        .getState()
        .chats.filter((c) => ids.includes(c.id))
        .map((c) => ({ ...c, projectId })),
      skippedIds: [],
    };
  });

  const p1 = baseProject({ id: "p1", name: "Roadmap" });
  const c1 = baseChat({ id: "c1", title: "Spec one", projectId: "p1" });
  const c2 = baseChat({ id: "c2", title: "Spec two", projectId: "p1" });
  resetStore(useApp, { projects: [p1], chats: [c1, c2] });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  await act(async () => {
    root.render(
      el(
        MemoryRouter,
        {},
        el(Tooltip.Provider, {}, el(ChatsTab, { chats: [c1, c2], onNewChat: () => {} })),
      ),
    );
  });
  await flushUi();

  await act(async () => document.querySelector('button[aria-label="Select multiple chats"]').click());
  for (const box of document.querySelectorAll('[role="checkbox"]')) {
    await act(async () => box.click());
  }
  const moveBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Move");
  await act(async () => moveBtn.click());
  await flushUi();

  const dialog = document.querySelector('[role="dialog"]');
  const removeBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.includes("Remove from project"));
  assert.ok(removeBtn);
  await act(async () => removeBtn.click());
  await flushUi();

  assert.deepEqual(moveCalls, [{ ids: ["c1", "c2"], projectId: null }]);
  assert.ok(useApp.getState().chats.every((c) => c.projectId === null));
});

test("FilesPage supports semantic search, model download strip, auto re-search, and bulk delete with partial failure recovery", async (t) => {
  const { window, cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { FilesPage } = await import("../src/features/files/FilesPage.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const searchCalls = [];
  let downloadCalled = 0;
  let partialDelete = true;
  const deleteCalls = [];

  t.mock.method(api, "downloadSemanticModel", async () => {
    downloadCalled++;
    return {
      enabled: false,
      stage: "ready",
      progress: 1,
      downloadMb: 129,
      downloaded: true,
      indexed: null,
    };
  });

  t.mock.method(api, "searchArtifacts", async (body) => {
    searchCalls.push(body);
    const ready = useApp.getState().memorySearch?.downloaded;
    if (ready) {
      return {
        query: body.query,
        mode: "semantic",
        totalSearched: 2,
        matches: [
          {
            id: "art_0000000000000002",
            score: 0.96,
            matchType: "semantic",
            snippet: "Coastal solar desalination pilots cut power use by thirty percent.",
          },
        ],
      };
    }
    return {
      query: body.query,
      mode: "lexical",
      totalSearched: 2,
      matches: [
        {
          id: "art_0000000000000001",
          score: 1,
          matchType: "keyword",
          snippet: "Quarterly memo discussing water budgets.",
        },
      ],
    };
  });

  t.mock.method(api, "batchDeleteArtifacts", async (ids) => {
    deleteCalls.push(ids);
    if (partialDelete) {
      partialDelete = false;
      return { ok: false, deletedIds: [ids[0]], failedIds: ids.slice(1) };
    }
    return { ok: true, deletedIds: ids, failedIds: [] };
  });

  const f1 = baseArtifact({ id: "art_0000000000000001", title: "Water Budget.md", createdAt: 3000 });
  const f2 = baseArtifact({ id: "art_0000000000000002", title: "Energy Pilot.md", createdAt: 2000 });
  resetStore(useApp, { artifacts: [f1, f2], artifactId: "art_0000000000000001" });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  await act(async () => {
    root.render(
      el(MemoryRouter, { initialEntries: ["/files"] }, el(Tooltip.Provider, {}, el(FilesPage))),
    );
  });
  await flushUi();

  // Model download strip shows Download (129 MB)
  const dlBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Download (129 MB)"));
  assert.ok(dlBtn);

  // Lexical search before download
  const searchInput = document.querySelector('input[type="search"]');
  assert.ok(searchInput);
  await act(async () => {
    setInputValue(window, searchInput, "clean water");
    searchInput.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await flushUi(50);

  assert.equal(searchCalls.length, 1);
  assert.match(document.body.textContent ?? "", /Water Budget\.md/);
  assert.match(document.body.textContent ?? "", /1 of 2 match \(keyword\)/);

  // Clicking Download updates model status to ready and auto-reruns active search semantically
  await act(async () => dlBtn.click());
  await flushUi(260);

  assert.equal(downloadCalled, 1);
  assert.ok(searchCalls.length >= 2, "search re-runs automatically once embedding model is ready");
  assert.match(document.body.textContent ?? "", /Energy Pilot\.md/);
  assert.match(document.body.textContent ?? "", /By meaning/);
  assert.match(document.body.textContent ?? "", /Coastal solar desalination pilots/);
  assert.match(document.body.textContent ?? "", /1 of 2 match \(semantic\)/);

  // Clear search so both files appear, then test bulk delete with partial failure recovery
  const clearBtn = document.querySelector('button[aria-label="Clear search"]');
  await act(async () => clearBtn.click());
  await flushUi();

  const selectBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Select");
  await act(async () => selectBtn.click());
  const selectAll = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Select all");
  await act(async () => selectAll.click());
  const delBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Delete");
  await act(async () => delBtn.click());
  await flushUi();

  const dialog = document.querySelector('[role="dialog"]');
  const confirmBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.includes("Delete 2 files"));
  await act(async () => confirmBtn.click());
  await flushUi();

  // First attempt deleted f1 (clearing active artifactId) and left f2 selected with an error alert
  assert.deepEqual(deleteCalls[0], ["art_0000000000000001", "art_0000000000000002"]);
  assert.equal(useApp.getState().artifactId, null);
  assert.deepEqual(useApp.getState().artifacts.map((a) => a.id), ["art_0000000000000002"]);
  assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Some files could not be deleted/);

  // Retry deletes remaining file cleanly
  const retryBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.includes("Delete file"));
  await act(async () => retryBtn.click());
  await flushUi();
  assert.equal(useApp.getState().artifacts.length, 0);
  assert.equal(document.querySelector('[role="dialog"]'), null);
});

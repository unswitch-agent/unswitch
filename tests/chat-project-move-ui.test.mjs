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
  class ShimPointerEvent extends window.MouseEvent {
    constructor(type, params = {}) {
      super(type, params);
      this.pointerType = params.pointerType ?? "mouse";
      this.pointerId = params.pointerId ?? 1;
    }
  }
  Object.defineProperty(window, "PointerEvent", { configurable: true, value: ShimPointerEvent });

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
    "Node",
    "NodeFilter",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "MouseEvent",
    "KeyboardEvent",
    "PointerEvent",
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

async function openMenu(window, trigger) {
  await act(async () => {
    trigger.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false, pointerType: "mouse" }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

async function flushUi() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
}

function baseChat(overrides = {}) {
  return {
    id: "chat-1",
    privateSources: [],
    title: "Weekly planning",
    projectId: null,
    createdAt: 1000,
    updatedAt: 2000,
    model: null,
    thinkingEffort: null,
    pinned: false,
    memoryPaused: false,
    running: false,
    waiting: null,
    preview: "Drafting goals for the week",
    ...overrides,
  };
}

function baseProject(overrides = {}) {
  return {
    id: "prj-1",
    name: "Research",
    description: "Long-term notes and papers",
    instructions: "",
    tint: "indigo",
    createdAt: 1000,
    updatedAt: 2000,
    personality: null,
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
    settings: { ...s.settings, locale: "en", memoryEnabled: true },
    ...patch,
  }));
}

test("Fast-Forward composer button is removed while shortcut review receiver and banner continue working", async (t) => {
  const { cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { Composer } = await import("../src/features/chat/Composer.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  await import("../plugins/fastforward/client.tsx");
  const { useFastForward } = await import("../plugins/fastforward/client-state.tsx");

  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "/api/plugins/fastforward/status") {
      return Response.json({
        enabled: true,
        platform: "darwin",
        settings: {
          computerUseEnabled: false,
          computerUseModel: null,
          computerUseThinkingEffort: "low",
          promptPrepEnabled: true,
          paused: false,
          hotkey: "right-option",
          focusOnHotkey: true,
          recorderScreens: 8,
          inferenceModel: null,
          shareTypedContext: false,
          ghostTextEnabled: false,
          onDeviceCompletions: false,
          dictionaryCompletions: false,
          localLLMEnabled: false,
          localLLMURL: "",
          localLLMModel: "",
          extraBlockedBundleIds: [],
          allowPhysicalInput: false,
          computerUseAccess: "full-control",
          desktopNeedsReauthorization: false,
        },
        defaultBlockedBundleIds: [],
        agentDesktop: { available: true, path: "/usr/local/bin/agent-desktop", detail: "ok" },
        native: {
          supported: true,
          running: false,
          observing: false,
          accessibility: true,
          screenRecording: true,
          inputMonitoring: true,
          secureInput: false,
          onDeviceModelAvailable: false,
          frontmostApp: "",
          frontmostBundleId: "",
          bufferedScreens: 0,
          bufferedEvents: 0,
          responsibleAppName: "",
          responsibleAppPath: "",
        },
        inferring: false,
        inferStage: null,
        inferScreenCount: 0,
        reviewPending: false,
        computerUseActive: false,
        computerUseLabel: "",
        nativeOverlayActive: false,
      });
    }
    if (url === "/api/plugins/fastforward/review") {
      return Response.json({ card: null });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useFastForward.getState().dismissProposal();
    useFastForward.getState().setActiveDraftKey("");
    useApp.getState().setDraft("chat-ff", "", true);
    cleanup();
  });

  resetStore(useApp, {
    plugins: [{ id: "fastforward", name: "Computer Use & Fast-Forward", description: "", state: "ready" }],
  });
  useFastForward.setState({ promptPrepEnabled: true, statusLoaded: true, paused: false });

  await act(async () => {
    root.render(
      el(
        Tooltip.Provider,
        {},
        el(Composer, {
          draftKey: "chat-ff",
          onSend: async () => true,
          onVoice: () => {},
        }),
      ),
    );
  });
  await flushUi();

  const buttons = [...document.querySelectorAll("button")];
  const ffButton = buttons.find((b) => /Fast-Forward/i.test(b.getAttribute("aria-label") ?? "") || /Fast-Forward/i.test(b.textContent ?? ""));
  assert.equal(ffButton, undefined, "Fast-Forward button must not render inside the composer");
  assert.equal(useFastForward.getState().activeDraftKey, "chat-ff", "headless review receiver still mounts");

  await act(async () => {
    useFastForward.getState().setProposal(
      {
        id: "ff-1",
        title: "Send quarterly summary",
        task: "Send quarterly summary",
        prompt: "Send the quarterly summary to Alex.",
        data: [],
        unseenNames: [],
        screenCount: 2,
        eventCount: 3,
        createdAt: Date.now(),
        uncertain: false,
        sourceMode: "observer",
      },
      "chat-ff",
    );
  });

  assert.match(document.body.textContent ?? "", /Fast-Forward prepared prompt/);
  assert.match(document.body.textContent ?? "", /Send quarterly summary/);
  assert.equal(useApp.getState().drafts["chat-ff"], "Send the quarterly summary to Alex.");
});

test("ChatMenu moves a chat via MoveChatToProjectModal (0 projects inline creation, search/running warning, error recovery, and Portuguese remove)", async (t) => {
  const { window, cleanup } = setupDom(360);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ChatMenu } = await import("../src/app/ChatMenu.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const createdProjects = [];
  const patchCalls = [];
  let failNextPatch = false;

  t.mock.method(api, "createProject", async ({ name, description = "" }) => {
    const p = baseProject({ id: `prj-new-${createdProjects.length + 1}`, name, description, updatedAt: Date.now() });
    createdProjects.push(p);
    return p;
  });

  t.mock.method(api, "patchChat", async (id, patch) => {
    patchCalls.push({ id, patch });
    if (failNextPatch) {
      failNextPatch = false;
      throw new Error("Could not move chat.");
    }
    const cur = useApp.getState().chats.find((c) => c.id === id);
    return {
      ...cur,
      ...patch,
      running: patch.projectId !== undefined && patch.projectId !== cur.projectId ? false : cur.running,
      pinned: patch.projectId !== undefined && patch.projectId !== cur.projectId ? false : cur.pinned,
    };
  });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  const chat1 = baseChat({ id: "c1", title: "VeryLongChatTitleWithoutSpacesForNarrowPhoneLayoutTesting" });
  const art1 = { id: "art-1", kind: "file", title: "notes.txt", chatId: "c1", projectId: null, createdAt: 100 };
  resetStore(useApp, { chats: [chat1], artifacts: [art1] });

  const renderMenu = (chat) =>
    act(async () => {
      root.render(
        el(
          MemoryRouter,
          {},
          el(Tooltip.Provider, {}, el(ChatMenu, { chat })),
        ),
      );
    });

  // 1. Zero projects: inline create-and-move flow
  await renderMenu(useApp.getState().chats[0]);
  await openMenu(window, document.querySelector('button[aria-label="Chat options"]'));
  const moveItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("Move to project"));
  assert.ok(moveItem);
  await act(async () => {
    moveItem.click();
  });
  await flushUi();

  const dialog1 = document.querySelector('[role="dialog"]');
  assert.ok(dialog1);
  assert.match(dialog1.textContent ?? "", /Create a project to group related chats/);
  const createBtn = [...dialog1.querySelectorAll("button")].find((b) => b.textContent?.includes("Create and move"));
  assert.ok(createBtn);

  // Empty submit shows validation error
  await act(async () => {
    createBtn.click();
  });
  assert.match(dialog1.textContent ?? "", /Give the project a name/);
  assert.equal(createdProjects.length, 0);

  const nameInput = dialog1.querySelector("#move-new-project-name");
  await act(async () => {
    setInputValue(window, nameInput, "Product Launch");
  });
  await act(async () => {
    createBtn.click();
  });
  await flushUi();

  assert.equal(createdProjects.length, 1);
  assert.deepEqual(patchCalls[0], { id: "c1", patch: { projectId: "prj-new-1" } });
  assert.equal(useApp.getState().chats[0].projectId, "prj-new-1");
  assert.equal(useApp.getState().artifacts[0].projectId, "prj-new-1");
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.ok(useApp.getState().toasts.some((toast) => toast.text === "Moved to Product Launch."));

  // 2. 6+ projects with search, long name, running warning, and failure recovery on narrow width
  const longName = "Alpha Project With Very Long Title For Narrow Mobile Layout";
  const manyProjects = [
    baseProject({ id: "prj-new-1", name: "Product Launch", updatedAt: 100 }),
    baseProject({ id: "prj-2", name: "Budget", updatedAt: 200 }),
    baseProject({ id: "prj-3", name: "Hiring", updatedAt: 300 }),
    baseProject({ id: "prj-4", name: "Roadmap", updatedAt: 400 }),
    baseProject({ id: "prj-5", name: "Support", updatedAt: 500 }),
    baseProject({ id: "prj-alpha", name: longName, updatedAt: 600 }),
  ];
  const runningChat = { ...useApp.getState().chats[0], running: true };
  await act(async () => useApp.setState({ projects: manyProjects, chats: [runningChat] }));

  await renderMenu(useApp.getState().chats[0]);
  await openMenu(window, document.querySelector('button[aria-label="Chat options"]'));
  const changeItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("Change project"));
  assert.ok(changeItem);
  await act(async () => {
    changeItem.click();
  });
  await flushUi();

  const dialog2 = document.querySelector('[role="dialog"]');
  assert.ok(dialog2);
  assert.match(dialog2.textContent ?? "", /Moving stops the response currently running/);
  const searchInput = dialog2.querySelector('input[aria-label="Search projects…"]');
  assert.ok(searchInput, "search bar appears when more than 4 projects exist");

  await act(async () => {
    setInputValue(window, searchInput, "Alpha");
  });
  const alphaBtn = [...dialog2.querySelectorAll("button")].find((b) => b.textContent?.includes(longName));
  assert.ok(alphaBtn);

  // Failure keeps modal open and shows error toast
  failNextPatch = true;
  await act(async () => {
    alphaBtn.click();
  });
  await flushUi();
  assert.ok(document.querySelector('[role="dialog"]'), "modal stays open when move fails");
  assert.ok(useApp.getState().toasts.some((toast) => toast.tone === "bad" && toast.text === "Could not move chat."));

  // Retry succeeds
  await act(async () => {
    alphaBtn.click();
  });
  await flushUi();
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(useApp.getState().chats[0].projectId, "prj-alpha");

  // 3. Portuguese locale + 1-click "Remover do projeto"
  await act(async () => useApp.setState((s) => ({ settings: { ...s.settings, locale: "pt-BR" } })));
  await renderMenu(useApp.getState().chats[0]);
  await openMenu(window, document.querySelector('button[aria-label="Opções da conversa"]'));
  const ptItems = [...document.querySelectorAll('[role="menuitem"]')];
  assert.ok(ptItems.some((i) => i.textContent?.includes("Trocar projeto")));
  const removePt = ptItems.find((i) => i.textContent?.includes("Remover do projeto"));
  assert.ok(removePt);
  await act(async () => {
    removePt.click();
  });
  await flushUi();
  assert.equal(useApp.getState().chats[0].projectId, null);
  assert.ok(useApp.getState().toasts.some((toast) => toast.text === "Removida do projeto."));
});

test("ChatPage header button moves an existing chat into a project and updates the header pill", async (t) => {
  const { cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ChatPage } = await import("../src/features/chat/ChatPage.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const chat = baseChat({ id: "c-hdr", title: "Header move chat", projectId: null });
  const work = baseProject({ id: "p-work", name: "Work" });

  t.mock.method(api, "getChat", async () => ({ chat, messages: [] }));
  const patched = [];
  t.mock.method(api, "patchChat", async (id, patch) => {
    patched.push({ id, patch });
    return { ...useApp.getState().chats.find((c) => c.id === id), ...patch };
  });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  resetStore(useApp, { chats: [chat], projects: [work], loaded: { "c-hdr": true }, messages: { "c-hdr": [] } });

  await act(async () => {
    root.render(
      el(
        MemoryRouter,
        { initialEntries: ["/chat/c-hdr"] },
        el(
          Tooltip.Provider,
          {},
          el(Routes, {}, el(Route, { path: "/chat/:chatId", element: el(ChatPage) })),
        ),
      ),
    );
  });
  await flushUi();

  const headerMoveBtn = document.querySelector('button[aria-label="Move to project"]');
  assert.ok(headerMoveBtn, "header displays Move to project button");
  await act(async () => {
    headerMoveBtn.click();
  });
  await flushUi();

  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  const workBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.includes("Work"));
  assert.ok(workBtn);
  await act(async () => {
    workBtn.click();
  });
  await flushUi();

  assert.deepEqual(patched, [{ id: "c-hdr", patch: { projectId: "p-work" } }]);
  assert.ok(document.querySelector('a[href="/projects/p-work"]'), "project pill link appears in chat header");
  assert.ok(document.querySelector('button[aria-label="Change project"]'), "header button label updates to Change project");
});

test("ProjectPage AddExistingChatsModal moves multiple existing chats and updates counts and artifacts", async (t) => {
  const { window, cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ProjectPage } = await import("../src/features/projects/ProjectPage.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const target = baseProject({ id: "p-target", name: "Target Project" });
  const other = baseProject({ id: "p-other", name: "Other Project" });
  const c1 = baseChat({ id: "c1", title: "Standalone brainstorm", projectId: null, updatedAt: 3000 });
  const c2 = baseChat({ id: "c2", title: "Quarter analysis", projectId: "p-other", updatedAt: 2500 });
  const cStub = baseChat({ id: "c-stub", title: "New chat", preview: "", projectId: null, updatedAt: 1000 });
  const a2 = { id: "a2", kind: "file", title: "data.csv", chatId: "c2", projectId: "p-other", createdAt: 2500 };

  const patchCalls = [];
  t.mock.method(api, "patchChat", async (id, patch) => {
    patchCalls.push({ id, patch });
    const cur = useApp.getState().chats.find((c) => c.id === id);
    return { ...cur, ...patch };
  });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  resetStore(useApp, { projects: [target, other], chats: [c1, c2, cStub], artifacts: [a2] });

  await act(async () => {
    root.render(
      el(
        MemoryRouter,
        { initialEntries: ["/projects/p-target"] },
        el(
          Tooltip.Provider,
          {},
          el(Routes, {}, el(Route, { path: "/projects/:projectId", element: el(ProjectPage) })),
        ),
      ),
    );
  });
  await flushUi();

  const addButtons = [...document.querySelectorAll("button")].filter((b) => b.textContent?.includes("Add existing chat"));
  assert.equal(addButtons.length, 2, "both header and empty-state expose Add existing chat");

  await act(async () => {
    addButtons[0].click();
  });
  await flushUi();

  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  const checkboxes = [...dialog.querySelectorAll('[role="checkbox"]')];
  assert.equal(checkboxes.length, 2, "empty New chat stub is excluded from candidate list");
  assert.ok(checkboxes.some((box) => box.textContent?.includes("Other Project")), "shows source project badge");

  const search = dialog.querySelector('input[aria-label="Search chats…"]');
  await act(async () => {
    setInputValue(window, search, "Quarter");
  });
  assert.equal(dialog.querySelectorAll('[role="checkbox"]').length, 1);

  await act(async () => {
    setInputValue(window, search, "");
  });
  for (const box of dialog.querySelectorAll('[role="checkbox"]')) {
    await act(async () => {
      box.click();
    });
  }

  const confirmBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.includes("Move 2 chats"));
  assert.ok(confirmBtn);
  await act(async () => {
    confirmBtn.click();
  });
  await flushUi();

  assert.deepEqual(
    patchCalls,
    [
      { id: "c1", patch: { projectId: "p-target" } },
      { id: "c2", patch: { projectId: "p-target" } },
    ],
  );
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(useApp.getState().artifacts[0].projectId, "p-target");
  assert.ok(useApp.getState().toasts.some((toast) => toast.text === "Moved 2 chats to Target Project."));
  assert.match(document.body.textContent ?? "", /Chats2/);
  assert.match(document.body.textContent ?? "", /Files1/);
});

test("Sidebar drag-and-drop moves a standalone chat onto a project", async (t) => {
  const { window, cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { Shell } = await import("../src/app/Shell.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const p1 = baseProject({ id: "p1", name: "Inbox Project" });
  const c1 = baseChat({ id: "c1", title: "Draggable chat", projectId: null });

  const patchCalls = [];
  t.mock.method(api, "patchChat", async (id, patch) => {
    patchCalls.push({ id, patch });
    const cur = useApp.getState().chats.find((c) => c.id === id);
    return { ...cur, ...patch };
  });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  resetStore(useApp, { projects: [p1], chats: [c1] });

  await act(async () => {
    root.render(
      el(
        MemoryRouter,
        { initialEntries: ["/"] },
        el(
          Tooltip.Provider,
          {},
          el(Routes, {}, el(Route, { path: "*", element: el(Shell) })),
        ),
      ),
    );
  });
  await flushUi();

  const chatLink = document.querySelector('a[href="/chat/c1"]');
  const projectLink = document.querySelector('a[href="/projects/p1"]');
  assert.ok(chatLink && projectLink);
  const projectLi = projectLink.closest("li");
  assert.ok(projectLi);

  const store = new Map();
  const dataTransfer = {
    effectAllowed: "none",
    dropEffect: "none",
    get types() {
      return [...store.keys()];
    },
    setData(type, val) {
      store.set(type, val);
    },
    getData(type) {
      return store.get(type) ?? "";
    },
  };

  await act(async () => {
    const ev = new window.Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "dataTransfer", { value: dataTransfer });
    chatLink.dispatchEvent(ev);
  });
  assert.equal(dataTransfer.getData("application/x-unswitch-chat"), "c1");

  await act(async () => {
    const over = new window.Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(over, "dataTransfer", { value: dataTransfer });
    projectLi.dispatchEvent(over);
  });
  assert.match(projectLink.className, /ring-accent/);

  await act(async () => {
    const drop = new window.Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: dataTransfer });
    projectLi.dispatchEvent(drop);
  });
  await flushUi();

  assert.deepEqual(patchCalls, [{ id: "c1", patch: { projectId: "p1" } }]);
  assert.equal(useApp.getState().chats[0].projectId, "p1");
  assert.equal(document.querySelector('a[href="/chat/c1"]'), null, "moved chat leaves standalone Conversations list");
  assert.ok(useApp.getState().toasts.some((toast) => toast.text === "Moved to Inbox Project."));
});

test("Sidebar organizes top actions, Your data, and Capabilities in exact order across desktop, mobile drawer, and pt-BR", async (t) => {
  const { cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { Shell } = await import("../src/app/Shell.tsx");
  const { useApp } = await import("../src/lib/store.ts");

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  resetStore(useApp, {
    memorySuggestions: [
      { id: "ms1", content: "Prefer metric units", createdAt: Date.now(), sourceChatId: "c1" },
      { id: "ms2", content: "Short replies", createdAt: Date.now(), sourceChatId: "c1" },
    ],
  });

  await act(async () => {
    root.render(
      el(
        MemoryRouter,
        { initialEntries: ["/"] },
        el(
          Tooltip.Provider,
          {},
          el(Routes, {}, el(Route, { path: "*", element: el(Shell) })),
        ),
      ),
    );
  });
  await flushUi();

  const aside = document.querySelector("aside");
  assert.ok(aside, "desktop sidebar must render");

  const findIn = (container, selector, label) =>
    Array.from(container.querySelectorAll(selector)).find((node) => (node.textContent ?? "").includes(label));

  const newChatBtn = findIn(aside, "button", "New chat");
  const searchBtn = findIn(aside, "button", "Search");
  const projectsBtn = aside.querySelector('button[aria-controls="nav-projects"]');
  const schedulesLink = aside.querySelector('a[href="/schedules"]');
  const yourDataBtn = aside.querySelector('button[aria-controls="nav-data"]');
  const yourDataPanel = aside.querySelector("#nav-data");
  const capabilitiesBtn = aside.querySelector('button[aria-controls="nav-capabilities"]');
  const capabilitiesPanel = aside.querySelector("#nav-capabilities");

  assert.ok(newChatBtn && searchBtn && projectsBtn && schedulesLink, "top 4 items must render");
  assert.ok(yourDataBtn && yourDataPanel, "Your data section must render");
  assert.ok(capabilitiesBtn && capabilitiesPanel, "Capabilities section must render");
  assert.equal(aside.querySelector("#nav-workspace"), null, "legacy Workspace section should be removed");

  // Top 4 items must appear ungrouped at the top in exact DOM order: New chat -> Search -> Projects -> Scheduled tasks.
  const order = [newChatBtn, searchBtn, projectsBtn, schedulesLink, yourDataBtn, capabilitiesBtn];
  for (let i = 0; i < order.length - 1; i++) {
    assert.ok(
      (order[i].compareDocumentPosition(order[i + 1]) & 4) !== 0,
      `expected item ${i} before item ${i + 1}`,
    );
  }
  assert.equal(projectsBtn.closest("#nav-data"), null);
  assert.equal(schedulesLink.closest("#nav-data"), null);

  // Your data contains Memory, Files, Notes in that exact order.
  assert.equal((yourDataBtn.textContent ?? "").trim(), "Your data");
  assert.deepEqual(
    Array.from(yourDataPanel.querySelectorAll("a")).map((a) => a.getAttribute("href")),
    ["/memory", "/files", "/notes"],
  );

  // Capabilities contains Connections and Skills & Plugins only.
  assert.equal((capabilitiesBtn.textContent ?? "").trim(), "Capabilities");
  assert.deepEqual(
    Array.from(capabilitiesPanel.querySelectorAll("a")).map((a) => a.getAttribute("href")),
    ["/connections", "/skills"],
  );

  // Collapsing Your data hides its links and surfaces the pending memory suggestions count on the header.
  await act(async () => {
    yourDataBtn.click();
  });
  await flushUi();
  assert.equal(aside.querySelector("#nav-data"), null);
  assert.match(yourDataBtn.textContent ?? "", /Your data2/);

  // Re-open Your data, switch to pt-BR, and open the mobile drawer to verify localized labels + drawer parity.
  await act(async () => {
    yourDataBtn.click();
  });
  await act(async () => {
    useApp.setState((s) => ({
      navOpen: true,
      settings: { ...s.settings, locale: "pt-BR" },
    }));
  });
  await flushUi();

  const drawer = document.querySelector('[role="dialog"]');
  assert.ok(drawer, "mobile drawer must render when navOpen is true");
  assert.ok(findIn(drawer, "button", "Nova conversa"));
  assert.ok(findIn(drawer, "button", "Buscar"));
  assert.match(drawer.querySelector('button[aria-controls="nav-projects"]')?.textContent ?? "", /Projetos/);
  assert.match(drawer.querySelector('a[href="/schedules"]')?.textContent ?? "", /Tarefas agendadas/);
  assert.match(drawer.querySelector('button[aria-controls="nav-data"]')?.textContent ?? "", /Seus dados/);
  assert.deepEqual(
    Array.from(drawer.querySelectorAll("#nav-data a")).map((a) => a.getAttribute("href")),
    ["/memory", "/files", "/notes"],
  );
  assert.match(drawer.querySelector('button[aria-controls="nav-capabilities"]')?.textContent ?? "", /Recursos/);
  assert.deepEqual(
    Array.from(drawer.querySelectorAll("#nav-capabilities a")).map((a) => a.getAttribute("href")),
    ["/connections", "/skills"],
  );
});

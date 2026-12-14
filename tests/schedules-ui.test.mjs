import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/schedules", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLFormElement", "HTMLButtonElement", "HTMLSelectElement", "Node", "NodeFilter",
    "MutationObserver", "CustomEvent", "Event", "KeyboardEvent", "MouseEvent", "PointerEvent",
    "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  ]) {
    if (window[key] !== undefined) {
      Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
    }
  }
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  globalThis.PointerEvent ??= window.PointerEvent ?? window.MouseEvent;
  window.matchMedia ??= () => ({
    matches: false,
    media: "",
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

function setInputValue(input, value) {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  descriptor.set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("SchedulesPage timeout configuration and readable error display", () => {
  it("supports creating, editing, and viewing custom per-task timeouts across desktop & mobile widths", async (t) => {
    const window = setupDom();
    const { Tooltip } = await import("radix-ui");
    const { MemoryRouter } = await import("react-router");
    const { createRoot } = await import("react-dom/client");
    const { api } = await import("../src/lib/api.ts");
    const { useApp } = await import("../src/lib/store.ts");
    const { SchedulesPage } = await import("../src/features/schedules/SchedulesPage.tsx");

    const prevSettings = useApp.getState().settings;
    const prevSchedules = useApp.getState().schedules;

    const existingTask = {
      id: "sch_pod_1",
      name: "Morning email & calendar podcast",
      prompt: "Create a morning podcast briefing",
      model: null,
      projectId: null,
      timeoutMinutes: 90,
      schedule: { kind: "daily", time: "07:30" },
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
      nextRunAt: Date.now() + 60_000,
      lastRunAt: Date.now() - 10_000,
      lastRunStatus: "error",
      lastError: "This automatic run stopped after reaching its 90 min time limit. Increase the task's timeout in Scheduled tasks or try again.",
      lastRunChatId: "chat_pod_1",
      runCount: 2,
    };

    const createdPayloads = [];
    const updatedCalls = [];
    const createSpy = t.mock.method(api, "createSchedule", async (body) => {
      createdPayloads.push(body);
      return { ...existingTask, id: "sch_new_1", ...body };
    });
    const updateSpy = t.mock.method(api, "updateSchedule", async (id, patch) => {
      updatedCalls.push({ id, patch });
      return { ...existingTask, ...patch };
    });

    const root = createRoot(document.querySelector("#root"));
    t.after(async () => {
      await act(async () => root.unmount());
      useApp.setState({ settings: prevSettings, schedules: prevSchedules });
      createSpy.mock.restore();
      updateSpy.mock.restore();
      window.close();
    });

    for (const width of [1280, 375]) {
      window.innerWidth = width;
      await act(async () => {
        useApp.setState((s) => ({
          settings: { ...s.settings, locale: "en", defaultModel: null },
          schedules: [existingTask],
        }));
        root.render(el(Tooltip.Provider, null, el(MemoryRouter, null, el(SchedulesPage))));
      });

      const bodyText = document.body.textContent ?? "";
      assert.ok(bodyText.includes("90 min limit"), `expected custom timeout chip at width ${width}`);
      assert.ok(bodyText.includes(existingTask.lastError), `expected full error text at width ${width}`);
      const errorSpan = [...document.querySelectorAll("footer span")].find((elNode) =>
        (elNode.textContent ?? "").includes("reaching its 90 min time limit"),
      );
      assert.ok(errorSpan, `expected error span at width ${width}`);
      assert.equal(errorSpan.className.includes("truncate"), false, "error text must wrap instead of truncating");
      assert.ok(errorSpan.className.includes("[overflow-wrap:anywhere]"));
    }

    // Open New scheduled task modal -> defaults to 30, click 60 min preset, submit
    const newBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("New scheduled task"));
    assert.ok(newBtn);
    await act(async () => {
      newBtn.click();
    });

    const timeoutInput = document.querySelector("#sch-timeout");
    assert.ok(timeoutInput instanceof HTMLInputElement);
    assert.equal(timeoutInput.value, "30");

    const preset60 = [...document.querySelectorAll("[role='dialog'] button")].find((b) => b.textContent?.trim() === "60 min");
    assert.ok(preset60);
    await act(async () => {
      preset60.click();
    });
    assert.equal(document.querySelector("#sch-timeout").value, "60");

    await act(async () => {
      setInputValue(document.querySelector("#sch-name"), "Custom 60m briefing");
      setInputValue(document.querySelector("#sch-prompt"), "Summarize morning emails into a podcast");
    });

    const createSubmit = [...document.querySelectorAll("[role='dialog'] button")].find((b) => b.textContent?.trim() === "Create");
    assert.ok(createSubmit);
    await act(async () => {
      createSubmit.click();
      await Promise.resolve();
    });
    assert.equal(createdPayloads.length, 1);
    assert.equal(createdPayloads[0].timeoutMinutes, 60);

    // Open Edit modal on existing 90m task -> verifies 90 prefilled, change to 45, save
    const editBtn = document.querySelector("button[aria-label='Edit']");
    assert.ok(editBtn);
    await act(async () => {
      editBtn.click();
    });

    const editTimeoutInput = document.querySelector("#sch-timeout");
    assert.equal(editTimeoutInput.value, "90");
    await act(async () => {
      setInputValue(editTimeoutInput, "45");
    });

    const saveBtn = [...document.querySelectorAll("[role='dialog'] button")].find((b) => b.textContent?.trim() === "Save");
    assert.ok(saveBtn);
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });
    assert.equal(updatedCalls.length, 1);
    assert.equal(updatedCalls[0].id, "sch_pod_1");
    assert.equal(updatedCalls[0].patch.timeoutMinutes, 45);
  });

  it("renders ChatPage Turn into scheduled task flow, Regenerate, privacy notice, ChatMenu item, and desktop/mobile layouts", async (t) => {
    const window = setupDom();
    const { Tooltip } = await import("radix-ui");
    const { MemoryRouter, Route, Routes } = await import("react-router");
    const { createRoot } = await import("react-dom/client");
    const { api } = await import("../src/lib/api.ts");
    const { useApp } = await import("../src/lib/store.ts");
    const { ChatPage } = await import("../src/features/chat/ChatPage.tsx");
    const { ChatMenu } = await import("../src/app/ChatMenu.tsx");
    const { ChatToScheduleModal } = await import("../src/features/schedules/ScheduleTaskModal.tsx");

    const prevState = useApp.getState();
    const chat = {
      id: "chat_sched_ui_1",
      title: "Morning briefing",
      projectId: null,
      createdAt: 1,
      updatedAt: 1,
      model: null,
      pinned: false,
      memoryPaused: false,
      running: false,
      waiting: null,
      preview: "Summarize unread mail",
      privateSources: [],
    };
    const chatMessages = [
      { id: "m1", chatId: chat.id, role: "user", createdAt: 1, text: "Summarize my unread emails every morning.", status: "done" },
    ];

    let draftCount = 0;
    let releasePendingDraft;
    const pendingDraftGate = new Promise((resolve) => {
      releasePendingDraft = resolve;
    });
    const createdFromChat = [];

    const draftSpy = t.mock.method(api, "draftScheduleFromChat", async (id) => {
      assert.equal(id, chat.id);
      draftCount++;
      if (draftCount === 1) await pendingDraftGate;
      return {
        name: draftCount === 1 ? "Morning email digest" : "Regenerated digest",
        prompt: draftCount === 1 ? "Summarize today's unread emails." : "Summarize today's urgent emails only.",
        schedule: { kind: "weekdays", time: "07:30" },
        model: null,
        projectId: null,
        timeoutMinutes: draftCount === 1 ? 30 : 45,
        sourceChatId: chat.id,
        generated: true,
        privateContext: false,
        externalUntrustedRead: false,
      };
    });
    const createSpy = t.mock.method(api, "createSchedule", async (body) => {
      createdFromChat.push(body);
      return {
        id: "sch_from_chat_1",
        ...body,
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
        nextRunAt: Date.now() + 60_000,
        lastRunAt: null,
        lastRunStatus: "idle",
        lastRunChatId: null,
        runCount: 0,
      };
    });

    const root = createRoot(document.querySelector("#root"));
    t.after(async () => {
      await act(async () => root.unmount());
      useApp.setState({
        settings: prevState.settings,
        chats: prevState.chats,
        messages: prevState.messages,
        loaded: prevState.loaded,
      });
      draftSpy.mock.restore();
      createSpy.mock.restore();
      window.close();
    });

    for (const width of [1280, 375]) {
      window.innerWidth = width;
      await act(async () => {
        useApp.setState({
          settings: { ...prevState.settings, locale: "en", defaultModel: null },
          chats: [chat],
          messages: { [chat.id]: chatMessages },
          loaded: { [chat.id]: true },
        });
        root.render(
          el(
            Tooltip.Provider,
            null,
            el(
              MemoryRouter,
              { initialEntries: [`/chat/${chat.id}`] },
              el(Routes, null, el(Route, { path: "/chat/:chatId", element: el(ChatPage) })),
            ),
          ),
        );
      });

      const headerBtn = document.querySelector("button[aria-label='Turn into scheduled task']");
      assert.ok(headerBtn, `expected header schedule button at width ${width}`);
    }

    // Click header button on desktop/mobile -> shows loading status while analysis is pending
    const triggerBtn = document.querySelector("button[aria-label='Turn into scheduled task']");
    assert.ok(triggerBtn);
    await act(async () => {
      triggerBtn.click();
    });

    const loadingStatus = document.querySelector("[role='dialog'] [role='status']");
    assert.ok(loadingStatus?.textContent?.includes("Analyzing conversation"));

    // Resolve draft -> form fields populate
    await act(async () => {
      releasePendingDraft();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(document.querySelector("#sch-name")?.value, "Morning email digest");
    assert.equal(document.querySelector("#sch-prompt")?.value, "Summarize today's unread emails.");
    assert.equal(document.querySelector("#sch-timeout")?.value, "30");
    assert.equal(document.querySelector("#sch-kind")?.value, "weekdays");

    // Click Regenerate -> triggers a second draft call and updates fields
    const regenBtn = [...document.querySelectorAll("[role='dialog'] button")].find((b) =>
      b.textContent?.includes("Regenerate"),
    );
    assert.ok(regenBtn);
    await act(async () => {
      regenBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(draftCount, 2);
    assert.equal(document.querySelector("#sch-name")?.value, "Regenerated digest");
    assert.equal(document.querySelector("#sch-prompt")?.value, "Summarize today's urgent emails only.");
    assert.equal(document.querySelector("#sch-timeout")?.value, "45");

    // Edit prompt and submit -> passes sourceChatId to createSchedule
    await act(async () => {
      setInputValue(document.querySelector("#sch-prompt"), "Summarize today's urgent emails from engineering.");
    });
    const createBtn = [...document.querySelectorAll("[role='dialog'] button")].find(
      (b) => b.textContent?.trim() === "Create",
    );
    assert.ok(createBtn);
    await act(async () => {
      createBtn.click();
      await Promise.resolve();
    });
    assert.equal(createdFromChat.length, 1);
    assert.equal(createdFromChat[0].sourceChatId, chat.id);
    assert.equal(createdFromChat[0].prompt, "Summarize today's urgent emails from engineering.");

    // Privacy fallback modal shows localized notice + /connections link and stays editable at 375px
    draftSpy.mock.mockImplementation(async () => ({
      name: "Private digest",
      prompt: "Summarize private notes.",
      schedule: { kind: "daily", time: "08:00" },
      model: null,
      projectId: null,
      timeoutMinutes: 30,
      sourceChatId: chat.id,
      generated: false,
      fallbackReason: "privacy",
      privateContext: true,
      externalUntrustedRead: true,
    }));
    window.innerWidth = 375;
    await act(async () => {
      root.render(
        el(
          Tooltip.Provider,
          null,
          el(MemoryRouter, null, el(ChatToScheduleModal, { chat, onClose: () => {} })),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const privDialogText = document.querySelector("[role='dialog']")?.textContent ?? "";
    assert.ok(privDialogText.includes("This chat contains private data"));
    const permsLink = document.querySelector("[role='dialog'] a[href='/connections']");
    assert.ok(permsLink?.textContent?.includes("Chat model permissions"));
    assert.equal(document.querySelector("#sch-prompt")?.value, "Summarize private notes.");

    // ChatMenu exposes "Turn into scheduled task"
    await act(async () => {
      root.render(
        el(
          Tooltip.Provider,
          null,
          el(MemoryRouter, null, el(ChatMenu, { chat })),
        ),
      );
    });
    const menuTrigger = document.querySelector("button[aria-label='Chat options']");
    assert.ok(menuTrigger);
    await act(async () => {
      menuTrigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.ok((document.body.textContent ?? "").includes("Turn into scheduled task"));
  });

  it("renders first-run, permission and error hints across desktop and mobile and links to the right podcast settings", async (t) => {
    const window = setupDom();
    const { Tooltip } = await import("radix-ui");
    const { MemoryRouter, Route, Routes } = await import("react-router");
    const { createRoot } = await import("react-dom/client");
    const { useApp } = await import("../src/lib/store.ts");
    const { SchedulesPage } = await import("../src/features/schedules/SchedulesPage.tsx");
    const { SkillsPage } = await import("../src/features/skills/SkillsPage.tsx");
    const { api } = await import("../src/lib/api.ts");
    await import("../plugins/podcast/client.tsx");
    const { en } = await import("../src/locales/en.ts");
    const { ptBR } = await import("../src/locales/pt-BR.ts");
    const { bg } = await import("../src/locales/bg.ts");
    const podcast = {
      id: "podcast", name: "Podcast", kind: "plugin", category: "General", requires: [],
      description: "Two voices", state: "ready", hasSettings: true,
    };
    t.mock.method(api, "getPluginDetail", async () => podcast);
    const writes = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (init?.method && init.method !== "GET") writes.push(url);
      if (url === "/api/plugins/podcast/voice") {
        return Response.json({ quality: "hyper", disclosurePolicy: "ask", elevenLabs: { connected: true } });
      }
      return Response.json({}, { status: 404 });
    });

    const prevState = useApp.getState();
    const root = createRoot(document.querySelector("#root"));
    t.after(async () => {
      await act(async () => root.unmount());
      useApp.setState({ settings: prevState.settings, schedules: prevState.schedules, plugins: prevState.plugins });
      window.close();
    });

    const baseTask = {
      schedule: { kind: "daily", time: "07:30" },
      model: null,
      projectId: null,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
      nextRunAt: Date.now() + 60_000,
    };

    const doneTask = {
      ...baseTask,
      id: "sch_done_1",
      name: "Already tested task",
      prompt: "Summarize calendar",
      runCount: 2,
      lastRunAt: Date.now() - 10_000,
      lastRunStatus: "done",
      lastRunChatId: "chat_done_1",
    };

    const idleTask = {
      ...baseTask,
      id: "sch_idle_1",
      name: "Brand new task",
      prompt: "Create morning briefing",
      runCount: 0,
      lastRunAt: null,
      lastRunStatus: "idle",
      lastRunChatId: null,
    };

    const approvalTask = {
      ...baseTask,
      id: "sch_appr_1",
      name: "Approval paused task",
      prompt: "Send morning digest",
      runCount: 1,
      lastRunAt: Date.now() - 5_000,
      lastRunStatus: "needs-approval",
      lastRunChatId: "chat_appr_1",
      stoppedFor: {
        title: "Send morning email",
        kind: "send",
        app: "gmail",
        reason: "Requires confirmation.",
        fields: [{ label: "To", value: "me@example.com" }],
      },
    };

    const errorTask = {
      ...baseTask,
      id: "sch_err_1",
      name: "Timed out task",
      prompt: "Build podcast",
      runCount: 1,
      lastRunAt: Date.now() - 2_000,
      lastRunStatus: "error",
      lastRunChatId: "chat_err_1",
      lastError: "Held during startup · 0 steps ran — This automatic run stopped after reaching its 30 min time limit.",
    };

    const podcastTask = {
      ...approvalTask, id: "sch_podcast", name: "Daily podcast",
      stoppedFor: {
        title: "Send script?", kind: "share", app: "podcast", fields: [{ label: "Destination", value: "ElevenLabs" }],
        remember: { kind: "disclosure-trust", target: { kind: "plugin", pluginId: "podcast", label: "ElevenLabs" } },
      },
    };
    for (const width of [1280, 360]) {
      window.innerWidth = width;
      window.innerHeight = width > 640 ? 800 : 340;
      for (const [locale, dict] of [["en", en], ["pt-BR", ptBR], ["bg", bg]]) {
        await act(async () => {
          useApp.setState({ settings: { ...prevState.settings, locale, defaultModel: null }, schedules: [doneTask] });
          root.render(el(Tooltip.Provider, null, el(MemoryRouter, null, el(SchedulesPage))));
        });
        assert.equal((document.body.textContent ?? "").includes(dict["schedules.firstRunHint"]), false);

        await act(async () => {
          useApp.setState({
            settings: { ...prevState.settings, locale, defaultModel: null },
            plugins: [podcast],
            schedules: [idleTask, approvalTask, podcastTask, errorTask, {
              ...idleTask, id: "sch_imported", name: "Imported", enabled: false, needsImportReview: true,
            }],
          });
          root.render(el(Tooltip.Provider, null, el(MemoryRouter, { key: width + locale }, el(Routes, {},
            el(Route, { path: "/", element: el(SchedulesPage) }),
            el(Route, { path: "/skills", element: el(SkillsPage) })))));
        });
        const bodyText = document.body.textContent ?? "";
        assert.ok(bodyText.includes(dict["schedules.firstRunHint"]), `missing firstRunHint (${locale}, ${width})`);
        assert.ok(bodyText.includes(dict["schedules.needsApprovalHint"]), `missing needsApprovalHint (${locale}, ${width})`);
        const imported = [...document.querySelectorAll("article")].find(card => card.textContent.includes(dict["schedules.importReview"]));
        assert.ok(imported);
        assert.equal(imported.querySelector('[role="switch"]').disabled, true);
        assert.equal([...imported.querySelectorAll("button")].find(button => button.textContent.includes(dict["schedules.runNow"])).disabled, true);
        assert.ok(bodyText.includes(errorTask.lastError), `missing lastError (${locale}, ${width})`);
        assert.ok(bodyText.includes(dict["schedules.errorRunHint"]), `missing errorRunHint (${locale}, ${width})`);
        const info = document.querySelector('[data-approval-consent="disclosure-trust"]');
        assert.ok(info.textContent.includes(dict["parts.permission.schedule"]));
        const link = info.querySelector('a[href="/skills?plugin=podcast"]');
        assert.equal(link.textContent, [dict["nav.skills"], "Podcast", dict["disclosure.sensitiveCheck"]].join(" → "));
        await act(async () => link.click());
        const group = document.querySelector('[role="dialog"] [role="radiogroup"][aria-label="ElevenLabs · ' + dict["disclosure.sensitiveCheck"] + '"]');
        assert.equal(group.querySelector('[value="ask"]').getAttribute("aria-checked"), "true");
        assert.deepEqual(writes, [], "Opening an old stop must never change a permission");
      }
    }
  });
});

it("shows incomplete cleanup on desktop and short mobile screens until recovery in both locales", async t => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { useApp } = await import("../src/lib/store.ts");
  const { ResetWarnings } = await import("../src/features/settings/ResetWarnings.tsx");
  const { en } = await import("../src/locales/en.ts");
  const { ptBR } = await import("../src/locales/pt-BR.ts");
  const prev = useApp.getState();
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.setState({ settings: prev.settings, resetWarnings: prev.resetWarnings });
    window.close();
  });
  for (const [width, height] of [[1280, 800], [360, 340]]) {
    window.innerWidth = width;
    window.innerHeight = height;
    for (const [locale, labels] of [["en", en], ["pt-BR", ptBR]]) {
      await act(async () => {
        useApp.setState({ settings: { ...prev.settings, locale }, resetWarnings: ["notes", "plugins", "backups"] });
        root.render(el(ResetWarnings));
      });
      const alert = document.querySelector('[role="alert"]');
      assert.ok(alert);
      for (const area of ["title", "description", "notes", "plugins", "backups"]) {
        assert.ok(alert.textContent.includes(labels[`settings.cleanup.${area}`]));
      }
      await act(async () => useApp.setState({ resetWarnings: [] }));
      assert.equal(document.querySelector('[role="alert"]'), null);
    }
  }
});

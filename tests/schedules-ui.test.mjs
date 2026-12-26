import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/schedules", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "EventTarget", "Element", "DocumentFragment", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLFormElement", "HTMLButtonElement", "HTMLSelectElement", "Node", "NodeFilter",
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

  it("saves only the latest Google Slides lookup permission from chat or Scheduled tasks without retrying", async t => {
    const window = setupDom();
    const { Tooltip } = await import("radix-ui");
    const { MemoryRouter } = await import("react-router");
    const { createRoot } = await import("react-dom/client");
    const { useApp } = await import("../src/lib/store.ts");
    const { translate, loadCatalog } = await import("../src/locales/index.ts");
    const { SchedulesPage } = await import("../src/features/schedules/SchedulesPage.tsx");
    const { ScheduleApprovalNote } = await import("../src/features/chat/Parts.tsx");
    const previous = useApp.getState();
    const root = createRoot(document.querySelector("#root"));
    t.after(async () => {
      await act(async () => root.unmount());
      useApp.setState(previous);
      window.close();
    });

    const chatId = "chat_slides";
    const stop = {
      title: "Allow this lookup to send these details to Google Slides?",
      app: "google-slides", kind: "read", account: "slides@example.test",
      fields: [{ label: "Presentation", value: "deck_fixture_".repeat(48) }],
      remember: { kind: "disclosure-trust", target: { kind: "connection", app: "google-slides", label: "Google Slides" } },
      permissionId: "permission_demo",
    };
    const task = {
      id: "sch_slides", name: "Check slides", prompt: "Review today's presentation",
      schedule: { kind: "daily", time: "07:30" }, model: null, projectId: null,
      enabled: true, nextRunAt: null, runCount: 1, lastRunStatus: "needs-approval",
      lastRunChatId: chatId, stoppedFor: stop,
    };
    const writes = [];
    let release;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      writes.push([init.method, url, JSON.parse(init.body)]);
      return new Promise(resolve => { release = resolve; });
    });
    const box = () => document.querySelector('input[type="checkbox"]');
    const button = text => [...document.querySelectorAll("button")].find(b => b.textContent === text);
    for (const locale of ["en", "pt-BR", "bg"]) {
      await loadCatalog(locale);
      const tr = translate.bind(null, locale);
      for (const width of [1280, 360, 320]) {
        window.innerWidth = width;
        window.innerHeight = width < 640 ? 320 : 800;
        for (const chat of [true, false]) {
          const key = [locale, width, chat].join("-");
          const render = async (current, messageStop = current.stoppedFor, today = false) => {
            await act(async () => {
              useApp.setState({
                settings: { ...previous.settings, locale }, schedules: [current],
                chats: [{ id: chatId, scheduledTaskId: task.id, todayRunId: today ? "today_run" : undefined }],
                connections: [{ app: stop.app, name: "Google Slides" }],
              });
              const card = chat ? el(ScheduleApprovalNote, { message: { chatId, stoppedFor: messageStop } }) : el(SchedulesPage);
              root.render(el(Tooltip.Provider, null, el(MemoryRouter, {}, el("main", { key }, card))));
            });
          };
          const before = writes.length;
          if (chat) {
            await render({ ...task, lastRunChatId: "new_chat" });
            assert.equal(box(), null, "old run");
            await render({ ...task, lastRunStatus: "running" });
            assert.equal(box(), null, "already running");
            await render(task, { ...stop, permissionId: "replaced" });
            assert.equal(box(), null, "old permission");
            await render(task, stop, true);
            assert.equal(box(), null, "Today");
          }
          for (const patch of [{ needsImportReview: true }, { needsProjectSelection: true }, { stoppedFor: { ...stop, permissionId: undefined } }]) {
            await render({ ...task, ...patch });
            assert.equal(box(), null, "no grant from an imported, incomplete or historical stop");
          }
          await render(task);
          assert.equal(box().checked, false, key);
          assert.ok(box().closest("label").textContent.includes(tr("disclosure.trustServiceAlways", { name: "Google Slides" })));
          assert.ok(box().closest("label").textContent.includes(tr("parts.permission.allAccounts")));
          assert.ok(document.querySelector('a[href="/connections?details=google-slides"]'));
          assert.ok(button(tr("parts.permission.save")).disabled);
          await act(async () => box().click());
          const permissionId = "next_" + key;
          await render({ ...task, stoppedFor: { ...stop, permissionId } });
          assert.equal(box().checked, false, "replacement permission must clear a previous choice");
          await act(async () => box().click());
          assert.equal(writes.length, before, "rendering and checking never save");
          const save = button(tr("parts.permission.save"));
          const retry = button(tr(chat ? "parts.error.runManually" : "schedules.runNow"));
          assert.equal(save.disabled, false);
          await act(async () => save.click());
          assert.ok(save.disabled && box().disabled && retry.disabled);
          assert.deepEqual(writes.slice(before), [["POST", "/api/schedules/sch_slides/permission", { chatId, permissionId, via: "click" }]]);
          const failure = width === 360 && locale === "en" ? (chat ? 409 : 500) : null;
          await act(async () => release(failure ? Response.json({ error: "Could not save" }, { status: failure }) : Response.json({ ok: true })));
          assert.equal(retry.disabled, false);
          if (failure) {
            if (failure === 409) {
              assert.equal(box(), null);
              assert.ok(document.body.textContent.includes(tr("parts.permission.rerun")));
            } else assert.equal(save.disabled, false);
            assert.equal(useApp.getState().toasts.at(-1).text, "Could not save");
            assert.ok(!document.body.textContent.includes(tr("parts.permission.saved")));
          } else {
            assert.equal(box(), null);
            assert.equal(useApp.getState().toasts.at(-1).text, tr("parts.permission.saved"));
            assert.ok(document.body.textContent.includes(tr("parts.permission.saved")));
          }
          await render({ ...task, stoppedFor: { ...stop, savedConsent: true, permissionId: undefined } });
          assert.equal(box(), null);
          assert.equal(document.querySelector("h4").textContent, tr("parts.permission.stopped"));
          assert.ok(document.body.textContent.includes(tr("parts.permission.saved")));
          assert.ok(!document.body.textContent.includes(tr("schedules.status.needsApproval")));
          assert.equal(document.querySelector('p[role="status"]').textContent, tr("parts.permission.savedStop"));
          assert.ok(!document.body.textContent.includes(tr("parts.permission.schedule")));
          assert.equal(writes.length, before + 1, "saving must never run the task");
        }
      }
    }
  });

  // The server half of this rule is tests/scheduled-stop-law.test.ts. It checks that these saves reach the vault.
  it("offers Always allow on every stop that can be saved, and says what to do on every other", async t => {
    const window = setupDom();
    const { Tooltip } = await import("radix-ui");
    const { MemoryRouter } = await import("react-router");
    const { createRoot } = await import("react-dom/client");
    const { useApp } = await import("../src/lib/store.ts");
    const { translate, loadCatalog } = await import("../src/locales/index.ts");
    const { SchedulesPage } = await import("../src/features/schedules/SchedulesPage.tsx");
    const { ScheduleApprovalNote } = await import("../src/features/chat/Parts.tsx");
    const { ONE_TIME_ONLY_REASONS, REMEMBER_OFFER_UI } = await import("../shared/consent-registry.ts");
    const { STANDING_GRANT_KINDS } = await import("../shared/connector-policy-tables.mjs");
    const { stopEvidence } = await import("../shared/schedule-stop.ts");
    const previous = useApp.getState();
    const root = createRoot(document.querySelector("#root"));
    t.after(async () => {
      await act(async () => root.unmount());
      useApp.setState(previous);
      window.close();
    });
    const row = { id: "refused_fixture", provider: "http.garmin", category: "Health", purpose: "Read" };
    const readAccess = { app: "gmail", fingerprint: "a".repeat(64), connectedAt: 1, duration: "once" };
    const send = { kind: "send", sensitive: { effect: "sendMail", target: "friend@example.test" } };
    const changeAccess = { app: "gmail", fingerprint: "a".repeat(64), connectedAt: 1, changes: [send], schedules: true };
    // Each value is the checkbox label.
    const refusals = [
      [{ ...row, provider: "gmail", purpose: "Change", category: "Account changes", account: "#0123456789", reach: "everywhere",
        changes: { app: "gmail", list: [send] } }, "dispatch.rememberChangesEverywhere"],
      [{ ...row, accountReads: true, reach: "schedules" }, "dispatch.rememberScheduledReads"],
      [{ ...row, provider: "Composio", account: "gmail · #0123456789", accountReads: true, reach: "everywhere" }, "dispatch.rememberReads"],
      [{ ...row, provider: "google", purpose: "Conversation", category: "conversation text, tools and results", model: "fixture-model", reach: "everywhere" }, "dispatch.rememberModel"],
      [{ ...row, provider: "ElevenLabs", purpose: "Speech synthesis", category: "Text", reach: "everywhere" }, "dispatch.remember"],
      [{ ...row, provider: "OpenBudget", category: "Bank records", reach: "everywhere" }, "dispatch.remember"],
    ].map(([refused, label]) => ({ refused, label, reason: "Review fixture" }));
    const offers = {
      "account-read-auto": { app: "gmail" }, "attachment-storage": { app: "gmail" }, standing: { app: "gmail" },
      sensitive: { app: "gmail", scopes: [send.sensitive] },
      "disclosure-trust": { target: { kind: "connection", app: "gmail", label: "Gmail" } },
      "model-disclosure": { scope: ["files"] },
      "plugin-read-auto": { target: { pluginId: "openbudget", policyKey: "readPolicy", label: "OpenBudget" } },
      "health-read-auto": { target: { provider: "garmin", label: "Garmin", scheduled: true } },
      "folder-write": { path: "/Users/alice/Reports", scheduled: true },
    };
    // Only a freshly shown request can save these.
    const attended = {
      "web-scope": { primary: { kind: "search", provider: "brave" }, alternatives: [] },
      "browser-site": { site: { origin: "https://shop.example", permission: "open" } },
      "other-app-chat": { target: { app: "other:fixture", label: "Fixture" } },
    };
    assert.deepEqual(Object.keys({ ...offers, ...attended }).sort(), Object.keys(REMEMBER_OFFER_UI).sort(), "a new kind of offer needs a row here");
    const stops = [
      ...refusals,
      ...STANDING_GRANT_KINDS.map(kind => ({ remember: { kind: "standing", app: "gmail" }, app: "gmail", kind, label: true, changeAccess: { ...changeAccess, changes: [{ kind }] } })),
      ...Object.entries(offers).filter(([kind]) => kind !== "standing").map(([kind, offer]) => ({ remember: { kind, ...offer }, label: true, ...(kind === "account-read-auto" ? { readAccess } : kind === "sensitive" ? { changeAccess } : {}) })),
      ...Object.entries(attended).map(([kind, offer]) => ({ remember: { kind, ...offer }, hint: "parts.permission.rerun" })),
      ...Object.keys(ONE_TIME_ONLY_REASONS).map(oneTimeReason => ({ oneTimeReason, hint: "parts.permission.rerun" })),
      { connect: true, hint: "parts.scheduleApproval.connect" },
    ];
    const writes = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      writes.push([url, JSON.parse(init.body)]);
      return Response.json({ ok: true });
    });
    const box = () => document.querySelector('input[type="checkbox"]');
    for (const [locale, width] of [["en", 1280], ["pt-BR", 360], ["bg", 320]]) {
      await loadCatalog(locale);
      const tr = translate.bind(null, locale);
      window.innerWidth = width;
      window.innerHeight = width < 640 ? 320 : 800;
      for (const chat of [true, false]) for (const [index, { label, hint, ...disposition }] of stops.entries()) {
        const where = JSON.stringify([locale, chat, disposition]);
        const stop = { title: "Garmin sleep", app: "garmin", kind: "read", fields: [], ...disposition, ...(label ? { permissionId: "permission_" + index } : {}) };
        const task = { id: "sch_law", name: "Sleep", prompt: "Summarize my sleep", schedule: { kind: "daily", time: "07:30" }, model: null, projectId: null,
          enabled: true, nextRunAt: null, runCount: 1, lastRunStatus: "needs-approval", lastRunChatId: "chat_law", stoppedFor: stop };
        await act(async () => {
          useApp.setState({ settings: { ...previous.settings, locale }, schedules: [task], chats: [{ id: "chat_law", scheduledTaskId: task.id }],
            connections: [{ app: "gmail", name: "Gmail" }] });
          const card = chat ? el(ScheduleApprovalNote, { message: { chatId: "chat_law", stoppedFor: stop } }) : el(SchedulesPage);
          root.render(el(Tooltip.Provider, null, el(MemoryRouter, {}, el("main", { key: where }, card))));
        });
        if (!label) {
          assert.equal(box(), null, where);
          assert.ok(document.body.textContent.includes(tr(hint)), where);
          continue;
        }
        const choice = box() ?? assert.fail("no Always allow on " + where);
        if (label !== true) assert.ok(choice.closest("label").textContent.includes(tr(label)), where);
        // Saving a read here ends Ask first for the whole app, which also lets routine edits follow chat again.
        assert.ok(!choice.closest("label").textContent.includes(tr("dispatch.endsAskFirst")), where);
        await act(async () => useApp.setState(s => ({ settings: { ...s.settings, scheduledReads: { gmail: "ask" } } })));
        assert.equal(choice.closest("label").textContent.includes(tr("dispatch.endsAskFirst")), disposition.remember?.kind === "account-read-auto", where);
        const { refused } = disposition;
        const changes = refused?.changes?.list ?? disposition.changeAccess?.changes;
        if (changes) {
          // Nobody watches the runs this allows. The card names each change it saves, and where the choice applies.
          assert.ok(!changes.includes(send) || choice.closest("label").textContent.includes("friend@example.test"), where);
          assert.ok(choice.closest("label").textContent.includes(tr("parts.permission.allRuns")), where);
          assert.equal(choice.closest("label").textContent.includes(tr("dispatch.attachmentsAsk")), changes.includes(send), where);
        }
        if (refused) {
          assert.ok(choice.closest("label").textContent.includes(tr(refused.reach === "schedules" ? "parts.permission.scheduledOnly" : "parts.permission.allRuns")), where);
          assert.ok(document.body.textContent.includes("Review fixture"), where);
        }
        writes.length = 0;
        await act(async () => choice.click());
        await act(async () => [...document.querySelectorAll("button")].find(b => b.textContent === tr("parts.permission.save")).click());
        assert.deepEqual(writes, [["/api/schedules/sch_law/permission",
          { chatId: "chat_law", permissionId: stop.permissionId, via: "click", ...stopEvidence(stop) }]], where);
        assert.equal(document.querySelector("h4").textContent, tr("parts.permission.stopped"), where);
        if (refused) assert.ok(document.querySelector('a[href="/settings?section=privacy"]'), where);
      }
    }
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

import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { friendlyRunError } from "../server/engine/errors.ts";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "Element", "DocumentFragment", "HTMLElement", "Node", "NodeFilter",
    "MutationObserver", "CustomEvent", "Event", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

it("applyServerEvent handles message.upsert/message.removed on retry and ErrorNote renders cleanly at desktop and mobile sizes", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { api } = await import("../src/lib/api.ts");
  const { applyServerEvent } = await import("../src/lib/events.ts");
  const { ErrorNote } = await import("../src/features/chat/Parts.tsx");

  const root = createRoot(document.querySelector("#root"));
  let retriedChatId = null;
  const retrySpy = t.mock.method(api, "retry", async (chatId) => {
    retriedChatId = chatId;
    return { ok: true };
  });

  t.after(async () => {
    await act(async () => root.unmount());
    retrySpy.mock.restore();
    window.close();
  });

  // 1. Client event reducer updates on message.upsert (clears error while preserving tool steps) and message.removed
  let slice = {
    status: "ready",
    chats: [],
    projects: [],
    messages: {
      "chat-1": [
        { id: "u1", chatId: "chat-1", role: "user", createdAt: 1, text: "Make slides" },
        {
          id: "a1",
          chatId: "chat-1",
          role: "assistant",
          createdAt: 2,
          status: "error",
          parts: [{ type: "activity", id: "act-1", tool: "web_fetch", label: "Reading techcrunch.com", status: "done" }],
          error: { title: "The model failed mid-response", detail: "Upstream error", action: "retry" },
        },
      ],
      "chat-2": [
        { id: "u2", chatId: "chat-2", role: "user", createdAt: 1, text: "Hi" },
        {
          id: "a2",
          chatId: "chat-2",
          role: "assistant",
          createdAt: 2,
          status: "error",
          parts: [],
          error: { title: "The model failed mid-response", detail: "Upstream error", action: "retry" },
        },
      ],
    },
    connections: [],
    otherApps: [],
    mcpServers: [],
    providers: [],
    runtime: null,
    settings: {},
    signIns: {},
    folders: [],
    plugins: [],
    memories: [],
    graph: { nodes: [], edges: [] },
    memorySearch: null,
    artifacts: [],
    schedules: [],
    notesVersion: 0,
  };
  const set = (partial) => {
    const patch = typeof partial === "function" ? partial(slice) : partial;
    slice = { ...slice, ...patch };
  };
  const get = () => slice;

  applyServerEvent(
    {
      type: "message.upsert",
      chatId: "chat-1",
      message: {
        id: "a1",
        chatId: "chat-1",
        role: "assistant",
        createdAt: 2,
        status: "done",
        parts: [{ type: "activity", id: "act-1", tool: "web_fetch", label: "Reading techcrunch.com", status: "done" }],
      },
    },
    set,
    get,
  );
  assert.equal(slice.messages["chat-1"].find((m) => m.id === "a1")?.status, "done");
  assert.equal(slice.messages["chat-1"].find((m) => m.id === "a1")?.error, undefined);
  assert.equal(slice.messages["chat-1"].find((m) => m.id === "a1")?.parts?.length, 1);

  applyServerEvent({ type: "message.removed", chatId: "chat-2", messageId: "a2" }, set, get);
  assert.equal(slice.messages["chat-2"].some((m) => m.id === "a2"), false);

  // 2. Render ErrorNote across desktop (1280px) and mobile (375px) viewports without leaking upstream prose/secrets
  const leakedSecret = ["sk", "proj", "uitest9876543210abcdefghij"].join("-");
  const longErrMsg = {
    id: "err-ui-1",
    chatId: "chat-ui-1",
    role: "assistant",
    createdAt: 1,
    status: "error",
    parts: [],
    error: friendlyRunError(
      "OpenRouter",
      `Provider finish_reason: error — UpstreamError_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_LONG_UNBROKEN_TOKEN secret=${leakedSecret} {"prompt":"private-salary"} (code: 502, native_finish_reason: MALFORMED_FUNCTION_CALL, upstream: Google, ref: gen-ui-1)`,
    ),
  };

  for (const width of [1280, 375]) {
    window.innerWidth = width;
    await act(async () => {
      root.render(el(ErrorNote, { message: longErrMsg }));
    });
    const alertEl = document.querySelector('[role="alert"]');
    assert.ok(alertEl, `expected ErrorNote alert at width ${width}`);
    assert.match(alertEl.textContent ?? "", /The model generated an invalid tool call/);
    assert.equal((alertEl.textContent ?? "").includes(leakedSecret), false, "ErrorNote must never render echoed secrets");
    assert.equal((alertEl.textContent ?? "").includes("private-salary"), false, "ErrorNote must never render echoed request bodies");
    const detailP = [...alertEl.querySelectorAll("p")].find((p) => (p.textContent ?? "").includes("MALFORMED_FUNCTION_CALL"));
    assert.ok(detailP, `expected detail paragraph at width ${width}`);
    assert.ok(detailP.className.includes("[overflow-wrap:anywhere]"), "detail paragraph must wrap long unbroken tokens on mobile");
    const tryAgainBtn = [...alertEl.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Try again");
    assert.ok(tryAgainBtn, `expected Try again button at width ${width}`);
    retriedChatId = null;
    await act(async () => {
      tryAgainBtn.click();
    });
    assert.equal(retriedChatId, "chat-ui-1");
  }
});

it("lets chat and voice users expand diagnostics, honors the display preference, and keeps retry available", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { api } = await import("../src/lib/api.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { ErrorNote } = await import("../src/features/chat/Parts.tsx");
  const { AssistantMessage } = await import("../src/features/chat/MessageView.tsx");
  const { voiceReplyDetails } = await import("../src/features/voice/voiceReply.ts");
  const { en } = await import("../src/locales/en.ts");
  const { ptBR } = await import("../src/locales/pt-BR.ts");
  const root = createRoot(document.querySelector("#root"));
  const settings = useApp.getState().settings;
  const retry = t.mock.method(api, "retry", async () => ({ ok: true }));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.setState({ settings });
    window.close();
  });

  const message = {
    id: "msg-model-timeout", chatId: "chat-model-timeout", role: "assistant", createdAt: 1, status: "error",
    error: {
      title: "OpenRouter timed out",
      stage: "Waiting on Example Model · 1 step completed",
      detail: "The model took too long to respond.",
      technicalDetails: `code=ETIMEDOUT, ref=gen-${"x".repeat(120)}`,
      action: "retry",
    },
  };
  assert.deepEqual(voiceReplyDetails(message, false, () => false), { show: true, autoOpen: true });
  for (const [width, height, locale, dict] of [[1280, 800, "en", en], [320, 300, "pt-BR", ptBR]]) {
    window.innerWidth = width;
    window.innerHeight = height;
    await act(async () => {
      useApp.setState({ settings: { ...settings, locale, showTechnicalDetails: false } });
      root.render(el(ErrorNote, { message }));
    });
    const details = document.querySelector('[role="alert"] details');
    assert.equal(details.open, false);
    assert.equal(details.querySelector("summary").textContent, dict["parts.technicalDetails"]);
    await act(async () => details.querySelector("summary").click());
    assert.equal(details.open, true);
    const code = details.querySelector("code");
    assert.equal(code.textContent, message.error.technicalDetails);
    assert.ok(code.className.includes("[overflow-wrap:anywhere]"));
    await act(async () => document.querySelector('[role="alert"] button').click());
    assert.deepEqual(retry.mock.calls.at(-1).arguments, [message.chatId]);

    // The full reply panel in Voice Mode uses AssistantMessage.
    await act(async () => {
      useApp.setState({ settings: { ...settings, locale, showTechnicalDetails: true } });
      root.render(el(AssistantMessage, { message }));
    });
    assert.equal(document.querySelector('[role="alert"] details').open, true);
    const legacy = { ...message, error: { ...message.error, technicalDetails: undefined } };
    await act(async () => root.render(el(AssistantMessage, { message: legacy })));
    assert.equal(document.querySelector('[role="alert"] details'), null);
    assert.ok(document.querySelector('[role="alert"] button'));
  }
});

it("a stopped Today run can be answered from its own card and names the service in words", async t => {
  const window = setupDom();
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter, useLocation } = await import("react-router");
  const { createRoot } = await import("react-dom/client");
  const { api } = await import("../src/lib/api.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { ErrorNote, ScheduleApprovalNote } = await import("../src/features/chat/Parts.tsx");
  const { translate, loadCatalog } = await import("../src/locales/index.ts");
  const previous = useApp.getState();
  const root = createRoot(document.querySelector("#root"));
  const retries = t.mock.method(api, "retry", async () => ({ ok: true, chatId: "chat-review" }));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.setState(previous);
    window.close();
  });
  let path;
  const Path = () => { path = useLocation().pathname; return null; };
  const message = { id: "m", chatId: "chat-today", role: "assistant", createdAt: 1, status: "stopped", parts: [],
    stoppedFor: { title: "Fixture: Model One", app: "model-provider", kind: "send", fields: [] } };
  for (const locale of ["en", "pt-BR", "bg"]) {
    await loadCatalog(locale);
    const tr = translate.bind(null, locale);
    for (const width of [1280, 360]) {
      window.innerWidth = width;
      await act(async () => {
        useApp.setState({ settings: { ...previous.settings, locale }, schedules: [], chats: [{ id: "chat-today", todayRunId: "run" }] });
        root.render(el(Tooltip.Provider, null, el(MemoryRouter, { key: locale + width, initialEntries: ["/chat/chat-today"] },
          el(ScheduleApprovalNote, { message }), el(Path))));
      });
      const words = document.body.textContent;
      assert.equal(document.querySelector('a[href="/today"]'), null, "a bare Today button does not say what it does");
      assert.ok(words.includes(tr("disclosure.manageModelPermissions")));
      assert.doesNotMatch(words, /model-provider|\bsend\b/);
      assert.ok(words.includes(tr("dispatch.conversation")));
      assert.ok(words.includes(tr("today.approvalHint")), words);
      const review = [...document.querySelectorAll("button")].find(b => b.textContent === tr("parts.permission.review"));
      assert.ok(review, "the card can be answered where it is shown");
      await act(async () => review.click());
      assert.deepEqual(retries.mock.calls.at(-1).arguments, ["chat-today"]);
      assert.equal(path, "/chat/chat-review", "the review opens where its permission card appears");

      // A failed Today run is repeated from its own card, whatever went wrong.
      for (const action of ["retry", "model-settings", "run-manual"]) {
        const failed = { ...message, status: "error", stoppedFor: undefined, error: { title: "Fixture", detail: "Fixture", action } };
        await act(async () => root.render(el(Tooltip.Provider, null, el(MemoryRouter, { key: locale + width + action, initialEntries: ["/chat/chat-today"] },
          el(ErrorNote, { message: failed }), el(Path)))));
        assert.equal(document.querySelector('a[href="/today"]'), null);
        const buttons = [...document.querySelectorAll("button")].map(b => b.textContent);
        assert.deepEqual(buttons, [...(action === "model-settings" ? [tr("parts.error.checkModel")] : []), tr("common.tryAgain")]);
        await act(async () => [...document.querySelectorAll("button")].at(-1).click());
        assert.deepEqual(retries.mock.calls.at(-1).arguments, ["chat-today"]);
        assert.equal(path, "/chat/chat-review");
      }
    }
  }
});

it("renders stage/hint ErrorNote links, ScheduleApprovalNote in MessageView, pt-BR manual run, and voiceReplyDetails stoppedFor autoOpen", async (t) => {
  const window = setupDom();
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter } = await import("react-router");
  const { createRoot } = await import("react-dom/client");
  const { api } = await import("../src/lib/api.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { ErrorNote } = await import("../src/features/chat/Parts.tsx");
  const { AssistantMessage } = await import("../src/features/chat/MessageView.tsx");
  const { voiceReplyDetails } = await import("../src/features/voice/voiceReply.ts");
  const { en } = await import("../src/locales/en.ts");
  const { ptBR } = await import("../src/locales/pt-BR.ts");

  const prevSettings = useApp.getState().settings;
  const root = createRoot(document.querySelector("#root"));
  let retriedChatId = null;
  const retrySpy = t.mock.method(api, "retry", async (chatId) => {
    retriedChatId = chatId;
    return { ok: true };
  });

  t.after(async () => {
    await act(async () => root.unmount());
    useApp.setState({ settings: prevSettings });
    retrySpy.mock.restore();
    window.close();
  });

  const startupErrorMessage = {
    id: "msg-sched-timeout",
    chatId: "chat-sched-timeout",
    role: "assistant",
    createdAt: 1,
    status: "error",
    error: {
      title: "Scheduled task timed out",
      stage: "Held during startup · 0 steps ran",
      detail: "Timed out before contacting your apps.",
      hint: "Run this task manually once while you’re at your computer.",
      action: "retry",
      secondaryAction: "schedules",
    },
  };

  for (const width of [1280, 360]) {
    window.innerWidth = width;
    // Standalone ErrorNote outside Router (uses <a href> fallback)
    await act(async () => {
      useApp.setState({ settings: { ...prevSettings, locale: "en" } });
      root.render(el(ErrorNote, { message: startupErrorMessage }));
    });
    const standaloneAlert = document.querySelector('[role="alert"]');
    assert.ok(standaloneAlert);
    const bodyText = standaloneAlert.textContent ?? "";
    assert.ok(bodyText.includes("Held during startup · 0 steps ran"));
    assert.ok(bodyText.includes("Run this task manually once"));
    const wrapNodes = [...standaloneAlert.querySelectorAll("p")].filter((p) =>
      p.className.includes("[overflow-wrap:anywhere]"),
    );
    assert.ok(wrapNodes.length >= 3, "expected title/stage/detail/hint wrapping classes");
    const schedLink = standaloneAlert.querySelector('a[href="/schedules"]');
    assert.ok(schedLink && schedLink.textContent?.includes(en["parts.error.openSchedules"]));
    const manualBtn = [...standaloneAlert.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === en["parts.error.runManually"],
    );
    assert.ok(manualBtn);
    retriedChatId = null;
    await act(async () => {
      manualBtn.click();
    });
    assert.equal(retriedChatId, "chat-sched-timeout");

    // Once something else was asked in the task's chat, that is what runs again, as a chat message.
    const asked = { [startupErrorMessage.chatId]: [{ role: "user" }, { role: "assistant" }, { role: "user" }, startupErrorMessage] };
    await act(async () => { useApp.setState({ messages: asked }); });
    const labels = [...document.querySelectorAll('[role="alert"] button')].map((b) => b.textContent?.trim());
    assert.deepEqual(labels, [en["common.tryAgain"]]);
    await act(async () => { useApp.setState({ messages: {} }); });

    // Folder pin wait inside MemoryRouter + pt-BR locale
    const folderMessage = {
      id: "msg-folder-wait",
      chatId: "chat-folder-wait",
      role: "assistant",
      createdAt: 2,
      status: "error",
      error: {
        title: "macOS folder permission is waiting",
        stage: "Waiting on macOS permission for “Obsidian”",
        detail: "macOS paused access.",
        hint: "Check this computer for a permission dialog.",
        action: "run-manual",
        secondaryAction: "folders",
      },
    };
    await act(async () => {
      useApp.setState({ settings: { ...prevSettings, locale: "pt-BR" } });
      root.render(el(MemoryRouter, null, el(ErrorNote, { message: folderMessage })));
    });
    const folderAlert = document.querySelector('[role="alert"]');
    assert.ok(folderAlert);
    const ptManualBtn = [...folderAlert.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === ptBR["parts.error.runManually"],
    );
    assert.ok(ptManualBtn, `expected pt-BR manual button at width ${width}`);
    retriedChatId = null;
    await act(async () => {
      ptManualBtn.click();
    });
    assert.equal(retriedChatId, "chat-folder-wait");
    const foldersLink = folderAlert.querySelector('a[href="/settings?section=privacy"]');
    assert.ok(foldersLink && foldersLink.textContent?.includes(ptBR["parts.error.openFolders"]));

    // AssistantMessage with stoppedFor renders ScheduleApprovalNote & suppresses stoppedNote
    const stoppedForMessage = {
      id: "msg-sched-approval",
      chatId: "chat-sched-approval",
      role: "assistant",
      createdAt: 3,
      status: "stopped",
      stoppedFor: {
        title: "Send daily digest email",
        kind: "send",
        app: "gmail",
        account: "mat@example.com",
        reason: "Sending emails requires approval.",
        fields: [{ label: "To", value: "team@example.com" }],
      },
      parts: [{ type: "text", id: "txt-1", text: "This task stopped because “Send daily digest email” needs your approval." }],
    };

    for (const [locale, dict] of [["en", en], ["pt-BR", ptBR]]) {
      await act(async () => {
        useApp.setState({ settings: { ...prevSettings, locale } });
        root.render(el(Tooltip.Provider, null, el(MemoryRouter, null, el(AssistantMessage, { message: stoppedForMessage }))));
      });
      const note = document.querySelector(`section[aria-label="${dict["schedules.status.needsApproval"]}"]`);
      assert.ok(note, `expected ScheduleApprovalNote in ${locale} at width ${width}`);
      const noteText = note.textContent ?? "";
      assert.ok(noteText.includes("Send daily digest email"));
      assert.ok(noteText.includes("team@example.com"));
      assert.ok(noteText.includes(dict["parts.scheduleApproval.hint"]));
      assert.ok(note.querySelector('a[href="/connections"]')?.textContent?.includes(dict["parts.error.openConnections"]));
      assert.ok(note.querySelector('a[href="/schedules"]')?.textContent?.includes(dict["parts.error.openSchedules"]));
      assert.equal((document.body.textContent ?? "").includes(dict["chat.stoppedNote"]), false);

      const approvalManualBtn = [...note.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === dict["parts.error.runManually"],
      );
      assert.ok(approvalManualBtn);
      retriedChatId = null;
      await act(async () => {
        approvalManualBtn.click();
      });
      assert.equal(retriedChatId, "chat-sched-approval");

      // Folder/Obsidian stoppedFor card directs users to Scheduled permissions (?scheduledAccess=1) and unmounts once cleared.
      const folderStoppedMessage = {
        id: "msg-folder-sched-approval",
        chatId: "chat-folder-sched-approval",
        role: "assistant",
        createdAt: 4,
        status: "stopped",
        stoppedFor: {
          title: "Update this file?",
          kind: "write",
          app: "local-files",
          reason: "This change requires your approval before it can run.",
          fields: [{ label: "File", value: "Todo.md" }],
        },
        parts: [{ type: "text", id: "txt-f", text: "This task stopped because “Update this file?” needs your approval." }],
      };
      await act(async () => {
        root.render(el(Tooltip.Provider, null, el(MemoryRouter, null, el(AssistantMessage, { message: folderStoppedMessage }))));
      });
      const folderNote = document.querySelector(`section[aria-label="${dict["schedules.status.needsApproval"]}"]`);
      assert.ok(folderNote);
      assert.ok(folderNote.textContent?.includes(dict["parts.scheduleApproval.folderHint"]));
      assert.ok(folderNote.querySelector('a[href="/connections?scheduledAccess=1"]')?.textContent?.includes(dict["parts.error.openScheduledPermissions"]));
      await act(async () => {
        root.render(
          el(
            Tooltip.Provider,
            null,
            el(
              MemoryRouter,
              null,
              el(AssistantMessage, { message: { ...folderStoppedMessage, status: "done", stoppedFor: undefined } }),
            ),
          ),
        );
      });
      assert.equal(document.querySelector(`section[aria-label="${dict["schedules.status.needsApproval"]}"]`), null);
    }
  }

  assert.deepEqual(
    voiceReplyDetails(
      {
        id: "msg-voice-approval",
        chatId: "chat-voice",
        role: "assistant",
        createdAt: 4,
        status: "stopped",
        stoppedFor: {
          title: "Send daily digest email",
          kind: "send",
          app: "gmail",
          fields: [],
        },
        parts: [{ type: "text", id: "txt-v", text: "Needs approval." }],
      },
      false,
      () => false,
    ),
    { show: true, autoOpen: true },
  );
});

it("a request stopped by the credential check continues in a new chat with the unsent text to edit", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { ErrorNote } = await import("../src/features/chat/Parts.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const before = useApp.getState();
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.setState(before, true);
    window.close();
  });

  const request = "Answer the other consulting requests";
  const show = async (projectId, credentialPlace, extra = {}, task) => {
    const error = friendlyRunError("OpenRouter", "Remove the credential before sending. Saved trust cannot authorize sharing it.", undefined, { credentialPlace, task });
    const message = { id: "a1", chatId: "chat-1", role: "assistant", createdAt: 2, status: "error", parts: [], error, ...extra };
    useApp.setState({
      chats: [{ id: "chat-1", title: "Consulting", projectId }], drafts: {},
      messages: { "chat-1": [{ id: "u1", chatId: "chat-1", role: "user", createdAt: 1, text: request }, message] },
    });
    await act(async () => root.render(el(ErrorNote, { message })));
    return {
      link: [...document.querySelectorAll("a")].find((a) => a.textContent === "New chat"),
      retry: [...document.querySelectorAll("button")].find((b) => b.textContent === "Try again"),
    };
  };
  const click = (link) => act(async () => {
    link.addEventListener("click", (event) => event.preventDefault(), { once: true });
    link.click();
  });

  for (const width of [1280, 375]) {
    window.innerWidth = width;
    const { link, retry } = await show(null, "reply");
    assert.ok(link, "the card offers a new chat");
    assert.equal(retry, undefined, "the same request would be refused again");
    assert.equal(link.getAttribute("href"), "/");
    await click(link);
    await click(link);
    assert.equal(useApp.getState().drafts.new, request, "the request is carried over once");
  }

  const inProject = await show("proj-1", "message");
  assert.equal(inProject.link.getAttribute("href"), "/?project=proj-1");
  useApp.getState().setDraft("new:proj-1", "Unfinished note");
  await click(inProject.link);
  assert.equal(useApp.getState().drafts["new:proj-1"], "Unfinished note\n" + request, "an existing draft is kept");

  const saved = await show(null, "memory");
  assert.equal(saved.link, undefined, "a new chat would send the same memory");
  assert.ok(saved.retry);
  assert.ok([...document.querySelectorAll("a")].some((a) => a.getAttribute("href") === "/memory"));

  const scheduled = await show(null, "reply", {}, "schedule");
  assert.equal(scheduled.link, undefined);
  assert.equal(document.querySelector('[role="alert"] button'), null, "rerunning in place keeps the same chat");
  assert.ok([...document.querySelectorAll("a")].some((a) => a.getAttribute("href") === "/schedules"));

  const live = await show(null, "reply", { liveDelegation: true });
  assert.equal(live.link, undefined);
  assert.equal(live.retry, undefined);
});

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
    "Element",
    "DocumentFragment",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLDivElement",
    "HTMLFormElement",
    "HTMLInputElement",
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

async function flushUi(ms = 30) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

function makeStatus(overrides = {}) {
  const { settings: settingsOverrides = {}, native: nativeOverrides = {}, agentDesktop: adOverrides = {}, ...restOverrides } = overrides;
  return {
    enabled: true,
    platform: "darwin",
    defaultBlockedBundleIds: ["com.apple.Terminal"],
    inferring: false,
    inferStage: null,
    inferScreenCount: 0,
    reviewPending: false,
    ...restOverrides,
    settings: {
      computerUseEnabled: false,
      desktopNeedsReauthorization: false,
      promptPrepEnabled: false,
      ghostTextEnabled: false,
      paused: false,
      computerUseAccess: "full-control",
      allowPhysicalInput: true,
      computerUseModel: null,
      computerUseThinkingEffort: "low",
      hotkey: "right-option",
      focusOnHotkey: true,
      recorderScreens: 12,
      shareTypedContext: false,
      inferenceModel: null,
      onDeviceCompletions: false,
      dictionaryCompletions: false,
      localLLMEnabled: false,
      localLLMURL: "http://127.0.0.1:11434/v1/completions",
      localLLMModel: "",
      extraBlockedBundleIds: [],
      ...settingsOverrides,
    },
    agentDesktop: {
      available: false,
      installed: true,
      status: "needs-feature",
      path: "/opt/homebrew/bin/agent-desktop",
      detail: "agent-desktop CLI is installed.",
      ...adOverrides,
    },
    native: {
      supported: true,
      running: false,
      accessibility: false,
      screenRecording: false,
      inputMonitoring: false,
      secureInput: false,
      onDeviceModelAvailable: false,
      frontmostApp: "",
      frontmostBundleId: "",
      bufferedScreens: 0,
      bufferedEvents: 0,
      responsibleAppName: "Unswitch",
      responsibleAppPath: "/Applications/Unswitch.app",
      eventTapActive: false,
      eventTapMode: "inactive",
      adHocSigned: true,
      macOSMajorVersion: 27,
      ...nativeOverrides,
    },
  };
}

function resetStore(useApp, locale = "en") {
  useApp.setState((s) => ({
    status: "ready",
    providers: [],
    toasts: [],
    plugins: [{ id: "fastforward", name: "Computer Use & Fast-Forward", description: "", state: "ready" }],
    settings: { ...s.settings, locale },
  }));
}

function buttonByText(container, pattern) {
  return [...container.querySelectorAll("button")].find((b) => pattern.test(b.textContent ?? ""));
}

test("FastForwardSettingsPanel shows guided macOS setup, never mislabels installed CLI as Not found, reloads on focus, and runs live hotkey test", async (t) => {
  const { window, cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { dispatchPluginEvent } = await import("../src/lib/pluginEvents.ts");
  const { FastForwardSettingsPanel } = await import("../plugins/fastforward/SettingsPanel.tsx");
  await import("../plugins/fastforward/client-state.tsx");

  let currentStatus = makeStatus();
  let statusCalls = 0;
  let revealCalls = 0;
  let hotkeyTestCalls = 0;

  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "/api/plugins/fastforward/status") {
      statusCalls++;
      return Response.json(currentStatus);
    }
    if (url === "/api/plugins/fastforward/reveal-app") {
      revealCalls++;
      return Response.json({ ok: true });
    }
    if (url === "/api/plugins/fastforward/test-hotkey") {
      hotkeyTestCalls++;
      return Response.json({ ok: true, eventTapActive: true, eventTapMode: "listen-only" });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });

  const container = document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  // 1. Freshly enabled plugin with installed CLI shows Step 1 toggles and "Installed" (never "Not found").
  resetStore(useApp, "en");
  await act(async () => {
    root.render(el(Tooltip.Provider, {}, el(FastForwardSettingsPanel)));
  });
  await flushUi();

  assert.match(container.textContent ?? "", /Mac setup guide/);
  assert.match(container.textContent ?? "", /Choose what to turn on/);
  assert.match(container.textContent ?? "", /Installed/);
  assert.doesNotMatch(container.textContent ?? "", /Not found/);
  assert.match(container.textContent ?? "", /Waiting for Step 1/);

  // 2. Installed CLI v1.2.0 waiting on Accessibility shows version badge + macOS 27 Device Control hint + Show Unswitch.app button.
  currentStatus = makeStatus({
    settings: { computerUseEnabled: true, promptPrepEnabled: true },
    agentDesktop: {
      available: false,
      installed: true,
      status: "needs-accessibility",
      path: "/opt/homebrew/bin/agent-desktop",
      version: "1.2.0",
    },
    native: {
      running: true,
      accessibility: false,
      inputMonitoring: true,
      screenRecording: false,
      eventTapActive: true,
      eventTapMode: "listen-only",
      adHocSigned: true,
      macOSMajorVersion: 27,
    },
  });
  const beforeFocus = statusCalls;
  await act(async () => {
    window.dispatchEvent(new window.Event("focus"));
  });
  await flushUi();
  assert.ok(statusCalls > beforeFocus, "Window focus must trigger automatic permission re-check");
  assert.match(container.textContent ?? "", /v1\.2\.0 · Installed/);
  assert.doesNotMatch(container.textContent ?? "", /Not found/);
  assert.match(container.textContent ?? "", /Device Control & Data Access/);
  assert.match(container.textContent ?? "", /Active \(Right Option & Esc\)/);

  const showAppBtn = buttonByText(container, /Show Unswitch\.app/);
  assert.ok(showAppBtn, "Expected Show Unswitch.app button for ad-hoc macOS build");
  await act(async () => {
    showAppBtn.click();
  });
  await flushUi();
  assert.equal(revealCalls, 1);

  // 3. Clicking "Test hotkey" calls /test-hotkey and transitions to "Hotkey detected!" when SSE event arrives.
  const testBtn = buttonByText(container, /Test hotkey/);
  assert.ok(testBtn);
  await act(async () => {
    testBtn.click();
  });
  await flushUi();
  assert.equal(hotkeyTestCalls, 1);
  assert.match(container.textContent ?? "", /Tap Right Option now/);

  await act(async () => {
    dispatchPluginEvent("fastforward", "hotkey_test_detected", {
      hotkey: "right-option",
      mode: "listen-only",
      at: Date.now(),
    });
  });
  await flushUi();
  assert.match(container.textContent ?? "", /Hotkey detected!/);

  // 4. Secure Input displays a clear warning.
  currentStatus = makeStatus({
    settings: { promptPrepEnabled: true },
    native: { running: true, inputMonitoring: true, screenRecording: true, secureInput: true, eventTapActive: true, eventTapMode: "listen-only" },
  });
  await act(async () => {
    window.dispatchEvent(new window.Event("focus"));
  });
  await flushUi();
  assert.match(container.textContent ?? "", /Blocked by Secure Input/);

  // 5. Genuinely missing CLI displays copyable Homebrew install command.
  currentStatus = makeStatus({
    settings: { computerUseEnabled: true },
    agentDesktop: {
      available: false,
      installed: false,
      status: "not-installed",
      path: null,
      installCommand: "brew install vercel-labs/tap/agent-desktop",
    },
  });
  await act(async () => {
    window.dispatchEvent(new window.Event("focus"));
  });
  await flushUi();
  assert.match(container.textContent ?? "", /Not installed/);
  assert.match(container.textContent ?? "", /brew install vercel-labs\/tap\/agent-desktop/);

  // 6. Completed setup shows compact "All set" summary and expands on click.
  currentStatus = makeStatus({
    settings: { computerUseEnabled: true, promptPrepEnabled: true },
    agentDesktop: { available: true, installed: true, status: "ready", path: "/opt/homebrew/bin/agent-desktop", version: "1.2.0" },
    native: { running: true, accessibility: true, inputMonitoring: true, screenRecording: true, eventTapActive: true, eventTapMode: "active" },
  });
  await act(async () => {
    window.dispatchEvent(new window.Event("focus"));
  });
  await flushUi();
  assert.match(container.textContent ?? "", /All set/);
  assert.ok(buttonByText(container, /Show steps/));
});

test("FastForwardSettingsPanel renders cleanly in pt-BR on narrow mobile viewport (360px)", async (t) => {
  const { cleanup } = setupDom(360);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { FastForwardSettingsPanel } = await import("../plugins/fastforward/SettingsPanel.tsx");
  await import("../plugins/fastforward/client-state.tsx");

  const ptStatus = makeStatus({
    settings: { computerUseEnabled: true, promptPrepEnabled: true },
    agentDesktop: { available: false, installed: true, status: "needs-accessibility", path: "/opt/homebrew/bin/agent-desktop", version: "1.2.0" },
    native: { running: true, accessibility: false, inputMonitoring: true, screenRecording: false, eventTapActive: true, eventTapMode: "listen-only", adHocSigned: true },
  });

  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "/api/plugins/fastforward/status") return Response.json(ptStatus);
    return Response.json({ ok: true });
  });

  const container = document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  resetStore(useApp, "pt-BR");
  await act(async () => {
    root.render(el(Tooltip.Provider, {}, el(FastForwardSettingsPanel)));
  });
  await flushUi();

  assert.match(container.textContent ?? "", /Guia de configuração do Mac/);
  assert.match(container.textContent ?? "", /v1\.2\.0 · Instalado/);
  assert.match(container.textContent ?? "", /Mostrar Unswitch\.app/);
  assert.match(container.textContent ?? "", /Testar atalho/);
  assert.doesNotMatch(container.textContent ?? "", /Não encontrado/);
});

test("Computer Use card shows measured timings on request in en and pt-BR on a 360px phone, with empty and error states", async (t) => {
  const { cleanup } = setupDom(360);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { FastForwardSettingsPanel } = await import("../plugins/fastforward/SettingsPanel.tsx");
  const stats = { count: 12, medianMs: 640.4, p95Ms: 1830, maxMs: 2100 };
  const replies = {
    ok: () => Response.json({ summary: { liveToolMs: stats }, steps: [{ ts: 1, tool: "desktop_click", outcome: "ok", durations: { liveToolMs: 640.4 } }] }),
    empty: () => Response.json({ summary: {}, steps: [] }),
    error: () => Response.json({ error: "Fixture failure" }, { status: 500 }),
  };
  let reply = "empty";
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "/api/plugins/fastforward/timings") {
      requests++;
      return replies[reply]();
    }
    if (url === "/api/plugins/fastforward/status") return Response.json(makeStatus({ settings: { computerUseEnabled: true } }));
    return Response.json({ ok: true });
  });
  const container = document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });
  const press = async (pattern) => {
    const button = buttonByText(container, pattern);
    assert.ok(button, `missing button ${pattern}`);
    await act(async () => button.click());
    await flushUi();
  };
  resetStore(useApp, "en");
  await act(async () => {
    root.render(el(Tooltip.Provider, {}, el(FastForwardSettingsPanel)));
  });
  await flushUi();
  assert.equal(requests, 0, "timings load only when asked for");
  await press(/Show timings/);
  assert.match(container.textContent, /No timings yet/);
  assert.ok(!buttonByText(container, /Save file/));
  reply = "ok";
  await press(/Refresh/);
  assert.match(container.textContent, /Live action640 ms typical, 1\.8 s slow \(12\)/);
  assert.ok(buttonByText(container, /Save file/));
  reply = "error";
  await press(/Refresh/);
  assert.match(container.textContent, /Could not load the timings/);
  assert.doesNotMatch(container.textContent, /640 ms/, "old numbers never sit next to a failed refresh");
  reply = "ok";
  await act(async () => resetStore(useApp, "pt-BR"));
  await press(/Atualizar$/);
  assert.match(container.textContent, /Ação ao vivo640 ms típico, 1\.8 s lento \(12\)/);
});

test("FastForwardSettingsPanel auto-prompts missing macOS permissions when enabling Computer Use (en & pt-BR on 360px)", async (t) => {
  const { cleanup } = setupDom(360);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { FastForwardSettingsPanel } = await import("../plugins/fastforward/SettingsPanel.tsx");
  await import("../plugins/fastforward/client-state.tsx");

  let currentStatus = makeStatus();
  let settingsMode = "enable-all-missing";
  const openPermCalls = [];

  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/plugins/fastforward/status") {
      return Response.json(currentStatus);
    }
    if (url === "/api/plugins/fastforward/settings") {
      const patch = JSON.parse(String(init?.body ?? "{}"));
      if (settingsMode === "decline") {
        return Response.json({ error: "Access was not confirmed on this computer." }, { status: 403 });
      }
      if (settingsMode === "subset-missing") {
        currentStatus = makeStatus({
          settings: { ...currentStatus.settings, ...patch },
          native: { accessibility: true, inputMonitoring: false, screenRecording: true, running: true },
        });
      } else if (settingsMode === "all-granted") {
        currentStatus = makeStatus({
          settings: { ...currentStatus.settings, ...patch },
          native: { accessibility: true, inputMonitoring: true, screenRecording: true, running: true },
        });
      } else {
        currentStatus = makeStatus({
          settings: { ...currentStatus.settings, ...patch },
          native: { accessibility: false, inputMonitoring: false, screenRecording: false, running: true },
        });
      }
      return Response.json(currentStatus);
    }
    if (url === "/api/plugins/fastforward/open-permission") {
      const payload = JSON.parse(String(init?.body ?? "{}"));
      openPermCalls.push(payload);
      return Response.json({
        ok: true,
        granted: false,
        prompted: payload.kinds ?? [payload.kind],
        openedPane: (payload.kinds ?? [payload.kind])[0] ?? null,
        responsibleAppName: "Unswitch",
        responsibleAppPath: "/Applications/Unswitch.app",
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });

  const container = document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  // 1. Declining host dialog must NEVER trigger /open-permission.
  resetStore(useApp, "en");
  settingsMode = "decline";
  await act(async () => {
    root.render(el(Tooltip.Provider, {}, el(FastForwardSettingsPanel)));
  });
  await flushUi();
  const cuSwitchEn = () => container.querySelector('button[role="switch"][aria-label="Computer Use"]');
  assert.ok(cuSwitchEn());
  await act(async () => {
    cuSwitchEn().click();
  });
  await flushUi();
  assert.equal(openPermCalls.length, 0, "Host decline must not auto-prompt System Settings");
  assert.match(container.textContent ?? "", /Access was not confirmed/);

  // 2. Enabling Computer Use with all 3 permissions missing auto-prompts ["accessibility", "input-monitoring", "screen-recording"] & shows toast.
  settingsMode = "enable-all-missing";
  await act(async () => {
    cuSwitchEn().click();
  });
  await flushUi();
  assert.equal(openPermCalls.length, 1);
  assert.deepEqual(openPermCalls[0], { kinds: ["accessibility", "input-monitoring", "screen-recording"] });
  assert.match(useApp.getState().toasts.at(-1)?.text ?? "", /Requested macOS permissions for “Unswitch”/);

  // 3. Turning OFF Computer Use does not auto-prompt.
  await act(async () => {
    cuSwitchEn().click();
  });
  await flushUi();
  assert.equal(openPermCalls.length, 1);

  // 4. Enabling with only input-monitoring missing auto-prompts only ["input-monitoring"].
  settingsMode = "subset-missing";
  await act(async () => {
    cuSwitchEn().click();
  });
  await flushUi();
  assert.equal(openPermCalls.length, 2);
  assert.deepEqual(openPermCalls[1], { kinds: ["input-monitoring"] });

  // 5. Turn back off, then enable when ALL permissions are already granted -> ZERO /open-permission calls.
  await act(async () => {
    cuSwitchEn().click();
  });
  await flushUi();
  settingsMode = "all-granted";
  await act(async () => {
    cuSwitchEn().click();
  });
  await flushUi();
  assert.equal(openPermCalls.length, 2, "Already-granted macOS permissions must not trigger /open-permission");

  // 6. Reset to off & verify pt-BR auto-prompt toast on narrow 360px viewport.
  await act(async () => {
    cuSwitchEn().click();
  });
  await flushUi();
  await act(async () => resetStore(useApp, "pt-BR"));
  settingsMode = "enable-all-missing";
  await flushUi();
  const cuSwitchPt = container.querySelector('button[role="switch"][aria-label="Uso do Computador"]');
  assert.ok(cuSwitchPt);
  await act(async () => {
    cuSwitchPt.click();
  });
  await flushUi();
  assert.equal(openPermCalls.length, 3);
  assert.match(useApp.getState().toasts.at(-1)?.text ?? "", /Permissões do macOS solicitadas para “Unswitch”/);
});

test("SkillsPage + SkillDetails auto-enables Computer Use & Fast-Forward once per plugin add (both entry points)", async (t) => {
  const { window, cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { SkillsPage } = await import("../src/features/skills/SkillsPage.tsx");
  const { useFastForward } = await import("../plugins/fastforward/client-state.tsx");
  await import("../plugins/fastforward/client.tsx");

  const makePluginItem = (overrides = {}) => ({
    id: "fastforward",
    name: "Computer Use & Fast-Forward",
    description: "Experimental desktop control and prompt preparation.",
    category: "Plugins",
    kind: "plugin",
    publisher: "Unswitch",
    version: "1.0.0",
    state: "available",
    hasSettings: true,
    needsSetup: false,
    requires: [],
    ...overrides,
  });

  let pluginItem = makePluginItem();
  let currentStatus = makeStatus({ enabled: false });
  let installCalls = 0;
  const settingsPatches = [];
  const openPermCalls = [];
  let holdSettingsGate = null;

  const nextSettingsPromise = () =>
    new Promise((resolve) => {
      holdSettingsGate = resolve;
    });
  let settingsGate = null;

  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/plugins/fastforward") {
      return Response.json(pluginItem);
    }
    if (url === "/api/plugins/fastforward/install") {
      installCalls++;
      pluginItem = makePluginItem({ state: "ready", needsSetup: true });
      currentStatus = makeStatus({ enabled: true });
      return Response.json(pluginItem);
    }
    if (url === "/api/plugins/fastforward/status") {
      return Response.json(currentStatus);
    }
    if (url === "/api/plugins/fastforward/settings") {
      const patch = JSON.parse(String(init?.body ?? "{}"));
      settingsPatches.push(patch);
      if (settingsGate) {
        const gate = settingsGate;
        settingsGate = null;
        await gate;
      }
      currentStatus = makeStatus({
        enabled: true,
        settings: { ...currentStatus.settings, ...patch },
        native: { accessibility: false, inputMonitoring: false, screenRecording: false, running: true },
      });
      return Response.json(currentStatus);
    }
    if (url === "/api/plugins/fastforward/open-permission") {
      const payload = JSON.parse(String(init?.body ?? "{}"));
      openPermCalls.push(payload);
      return Response.json({
        ok: true,
        granted: false,
        prompted: payload.kinds ?? [payload.kind],
        openedPane: (payload.kinds ?? [payload.kind])[0] ?? null,
        responsibleAppName: "Unswitch",
        responsibleAppPath: "/Applications/Unswitch.app",
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });

  const container = document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => {
    holdSettingsGate?.();
    useFastForward.setState({ pendingAutoEnableAt: null });
    await act(async () => root.unmount());
    cleanup();
  });

  // Entry point 1: Click "Add" on the plugin card in SkillsPage -> opens SkillDetails and auto-enables both CU & FF.
  useFastForward.setState({ pendingAutoEnableAt: null });
  useApp.setState((s) => ({
    status: "ready",
    providers: [],
    connections: [],
    memorySearch: null,
    toasts: [],
    plugins: [pluginItem],
    settings: { ...s.settings, locale: "en" },
  }));

  settingsGate = nextSettingsPromise();
  await act(async () => {
    root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, el(SkillsPage))));
  });
  await flushUi();

  const cardAddBtn = document.querySelector('button[aria-label="Add Computer Use & Fast-Forward"]');
  assert.ok(cardAddBtn);
  await act(async () => {
    cardAddBtn.click();
  });
  await flushUi();

  assert.equal(installCalls, 1);
  const dialog = () => document.querySelector('[role="dialog"]');
  assert.ok(dialog(), "Installing fastforward with needsSetup must open SkillDetails");
  assert.equal(settingsPatches.length, 1);
  assert.deepEqual(settingsPatches[0], { computerUseEnabled: true, promptPrepEnabled: true });
  assert.match(dialog().textContent ?? "", /Confirming…/);
  assert.match(dialog().textContent ?? "", /Enabling Computer Use and Fast-Forward\. Confirm on this computer to continue\./);
  const cuStep1Switch = dialog().querySelector('button[role="switch"][aria-label="Computer Use (Choose what to turn on)"]');
  const ffStep1Switch = dialog().querySelector('button[role="switch"][aria-label="Fast-Forward Prompt Preparation (Choose what to turn on)"]');
  assert.equal(cuStep1Switch?.disabled, true);
  assert.equal(ffStep1Switch?.disabled, true);

  await act(async () => {
    holdSettingsGate?.();
    holdSettingsGate = null;
  });
  await flushUi();

  assert.match(dialog().textContent ?? "", /Active: Computer Use · Fast-Forward Prompt Preparation/);
  assert.equal(openPermCalls.length, 1);
  assert.deepEqual(openPermCalls[0], { kinds: ["accessibility", "input-monitoring", "screen-recording"] });

  // Closing and reopening Details must NOT re-trigger auto-enable.
  const closeBtn = dialog().querySelector('button[aria-label="Close"]');
  assert.ok(closeBtn);
  await act(async () => {
    closeBtn.click();
  });
  await flushUi();
  const readMoreBtn = document.querySelector('button[aria-label="Read more about Computer Use & Fast-Forward"]');
  assert.ok(readMoreBtn);
  await act(async () => {
    readMoreBtn.click();
  });
  await flushUi();
  assert.equal(settingsPatches.length, 1, "Reopening Details must not re-send /settings");
  await act(async () => {
    dialog().querySelector('button[aria-label="Close"]')?.click();
  });
  await flushUi();

  // Entry point 2: Open Details first while available, then click "Add" inside the modal.
  pluginItem = makePluginItem();
  currentStatus = makeStatus({ enabled: false });
  useFastForward.setState({ pendingAutoEnableAt: null });
  await act(async () => {
    useApp.setState({ plugins: [pluginItem] });
  });
  await flushUi();

  await act(async () => {
    document.querySelector('button[aria-label="Read more about Computer Use & Fast-Forward"]')?.click();
  });
  await flushUi();
  assert.ok(dialog());
  assert.match(dialog().textContent ?? "", /Add this plugin to choose which desktop features to enable\./);

  const modalAddBtn = buttonByText(dialog(), /^Add$/);
  assert.ok(modalAddBtn);
  await act(async () => {
    modalAddBtn.click();
  });
  await flushUi();

  assert.equal(installCalls, 2);
  assert.equal(settingsPatches.length, 2);
  assert.deepEqual(settingsPatches[1], { computerUseEnabled: true, promptPrepEnabled: true });
  assert.match(dialog().textContent ?? "", /Active: Computer Use · Fast-Forward Prompt Preparation/);
  assert.equal(openPermCalls.length, 2);
  assert.deepEqual(openPermCalls[1], { kinds: ["accessibility", "input-monitoring", "screen-recording"] });
  void window;
});

test("FastForwardSettingsPanel shows pt-BR confirming state on 360px mobile, respects host decline, and never repeats on remount", async (t) => {
  const { cleanup } = setupDom(360);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { notifyPluginInstalled } = await import("../src/lib/pluginUi.tsx");
  const { useFastForward } = await import("../plugins/fastforward/client-state.tsx");
  const { FastForwardSettingsPanel } = await import("../plugins/fastforward/SettingsPanel.tsx");
  await import("../plugins/fastforward/client.tsx");

  const currentStatus = makeStatus({ enabled: true });
  const settingsPatches = [];
  const openPermCalls = [];
  let releaseDecline = null;
  const declinePromise = new Promise((resolve) => {
    releaseDecline = resolve;
  });

  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/plugins/fastforward/status") {
      return Response.json(currentStatus);
    }
    if (url === "/api/plugins/fastforward/settings") {
      settingsPatches.push(JSON.parse(String(init?.body ?? "{}")));
      await declinePromise;
      return Response.json({ error: "Acesso não confirmado neste computador." }, { status: 403 });
    }
    if (url === "/api/plugins/fastforward/open-permission") {
      openPermCalls.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ ok: true, granted: false });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });

  const container = document.getElementById("root");
  let root = createRoot(container);
  t.after(async () => {
    releaseDecline?.();
    useFastForward.setState({ pendingAutoEnableAt: null });
    await act(async () => root.unmount());
    cleanup();
  });

  resetStore(useApp, "pt-BR");
  notifyPluginInstalled("fastforward");
  await act(async () => {
    root.render(el(Tooltip.Provider, {}, el(FastForwardSettingsPanel)));
  });
  await flushUi();

  assert.equal(settingsPatches.length, 1);
  assert.deepEqual(settingsPatches[0], { computerUseEnabled: true, promptPrepEnabled: true });
  assert.match(container.textContent ?? "", /Confirmando…/);
  assert.match(container.textContent ?? "", /Ativando Uso do Computador e Fast-Forward\. Confirme neste computador para continuar\./);

  await act(async () => {
    releaseDecline?.();
  });
  await flushUi();

  assert.equal(openPermCalls.length, 0, "Declining host confirmation must not request macOS permissions");
  assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /Acesso não confirmado neste computador\./);
  assert.equal(
    container.querySelector('button[role="switch"][aria-label="Uso do Computador"]')?.getAttribute("aria-checked"),
    "false",
  );
  assert.equal(
    container.querySelector('button[role="switch"][aria-label="Preparação de Prompt Fast-Forward"]')?.getAttribute("aria-checked"),
    "false",
  );

  // Remounting without a fresh install must not auto-enable again.
  await act(async () => {
    root.unmount();
  });
  root = createRoot(container);
  await act(async () => {
    root.render(el(Tooltip.Provider, {}, el(FastForwardSettingsPanel)));
  });
  await flushUi();
  assert.equal(settingsPatches.length, 1);
});

test("FastForwardSettingsPanel renders Windows and Linux guides cleanly without macOS copy (EN desktop & pt-BR 360px)", async (t) => {
  const { window, cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { FastForwardSettingsPanel } = await import("../plugins/fastforward/SettingsPanel.tsx");
  await import("../plugins/fastforward/client-state.tsx");

  let currentStatus = makeStatus({
    platform: "win32",
    settings: { computerUseEnabled: true },
    agentDesktop: {
      available: false,
      installed: false,
      status: "not-installed",
      path: null,
      installCommand: "npm install -g agent-desktop",
    },
    native: { supported: false },
    hostBridge: { required: true, connected: false },
  });
  let openPermCalls = 0;

  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/plugins/fastforward/status") return Response.json(currentStatus);
    if (url === "/api/plugins/fastforward/settings") {
      const patch = JSON.parse(String(init?.body ?? "{}"));
      currentStatus = makeStatus({
        ...currentStatus,
        settings: { ...currentStatus.settings, ...patch },
        agentDesktop: { available: true, installed: true, status: "ready", path: "C:\\agent-desktop.exe", version: "1.4.0" },
        hostBridge: { required: true, connected: true },
      });
      return Response.json(currentStatus);
    }
    if (url === "/api/plugins/fastforward/open-permission") {
      openPermCalls++;
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });

  const container = document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  // 1. Windows disconnected bridge + missing agent-desktop shows Windows guide, npm command, and zero Mac-only strings.
  resetStore(useApp, "en");
  await act(async () => {
    root.render(el(Tooltip.Provider, {}, el(FastForwardSettingsPanel)));
  });
  await flushUi();

  const winText = container.textContent ?? "";
  assert.match(winText, /Windows setup guide/);
  assert.match(winText, /Windows desktop bridge/);
  assert.match(winText, /Not connected/);
  assert.match(winText, /npm install -g agent-desktop/);
  assert.doesNotMatch(winText, /Mac setup guide|Homebrew|Show Unswitch\.app|on this Mac|macOS asks once/);

  // 2. Enabling/toggling on Windows with ready CLI + connected bridge reaches "All set" and NEVER calls /open-permission.
  const cuSwitchEn = container.querySelector('button[role="switch"][aria-label="Computer Use"]');
  assert.ok(cuSwitchEn);
  await act(async () => {
    cuSwitchEn.click();
  });
  await flushUi();
  assert.equal(openPermCalls, 0);

  await act(async () => {
    cuSwitchEn.click();
  });
  await flushUi();
  assert.equal(openPermCalls, 0);
  assert.match(container.textContent ?? "", /All set/);
  assert.match(container.textContent ?? "", /Desktop controls and Windows bridge are ready\./);

  // 3. Narrow 360px pt-BR Windows view with disconnected bridge.
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 360 });
  currentStatus = makeStatus({
    platform: "win32",
    settings: { computerUseEnabled: true },
    agentDesktop: { available: false, installed: false, status: "not-installed", path: null, installCommand: "npm install -g agent-desktop" },
    native: { supported: false },
    hostBridge: { required: true, connected: false },
  });
  await act(async () => {
    resetStore(useApp, "pt-BR");
    window.dispatchEvent(new window.Event("focus"));
  });
  await flushUi();
  const ptWinText = container.textContent ?? "";
  assert.match(ptWinText, /Guia de configuração do Windows/);
  assert.match(ptWinText, /Ponte da área de trabalho Windows/);
  assert.doesNotMatch(ptWinText, /Guia de configuração do Mac|Homebrew|Show Unswitch\.app|neste Mac/);

  // 4. Linux setup guide & session readiness check.
  currentStatus = makeStatus({
    platform: "linux",
    settings: { computerUseEnabled: true },
    agentDesktop: { available: true, installed: true, status: "ready", path: "/usr/local/bin/agent-desktop", version: "1.4.0" },
    native: { supported: false },
    linuxSession: { available: false, backend: "none", atSpiAvailable: false },
  });
  await act(async () => {
    resetStore(useApp, "en");
    window.dispatchEvent(new window.Event("focus"));
  });
  await flushUi();
  const linuxText = container.textContent ?? "";
  assert.match(linuxText, /Linux setup guide/);
  assert.match(linuxText, /Linux desktop session/);
  assert.match(linuxText, /No Wayland or X11 display session detected/);
  assert.doesNotMatch(linuxText, /Mac setup guide|Homebrew|on this Mac/);
});

test("FastForwardSettingsPanel shows Windows confirmation banner while pending and displays alert + error toast on host decline", async (t) => {
  const { cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { FastForwardSettingsPanel } = await import("../plugins/fastforward/SettingsPanel.tsx");
  await import("../plugins/fastforward/client-state.tsx");

  const currentStatus = makeStatus({
    platform: "win32",
    settings: { computerUseEnabled: false },
    agentDesktop: {
      available: false,
      installed: false,
      status: "not-installed",
      path: null,
      installCommand: "npm install -g agent-desktop",
    },
    native: { supported: false },
    hostBridge: { required: true, connected: true },
  });

  let releaseSettings = null;
  const settingsPending = new Promise((resolve) => {
    releaseSettings = resolve;
  });

  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "/api/plugins/fastforward/status") return Response.json(currentStatus);
    if (url === "/api/plugins/fastforward/settings") {
      await settingsPending;
      return Response.json(
        { error: "Access was not confirmed on this computer. Open Settings and confirm the request on the host." },
        { status: 403 },
      );
    }
    throw new Error(`Unexpected fetch ${url}`);
  });

  const container = document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => {
    releaseSettings?.();
    await act(async () => root.unmount());
    cleanup();
  });

  resetStore(useApp, "en");
  await act(async () => {
    root.render(el(Tooltip.Provider, {}, el(FastForwardSettingsPanel)));
  });
  await flushUi();

  const cuSwitch = container.querySelector('button[role="switch"][aria-label="Computer Use"]');
  assert.ok(cuSwitch);
  assert.equal(cuSwitch.disabled, false);

  await act(async () => {
    cuSwitch.click();
  });
  await flushUi();

  // While the host dialog is open, the switch is temporarily disabled with a clear Windows confirmation banner.
  assert.equal(cuSwitch.disabled, true);
  assert.match(container.textContent ?? "", /Confirm the Windows permission dialog to continue/);

  await act(async () => {
    releaseSettings?.();
  });
  await flushUi();

  assert.equal(cuSwitch.disabled, false);
  assert.equal(cuSwitch.getAttribute("aria-checked"), "false");
  assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /Access was not confirmed on this computer\./);
  const errToast = useApp.getState().toasts.find((toast) => toast.tone === "bad");
  assert.ok(errToast, "Expected an error toast when host confirmation fails");
  assert.match(errToast.text, /Access was not confirmed on this computer\./);
});

test("Windows and Linux PromptPrepCard show Alt+Shift+F + Esc hints, receiver stays headless, Alt+Shift+F toggles infer, and overlay pill stops observation", async (t) => {
  const { window, cleanup } = setupDom(1280);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter, useLocation } = await import("react-router");
  const { useApp } = await import("../src/lib/store.ts");
  const { dispatchPluginEvent } = await import("../src/lib/pluginEvents.ts");
  const { PluginComposerActions, PluginGlobalOverlays } = await import("../src/lib/pluginUi.tsx");
  const { FastForwardSettingsPanel } = await import("../plugins/fastforward/SettingsPanel.tsx");
  await import("../plugins/fastforward/client.tsx");

  let currentStatus = makeStatus({
    platform: "win32",
    settings: { computerUseEnabled: true, promptPrepEnabled: true, hotkey: "alt-shift-f" },
    agentDesktop: { available: true, installed: true, status: "ready", path: "C:\\Unswitch\\bin\\agent-desktop.exe", version: "1.4.0" },
    native: { supported: false },
    hostBridge: { required: true, connected: true },
  });
  const inferBodies = [];
  let stopCalls = 0;

  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/plugins/fastforward/status") return Response.json(currentStatus);
    if (url === "/api/plugins/fastforward/review") return Response.json({ card: null });
    if (url === "/api/plugins/fastforward/infer") {
      inferBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ ok: true, observing: true });
    }
    if (url === "/api/plugins/fastforward/stop-observation") {
      stopCalls++;
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });

  const container = document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    cleanup();
  });

  let latestPath = "";
  function PathSpy() {
    latestPath = useLocation().pathname;
    return null;
  }

  resetStore(useApp, "en");
  await act(async () => {
    root.render(
      el(
        Tooltip.Provider,
        {},
        el(
          MemoryRouter,
          { initialEntries: ["/skills"] },
          el(
            "div",
            {},
            el(PathSpy),
            el(PluginGlobalOverlays, { enabledPluginIds: new Set(["fastforward"]) }),
            el(FastForwardSettingsPanel),
            el("div", { id: "composer-actions" }, el(PluginComposerActions, { draftKey: "new", onSend: () => {}, enabledPluginIds: new Set(["fastforward"]) })),
          ),
        ),
      ),
    );
  });
  await flushUi();
  assert.equal(latestPath, "/skills");

  const winText = container.textContent ?? "";
  assert.match(winText, /Global Windows shortcut/);
  assert.match(winText, /Alt\+Shift\+F/);
  assert.match(winText, /Stop anytime: press Esc/);

  // Review receiver remains headless (no Fast-Forward composer button rendered)
  assert.equal(container.querySelectorAll("#composer-actions button").length, 0);

  // Pressing Alt+Shift+F inside the app triggers infer with toggle: true
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "F", code: "KeyF", altKey: true, shiftKey: true, bubbles: true }));
  });
  await flushUi();
  assert.equal(inferBodies.length, 1);
  assert.equal(inferBodies[0]?.toggle, true);

  // Native Windows overlay hides duplicate in-browser HTML observing pill
  await act(async () => {
    dispatchPluginEvent("fastforward", "observation_state", { observing: true, bufferedScreens: 2, nativeOverlay: true });
  });
  await flushUi();
  assert.doesNotMatch(container.textContent ?? "", /Observing screen in memory/);
  assert.equal(buttonByText(container, /^Stop$/), undefined);

  // Without nativeOverlay, HTML fallback observing pill renders with Stop button
  await act(async () => {
    dispatchPluginEvent("fastforward", "observation_state", { observing: true, bufferedScreens: 2, nativeOverlay: false });
  });
  await flushUi();
  assert.match(container.textContent ?? "", /Observing screen in memory/);
  assert.match(container.textContent ?? "", /2 screens in memory/);
  assert.match(container.textContent ?? "", /Press Alt\+Shift\+F again to generate prompt/);
  const stopBtn = buttonByText(container, /^Stop$/);
  assert.ok(stopBtn, "Expected Stop button on floating observing pill");
  await act(async () => {
    stopBtn.click();
  });
  await flushUi();
  assert.equal(stopCalls, 1);

  // Hotkey 2nd press emitting openNewChat: true navigates Unswitch UI to New Chat ("/")
  await act(async () => {
    dispatchPluginEvent("fastforward", "inferring", { active: true, stage: "capturing", screenCount: 0, openNewChat: true });
  });
  await flushUi();
  assert.equal(latestPath, "/");

  // Switch to Linux status and confirm Linux shortcut copy is shown
  currentStatus = makeStatus({
    platform: "linux",
    settings: { computerUseEnabled: true, promptPrepEnabled: true, hotkey: "alt-shift-f" },
    agentDesktop: { available: true, installed: true, status: "ready", path: "/home/u/.local/bin/agent-desktop", version: "1.4.0" },
    native: { supported: false },
    linuxSession: { available: true, backend: "wayland", atSpiAvailable: true },
  });
  await act(async () => {
    window.dispatchEvent(new window.Event("focus"));
  });
  await flushUi();
  const linuxText = container.textContent ?? "";
  assert.match(linuxText, /Keyboard shortcut/);
  assert.match(linuxText, /Alt\+Shift\+F/);
  assert.match(linuxText, /Stop anytime: press Esc/);
});

test("ordinary chats with Computer Use enabled never show an unsolicited model switch", async (t) => {
  const { window, cleanup } = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { useApp } = await import("../src/lib/store.ts");
  const { useFastForward } = await import("../plugins/fastforward/client-state.tsx");
  const { PluginComposerBanners } = await import("../src/lib/pluginUi.tsx");
  await import("../plugins/fastforward/client.tsx");
  const container = window.document.getElementById("root");
  const root = createRoot(container);
  const app = useApp.getState(), plugin = useFastForward.getState();
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.setState(app);
    useFastForward.setState(plugin);
    cleanup();
  });
  const model = { provider: "google", id: "gemini-4-pro", name: "Gemini 4 Pro" };
  const helium = { provider: "google", id: "gemini-helium", name: "Gemini Helium" };
  useFastForward.setState({ computerUseEnabled: true, paused: false, inferring: false, proposal: null });
  useApp.setState({
    chats: [{ id: "ordinary", model }], drafts: { ordinary: "Please summarize this paragraph." },
    settings: { ...app.settings, defaultModel: model },
    providers: [{ id: "google", name: "Google", status: "ready", models: [model, helium] }],
  });
  await act(async () => root.render(el(PluginComposerBanners, { draftKey: "ordinary", enabledPluginIds: new Set(["fastforward"]) })));
  assert.equal(container.textContent, "");
  assert.equal(useApp.getState().chats[0].model.id, "gemini-4-pro");
});

test("Live Desktop Settings only allow enrollment in Full control on a Mac or Windows", async (t) => {
  const { window, cleanup } = setupDom(360);
  const { createRoot } = await import("react-dom/client");
  const { ComputerUseCard } = await import("../plugins/fastforward/settings-panel/CapabilitiesCards.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  resetStore(useApp, "en");
  const container = window.document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); cleanup(); });
  const changes = [];
  async function render(platform, computerUseAccess) {
    const status = makeStatus({ platform, settings: { computerUseEnabled: true, computerUseAccess, liveStreamingEnabled: false, fullControlCommitGate: true, allowPhysicalInput: true } });
    await act(async () => root.render(el(ComputerUseCard, {
      status, readyModels: [], busy: false, onSavePatch: (patch) => changes.push(patch),
    })));
    return container.querySelector('[role="switch"][aria-label^="Live Desktop"]');
  }
  for (const mode of ["read-only", "ask-every"]) {
    const toggle = await render("darwin", mode);
    assert.ok(toggle.disabled);
    assert.match(container.textContent, /Choose Full control/);
    assert.equal(container.querySelector('[role=radio][value=allow]'), null);
    if (mode === "read-only") {
      const { en } = await import("../src/locales/en.ts");
      const input = container.querySelector(`[role=switch][aria-label="${en["fastforward.physicalInputTitle"]}"]`);
      assert.ok(input.disabled);
      assert.equal(input.getAttribute("aria-checked"), "false");
    }
    await act(async () => toggle.click());
  }
  assert.equal(await render("linux", "full-control"), null);
  assert.ok((await render("win32", "ask-every")).disabled);
  assert.deepEqual(changes, []);
  for (const platform of ["darwin", "win32"]) {
    const toggle = await render(platform, "full-control");
    assert.equal(toggle.disabled, false);
    await act(async () => toggle.click());
    assert.deepEqual(changes.splice(0), [{ liveStreamingEnabled: true }]);
    assert.equal(container.querySelector('[role=radio][value=ask]').getAttribute("aria-checked"), "true");
    await act(async () => container.querySelector('[role=radio][value=allow]').click());
    assert.deepEqual(changes.splice(0), [{ fullControlCommitGate: false }]);
  }
});

test("Live Desktop names its recipients and binds consent to the apps, delegation and answer sharing", async (t) => {
  const { window, cleanup } = setupDom(320);
  const { createRoot } = await import("react-dom/client");
  const { LiveDesktopConsentModal } = await import("../src/features/voice/LiveDesktopBar.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const container = window.document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); cleanup(); });
  const starts = [];
  const click = (input) => act(async () => input.click());
  const boxes = () => [...container.querySelectorAll('input[type="checkbox"]')];
  for (const locale of ["en", "pt-BR", "bg"]) {
    await act(async () => {
      await (await import("../src/locales/index.ts")).loadCatalog(locale);
      resetStore(useApp, locale);
      root.render(el(LiveDesktopConsentModal, {
        key: locale, apps: [{ app: "Reader", windows: [{ id: "w-101", title: "Report" }, { id: "w-102", title: "Second report" }] }, { app: "Notes" }], busy: false, loadingApps: false,
        onConfirm: (...args) => starts.push(args), onCancel: () => {},
      }));
    });
    assert.match(container.textContent, /Google.*Gemini Live 1/s);
    assert.match(container.textContent, /Gemini Helium/);
    assert.equal(container.querySelector("select, [role=combobox], [type=radio]"), null);
    const start = container.querySelector("footer button:last-child");
    assert.ok(start.disabled);
    assert.equal(boxes().length, 5);
    assert.ok(boxes().every((box) => !box.checked));
    await click(boxes()[0]);
    await click(boxes().at(-1));
    await click(start);
    assert.deepEqual(starts.at(-1), [["Reader"], false, false, false, undefined]);
    await click(boxes()[3]);
    assert.doesNotMatch(container.textContent, /Hydrogen/);
    assert.ok(start.disabled);
    assert.equal(boxes().length, 6);
    assert.ok(!boxes()[4].checked);
    await click(boxes()[5]);
    await click(start);
    assert.deepEqual(starts.at(-1), [["Reader"], true, false, false, undefined]);
    await click(boxes()[4]);
    assert.ok(start.disabled);
    await click(boxes()[5]);
    await click(start);
    assert.deepEqual(starts.at(-1), [["Reader"], true, true, false, undefined]);
    await click(boxes()[1]);
    assert.ok(start.disabled);
    await click(boxes()[3]);
    await click(boxes()[3]);
    assert.ok(!boxes()[4].checked && start.disabled);
    await click(container.querySelector('button[type="button"]:not(footer button)'));
    assert.ok(start.disabled);
    assert.match(container.textContent, /Second report/);
    await click(boxes()[0]);
    await click(boxes().at(-1));
    await click(boxes()[2]);
    assert.ok(start.disabled, "granting consequential actions needs a fresh acknowledgement");
    await click(boxes().at(-1));
    await click(start);
    assert.deepEqual(starts.at(-1), [["Reader"], true, false, true, ["w-101"]]);
    await click(boxes()[1]);
    assert.ok(start.disabled && !boxes()[2].checked, "changing windows resets the grant");
  }
  assert.equal(starts.length, 12);
});

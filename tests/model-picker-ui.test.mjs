import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el, useState } from "react";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of [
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
    "HTMLAnchorElement",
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
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  class ShimPointerEvent extends window.MouseEvent {
    constructor(type, params = {}) {
      super(type, params);
      this.pointerType = params.pointerType ?? "mouse";
      this.pointerId = params.pointerId ?? 1;
    }
  }
  Object.defineProperty(window, "PointerEvent", { configurable: true, value: ShimPointerEvent });
  Object.defineProperty(globalThis, "PointerEvent", { configurable: true, value: ShimPointerEvent });
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    value: class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia ??= () => ({
    matches: false,
    media: "",
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return false; },
  });
  return window;
}

function setInputValue(window, input, value) {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
  descriptor.set.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
}

const LONG_PROVIDERS = [
  {
    id: "openrouter",
    name: "OpenRouter",
    status: "ready",
    models: [
      { provider: "openrouter", id: "google/gemini-4-hydrogen", name: "Google: Gemini 4 Hydrogen", thinkingLevels: ["low", "medium", "high"] },
      { provider: "openrouter", id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon", thinkingLevels: ["low", "medium", "high"] },
      { provider: "openrouter", id: "anthropic/claude-sonnet", name: "Anthropic: Claude Sonnet Latest", thinkingLevels: ["low", "medium", "high", "max"] },
      { provider: "openrouter", id: "openai/gpt-sol", name: "OpenAI: GPT Sol Latest", thinkingLevels: ["low", "medium", "high", "max"] },
      { provider: "openrouter", id: "auto", name: "Auto Router", thinkingLevels: ["low", "medium", "high"] },
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    status: "ready",
    models: [
      { provider: "openai", id: "gpt-6.1-sol", name: "GPT-6.1 Sol", thinkingLevels: ["low", "medium", "high", "max"] },
      { provider: "openai", id: "gpt-6.1-terra", name: "GPT-6.1 Terra", thinkingLevels: ["low", "medium", "high"] },
      { provider: "openai", id: "gpt-6-luna", name: "GPT-6 Luna", thinkingLevels: ["off", "low", "medium", "high", "max"] },
      { provider: "openai", id: "gpt-6-astra", name: "GPT-6 Astra", thinkingLevels: ["low", "medium", "high"] },
      { provider: "openai", id: "gpt-6-nova-enterprise-preview", name: "GPT-6 Nova Ultra Long Enterprise Model Preview", thinkingLevels: ["off", "low", "medium", "high", "max"] },
    ],
  },
  {
    id: "anthropic",
    name: "Anthropic",
    status: "ready",
    models: [
      { provider: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", thinkingLevels: ["low", "medium", "high", "max"] },
      { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high", "max"] },
      { provider: "anthropic", id: "claude-haiku-5-5", name: "Claude Haiku 5.5", thinkingLevels: ["off", "low", "medium", "high", "max"] },
      { provider: "anthropic", id: "claude-research-preview", name: "Claude Research Very Long Context Preview", thinkingLevels: ["low", "medium", "high", "max"] },
    ],
  },
];

async function openDropdown(window, trigger) {
  await act(async () => {
    trigger.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false, pointerType: "mouse" }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

async function closeDropdown(window) {
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

test("ModelPicker separates scrollable model list from pinned Thinking effort selector and supports click + arrow keys", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { ModelPicker } = await import("../src/features/chat/ModelPicker.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  const patchCalls = [];
  let onPatchedEffort = null;
  t.mock.method(api, "patchChat", async (id, patch) => {
    patchCalls.push({ id, patch });
    if ("thinkingEffort" in patch) onPatchedEffort?.(patch.thinkingEffort ?? null);
    return {
      id,
      title: "Test Chat",
      createdAt: 1,
      updatedAt: 2,
      model: { provider: "anthropic", id: "claude-haiku-5-5" },
      thinkingEffort: patch.thinkingEffort ?? null,
    };
  });

  useApp.setState((s) => ({
    providers: LONG_PROVIDERS,
    settings: {
      ...s.settings,
      locale: "en",
      defaultModel: { provider: "openrouter", id: "google/gemini-4-neon" },
      defaultThinkingEffort: "medium",
    },
  }));

  // 1. New-chat mode with 14 models and all 5 thinking levels supported
  const pendingEffortUpdates = [];
  await act(async () => {
    root.render(
      el(
        Tooltip.Provider,
        {},
        el(ModelPicker, {
          pending: { provider: "anthropic", id: "claude-haiku-5-5" },
          pendingEffort: null,
          onPendingEffort: (effort) => pendingEffortUpdates.push(effort),
        }),
      ),
    );
  });

  const trigger1 = document.querySelector("button");
  assert.ok(trigger1, "trigger button should render");
  await openDropdown(window, trigger1);

  const menu1 = document.querySelector('[role="menu"]');
  assert.ok(menu1, "dropdown menu should open");
  assert.match(menu1.className, /max-h-\[min\(var\(--radix-dropdown-menu-content-available-height,28rem\),28rem\)\]/);
  assert.match(menu1.className, /max-w-\[min\(var\(--radix-dropdown-menu-content-available-width,calc\(100vw_-_1\.5rem\)\),calc\(100vw_-_1\.5rem\)\)\]/);
  assert.match(menu1.className, /overscroll-contain/);
  assert.match(menu1.className, /\bflex-col\b/);

  const modelGroup1 = menu1.querySelector('[role="group"]');
  assert.ok(modelGroup1, "model list group should render");
  assert.match(modelGroup1.className, /overflow-y-auto/);
  assert.match(modelGroup1.className, /flex-initial/);
  assert.match(modelGroup1.className, /\bmin-h-11\b/);

  const modelItems1 = modelGroup1.querySelectorAll('[role="menuitem"]');
  assert.equal(modelItems1.length, 14, "all 14 models should be inside the scrollable group");
  const checkedItems1 = modelGroup1.querySelectorAll('[data-checked=""]');
  assert.equal(checkedItems1.length, 1);
  assert.match(checkedItems1[0].textContent ?? "", /Claude Haiku 5\.5/);

  const radioGroup1 = menu1.querySelector('[role="group"][aria-label="Thinking effort"]');
  assert.ok(radioGroup1, "Thinking effort menu radio group should render");
  assert.equal(modelGroup1.contains(radioGroup1), false, "Thinking effort must be outside the scrollable model list");
  assert.ok(radioGroup1.closest(".shrink-0"), "Thinking effort must live inside a shrink-0 wrapper");

  const radios1 = Array.from(radioGroup1.querySelectorAll('[role="menuitemradio"]'));
  assert.equal(radios1.length, 5);
  assert.deepEqual(
    radios1.map((b) => b.textContent),
    ["Off", "Low", "Med", "High", "Max"],
  );
  assert.equal(radios1[2].getAttribute("aria-checked"), "true");

  // Clicking a thinking level calls onPendingEffort without closing the menu
  await act(async () => {
    radios1[3].dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  assert.deepEqual(pendingEffortUpdates, ["high"]);
  assert.ok(document.querySelector('[role="menu"]'), "menu stays open after selecting thinking effort");

  // Keyboard navigation from the trigger through model menu items into Thinking effort menuitemradio items
  // works on both desktop (1280x800) and mobile (360x720) viewports.
  await closeDropdown(window);
  for (const vp of [
    { width: 1280, height: 800, chatId: "chat-kbd-desktop", targetIdx: 3, targetEffort: "high" },
    { width: 360, height: 720, chatId: "chat-kbd-mobile", targetIdx: 1, targetEffort: "low" },
  ]) {
    window.innerWidth = vp.width;
    window.innerHeight = vp.height;
    patchCalls.length = 0;
    function ChatPickerHarness() {
      const [effort, setEffort] = useState(null);
      onPatchedEffort = setEffort;
      return el(
        Tooltip.Provider,
        {},
        el(ModelPicker, {
          chat: {
            id: vp.chatId,
            title: "Keyboard Chat",
            createdAt: 1,
            updatedAt: 2,
            model: { provider: "anthropic", id: "claude-haiku-5-5" },
            thinkingEffort: effort,
          },
        }),
      );
    }
    await act(async () => {
      root.render(el(ChatPickerHarness));
    });

    const trig = document.querySelector("button");
    assert.ok(trig);
    await act(async () => {
      trig.focus();
      trig.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    const kbdMenu = document.querySelector('[role="menu"]');
    assert.ok(kbdMenu, `menu must open from keyboard at ${vp.width}x${vp.height}`);

    const efforts = Array.from(kbdMenu.querySelectorAll('[role="menuitemradio"]'));
    assert.equal(efforts.length, 5);
    const targetRadio = efforts[vp.targetIdx];
    const targetName = targetRadio.textContent;

    // Traverse via ArrowDown from active focus until we land on the desired Thinking effort menuitemradio.
    let reached = document.activeElement === targetRadio;
    for (let step = 0; step < 30 && !reached; step++) {
      await act(async () => {
        (document.activeElement ?? kbdMenu).dispatchEvent(
          new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 5));
      });
      reached = document.activeElement?.getAttribute?.("role") === "menuitemradio" && document.activeElement?.textContent === targetName;
    }
    assert.equal(reached, true, `ArrowDown from trigger must reach Thinking effort "${targetName}" at ${vp.width}x${vp.height}`);

    await act(async () => {
      document.activeElement.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.deepEqual(patchCalls, [{ id: vp.chatId, patch: { thinkingEffort: vp.targetEffort } }]);
    assert.equal(targetRadio.getAttribute("aria-checked"), "true");
    assert.ok(document.querySelector('[role="menu"]'), "selecting via Enter keeps menu open");
    onPatchedEffort = null;
    await closeDropdown(window);
  }

  // Restore pending render for section 2 below.
  await act(async () => {
    root.render(
      el(
        Tooltip.Provider,
        {},
        el(ModelPicker, {
          pending: { provider: "anthropic", id: "claude-haiku-5-5" },
          pendingEffort: null,
          onPendingEffort: (effort) => pendingEffortUpdates.push(effort),
        }),
      ),
    );
  });
  await openDropdown(window, document.querySelector("button"));
  await closeDropdown(window);

  // 2. Existing chat mode with override (hasOverride === true) -> calls api.patchChat and keeps menu open
  await act(async () => {
    root.render(
      el(
        Tooltip.Provider,
        {},
        el(ModelPicker, {
          chat: {
            id: "chat-override-1",
            title: "Override Chat",
            createdAt: 1,
            updatedAt: 2,
            model: { provider: "anthropic", id: "claude-haiku-5-5" },
            thinkingEffort: null,
          },
        }),
      ),
    );
  });

  patchCalls.length = 0;
  await openDropdown(window, document.querySelector("button"));
  const menu2 = document.querySelector('[role="menu"]');
  assert.ok(menu2);
  const radioHigh2 = menu2.querySelectorAll('[role="menuitemradio"]')[3];
  await act(async () => {
    radioHigh2.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  assert.deepEqual(patchCalls, [{ id: "chat-override-1", patch: { thinkingEffort: "high" } }]);
  assert.ok(document.querySelector('[role="menu"]'), "menu remains open after existing-chat effort click");
  assert.match(menu2.textContent ?? "", /Go back to my default/);
  assert.match(menu2.textContent ?? "", /Make Claude Haiku 5\.5 \(Medium\) my default/);

  await closeDropdown(window);

  // 3. Short list (<= 3 models) -> shrink-0 without min-h-[6rem]
  await act(async () => {
    useApp.setState({
      providers: [
        {
          id: "openrouter",
          name: "OpenRouter",
          status: "ready",
          models: LONG_PROVIDERS[0].models.slice(0, 3),
        },
      ],
    });
    root.render(
      el(
        Tooltip.Provider,
        {},
        el(ModelPicker, {
          pending: { provider: "openrouter", id: "google/gemini-4-neon" },
          pendingEffort: null,
        }),
      ),
    );
  });

  await openDropdown(window, document.querySelector("button"));
  const menu3 = document.querySelector('[role="menu"]');
  const modelGroup3 = menu3?.querySelector('[role="group"]');
  assert.ok(modelGroup3);
  assert.match(modelGroup3.className, /\bshrink-0\b/);
  assert.doesNotMatch(modelGroup3.className, /\bmin-h-11\b/);

  await closeDropdown(window);
});

test("modelCatalog helpers merge curated picks first, filter by multi-token search, exclude local/claude-code from remote catalog, and resolve findModel", async () => {
  const { providerHasFullCatalog, mergeProviderModels, filterCatalogModels, modelsForProviderDisplay } = await import(
    "../src/features/models/modelCatalog.ts"
  );
  const { findModel } = await import("../src/lib/store.ts");

  assert.equal(providerHasFullCatalog({ id: "openrouter" }), true);
  assert.equal(providerHasFullCatalog({ id: "google" }), true);
  assert.equal(providerHasFullCatalog({ id: "openai" }), true);
  assert.equal(providerHasFullCatalog({ id: "anthropic" }), true);
  assert.equal(providerHasFullCatalog({ id: "local", localOnly: true }), false);
  assert.equal(providerHasFullCatalog({ id: "claude-code" }), false);

  const curated = [
    { provider: "openrouter", id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon", recommended: true, thinkingLevels: ["low", "medium", "high"] },
    { provider: "openrouter", id: "google/gemini-4-carbon", name: "Google: Gemini 4 Carbon", thinkingLevels: ["low", "medium", "high"] },
  ];
  const catalog = [
    { provider: "openrouter", id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon" },
    { provider: "openrouter", id: "deepseek/deepseek-r1", name: "DeepSeek: R1", thinkingLevels: ["low", "medium", "high"] },
    { provider: "openrouter", id: "meta/llama-4-scout", name: "Meta: Llama 4 Scout" },
  ];
  const merged = mergeProviderModels(curated, catalog);
  assert.deepEqual(
    merged.map((m) => [m.id, Boolean(m.recommended)]),
    [
      ["google/gemini-4-neon", true],
      ["google/gemini-4-carbon", false],
      ["deepseek/deepseek-r1", false],
      ["meta/llama-4-scout", false],
    ],
  );

  const filtered = filterCatalogModels(merged, "deepseek r1", "OpenRouter");
  assert.deepEqual(filtered.map((m) => m.id), ["deepseek/deepseek-r1"]);

  const provider = { id: "openrouter", name: "OpenRouter", status: "ready", models: curated };
  const compactWithNonCurated = modelsForProviderDisplay({
    provider,
    catalog: merged,
    query: "",
    showAll: false,
    selectedRef: { provider: "openrouter", id: "deepseek/deepseek-r1" },
  });
  assert.deepEqual(compactWithNonCurated.map((m) => m.id), [
    "google/gemini-4-neon",
    "google/gemini-4-carbon",
    "deepseek/deepseek-r1",
  ]);

  const resolved = findModel([provider], { provider: "openrouter", id: "deepseek/deepseek-r1" }, { openrouter: merged });
  assert.equal(resolved?.name, "DeepSeek: R1");
  assert.deepEqual(resolved?.thinkingLevels, ["low", "medium", "high"]);
});

test("ModelPicker loads & caches full catalogs, keeps search focus cleanly, expands/collapses catalog, and adjusts thinking effort for non-curated models", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { ModelPicker } = await import("../src/features/chat/ModelPicker.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().clearSensitiveState();
    window.close();
  });

  const curatedOr = [
    { provider: "openrouter", id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon", recommended: true, thinkingLevels: ["low", "medium", "high"] },
    { provider: "openrouter", id: "google/gemini-4-carbon", name: "Google: Gemini 4 Carbon", thinkingLevels: ["low", "medium", "high"] },
    { provider: "openrouter", id: "google/gemini-4-hydrogen", name: "Google: Gemini 4 Hydrogen", thinkingLevels: ["low", "medium", "high"] },
  ];
  const fullOrCatalog = [
    ...curatedOr,
    { provider: "openrouter", id: "deepseek/deepseek-r1", name: "DeepSeek: R1", thinkingLevels: ["low", "medium", "high"] },
    { provider: "openrouter", id: "mistral/mistral-large-plain", name: "Mistral: Large Plain" },
  ];

  let catalogCalls = 0;
  t.mock.method(api, "providerModels", async (providerId) => {
    if (providerId === "openrouter") {
      catalogCalls++;
      return fullOrCatalog;
    }
    return [];
  });

  useApp.getState().clearSensitiveState();
  useApp.setState((s) => ({
    status: "ready",
    providers: [
      { id: "openrouter", name: "OpenRouter", status: "ready", models: curatedOr },
      { id: "local", name: "Local LLM", localOnly: true, status: "ready", models: [{ provider: "local", id: "qwen3-8b", name: "Qwen3 8B" }] },
    ],
    settings: {
      ...s.settings,
      locale: "en",
      defaultModel: { provider: "openrouter", id: "google/gemini-4-neon" },
      defaultThinkingEffort: "medium",
    },
  }));

  let selectedPending = null;
  function PickerHarness() {
    const [pending, setPending] = useState(null);
    selectedPending = pending;
    return el(Tooltip.Provider, {}, el(ModelPicker, { pending, onPending: setPending }));
  }

  await act(async () => {
    root.render(el(PickerHarness));
  });

  // First open loads OpenRouter catalog once (and never queries `local`)
  await openDropdown(window, document.querySelector("button"));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.equal(catalogCalls, 1);

  const menu = document.querySelector('[role="menu"]');
  assert.ok(menu);
  const toggleBtn = [...menu.querySelectorAll("button")].find((b) => /Show all models \(6\)/.test(b.textContent ?? ""));
  assert.ok(toggleBtn, "expected 'Show all models (6)' toggle button");

  // Expand all catalog items and collapse back
  await act(async () => {
    toggleBtn.click();
  });
  const expandedItems = [...menu.querySelectorAll('[role="menuitem"]')].map((elNode) => elNode.textContent ?? "");
  assert.ok(expandedItems.some((txt) => txt.includes("DeepSeek: R1")));
  assert.ok(expandedItems.some((txt) => txt.includes("Mistral: Large Plain")));

  const collapseBtn = [...menu.querySelectorAll("button")].find((b) => /Show recommended only/.test(b.textContent ?? ""));
  assert.ok(collapseBtn);
  await act(async () => {
    collapseBtn.click();
  });

  // Focus search input and verify Radix doesn't hijack key presses
  const searchInput = menu.querySelector('input[type="search"]');
  assert.ok(searchInput);
  await act(async () => {
    searchInput.focus();
    const ev = new window.KeyboardEvent("keydown", { key: "d", bubbles: true, cancelable: true });
    searchInput.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, false);
    setInputValue(window, searchInput, "deepseek");
  });
  assert.equal(document.activeElement, searchInput, "typing in search must keep focus in input");

  const searchItems = [...menu.querySelector('[role="group"]').querySelectorAll('[role="menuitem"]')];
  assert.equal(searchItems.length, 1);
  assert.match(searchItems[0].textContent ?? "", /DeepSeek: R1/);

  // Selecting non-curated reasoning model closes menu & updates trigger label to friendly name
  await act(async () => {
    searchItems[0].click();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.deepEqual(selectedPending, { provider: "openrouter", id: "deepseek/deepseek-r1" });
  assert.match(document.querySelector("button")?.textContent ?? "", /DeepSeek: R1/);

  // Reopening uses cached catalog without extra network call and lets user pick non-reasoning model
  await openDropdown(window, document.querySelector("button"));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.equal(catalogCalls, 1, "reopening uses cached catalog");

  const menuAgain = document.querySelector('[role="menu"]');
  const searchAgain = menuAgain.querySelector('input[type="search"]');
  await act(async () => {
    setInputValue(window, searchAgain, "mistral");
  });
  const mistralItem = [...menuAgain.querySelector('[role="group"]').querySelectorAll('[role="menuitem"]')][0];
  await act(async () => {
    mistralItem.click();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.deepEqual(selectedPending, { provider: "openrouter", id: "mistral/mistral-large-plain" });

  // Selecting non-reasoning catalog model hides Thinking effort on next open
  await openDropdown(window, document.querySelector("button"));
  assert.equal(document.querySelector('[role="group"][aria-label="Thinking effort"]'), null);
  await closeDropdown(window);
});

test("ModelSection (Settings -> Model) highlights Gemini 4 Neon as Recommended, searches full catalog, and patches defaultModel across desktop & mobile", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { ModelSection } = await import("../src/features/settings/sections/ModelSection.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().clearSensitiveState();
    window.close();
  });

  const orModels = [
    { provider: "openrouter", id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon", recommended: true, thinkingLevels: ["low", "medium", "high"] },
    { provider: "openrouter", id: "google/gemini-4-carbon", name: "Google: Gemini 4 Carbon", thinkingLevels: ["low", "medium", "high"] },
    { provider: "openrouter", id: "google/gemini-4-hydrogen", name: "Google: Gemini 4 Hydrogen", thinkingLevels: ["low", "medium", "high"] },
  ];
  t.mock.method(api, "providerModels", async (id) =>
    id === "openrouter"
      ? [...orModels, { provider: "openrouter", id: "qwen/qwen3-coder", name: "Qwen: Qwen3 Coder" }]
      : [],
  );
  const patchedSettings = [];
  t.mock.method(api, "patchSettings", async (patch) => {
    patchedSettings.push(patch);
    return { ...useApp.getState().settings, ...patch };
  });

  useApp.getState().clearSensitiveState();
  useApp.setState((s) => ({
    status: "ready",
    providers: [
      {
        id: "openrouter",
        name: "OpenRouter",
        product: "Many models",
        tagline: "Recommended",
        recommended: true,
        status: "ready",
        routes: [{ kind: "api-key", label: "API key", detail: "Key", available: true }],
        models: orModels,
      },
    ],
    settings: { ...s.settings, locale: "en", defaultModel: { provider: "openrouter", id: "google/gemini-4-neon" } },
  }));

  for (const vp of [
    { width: 1280, height: 800 },
    { width: 360, height: 720 },
  ]) {
    window.innerWidth = vp.width;
    window.innerHeight = vp.height;
    await act(async () => {
      root.render(el(Tooltip.Provider, {}, el(ModelSection)));
    });
    const trigger = [...document.querySelectorAll("button")].find((b) => /Google: Gemini 4 Neon/.test(b.textContent ?? ""));
    assert.ok(trigger, `expected default model button at ${vp.width}x${vp.height}`);
    await openDropdown(window, trigger);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const menu = document.querySelector('[role="menu"]');
    assert.ok(menu);
    const neonRow = [...menu.querySelectorAll('[role="menuitem"]')].find((elNode) =>
      (elNode.textContent ?? "").includes("Google: Gemini 4 Neon"),
    );
    assert.ok(neonRow);
    assert.match(neonRow.textContent ?? "", /Recommended/);
    const searchInput = menu.querySelector('input[type="search"]');
    assert.ok(searchInput);
    await act(async () => {
      setInputValue(window, searchInput, "qwen3-coder");
    });
    const qwenRow = [...menu.querySelectorAll('[role="menuitem"]')].find((elNode) =>
      (elNode.textContent ?? "").includes("Qwen: Qwen3 Coder"),
    );
    assert.ok(qwenRow);
    await closeDropdown(window);
  }

  // Click Qwen: Qwen3 Coder and assert patchSettings is called
  const triggerFinal = [...document.querySelectorAll("button")].find((b) => /Google: Gemini 4 Neon/.test(b.textContent ?? ""));
  await openDropdown(window, triggerFinal);
  await act(async () => {
    setInputValue(window, document.querySelector('[role="menu"] input[type="search"]'), "qwen3-coder");
  });
  const qwenChoice = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((elNode) =>
    (elNode.textContent ?? "").includes("Qwen: Qwen3 Coder"),
  );
  await act(async () => {
    qwenChoice.click();
  });
  assert.deepEqual(patchedSettings, [{ defaultModel: { provider: "openrouter", id: "qwen/qwen3-coder" } }]);
});

test("Settings names the recommended faster model, lets the user pick another, and goes back, in every language and width", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { ModelSection } = await import("../src/features/settings/sections/ModelSection.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { translate, loadCatalog } = await import("../src/locales/index.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().clearSensitiveState();
    window.close();
  });
  const models = [["google/gemini-4-neon", "Google: Gemini 4 Neon"], ["google/gemini-helium", "Google: Gemini Helium"], ["fixture/quick", "Fixture Quick"]]
    .map(([id, name]) => ({ provider: "openrouter", id, name }));
  const provider = { id: "openrouter", name: "OpenRouter", product: "", tagline: "", status: "ready", routes: [], models, fasterModel: "google/gemini-helium" };
  const patches = [];
  t.mock.method(api, "providerModels", async () => models);
  t.mock.method(api, "patchSettings", async patch => {
    patches.push(patch);
    return { ...useApp.getState().settings, ...patch };
  });
  useApp.getState().clearSensitiveState();
  const picker = tr => [...document.querySelectorAll("button")].find(b => b.getAttribute("aria-label")?.startsWith(tr("settings.model.backgroundModel") + " · "));
  const pick = async text => {
    const row = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find(item => item.textContent.includes(text));
    assert.ok(row, text);
    await act(async () => row.click());
  };
  for (const locale of ["en", "pt-BR", "bg"]) {
    await loadCatalog(locale);
    const tr = translate.bind(null, locale);
    for (const width of [1280, 360]) {
      window.innerWidth = width;
      const render = (settings, current = provider) => act(async () => {
        useApp.setState(s => ({ status: "ready", providers: [current],
          settings: { ...s.settings, locale, defaultModel: { provider: "openrouter", id: models[0].id }, backgroundModel: undefined, ...settings } }));
        root.render(el(Tooltip.Provider, {}, el(ModelSection)));
      });
      const recommended = tr("settings.model.backgroundRecommended", { name: "Google: Gemini Helium" });
      await render({ backgroundModelTier: "same" });
      assert.equal(picker(tr), undefined, "nothing to choose while background work uses the chat model");
      await render({ backgroundModelTier: "fast" });
      assert.equal(picker(tr).querySelector(".truncate").textContent, recommended);
      await openDropdown(window, picker(tr));
      await pick("Fixture Quick");
      assert.deepEqual(patches.at(-1), { backgroundModel: { provider: "openrouter", id: "fixture/quick" } });
      assert.equal(picker(tr).querySelector(".truncate").textContent, "Fixture Quick");
      await openDropdown(window, picker(tr));
      await pick(recommended);
      assert.deepEqual(patches.at(-1), { backgroundModel: null });
      assert.equal(picker(tr).querySelector(".truncate").textContent, recommended);
      await render({ backgroundModelTier: "fast" }, { ...provider, fasterModel: undefined });
      assert.equal(picker(tr).querySelector(".truncate").textContent, tr("settings.model.backgroundNone"));
    }
  }
});

test("Settings connects Mistral with a Studio key and the selected direct model", async t => {
  const { registerPiProviders } = await import("../server/engine/models.ts");
  const { getModelProvider } = await import("../server/core/providers.ts");
  registerPiProviders();
  const adapter = getModelProvider("mistral");
  const mistral = await adapter.listInfo();
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { ModelSection } = await import("../src/features/settings/sections/ModelSection.tsx");
  const { ProviderSetup } = await import("../src/features/models/ProviderSetup.tsx");
  const { findModel, useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().clearSensitiveState();
    window.close();
  });
  useApp.getState().clearSensitiveState();
  useApp.setState(s => ({ status: "ready", providers: [mistral], settings: { ...s.settings, locale: "en" } }));
  const extra = adapter.allModels().find(m => m.id === "ministral-14b-latest");
  t.mock.method(api, "providerModels", async id => getModelProvider(id).allModels());
  const verify = t.mock.method(api, "verify", async (_, body) => body.modelId === extra.id
    ? { result: { ok: true, model: extra }, providers: [{ ...mistral, status: "ready", auth: "key" }] }
    : { result: { ok: false, problem: "Check your Mistral key." }, providers: [mistral] });
  const button = pattern => [...document.querySelectorAll("button")].find(b => pattern.test(b.textContent));
  for (const [width, height] of [[1280, 800], [360, 420]]) {
    window.innerWidth = width;
    window.innerHeight = height;
    await act(async () => root.render(el(Tooltip.Provider, {}, el(ModelSection))));
    await act(async () => button(/^Connect$/).click());
    const { modelDialogProvider } = useApp.getState();
    assert.equal(modelDialogProvider, "mistral");
    await act(async () => root.render(el(Tooltip.Provider, {}, el(ProviderSetup, { providerId: modelDialogProvider, onDone() {} }))));
    assert.ok(document.querySelector('a[href="https://console.mistral.ai/api-keys"]'));
    assert.equal(button(/Sign in/), undefined);
    assert.equal(button(/Verify and use Mistral Large/).disabled, true);
    const input = document.querySelector('input[type="password"]');
    await act(async () => setInputValue(window, input, "  fixture-mistral-key  "));
    await act(async () => button(/Mistral Small/).click());
    await act(async () => button(/Verify and use Mistral Small/).click());
    assert.deepEqual(verify.mock.calls.at(-1).arguments, ["mistral", { key: "fixture-mistral-key", modelId: "mistral-small-latest" }]);
    assert.match(document.body.textContent, /Check your Mistral key/);
  }
  await act(async () => button(/Show all models/).click());
  await act(async () => button(/Ministral.*14B.*latest/).click());
  await act(async () => button(/Try again/).click());
  const { providers, providerCatalogs } = useApp.getState();
  assert.equal(findModel(providers, extra, providerCatalogs).name, extra.name);
  assert.equal(document.querySelector('input[type="password"]'), null);
});

test("Settings connects Azure with a resource, a key and a deployment, then adds another model with the saved key", async t => {
  const { registerPiProviders } = await import("../server/engine/models.ts");
  const { getModelProvider } = await import("../server/core/providers.ts");
  registerPiProviders();
  const adapter = getModelProvider("azure");
  const azure = await adapter.listInfo();
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { ProviderSetup } = await import("../src/features/models/ProviderSetup.tsx");
  const { providerHasFullCatalog } = await import("../src/features/models/modelCatalog.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().clearSensitiveState();
    window.close();
  });
  assert.equal(providerHasFullCatalog(azure), false, "pickers list only deployed models");
  const all = adapter.allModels();
  const sol = all.find(m => m.id === "gpt-6.1-sol");
  const opus = all.find(m => m.id === "claude-opus-5-5");
  const connected = { ...azure, status: "ready", auth: "key", keyHint: "••••1234", models: [sol], azure: { resource: "contoso-ai", deployments: { [sol.id]: "team-chat" } } };
  let reply;
  const verify = t.mock.method(api, "verify", async () => reply);
  t.mock.method(api, "providerModels", async () => all);
  const button = pattern => [...document.querySelectorAll("button")].find(b => pattern.test(b.textContent));
  const field = label => document.getElementById([...document.querySelectorAll("label")].find(l => l.textContent === label)?.htmlFor);
  const type = (label, text) => act(async () => setInputValue(window, field(label), text));
  const sent = () => verify.mock.calls.at(-1).arguments;
  const show = async (provider, size) => {
    [window.innerWidth, window.innerHeight] = size;
    await act(async () => root.render(null));
    useApp.getState().clearSensitiveState();
    useApp.setState(s => ({ status: "ready", providers: [provider], settings: { ...s.settings, locale: "en" } }));
    await act(async () => root.render(el(Tooltip.Provider, {}, el(ProviderSetup, { providerId: "azure", onDone() {} }))));
  };
  for (const size of [[1280, 800], [360, 420]]) {
    reply = { result: { ok: false, problem: "Azure has no deployment with that name for GPT-6.1 Sol." }, providers: [azure] };
    await show(azure, size);
    assert.match(document.body.textContent, /Anthropic runs the Claude models/);
    assert.equal(button(/Sign in/), undefined);
    await type("Azure AI Foundry API key", " fixture-azure-key ");
    assert.equal(button(/Verify and use/).disabled, true, "a key needs an address");
    await type("Azure resource", "https://contoso.example.com");
    await act(async () => field("Azure resource").focus());
    await act(async () => field("Azure resource").blur());
    assert.match(document.body.textContent, /ends in azure\.com/);
    assert.equal(button(/Verify and use/).disabled, true);
    await type("Azure resource", "https://Contoso-AI.services.ai.azure.com/api/projects/first");
    assert.equal(field("Deployment name").placeholder, "gpt-6.1-sol");
    await type("Deployment name", "a=b");
    assert.equal(button(/Verify and use/).disabled, true);
    await type("Deployment name", "team-chat");
    await act(async () => button(/Verify and use GPT-6\.1 Sol/).click());
    assert.deepEqual(sent(), ["azure", { key: "fixture-azure-key", modelId: sol.id, azure: { resource: "contoso-ai", deployment: "team-chat" } }]);
    assert.match(document.body.textContent, /no deployment with that name/);
    await act(async () => button(/Claude Sonnet 5\.5/).click());
    assert.equal(field("Deployment name").value, "", "a name belongs to one model");

    await show(connected, size);
    assert.match(document.body.textContent, /ending 1234 for contoso-ai/);
    assert.equal(field("Azure resource"), null);
    assert.equal(document.querySelectorAll('[role="radio"]').length, 1);
    assert.equal(field("Deployment name").placeholder, "team-chat");
    await act(async () => button(/Add another model/).click());
    await act(async () => button(/Claude Opus 5\.5/).click());
    reply = { result: { ok: false, problem: "Try later." }, providers: [connected] };
    await act(async () => button(/Verify and use Claude Opus 5\.5/).click());
    assert.deepEqual(sent(), ["azure", { key: undefined, modelId: opus.id, azure: { deployment: opus.id } }]);
    await act(async () => button(/Use a different key/).click());
    assert.equal(field("Azure resource").value, "contoso-ai");
  }
});

test("an answer that arrives after the person left a provider's setup changes nothing there", async t => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { ProviderSetup } = await import("../src/features/models/ProviderSetup.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const root = createRoot(document.getElementById("root"));
  const { loadOpenRouterFreeModels } = useApp.getState();
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().clearSensitiveState();
    useApp.setState({ loadOpenRouterFreeModels });
    window.close();
  });
  const provider = (id, name) => ({ id, name, product: name, tagline: "Models", status: "none", routes: [{ kind: "api-key", label: "API key", detail: "Key", available: true }],
    models: [{ provider: id, id: id + "-large", name: name + " Large", recommended: true }] });
  const providers = [provider("mistral", "Mistral"), provider("openrouter", "OpenRouter")];
  const model = providers[0].models[0];
  let answer, catalog;
  t.mock.method(api, "verify", () => { answer = Promise.withResolvers(); return answer.promise; });
  t.mock.method(api, "providerModels", () => { catalog = Promise.withResolvers(); return catalog.promise; });
  useApp.getState().clearSensitiveState();
  useApp.setState(s => ({ status: "ready", providers, loadOpenRouterFreeModels: async () => {}, settings: { ...s.settings, locale: "en" } }));
  const done = [];
  const show = providerId => act(async () => root.render(el(Tooltip.Provider, {}, providerId && el(ProviderSetup, { providerId, onDone: m => done.push(m.id) }))));
  const button = pattern => [...document.querySelectorAll("button")].find(b => pattern.test(b.textContent));
  const verify = async () => {
    await act(async () => setInputValue(window, document.querySelector('input[type="password"]'), "fixture-mistral-key"));
    await act(async () => button(/Verify and use/).click());
  };
  const accepted = { result: { ok: true, model }, providers };
  const afterwards = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 720)); });

  // Went back before the answer, and in the moment between the answer and the next step.
  await show("mistral");
  await verify();
  await show(null);
  await act(async () => answer.resolve(accepted));
  await show("mistral");
  await verify();
  await act(async () => answer.resolve(accepted));
  await show(null);

  // Went on to another provider in the same dialog.
  await show("mistral");
  await act(async () => button(/Show all models/).click());
  await verify();
  await show("openrouter");
  await act(async () => { catalog.resolve([{ provider: "mistral", id: "mistral-extra", name: "Mistral Extra" }]); answer.resolve({ result: { ok: false, problem: "Check your Mistral key." }, providers }); });
  assert.doesNotMatch(document.body.textContent, /Mistral/);
  await afterwards();
  assert.deepEqual(done, []);

  // Someone who stays goes on.
  await show("mistral");
  await verify();
  await act(async () => answer.resolve(accepted));
  await afterwards();
  assert.deepEqual(done, [model.id]);
});

test("ProviderSetup keeps curated Gemini 4 Neon Recommended at top and filters full catalog with search input", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { ProviderSetup } = await import("../src/features/models/ProviderSetup.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().clearSensitiveState();
    window.close();
  });

  const curated = [
    { provider: "openrouter", id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon", recommended: true },
    { provider: "openrouter", id: "google/gemini-4-carbon", name: "Google: Gemini 4 Carbon" },
    { provider: "openrouter", id: "google/gemini-4-hydrogen", name: "Google: Gemini 4 Hydrogen" },
  ];
  t.mock.method(api, "providerModels", async () => [
    { provider: "openrouter", id: "anthropic/claude-opus-4", name: "Anthropic: Claude Opus 4" },
    { provider: "openrouter", id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon" },
  ]);

  useApp.getState().clearSensitiveState();
  useApp.setState((s) => ({
    status: "ready",
    providers: [
      {
        id: "openrouter",
        name: "OpenRouter",
        product: "Many models",
        tagline: "Recommended",
        recommended: true,
        status: "ready",
        auth: "key",
        routes: [{ kind: "api-key", label: "API key", detail: "Key", available: true }],
        models: curated,
      },
    ],
    settings: { ...s.settings, locale: "en" },
  }));

  await act(async () => {
    root.render(el(Tooltip.Provider, {}, el(ProviderSetup, { providerId: "openrouter", onDone: () => {} })));
  });

  const showAllBtn = [...document.querySelectorAll("button")].find((b) => /Show all models/.test(b.textContent ?? ""));
  assert.ok(showAllBtn);
  await act(async () => {
    showAllBtn.click();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

  const radiosBeforeSearch = [...document.querySelectorAll('[role="radio"]')];
  assert.equal(radiosBeforeSearch.length, 4);
  assert.match(radiosBeforeSearch[0].textContent ?? "", /Google: Gemini 4 Neon.*Recommended/);

  const searchInput = document.querySelector('input[type="search"]');
  assert.ok(searchInput);
  await act(async () => {
    setInputValue(window, searchInput, "opus");
  });
  const radiosAfterSearch = [...document.querySelectorAll('[role="radio"]')];
  assert.equal(radiosAfterSearch.length, 1);
  assert.match(radiosAfterSearch[0].textContent ?? "", /Anthropic: Claude Opus 4/);
});

test("ScheduleTaskModal uses SearchableModelMenu for #sch-model so non-curated catalog models are searchable and selectable", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ScheduleTaskModal } = await import("../src/features/schedules/ScheduleTaskModal.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().clearSensitiveState();
    window.close();
  });

  const curated = [
    { provider: "openrouter", id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon", recommended: true },
  ];
  t.mock.method(api, "providerModels", async () => [
    ...curated,
    { provider: "openrouter", id: "deepseek/deepseek-r1", name: "DeepSeek: R1" },
  ]);

  useApp.getState().clearSensitiveState();
  useApp.setState((s) => ({
    status: "ready",
    providers: [
      {
        id: "openrouter",
        name: "OpenRouter",
        product: "Many models",
        tagline: "Recommended",
        recommended: true,
        status: "ready",
        routes: [{ kind: "api-key", label: "API key", detail: "Key", available: true }],
        models: curated,
      },
    ],
    projects: [],
    settings: { ...s.settings, locale: "en", defaultModel: { provider: "openrouter", id: "google/gemini-4-neon" } },
  }));

  await act(async () => {
    root.render(
      el(
        Tooltip.Provider,
        {},
        el(
          MemoryRouter,
          {},
          el(ScheduleTaskModal, {
            open: true,
            mode: "create",
            onClose: () => {},
          }),
        ),
      ),
    );
  });

  const modelBtn = document.getElementById("sch-model");
  assert.ok(modelBtn);
  assert.match(modelBtn.textContent ?? "", /Default \(Google: Gemini 4 Neon\)/);

  await openDropdown(window, modelBtn);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  const menu = document.querySelector('[role="menu"]');
  assert.ok(menu);
  const searchInput = menu.querySelector('input[type="search"]');
  assert.ok(searchInput);
  await act(async () => {
    setInputValue(window, searchInput, "deepseek");
  });
  const choice = [...menu.querySelectorAll('[role="menuitem"]')].find((elNode) =>
    (elNode.textContent ?? "").includes("DeepSeek: R1"),
  );
  assert.ok(choice);
  await act(async () => {
    choice.click();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.match(document.getElementById("sch-model")?.textContent ?? "", /DeepSeek: R1/);
});

const SAMPLE_FREE_MODELS = [
  { provider: "openrouter", id: "acme/alpha-70b:free", name: "Acme: Alpha 70B (free)", note: "Free · 1M context · Vision", free: true, thinkingLevels: ["low", "medium", "high"] },
  { provider: "openrouter", id: "example/beta-30b:free", name: "Example: Beta 30B (free)", note: "Free · 262K context", free: true },
  { provider: "openrouter", id: "example/gamma-26b:free", name: "Example: Gamma 26B (free)", note: "Free · 200K context · Vision", free: true, thinkingLevels: ["low", "medium", "high"] },
];

test("splitProviderModelsForDisplay caps OpenRouter free models at 3, deduplicates, matches 'free' query, and retains selected rotated :free model", async () => {
  const { splitProviderModelsForDisplay } = await import("../src/features/models/modelCatalog.ts");
  const provider = {
    id: "openrouter",
    name: "OpenRouter",
    status: "ready",
    models: [
      { provider: "openrouter", id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon", recommended: true },
      { provider: "openrouter", id: "google/gemini-4-carbon", name: "Google: Gemini 4 Carbon" },
    ],
  };
  const extraFree = [
    ...SAMPLE_FREE_MODELS,
    { provider: "openrouter", id: "example/delta-8b:free", name: "Example: Delta 8B (free)", free: true },
  ];
  const base = splitProviderModelsForDisplay({
    provider,
    catalog: [...provider.models, SAMPLE_FREE_MODELS[0]],
    freeModels: extraFree,
    query: "",
    showAll: false,
    selectedRef: null,
  });
  assert.deepEqual(base.regular.map((m) => m.id), ["google/gemini-4-neon", "google/gemini-4-carbon"]);
  assert.deepEqual(base.free.map((m) => m.id), [
    "acme/alpha-70b:free",
    "example/beta-30b:free",
    "example/gamma-26b:free",
  ]);

  const byFree = splitProviderModelsForDisplay({
    provider,
    catalog: provider.models,
    freeModels: extraFree,
    query: "free",
    showAll: false,
    selectedRef: null,
  });
  assert.equal(byFree.regular.length, 0);
  assert.equal(byFree.free.length, 3);

  const rotated = splitProviderModelsForDisplay({
    provider,
    catalog: provider.models,
    freeModels: extraFree,
    query: "",
    showAll: false,
    selectedRef: { provider: "openrouter", id: "example/retired-model:free" },
  });
  assert.equal(rotated.regular.length, 2);
  assert.equal(rotated.free.some((m) => m.id === "example/retired-model:free" && m.free), true);

  const nonOr = splitProviderModelsForDisplay({
    provider: { id: "openai", name: "OpenAI", status: "ready", models: [{ provider: "openai", id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }] },
    freeModels: extraFree,
    query: "",
    showAll: false,
    selectedRef: null,
  });
  assert.equal(nonOr.free.length, 0);
});

test("ProviderSetup fetches and displays top 3 live OpenRouter free models with non-production disclaimer while keeping Gemini 4 Neon default", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { ProviderSetup } = await import("../src/features/models/ProviderSetup.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().clearSensitiveState();
    window.close();
  });

  let freeCalls = 0;
  let verifiedWith = null;
  t.mock.method(api, "openrouterFreeModels", async () => {
    freeCalls++;
    return SAMPLE_FREE_MODELS;
  });
  t.mock.method(api, "verify", async (providerId, body) => {
    verifiedWith = { providerId, body };
    return {
      result: { ok: true, model: SAMPLE_FREE_MODELS[0] },
      providers: useApp.getState().providers,
    };
  });

  useApp.getState().clearSensitiveState();
  useApp.setState((s) => ({
    status: "ready",
    providers: [
      {
        id: "openrouter",
        name: "OpenRouter",
        product: "Many models",
        tagline: "Recommended",
        recommended: true,
        status: "ready",
        auth: "key",
        routes: [{ kind: "api-key", label: "API key", detail: "Key", available: true }],
        models: [
          { provider: "openrouter", id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon", recommended: true },
          { provider: "openrouter", id: "google/gemini-4-carbon", name: "Google: Gemini 4 Carbon" },
        ],
      },
    ],
    settings: { ...s.settings, locale: "en" },
  }));

  for (const vp of [
    { width: 1280, height: 800 },
    { width: 360, height: 720 },
  ]) {
    window.innerWidth = vp.width;
    window.innerHeight = vp.height;
    await act(async () => {
      root.render(el(Tooltip.Provider, {}, el(ProviderSetup, { providerId: "openrouter", onDone: () => {} })));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const text = document.body.textContent ?? "";
    assert.match(text, /Free models \(testing only\)/);
    assert.match(text, /Not for production or private data/);
    assert.match(text, /no ZDR/);
    const radios = [...document.querySelectorAll('[role="radio"]')];
    assert.equal(radios.length, 5);
    assert.equal(radios[0].getAttribute("aria-checked"), "true", "Gemini 4 Neon must stay the default selection");
    assert.match(radios[0].textContent ?? "", /Google: Gemini 4 Neon/);
    assert.match(radios[2].textContent ?? "", /Acme: Alpha 70B \(free\)/);
  }
  assert.equal(freeCalls, 1, "free roster should be cached across re-renders");

  const freeRadio = [...document.querySelectorAll('[role="radio"]')].find((r) =>
    (r.textContent ?? "").includes("Acme: Alpha 70B (free)"),
  );
  assert.ok(freeRadio);
  await act(async () => {
    freeRadio.click();
  });
  const verifyBtn = [...document.querySelectorAll("button")].find((b) =>
    /Verify and use Acme: Alpha 70B \(free\)/.test(b.textContent ?? ""),
  );
  assert.ok(verifyBtn);
  await act(async () => {
    verifyBtn.click();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.deepEqual(verifiedWith, {
    providerId: "openrouter",
    body: { key: undefined, modelId: "acme/alpha-70b:free" },
  });
});

test("ModelPicker and ModelSection display OpenRouter top 3 free models with disclaimer across desktop & mobile", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { ModelPicker } = await import("../src/features/chat/ModelPicker.tsx");
  const { ModelSection } = await import("../src/features/settings/sections/ModelSection.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().clearSensitiveState();
    window.close();
  });

  const paidModels = [
    { provider: "openrouter", id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon", recommended: true, thinkingLevels: ["low", "medium", "high"] },
    { provider: "openrouter", id: "google/gemini-4-carbon", name: "Google: Gemini 4 Carbon", thinkingLevels: ["low", "medium", "high"] },
  ];
  t.mock.method(api, "providerModels", async () => [...paidModels, ...SAMPLE_FREE_MODELS]);
  const patchedSettings = [];
  t.mock.method(api, "patchSettings", async (patch) => {
    patchedSettings.push(patch);
    return { ...useApp.getState().settings, ...patch };
  });

  useApp.getState().clearSensitiveState();
  useApp.setState((s) => ({
    status: "ready",
    providers: [
      {
        id: "openrouter",
        name: "OpenRouter",
        product: "Many models",
        tagline: "Recommended",
        recommended: true,
        status: "ready",
        routes: [{ kind: "api-key", label: "API key", detail: "Key", available: true }],
        models: paidModels,
      },
    ],
    settings: { ...s.settings, locale: "en", defaultModel: { provider: "openrouter", id: "google/gemini-4-neon" } },
  }));

  for (const vp of [
    { width: 1280, height: 800 },
    { width: 360, height: 720 },
  ]) {
    window.innerWidth = vp.width;
    window.innerHeight = vp.height;

    await act(async () => {
      root.render(el(Tooltip.Provider, {}, el(ModelPicker, { pending: null, onPending: () => {} })));
    });
    await openDropdown(window, document.querySelector("button"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const pickerMenu = document.querySelector('[role="menu"]');
    assert.ok(pickerMenu);
    assert.match(pickerMenu.textContent ?? "", /Free models \(testing only\)/);
    assert.match(pickerMenu.textContent ?? "", /Not for production or private data/);
    assert.match(pickerMenu.textContent ?? "", /Acme: Alpha 70B \(free\)/);
    const pickerGroup = pickerMenu.querySelector('[role="group"]');
    assert.match(pickerGroup?.className ?? "", /overflow-y-auto/);
    await closeDropdown(window);

    await act(async () => {
      root.render(el(Tooltip.Provider, {}, el(ModelSection)));
    });
    const sectionBtn = [...document.querySelectorAll("button")].find((b) => /Google: Gemini 4 Neon/.test(b.textContent ?? ""));
    assert.ok(sectionBtn);
    await openDropdown(window, sectionBtn);
    const sectionMenu = document.querySelector('[role="menu"]');
    assert.ok(sectionMenu);
    assert.match(sectionMenu.textContent ?? "", /Free models \(testing only\)/);
    assert.match(sectionMenu.textContent ?? "", /Not for production or private data/);
    assert.match(sectionMenu.textContent ?? "", /Example: Beta 30B \(free\)/);
    await closeDropdown(window);
  }

  const sectionBtn = [...document.querySelectorAll("button")].find((b) => /Google: Gemini 4 Neon/.test(b.textContent ?? ""));
  await openDropdown(window, sectionBtn);
  const betaItem = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((node) =>
    (node.textContent ?? "").includes("Example: Beta 30B (free)"),
  );
  assert.ok(betaItem);
  await act(async () => {
    betaItem.click();
  });
  assert.deepEqual(patchedSettings, [{ defaultModel: { provider: "openrouter", id: "example/beta-30b:free" } }]);
});

test("Settings connects servers of someone's own, with a list of models or a typed name", async t => {
  const { registerOwnServers } = await import("../server/engine/own-servers.ts");
  const { getModelProvider } = await import("../server/core/providers.ts");
  registerOwnServers();
  const empty = { ...await getModelProvider("openai-compatible").listInfo().catch(() => undefined), id: "openai-compatible", status: "needs-setup", server: undefined, models: [] };
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { ProviderSetup } = await import("../src/features/models/ProviderSetup.tsx");
  const { groupProviders } = await import("../src/features/models/ProviderList.tsx");
  const { ModelSection } = await import("../src/features/settings/sections/ModelSection.tsx");
  const { providerHasFullCatalog } = await import("../src/features/models/modelCatalog.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().clearSensitiveState();
    window.close();
  });
  const chat = { id: "org/chat-model:8b", contextWindow: 65536 };
  const info = ({ id }) => ({ provider: "openai-compatible", id, name: id });
  const server = { address: "http://gpu-box:8000/v1", models: [chat, { id: "second-model", images: true }] };
  const connected = { ...empty, name: "gpu-box:8000", status: "ready", auth: "key", keyHint: "••••1234", server, models: server.models.map(info) };
  const free = { ...empty, id: "openai-compatible-2" };
  assert.equal(providerHasFullCatalog(connected), false);
  assert.deepEqual(groupProviders([connected, free]).map(g => g.title), ["gpu-box:8000", "OpenAI-compatible"]);

  let listed;
  let reply;
  const list = t.mock.method(api, "serverModels", async () => listed);
  const verify = t.mock.method(api, "verify", async () => reply);
  const removeKey = t.mock.method(api, "removeKey", async () => ({ providers: [empty], settings: useApp.getState().settings }));
  const button = pattern => [...document.querySelectorAll("button")].find(b => pattern.test(b.textContent));
  const press = pattern => act(async () => button(pattern).click());
  const field = label => document.getElementById([...document.querySelectorAll("label")].find(l => l.textContent === label)?.htmlFor);
  const type = (label, text) => act(async () => setInputValue(window, field(label), text));
  const show = async (providers, element, size) => {
    [window.innerWidth, window.innerHeight] = size;
    await act(async () => root.render(null));
    useApp.getState().clearSensitiveState();
    useApp.setState(s => ({ status: "ready", providers, settings: { ...s.settings, locale: "en" } }));
    await act(async () => root.render(el(Tooltip.Provider, {}, element)));
  };
  for (const size of [[1280, 800], [360, 420]]) {
    const done = [];
    const setup = providerId => el(ProviderSetup, { providerId, onDone: model => done.push(model) });
    await show([empty], setup("openai-compatible"), size);
    assert.match(document.body.textContent, /Whoever runs that server can read them/);
    assert.equal(button(/Find models/).disabled, true);
    await type("Server address", "gpu box");
    await act(async () => field("Server address").focus());
    await act(async () => field("Server address").blur());
    assert.match(document.body.textContent, /Enter an address such as/);
    await type("Server address", "gpu-box:8000");
    listed = { problem: "gpu-box:8000 was not found.", hint: "Check the name." };
    await press(/Find models/);
    assert.match(document.querySelector('[role="alert"]').textContent, /was not found/);
    listed = { models: server.models };
    await press(/Find models/);
    assert.deepEqual(list.mock.calls.at(-1).arguments, ["openai-compatible", { address: server.address }]);
    assert.equal(document.querySelectorAll('[role="radio"]').length, 2);
    assert.equal(button(/Verify and use/).disabled, true, "nothing is chosen for the person when there are several");
    await press(/org\/chat-model:8b/);
    assert.equal(field("Context length").value, "65536");
    await type("Context length", "4096");
    assert.match(document.body.textContent, /at least 8192/);
    assert.equal(button(/Verify and use/).disabled, true);
    await type("Context length", "");
    await act(async () => document.querySelector('input[type="checkbox"]').click());
    reply = { result: { ok: false, problem: "It cannot use tools." }, providers: [empty] };
    await press(/Verify and use org\/chat-model:8b/);
    assert.deepEqual(verify.mock.calls.at(-1).arguments, ["openai-compatible", { address: server.address, model: { id: chat.id, images: true } }]);
    assert.match(document.body.textContent, /cannot use tools/);

    // Another address or key may have other models.
    await type("API key (optional)", " fixture-server-key ");
    assert.equal(document.querySelectorAll('[role="radio"]').length, 0);
    listed = {};
    await press(/Find models/);
    assert.match(document.body.textContent, /doesn’t list its models/);
    await type("Model name", "typed-model");
    reply = { result: { ok: true, model: info({ id: "typed-model" }) }, providers: [connected, free] };
    await press(/Verify and use typed-model/);
    assert.deepEqual(verify.mock.calls.at(-1).arguments, ["openai-compatible", { address: server.address, key: "fixture-server-key", model: { id: "typed-model" } }]);
    assert.match(document.body.textContent, /typed-model/);
    await act(async () => new Promise(resolve => setTimeout(resolve, 700)));
    assert.deepEqual(done.map(m => m.id), ["typed-model"]);

    await show([connected, free], setup("openai-compatible"), size);
    assert.match(document.body.textContent, /Connected to gpu-box:8000/);
    assert.equal(field("Server address"), null);
    await press(/second-model/);
    assert.equal(document.querySelector('input[type="checkbox"]').checked, true);
    reply = { result: { ok: false, problem: "Try later." }, providers: [connected, free] };
    await press(/Verify and use second-model/);
    assert.deepEqual(verify.mock.calls.at(-1).arguments, ["openai-compatible", { model: { id: "second-model", images: true } }], "the saved address and key stay where they are");
    await press(/Use a different server/);
    assert.equal(field("Server address").value, server.address);
    assert.match(document.body.textContent, /keep your saved key ending 1234/);
    await type("Server address", "other-box:8000");
    assert.doesNotMatch(document.body.textContent, /keep your saved key/);

    const keyless = { ...connected, keyHint: undefined };
    await show([keyless, free], el(ModelSection), size);
    assert.equal([...document.querySelectorAll("button")].filter(b => b.textContent === "Remove").length, 1);
    await press(/^Remove$/);
    assert.match(document.body.textContent, /Remove this server\?/);
    await act(async () => [...document.querySelectorAll('[role="dialog"] button')].find(b => b.textContent === "Remove").click());
    assert.deepEqual(removeKey.mock.calls.at(-1).arguments, ["openai-compatible"]);
  }
});

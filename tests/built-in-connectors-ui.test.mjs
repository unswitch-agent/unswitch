import { withWebPolicyOwner } from "./helpers/web-policy-owner.ts";
import assert from "node:assert/strict";
import { translate } from "../src/locales/index.ts";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { brandCopy } from "../shared/brand.ts";
import { BUILT_IN_CONNECTORS, BUILT_IN_CONNECTOR_IDS } from "../shared/types.ts";
import { en } from "../src/locales/en.ts";
import { connectionRoutes as connectionHandlers } from "../server/routes/connections.ts";
const connectionRoutes = withWebPolicyOwner(connectionHandlers);
import { LOCAL_USER, user } from "../server/store/db.ts";
import { exactWebPermission } from "../server/security/web-policy-ops.ts";

test("the built-in connector editors expose and revoke every saved scope, including older unlabeled exact grants", async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/connections", pretendToBeVisual: true });
  const { window } = dom;
  for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { BuiltInConnectors } = await import("../src/features/connections/BuiltInConnectors.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  t.mock.method(api, "configureWebPermission", async (id, kind, allow, value) => {
    const res = await connectionRoutes.request(`/connections/built-in/${id}/permissions`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, allow, value }),
    });
    assert.equal(res.status, 200);
    return res.json();
  });
  t.mock.method(api, "webPermissionLabels", async id =>
    (await connectionRoutes.request(`/connections/built-in/${id}/permissions`)).json());

  const query = exactWebPermission("query", "a query from a removed chat");
  const page = exactWebPermission("page", "https://example.org/exact");
  const grants = [
    { kind: "searches" }, query,
    { kind: "domain", value: "https://all.example" },
    page,
  ];
  const settings = user(LOCAL_USER).settings;
  user(LOCAL_USER).webPermissionLabels = { ["page:" + page.value]: "https://example.org/exact" };
  settings.webPermissions = grants;
  useApp.getState().set({ settings: structuredClone(settings) });
  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ["/connections"] }, createElement(BuiltInConnectors))));
  assert.equal(document.querySelectorAll("a").length, BUILT_IN_CONNECTOR_IDS.length);
  assert.equal(document.querySelectorAll("button, [role=switch]").length, 0);
  const click = el => act(async () => { assert.ok(el); el.click(); });
  const examples = { domain: "https://domain.example", page: "https://page.example/read?q=1", query: "exact search" };

  for (const id of BUILT_IN_CONNECTOR_IDS) {
    await click(document.querySelector(`a[href="/connections?builtin=${id}"]`));
    const dialog = document.querySelector("[role=dialog]");
    assert.ok(dialog);
    assert.ok(!dialog.textContent.includes(en["schedules.useConnector"]));
    if (id === "web_search") {
      assert.ok(dialog.textContent.includes(en["web.connectors.allSearches"]));
      assert.ok(dialog.textContent.includes(query.value.slice(0, 12)), "Keep narrower grants revocable");
      assert.equal(dialog.querySelector("input[required]"), null);
    }
    for (const kind of BUILT_IN_CONNECTORS[id]) {
      const grant = grants.find(g => g.kind === kind);
      assert.ok(grant, `Include the new ${kind} scope in this editor test`);
      const toggle = "value" in grant ? null : [...dialog.querySelectorAll('[role=switch][aria-checked=true]')].find(button => button.getAttribute("aria-label") === en["web.permissions." + kind]);
      if (toggle) {
        await click(toggle);
      } else {
        const label = kind === "page" ? "https://example.org/exact" : kind === "query" ? grant.value.slice(0, 12) : grant.value;
        const remove = [...dialog.querySelectorAll("button")].find(b => b.getAttribute("aria-label")?.includes(label));
        assert.ok(dialog.textContent.includes(label));
        await click(remove);
      }
      assert.ok(!settings.webPermissions.some(p => p.kind === kind), kind);
      if (toggle) {
        await click(toggle);
        assert.ok(settings.webPermissions.some(p => p.kind === kind), kind);
        await click(toggle);
      } else {
        const select = dialog.querySelector("select");
        if (select) await act(async () => {
          select.value = kind;
          select.dispatchEvent(new window.Event("change", { bubbles: true }));
        });
        const input = dialog.querySelector("input[required]");
        await act(async () => {
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, examples[kind]);
          input.dispatchEvent(new window.Event("input", { bubbles: true }));
        });
        await click(dialog.querySelector("button[type=submit]"));
        assert.ok(settings.webPermissions.some(p => p.kind === kind), kind);
        const saved = [...dialog.querySelectorAll("button")].find(b => b.getAttribute("aria-label")?.includes(examples[kind]));
        await click(saved);
      }
      assert.ok(!settings.webPermissions.some(p => p.kind === kind), kind);
    }
    await click(dialog.querySelector('button[aria-label="Close"]'));
  }
  assert.deepEqual(settings.webPermissions, []);
});

test("Privacy clears only individual web permissions and blocked custom servers cannot gain data trust", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings", pretendToBeVisual: true });
  for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLButtonElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter",
    "MutationObserver", "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { PrivacySection } = await import("../src/features/settings/sections/PrivacySection.tsx");
  const { CustomMcpSection } = await import("../src/features/settings/sections/CustomMcpSection.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  const render = component => act(async () => root.render(createElement(MemoryRouter, {}, createElement(Tooltip.Provider, {}, createElement(component)))));
  const click = el => act(async () => { assert.ok(el); el.click(); });
  const observer = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  t.after(() => { globalThis.ResizeObserver = observer; });
  t.mock.method(globalThis, "fetch", async () => Response.json("ready"));
  t.mock.method(api, "dispatchPermissions", async () => ({ saved: [], pending: null }));
  t.mock.method(api, "forgetSavedWebPermissions", async () => {
    const response = await connectionRoutes.request("/connections/built-in/saved", { method: "DELETE" });
    assert.equal(response.status, 200);
    return response.json();
  });
  const settings = user(LOCAL_USER).settings;
  settings.webPermissions = [{ kind: "searches" }, exactWebPermission("query", "fixture search"), { kind: "domain", value: "https://portal.example" }];
  settings.webDisclosure = { web_search: "trust" };
  const server = { id: "custom", enabled: true, name: "Fixture", transport: "http", url: "https://wiki.example.test",
    access: "read", disclosurePolicy: "trust" };
  useApp.getState().set({ settings: structuredClone(settings), mcpServers: [server], folders: [], runtime: undefined });
  await render(PrivacySection);
  const reset = () => [...document.querySelectorAll("button")].find(el => el.textContent === en["web.permissions.forget"]);
  assert.ok(document.body.textContent.includes(en["web.permissions.forgetHint"]));
  await click(reset());
  assert.equal(reset(), undefined);
  assert.ok(document.body.textContent.includes(translate("en", "web.permissions.broadSearch", { tool: en["web.connectors.web_search"] })));
  assert.deepEqual(useApp.getState().settings.webPermissions, [{ kind: "searches" }]);
  assert.equal(useApp.getState().settings.webDisclosure.web_search, "trust");

  await render(CustomMcpSection);
  assert.ok(document.body.textContent.includes(en["disclosure.inactiveTrust"]));
  await click(document.querySelector(`button[aria-label="${en["common.edit"]}"]`));
  const dialog = document.querySelector('[role="dialog"]');
  const group = key => dialog.querySelector(`[role=radiogroup][aria-label="${en[key]}"]`);
  assert.ok(group("mcp.accessLabel").textContent.includes(en["mcp.blocked"]));
  assert.equal(group("mcp.accessLabel").querySelector('[value=write]'), null);
  assert.ok(dialog.textContent.includes(en["mcp.inactiveHint"]));
  await click(group("disclosure.sensitiveCheck").querySelector('[value=ask]'));
  assert.equal(dialog.querySelector('[value=trust]'), null, "Inactive trust remains revocable without offering a new grant");
  await click(group("mcp.accessLabel").querySelector('[value=ask]'));
  assert.ok(dialog.textContent.includes(en["mcp.disclosureHint"]));
  assert.ok(dialog.querySelector('[value=trust]'));
});

test("Chat model permissions in Connections displays 5 distinct rules for the selected provider, toggles each independently, and resets cleanly", async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/connections", pretendToBeVisual: true });
  const { window } = dom;
  for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { ModelContextPermissions } = await import("../src/features/connections/ModelContextPermissions.tsx");
  const { clearModelDisclosureRules, setModelDisclosureRule } = await import("../server/store/model-context.ts");

  t.mock.method(globalThis, "fetch", async (url, init) => {
    const pathname = String(url).replace(/^\/api/, "");
    return connectionRoutes.request(pathname, {
      method: init?.method ?? "GET",
      headers: init?.headers,
      body: init?.body,
    });
  });

  setModelDisclosureRule(LOCAL_USER, "tools", "allow");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    clearModelDisclosureRules(LOCAL_USER);
    await act(async () => root.unmount());
    window.close();
  });

  await act(async () => root.render(createElement(ModelContextPermissions)));
  await act(async () => new Promise(r => setTimeout(r, 20)));
  assert.ok(document.body.textContent.includes(en["disclosure.modelPermissions"]));
  assert.ok(document.body.textContent.includes(en["disclosure.category.memory"]));
  assert.ok(document.body.textContent.includes(en["disclosure.category.tools"]));
  assert.ok(document.body.textContent.includes(en["disclosure.category.files"]));
  assert.ok(document.body.textContent.includes(en["disclosure.category.images"]));
  assert.ok(document.body.textContent.includes(en["disclosure.sensitiveCheck"]));

  // "tools" is allow while "memory", "files", "images" and "sensitive" stay ask.
  const groups = [...document.querySelectorAll('[role=radiogroup]')];
  assert.equal(groups.length, 5);
  assert.equal(groups[0].querySelector('[role=radio][value="ask"]').getAttribute("aria-checked"), "true");
  assert.equal(groups[1].querySelector('[role=radio][value="allow"]').getAttribute("aria-checked"), "true");
  assert.equal(groups[2].querySelector('[role=radio][value="ask"]').getAttribute("aria-checked"), "true");
  assert.equal(groups[3].querySelector('[role=radio][value="ask"]').getAttribute("aria-checked"), "true");
  assert.equal(groups[4].querySelector('[role=radio][value="ask"]').getAttribute("aria-checked"), "true");

  // Toggle "memory" to allow and "sensitive" to trust independently.
  await act(async () => groups[0].querySelector('[role=radio][value="allow"]').click());
  await act(async () => new Promise(r => setTimeout(r, 20)));
  assert.deepEqual(user(LOCAL_USER).settings.modelDisclosure, { tools: "allow", memory: "allow" });
  await act(async () => groups[4].querySelector('[role=radio][value="trust"]').click());
  await act(async () => new Promise(r => setTimeout(r, 20)));
  assert.deepEqual(user(LOCAL_USER).settings.modelDisclosure, { tools: "allow", memory: "allow", sensitive: "trust" });

  // Clicking Reset clears all saved rules back to Ask first.
  const resetBtn = [...document.querySelectorAll("button")].find(b => b.textContent === translate("en", "disclosure.resetAll"));
  assert.ok(resetBtn, "expected a Reset to Ask first button when any rule is Always allow");
  await act(async () => resetBtn.click());
  await act(async () => new Promise(r => setTimeout(r, 20)));
  assert.equal(user(LOCAL_USER).settings.modelDisclosure, undefined);
});

test("ComputerSection is read-only (no dead switch) and AdvancedSection reset modal forwards forgetKeys", async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings", pretendToBeVisual: true });
  const { window } = dom;
  for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ComputerSection } = await import("../src/features/settings/sections/ComputerSection.tsx");
  const { AdvancedSection } = await import("../src/features/settings/sections/AdvancedSection.tsx");
  const { api } = await import("../src/lib/api.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { ptBR } = await import("../src/locales/pt-BR.ts");

  t.mock.method(api, "autostart", async () => ({
    available: false,
    enabled: false,
    code: "managed-in-macos",
    reason: "Managed in macOS Login Items",
  }));
  const resetCalls = [];
  t.mock.method(api, "reset", async (forgetKeys) => {
    resetCalls.push(forgetKeys);
    return undefined;
  });
  const importedFiles = [];
  t.mock.method(api, "importData", async (file) => {
    importedFiles.push(file.name);
    const cur = useApp.getState();
    return {
      imported: {
        chats: 2,
        projects: 1,
        schedules: 2,
        memories: 3,
        memorySuggestions: 0,
        files: 1,
        notes: 4,
        tiles: 3,
        docks: 1,
        goals: 2,
        skills: 1,
        watches: 1,
        preferences: true,
        skippedOther: 0,
        skippedChats: 0,
        skippedProjects: 0,
        skippedSchedules: 0,
        skippedMemories: 0,
        skippedFiles: 0,
        notesSkipped: 0,
      },
      bootstrap: {
        setup: cur.setup,
        settings: cur.settings,
        personality: cur.personality,
        providers: cur.providers,
        chats: cur.chats,
        projects: cur.projects,
        connections: cur.connections,
        otherApps: cur.otherApps,
        mcpServers: cur.mcpServers,
        plugins: cur.plugins,
        memories: cur.memories,
        memorySuggestions: cur.memorySuggestions,
        graph: cur.graph,
        installId: "inst_ui_import_test",
        memorySearch: cur.memorySearch ?? { enabled: false, stage: "off", progress: 0, downloadMb: 0, downloaded: false, indexed: null },
        artifacts: cur.artifacts,
        folders: cur.folders,
        schedules: cur.schedules,
        runtime: cur.runtime ?? {
          version: "0.1.0",
          piVersion: "0.0.0",
          location: "This computer",
          runtime: "running",
          sandbox: "os",
          sandboxEngine: "macos-seatbelt",
          sandboxDetail: "",
          isolation: { engine: "macos-seatbelt", state: "standalone", detail: "" },
          keyring: "file-fallback",
          composioConnected: false,
          dataDir: "/Users/alice/.unswitch",
        },
      },
    };
  });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });

  await act(async () => root.render(createElement(Tooltip.Provider, null, createElement(MemoryRouter, null, createElement(ComputerSection)))));
  await act(async () => new Promise(r => setTimeout(r, 20)));
  assert.equal(document.querySelectorAll("[role=switch]").length, 0, "ComputerSection must not render a dead disabled switch");
  assert.ok(document.body.textContent.includes(en["settings.startup.reason.managed-in-macos"]));

  const copied = [];
  Object.defineProperty(window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (txt) => { copied.push(txt); } },
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

  for (const width of [1280, 375]) {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    await act(async () => root.render(createElement(Tooltip.Provider, null, createElement(MemoryRouter, null, createElement(AdvancedSection)))));
    await act(async () => new Promise(r => setTimeout(r, 20)));
    assert.ok(document.body.textContent.includes(en["settings.advanced.exportTitle"]));
    assert.ok(document.body.textContent.includes(en["settings.advanced.exportDesc"]));
    assert.ok(document.body.textContent.includes(en["settings.advanced.importTitle"]));
    assert.ok(document.body.textContent.includes(en["settings.advanced.importDesc"]));
    assert.ok(document.body.textContent.includes(en["settings.advanced.uninstallTitle"].replace("{brand}", brandCopy("en").name)));
    assert.ok(document.body.textContent.includes("--purge-data"));
    assert.ok(document.body.textContent.includes("unswitch uninstall"));
  }

  // Picking a ZIP file opens the import confirmation modal and confirms restoring data.
  const fileInput = document.querySelector(`input[type="file"][aria-label="${en["settings.advanced.importInputLabel"]}"]`);
  assert.ok(fileInput, "expected hidden file input for ZIP import");
  const prevNotesVersion = useApp.getState().notesVersion;
  const fakeZip = new window.File([new Uint8Array([0x50, 0x4b, 0x05, 0x06])], "backup-2026-example.zip", { type: "application/zip" });
  Object.defineProperty(fileInput, "files", { configurable: true, value: [fakeZip] });
  await act(async () => {
    fileInput.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  const importDialog = document.querySelector("[role=dialog]");
  assert.ok(importDialog, "expected import confirmation modal");
  assert.ok(importDialog.textContent.includes("backup-2026-example.zip"));
  assert.ok(importDialog.textContent.includes(en["settings.advanced.importModalNotesBuiltIn"]));
  const confirmImportBtn = [...importDialog.querySelectorAll("button")].find(b => b.textContent === en["common.import"]);
  assert.ok(confirmImportBtn, "expected Import confirmation button");
  await act(async () => confirmImportBtn.click());
  await act(async () => new Promise(r => setTimeout(r, 20)));
  assert.deepEqual(importedFiles, ["backup-2026-example.zip"]);
  assert.equal(useApp.getState().notesVersion, prevNotesVersion + 1, "import must bump notesVersion so Notes UI reloads");
  assert.ok(
    useApp.getState().toasts.some(toast => toast.tone === "ok" && toast.text.includes("2 chats") && toast.text.includes("2 paused tasks") &&
      toast.text.includes("4 notes, 3 tiles, 1 dock, 2 paused goals, 1 skill to review, 1 paused trigger, your preferences")),
    "expected localized summary toast after import",
  );

  // When Notes is connected to Obsidian and locale is pt-BR, modal warns built-in notes won't be imported.
  const prevSettings = useApp.getState().settings;
  t.after(() => useApp.setState({ settings: prevSettings }));
  await act(async () => {
    useApp.setState({ settings: { ...prevSettings, locale: "pt-BR", notes: { provider: "obsidian", path: "/Users/alice/Vault" } } });
  });
  await act(async () => new Promise(r => setTimeout(r, 20)));
  assert.ok(document.body.textContent.includes(ptBR["settings.advanced.importTitle"]));
  const ptInput = document.querySelector(`input[type="file"][aria-label="${ptBR["settings.advanced.importInputLabel"]}"]`);
  assert.ok(ptInput);
  Object.defineProperty(ptInput, "files", { configurable: true, value: [fakeZip] });
  await act(async () => {
    ptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  const ptDialog = document.querySelector("[role=dialog]");
  assert.ok(ptDialog);
  assert.ok(ptDialog.textContent.includes(ptBR["settings.advanced.importModalNotesExternal"].replace("{provider}", "Obsidian")));
  const cancelPtBtn = [...ptDialog.querySelectorAll("button")].find(b => b.textContent === ptBR["common.cancel"]);
  assert.ok(cancelPtBtn);
  await act(async () => cancelPtBtn.click());
  await act(async () => {
    useApp.setState({ settings: prevSettings });
  });
  await act(async () => new Promise(r => setTimeout(r, 20)));

  const copyUninstallBtn = document.querySelector(`button[aria-label="${en["settings.advanced.copyUninstall"]}"]`);
  assert.ok(copyUninstallBtn, "expected copy uninstall command button");
  await act(async () => copyUninstallBtn.click());
  assert.deepEqual(copied, ["unswitch uninstall"]);

  const startOver = [...document.querySelectorAll("button")].find(b => b.textContent === en["settings.advanced.startOver"]);
  assert.ok(startOver);
  await act(async () => startOver.click());
  const dialog = document.querySelector("[role=dialog]");
  assert.ok(dialog);
  const checkbox = dialog.querySelector('input[type="checkbox"]');
  assert.ok(checkbox);
  await act(async () => checkbox.click());
  const confirmBtn = [...dialog.querySelectorAll("button")].find(b => b.textContent === en["settings.advanced.startOver"]);
  assert.ok(confirmBtn);
  await act(async () => confirmBtn.click());
  assert.deepEqual(resetCalls, [true]);
});

test("SpeechPlayer uses only matching offline voices or captions for languages outside Kokoro", async t => {
  const { SpeechPlayer } = await import("../src/features/voice/player.ts");
  const spoken = [], requests = [], captions = [], problems = [], fallbacks = [];
  const local = { lang: "bg-BG", localService: true };
  const voices = [{ lang: "bg", localService: false }, { lang: "en-US", localService: true }, local];
  const speechSynthesis = {
    getVoices: () => voices,
    speak(utterance) {
      spoken.push([utterance.voice, utterance.text]);
      utterance.onend();
    },
  };
  for (const [key, value] of Object.entries({
    window: { location: { origin: "http://localhost" }, speechSynthesis },
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else delete globalThis[key];
    });
  }
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (body.provider === "elevenlabs") return new Response(null, {
      status: 204, headers: { "X-Voice-Provider": "device", "X-Voice-Fallback-Reason": "privacy" },
    });
    return new Response(new Uint8Array(4));
  });
  const ctx = {
    currentTime: 0,
    decodeAudioData: async () => ({ duration: 1 }),
    createBufferSource: () => ({ connect() {}, start() { this.onended(); } }),
  };
  const play = (provider, replyLocale, ...queue) => new Promise(resolve => {
    const player = new SpeechPlayer(ctx, () => "af_heart", {
      onSentence: text => captions.push(text), onIdle: resolve, onProblem: msg => problems.push(msg),
      onLocalFallback: reason => fallbacks.push(reason),
    }, provider, () => replyLocale);
    for (const args of queue) player.enqueue(...args);
  });

  const source = { chatId: "chat_fixture", messageId: "msg_fixture_0001" };
  await t.test("held in the middle, it goes on with the sentence it was in", async () => {
    const said = [], playing = [], held = { ...ctx, createBufferSource: () => { const node = { connect() {}, stop() {}, start() { playing.push(node); } }; return node; } };
    let idle = 0;
    const player = new SpeechPlayer(held, () => "af_heart", { onSentence: text => said.push(text), onIdle: () => { idle++; }, onProblem: msg => problems.push(msg) }, "kokoro", () => "en");
    const soon = async ready => { for (let tries = 0; tries < 100 && !ready(); tries++) await new Promise(done => setTimeout(done, 5)); assert.ok(ready()); };
    player.enqueue("One."); player.enqueue("Two.");
    await soon(() => playing.length === 1);
    player.hold();
    assert.equal(player.active, false);
    player.enqueue("Three.");
    assert.equal(playing.length, 1, "nothing is played while it is held");
    player.resume();
    for (let next = 2; next <= 4; next++) { await soon(() => playing.length === next); playing.at(-1).onended(); }
    await soon(() => idle === 1);
    assert.deepEqual(said, ["One.", "One.", "Two.", "Three."]);
    player.enqueue("Four.");
    await soon(() => playing.length === 5);
    player.hold(); player.stop(); player.resume();
    assert.equal(player.active, false, "what was stopped doesn't come back");
    requests.length = 0;
  });
  await play("kokoro", "bg", ["Да.", undefined, source]);
  await play("kokoro", "en", ["Разрешавате ли?", "bg"], ["Ready.", undefined, source]);
  assert.deepEqual(spoken, [[local, "Да."], [local, "Разрешавате ли?"]]);
  assert.deepEqual(requests, [{ text: "Ready.", voice: "af_heart", ...source, provider: "kokoro" }]);

  await play("elevenlabs", "bg", ["Едно.", undefined, source], ["Две.", undefined, source]);
  assert.deepEqual(spoken.slice(2), [[local, "Едно."], [local, "Две."]]);
  assert.deepEqual(fallbacks, ["privacy", "privacy"]);
  assert.deepEqual(requests.slice(1).map(body => body.text), ["Едно."]);

  voices.pop();
  await play("kokoro", "bg", ["Да?", "bg"]);
  await play("elevenlabs", "en", ["Не?", "bg"]);
  assert.deepEqual(captions.slice(-2), ["Да?", "Не?"]);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.at(-1), { text: "Не?", voice: "af_heart", ownPhrase: true, provider: "elevenlabs" });
  assert.equal(spoken.length, 4);

  await play("elevenlabs", "pt-BR", ["Olá.", undefined, source]);
  assert.deepEqual(requests.at(-1), { text: "Olá.", voice: "pf_dora", localFallback: true, provider: "kokoro" });
  assert.deepEqual(problems, []);
});

test("SpeechPlayer.stopDeviceVoice detaches handlers before cancel() so canceled/interrupted never emits onProblem", async t => {
  const { SpeechPlayer } = await import("../src/features/voice/player.ts");
  const problems = [];
  const origWindow = globalThis.window;
  const origUtterance = globalThis.SpeechSynthesisUtterance;
  let activeUtterance = null;
  class FakeUtterance {
    constructor(text) {
      this.text = text;
      this.voice = null;
      this.lang = "";
      this.onend = null;
      this.onerror = null;
    }
  }
  const fakeVoice = { lang: "en-US", localService: true, name: "Samantha", default: true };
  Object.defineProperty(globalThis, "SpeechSynthesisUtterance", { configurable: true, writable: true, value: FakeUtterance });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      speechSynthesis: {
        getVoices: () => [fakeVoice],
        speak: (u) => { activeUtterance = u; },
        cancel: () => { activeUtterance?.onerror?.({ error: "canceled" }); },
      },
    },
  });
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: origWindow });
    if (origUtterance === undefined) delete globalThis.SpeechSynthesisUtterance;
    else Object.defineProperty(globalThis, "SpeechSynthesisUtterance", { configurable: true, writable: true, value: origUtterance });
  });

  const player = new SpeechPlayer(
    {},
    () => "",
    { onSentence: () => undefined, onIdle: () => undefined, onProblem: (msg) => problems.push(msg) },
    "none",
    () => "en",
  );
  player.enqueue("Allow this action?", "en");
  await new Promise((r) => setTimeout(r, 20));
  player.stop();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(problems, []);
});

test("inline permissions reuse the displayed choice, reset between scopes and support Settings revocation", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings", pretendToBeVisual: true });
  for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLButtonElement", "HTMLFormElement", "HTMLInputElement", "Node", "Event", "getComputedStyle", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { PendingPermission } = await import("../src/features/chat/DispatchPermissions.tsx");
  const { SavedPermissions } = await import("../src/features/settings/SavedPermissions.tsx");
  const { api } = await import("../src/lib/api.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { loadCatalog } = await import("../src/locales/index.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  const { applyServerEvent } = await import("../src/lib/events.ts");
  let snapshot;
  const updateCard = (type = "permissions.changed") => applyServerEvent({ type, pendingPermission: snapshot.pending }, useApp.setState, useApp.getState);
  const choices = [];
  t.mock.method(api, "dispatchPermissions", async () => structuredClone(snapshot));
  t.mock.method(api, "decideDispatch", async (permission, action) => {
    choices.push([permission.id, action]);
    if (action === "always") snapshot.saved.push(permission);
    if (action === "revoke") snapshot.saved = snapshot.saved.filter(p => p.id !== permission.id);
    snapshot.pending = null;
    updateCard();
    return { ok: true };
  });
  // Each press comes a second after the last one, so none is taken for a double click.
  let presses = 0;
  const { now } = performance;
  t.mock.method(performance, "now", () => now.call(performance) + presses * 1_000);
  const click = async el => act(async () => { assert.ok(el); presses++; el.click(); });
  for (const locale of ["en", "pt-BR", "bg"]) for (const width of [1280, 360]) {
    await loadCatalog(locale);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: width < 400 ? 350 : 800 });
    const permission = { id: "first", provider: "fixture", purpose: "Conversation", category: "conversation text, tools and results",
      model: "fixture/" + "long".repeat(34), task: "scheduled-fixture" };
    snapshot = { pending: permission, saved: [] };
    await act(async () => {
      useApp.setState(s => ({ settings: { ...s.settings, locale } }));
      updateCard("hello");
      root.render(createElement("main", {}, createElement(PendingPermission), createElement(SavedPermissions)));
    });
    const checkbox = () => document.querySelector("input[type=checkbox]");
    const button = key => [...document.querySelectorAll("button")].find(el => el.textContent === translate(locale, key));
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(checkbox().checked, false);
    assert.ok(document.body.textContent.includes(permission.model));
    assert.ok(document.body.textContent.includes(permission.task));
    await click(checkbox());
    await click(button("disclosure.policy.allow"));
    assert.deepEqual(choices.at(-1), ["first", "always"]);
    assert.equal(checkbox(), null);
    assert.ok(document.body.textContent.includes(permission.model));
    snapshot.pending = { ...permission, id: "second", task: undefined };
    await act(async () => updateCard());
    assert.equal(checkbox().checked, false);
    await click(button("web.permissions.once"));
    assert.deepEqual(choices.at(-1), ["second", "once"]);
    await click(button("sensitive.revoke"));
    assert.deepEqual(choices.at(-1), ["first", "revoke"]);
    assert.ok(document.body.textContent.includes(translate(locale, "dispatch.empty")));
    snapshot.pending = { id: "one-use", provider: "Unswitch", purpose: "Review", category: "Update cart · merchant.example", onceOnly: true };
    await act(async () => updateCard());
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(checkbox(), null);
    assert.ok(document.body.textContent.includes(snapshot.pending.category));
    await click(button("web.permissions.once"));
    assert.deepEqual(choices.at(-1), ["one-use", "once"]);
    // An account change the broker classified shows the whole request and names what Always allow would save.
    snapshot.pending = { id: "change", provider: "Unswitch", purpose: "Review", category: "Account operation · " + "long".repeat(60), onceOnly: true,
      changes: { app: "gmail", list: [{ kind: "write" }, { kind: "send", sensitive: { effect: "sendMail", target: "friend@example.test" } }] } };
    await act(async () => { useApp.setState({ connections: [{ app: "gmail", name: "Gmail", connector: "composio" }] }); updateCard(); });
    assert.ok(document.body.textContent.includes(snapshot.pending.category));
    assert.ok(document.body.textContent.includes(translate(locale, "dispatch.rememberChanges")));
    assert.match(document.body.textContent, /friend@example\.test/);
    assert.equal(checkbox().checked, false);
    const { onceOnly: _once, ...listed } = snapshot.pending;
    await click(checkbox());
    await click(button("disclosure.policy.allow"));
    assert.deepEqual(choices.at(-1), ["change", "always"]);
    snapshot.saved = [{ ...listed, category: "Account changes", account: "#0123456789" }];
    await act(async () => updateCard());
    assert.ok(document.body.textContent.includes("Gmail"));
    assert.match(document.body.textContent, /friend@example\.test/);
    await click(button("sensitive.revoke"));
    assert.deepEqual(choices.at(-1), ["change", "revoke"]);
  }
});

test("a pinned chat shows and changes the receiving provider's choices even when the default is fully trusted", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/chat/fixture", pretendToBeVisual: true });
  for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLButtonElement", "HTMLFormElement", "HTMLInputElement", "Node", "Event", "getComputedStyle", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { ModelPermissionShortcut, ModelContextPermissions } = await import("../src/features/connections/ModelContextPermissions.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { resetUser } = await import("../server/store/db.ts");
  const { modelDisclosureRules } = await import("../server/store/model-context.ts");
  const state = resetUser(LOCAL_USER);
  state.settings.defaultModel = { provider: "fixture-default", id: "default" };
  state.settings.modelDisclosureProvider = "fixture-default";
  state.settings.modelDisclosure = { memory: "allow", files: "allow", tools: "allow", sensitive: "trust" };
  useApp.setState({ settings: structuredClone(state.settings) });
  t.mock.method(globalThis, "fetch", async (url, init) => connectionRoutes.request(String(url).slice(4), init));
  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  await act(async () => root.render(createElement(ModelPermissionShortcut, { provider: "fixture-pinned" })));
  await act(async () => document.querySelector("button").click());
  assert.match(document.body.textContent, /fixture-pinned/);
  assert.equal(document.querySelectorAll('[role=radio][value=ask][aria-checked=true]').length, 5);
  await act(async () => document.querySelector('[role=radio][value=allow]').click());
  assert.equal(modelDisclosureRules(state, "fixture-pinned").memory, "allow");
  assert.equal(modelDisclosureRules(state, "fixture-pinned").sensitive, "ask");
  assert.equal(modelDisclosureRules(state).sensitive, "trust");
  await act(async () => {
    useApp.setState({ settings: structuredClone(state.settings) });
    root.render(createElement(ModelContextPermissions));
  });
  assert.equal(document.querySelector("select").value, "fixture-default");
  assert.equal(document.querySelectorAll('[role=radio][value=allow][aria-checked=true]').length, 3);
  await act(async () => {
    const select = document.querySelector("select");
    select.value = "fixture-pinned";
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  assert.equal(document.querySelectorAll('[role=radio][value=allow][aria-checked=true]').length, 1);
});

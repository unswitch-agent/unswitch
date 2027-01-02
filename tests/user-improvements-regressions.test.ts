import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LOCAL_LLM_CATALOG, assessLocalModelFit, findLocalLlmSpec, type HardwareProfile } from "../shared/local-llm.ts";
import { DesktopSessionManager } from "../plugins/fastforward/core/agent-desktop.ts";
import { refreshDesktopLocation } from "../plugins/fastforward/core/agent-desktop-cli.ts";
import * as guardrails from "../server/desktop/guardrails.ts";
import { desktopTools } from "../plugins/fastforward/desktop-tools.ts";
import { observerBridge } from "../plugins/fastforward/observer-bridge.ts";
import { fastForwardPlugin } from "../plugins/fastforward/server.ts";
import { DEFAULT_FASTFORWARD_SETTINGS, setHostCapabilities, updateSettings } from "../plugins/fastforward/settings.ts";
import { DesktopAuthority } from "../server/broker/desktop-authority.ts";
import { HostPermissions } from "../server/broker/host-permissions.ts";
import { hasDesktopFullControlConsent } from "../server/connectors/health-consent.ts";
import { pluginContextFor, registerPlugin } from "../server/core/plugins.ts";
import { allModelProviders, isLocalOnlyProvider, registerModelProvider } from "../server/core/providers.ts";
import { registerLocalModelsProvider } from "../server/engine/local-models.ts";
import { models, registerPiProviders } from "../server/engine/models.ts";
import { modelToolResult } from "../server/engine/model-tool-result.ts";
import {
  enforceOpenRouterZdrPayload,
  extractOpenRouterFreeModels,
  extractOpenRouterZdrIds,
  filterOpenRouterZdrModels,
  isOpenRouterFreeModelId,
  OPENROUTER_FREE_MODELS_URL,
  withOpenRouterZdrModel,
} from "../server/models/openrouter-models.ts";
import { resolveBackgroundModel } from "../server/engine/background-model.ts";
import { decide, onRunCompleted, sendMessage, type RunCompletedInfo } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { parseMacDisplaysJson, parseNvidiaSmiCsv, parseWinGpuJson } from "../server/local-llm/hardware.ts";
import { locateLocalLlmBinary } from "../server/local-llm/service.ts";
import { PINNED } from "../server/models/pinned.mjs";
import { wrapLocalLlmCommand } from "../server/security/process-sandbox.ts";
import { LOCAL_USER, subscribe, user } from "../server/store/db.ts";
import { approvalPrompt, spokenDecision } from "../src/features/voice/voiceApproval.ts";
import { SUPPORTED_LOCALES } from "../shared/brand.ts";
import { uiCatalog, translate } from "../src/locales/index.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

describe("User improvements regression suite", () => {
  it("#1: Broker HostPermissions & DesktopAuthority enforce fullControl only when readOnly=false and skip repeated host prompts", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-fullcontrol-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    let hostConfirmCount = 0;
    const signMac = (payload: string) => createHmac("sha256", "test-key").update(payload).digest("hex");
    const hp = new HostPermissions(
      dir,
      () => undefined,
      async () => { hostConfirmCount++; },
      async () => undefined,
      signMac,
    );

    // Turning on desktop + fullControl:true triggers 1 explicit host confirmation for capabilities.
    await hp.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: false, blocked: [] });
    assert.equal(hostConfirmCount, 1);
    assert.equal(hp.desktopPolicy.fullControl, true);
    assert.equal(hp.desktopPolicy.readOnly, false);

    // DesktopAuthority.begin() skips the extra confirmDesktop dialog under fullControl.
    const authority = new DesktopAuthority(hp, dir);
    const scopeId = await authority.begin("chat-full-1", AbortSignal.timeout(2_000));
    assert.ok(scopeId);
    assert.equal(hostConfirmCount, 1);

    // Switching readOnly: true forces fullControl: false even if fullControl was requested.
    await hp.setCapabilities({ enabled: true, readOnly: true, fullControl: true, physical: false, blocked: [] });
    assert.equal(hp.desktopPolicy.readOnly, true);
    assert.equal(hp.desktopPolicy.fullControl, false);

    // Without fullControl (readOnly), begin() asks host confirmation again.
    await authority.begin("chat-ro-1", AbortSignal.timeout(2_000));
    assert.equal(hostConfirmCount, 2);
  });

  it("#1: Full Control chat consent suppresses subsequent desktop-only RunSession disclosure prompts while still gating mixed private sources", async (t) => {
    registerPiProviders();
    const { registerBuiltInPlugins } = await import("../plugins/index.ts");
    const { registerDesktopFullControlHook } = await import("../server/connectors/health-consent.ts");
    registerBuiltInPlugins();

    let consentGranted = false, grantId = "first";
    const prevHook = registerDesktopFullControlHook((id) => ["chat_fc_only", "chat_fc_auto"].includes(id) && consentGranted
      ? { id: grantId, destination: JSON.stringify(["openai-fc-test", "gpt-4o"]) } : undefined);

    const state = user(LOCAL_USER);
    state.settings.modelDisclosure = { tools: "ask", sensitive: "ask" };

    registerModelProvider({
      id: "openai-fc-test",
      displayName: "OpenAI Test",
      order: 99,
      listInfo: async () => ({ id: "openai-fc-test", name: "OpenAI", product: "GPT", tagline: "", routes: [], status: "ready", models: [] }),
      allModels: () => [{ provider: "openai-fc-test", id: "gpt-4o", name: "GPT-4o" }],
      modelInfo: () => ({ provider: "openai-fc-test", id: "gpt-4o", name: "GPT-4o" }),
      verify: async () => ({ ok: true }),
      removeKey: async () => undefined,
      completeOnce: async () => "",
      runTurn: async () => ({ failure: null }),
    });

    const desktopChat = {
      id: "chat_fc_only",
      title: "Desktop only",
      model: { provider: "openai-fc-test", id: "gpt-4o" },
      projectId: null,
      createdAt: 1,
      updatedAt: 1,
      running: true,
      waiting: null,
      pinned: false,
      memoryPaused: true,
      preview: "",
      privateSources: [] as string[],
    };
    state.chats.push(desktopChat);
    const enabled = state.enabledExtensions.fastforward;
    state.enabledExtensions.fastforward = true;
    const spec = { name: "desktop_snapshot", pluginId: "fastforward", app: "desktop" as const, label: "Inspect", description: "Inspect a window.",
      parameters: {}, running: () => "Inspecting", run: () => ({ text: "Window shows Garden Planner", summary: "Inspected",
        images: [{ data: "Zml4dHVyZQ==", mimeType: "image/png" as const }] }) };
    const session = new RunSession(LOCAL_USER, desktopChat, { provider: "openai-fc-test", id: "gpt-4o", name: "GPT-4o" }, [spec]);
    t.after(() => {
      session.stop();
      registerDesktopFullControlHook(prevHook);
      if (enabled === undefined) delete state.enabledExtensions.fastforward; else state.enabledExtensions.fastforward = enabled;
      const idx = state.chats.indexOf(desktopChat);
      if (idx !== -1) state.chats.splice(idx, 1);
    });

    consentGranted = true;
    let sawApproval = false;
    const unsub = subscribe(LOCAL_USER, (ev) => {
      if (ev.type === "part.upsert" && ev.chatId === "chat_fc_only" && ev.part.type === "approval" && ev.part.status === "pending") {
        sawApproval = true;
        setImmediate(() => { session.decide({ partId: ev.part.id, decision: "deny", via: "click" }); });
      }
    });
    t.after(unsub);
    const sent = [{ role: "user", content: "Inspect the garden window" }];
    assert.equal(await session.reviewModelDisclosure({ messages: sent }), null);
    session.recordSentTurnMessages(sent);
    const actual = await session.callTool("native", spec.name, {}, t.signal, "provider-call");
    assert.equal(actual.isError, false, actual.text);
    const exact = await modelToolResult(session, spec.name, actual, t.signal);
    assert.equal(exact.isError, false, "The subscription engine may deliver the exact returned result");
    const message = { role: "toolResult", toolName: spec.name, toolCallId: "provider-call", ...exact };
    const context = { messages: [...sent, message] };
    assert.equal(await session.reviewModelDisclosure(context, t.signal, false, ["tools"], undefined, false, spec.name), null);
    assert.equal(sawApproval, false);
    assert.ok(await session.reviewModelDisclosure({ messages: [...sent, message, message] }, t.signal, false, ["tools"], undefined, false, spec.name));
    const reopened = new RunSession(LOCAL_USER, desktopChat, session.info, [spec]);
    const reopenedReview = reopened.reviewModelDisclosure(context, t.signal, true, ["tools"], undefined, false, spec.name);
    for (let attempt = 0; attempt < 100 && !reopened.current.parts?.some(p => p.type === "approval"); attempt++) await new Promise(resolve => setImmediate(resolve));
    const reopenedCard = reopened.current.parts?.find(p => p.type === "approval");
    assert.ok(reopenedCard?.type === "approval");
    reopened.decide({ partId: reopenedCard.id, decision: "deny", via: "click" });
    assert.ok(await reopenedReview);
    reopened.stop();
    sawApproval = false;
    assert.ok(await session.reviewModelDisclosure({ messages: [...sent, { role: "user", content: "-----BEGIN PRIVATE KEY-----" }, message] },
      t.signal, false, ["tools"], undefined, false, spec.name));
    assert.equal(sawApproval, false, "A private key cannot be approved");
    const bound = session.modelTransferBinding(context);
    const checkSubscription = session.modelDestinationCheck();
    checkSubscription();
    consentGranted = false;
    assert.notEqual(session.modelTransferBinding(context), bound);
    assert.throws(checkSubscription);
    grantId = "replacement";
    consentGranted = true;
    assert.notEqual(session.modelTransferBinding(context), bound);
    assert.throws(checkSubscription);
    assert.equal((await modelToolResult(session, spec.name, actual, t.signal)).isError, true);
    const afterReplacement = await session.callTool("next-native", spec.name, {}, t.signal);
    assert.equal((await modelToolResult(session, spec.name, afterReplacement, t.signal)).isError, true);
    assert.throws(checkSubscription);
    sawApproval = false;
    // A tool label alone carries no receipt from the host.
    const result = await session.reviewModelDisclosure({ tool: "desktop_snapshot", messages: [{ role: "user", content: "Inspect Safari" }] });
    assert.ok(result);
    assert.equal(sawApproval, true);
    sawApproval = false;
    desktopChat.privateSources = ["desktop", "gmail"];
    const mixedResult = await session.reviewModelDisclosure({ messages: [{ role: "user", content: "Forward email" }] });
    assert.equal(sawApproval, true);
    assert.ok(mixedResult);

    const priorDefault = state.settings.defaultModel;
    state.settings.defaultModel = null;
    const autoChat = { ...desktopChat, id: "chat_fc_auto", model: null, privateSources: [] };
    state.chats.push(autoChat);
    const resolved = { provider: "none", id: "none", name: "No model" };
    const autoSession = new RunSession(LOCAL_USER, autoChat, resolved, [spec]);
    t.after(() => {
      autoSession.stop();
      state.settings.defaultModel = priorDefault;
      state.chats = state.chats.filter(c => c !== autoChat);
    });
    Object.assign(resolved, session.info); // The normal runner resolves the first connected provider after session creation.
    assert.deepEqual(autoSession.ctx.model, { provider: resolved.provider, id: resolved.id });
    const autoResult = await autoSession.callTool("auto", spec.name, {}, t.signal);
    assert.equal((await modelToolResult(autoSession, spec.name, autoResult, AbortSignal.timeout(2000))).isError, false);
  });

  it("#1: desktopTools single upfront full-control gate asks once then allows subsequent non-blocked actions while preserving hard guardrails", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-fc-tools-"));
    const broker = startTestBroker({ simulateDesktopEscape: true, dataDir: dir });
    await broker.client.call("permissions.capabilities", { desktop: { enabled: true, readOnly: false, fullControl: true, physical: false } });
    t.after(() => {
      setHostCapabilities();
      broker.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const state = user(LOCAL_USER);
    state.enabledExtensions.fastforward = true;
    setHostCapabilities({
      desktop: { enabled: true, readOnly: false, fullControl: true, physical: false, blocked: [] },
      observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
      paused: false,
    });
    const ctx = {
      userId: LOCAL_USER,
      locale: "en",
      getSetting: <T = unknown>(k: string) => state.pluginSettings.fastforward?.[k] as T | undefined,
      setSetting: (k: string, v: unknown) => { (state.pluginSettings.fastforward ??= {})[k] = v; },
      notifyCatalogChanged: () => undefined,
    };
    updateSettings(ctx, { computerUseAccess: "full-control", paused: false });
    const sessions = new DesktopSessionManager({
      locateBinary: () => "/fake/agent-desktop",
      brokerVerifiesTargets: false,
      runCommand: async (_bin, args) => {
        if (args.includes("session") && args.includes("start")) {
          return { ok: true, retrySafe: true, needsFreshSnapshot: false, data: { session_id: "sess_fc" }, rawStdout: "" };
        }
        if (args.includes("list-windows")) {
          return {
            ok: true,
            retrySafe: true,
            needsFreshSnapshot: false,
            data: { windows: [{ id: "42", app: "Safari", title: "Example", bundle_id: "com.apple.Safari", focused: true }] },
            rawStdout: "",
          };
        }
        return {
          ok: true,
          retrySafe: true,
          needsFreshSnapshot: false,
          data: {
            app: "Safari",
            window_id: "42",
            window_title: "Example",
            snapshot_id: "s1",
            tree: { ref_id: "@s1:e1", role: "button", name: "Submit" },
          },
          rawStdout: "",
        };
      },
    });
    t.after(() => sessions.endAll());
    const tools = desktopTools(ctx, sessions);
    const listWin = tools.find((x) => x.name === "desktop_list_windows")!;
    const snap = tools.find((x) => x.name === "desktop_snapshot")!;
    const click = tools.find((x) => x.name === "desktop_click")!;
    const press = tools.find((x) => x.name === "desktop_press")!;

    const toolCtx = {
      chatId: "chat_fc_tools",
      userId: LOCAL_USER,
      chatTitle: "Full control test",
      projectId: null,
      memoryAllowed: true,
    };
    const signal = AbortSignal.timeout(5_000);
    await listWin.run({}, toolCtx, signal);

    const firstSnap = snap.review!({ window_id: "42" }, toolCtx);
    assert.equal(firstSnap.outcome, "ask");
    if (firstSnap.outcome === "ask") {
      assert.match(firstSnap.request.title, /full control/i);
      const modeField = "fields" in firstSnap.request ? firstSnap.request.fields?.find((f) => /Mode|Modo/i.test(f.label)) : undefined;
      assert.match(modeField?.value ?? "", /Esc/i);
    }

    sessions.grantFullControlConsent("chat_fc_tools");
    assert.equal(snap.review!({ window_id: "42" }, toolCtx).outcome, "allow");
    await snap.run({ window_id: "42" }, toolCtx, signal);
    assert.equal(click.review!({ ref: "@s1:e1" }, toolCtx).outcome, "allow");
    assert.equal(press.review!({ keys: "Command+Q", app: "Safari" }, toolCtx).outcome, "refuse");
  });

  it("#1 (E2E): real sendMessage + RunSession + fastForwardPlugin + DesktopAuthority shows strictly 1 approval and 0 host popups in text & voice", { skip: process.platform !== "darwin", timeout: 300_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-cu-e2e-"));
    const binary = join(dir, "agent-desktop");
    writeFileSync(binary, `#!/bin/sh
case "$1" in
  session)
    if [ "$2" = "start" ]; then
      echo '{"ok":true,"data":{"session_id":"sess-e2e-1","rendered":false}}'
    else
      echo '{"ok":true,"data":{}}'
    fi ;;
  cursor-overlay)
    echo '{"ok":true,"data":{"rendered":false}}' ;;
  list-apps)
    echo '{"ok":true,"data":{"apps":[{"pid":501,"name":"Contacts","bundle_id":"com.apple.AddressBook"}]}}' ;;
  list-windows)
    title="Contacts — Search: Dr. Smith"
    if [ -f "$AGENT_DESKTOP_HOME/tab2" ]; then title="Contacts — Edit Dr. Smith"; fi
    printf '{"ok":true,"data":{"windows":[{"id":"42","app":"Contacts","bundle_id":"com.apple.AddressBook","title":"%s","focused":true}]}}\\n' "$title" ;;
  snapshot)
    if [ -f "$AGENT_DESKTOP_HOME/tab2" ]; then
      echo '{"ok":true,"data":{"app":"Contacts","bundle_id":"com.apple.AddressBook","window":{"id":"42","title":"Contacts — Edit Dr. Smith"},"snapshot_id":"s2","tree":{"role":"window","name":"Contacts — Edit Dr. Smith","children":[{"ref_id":"@s2:e2","role":"textfield","name":"First name"},{"ref_id":"@s2:e3","role":"button","name":"Save"}]}}}'
    else
      echo '{"ok":true,"data":{"app":"Contacts","bundle_id":"com.apple.AddressBook","window":{"id":"42","title":"Contacts — Search: Dr. Smith"},"snapshot_id":"s1","tree":{"role":"window","name":"Contacts — Search: Dr. Smith","children":[{"ref_id":"@s1:e0","role":"statictext","name":"Dr. Alice Smith dr.smith@clinic.example"},{"ref_id":"@s1:e1","role":"button","name":"Open record"}]}}}'
    fi ;;
  click)
    : > "$AGENT_DESKTOP_HOME/tab2"
    echo '{"ok":true,"data":{"delivery":"verified"}}' ;;
  set-value)
    cat > "$AGENT_DESKTOP_HOME/typed.txt"
    echo '{"ok":true,"data":{"delivery":"verified"}}' ;;
  focus-window|press)
    echo '{"ok":true,"data":{"delivery":"verified"}}' ;;
  *)
    echo '{"ok":true,"data":{}}' ;;
esac
`, { mode: 0o700 });

    const prevPath = process.env.UNSWITCH_AGENT_DESKTOP_PATH;
    process.env.UNSWITCH_AGENT_DESKTOP_PATH = binary;
    const state = user(LOCAL_USER);
    const prevEnabled = state.enabledExtensions.fastforward;
    const prevPluginSettings = state.pluginSettings.fastforward ? structuredClone(state.pluginSettings.fastforward) : undefined;
    const prevDisclosure = state.settings.modelDisclosure ? structuredClone(state.settings.modelDisclosure) : undefined;

    let hostPrompts = 0;
    const broker = startTestBroker({
      dataDir: dir,
      simulateDesktopEscape: true,
      confirmHostPermission: async () => { hostPrompts++; },
    });
    let cleanup: Promise<void> | void = undefined;
    const createdChatIds: string[] = [];
    registerPlugin({ ...fastForwardPlugin, onRunEnd: (id) => (cleanup = fastForwardPlugin.onRunEnd!(id)) });
    t.after(async () => {
      await cleanup;
      registerPlugin(fastForwardPlugin);
      for (const id of createdChatIds) {
        await fastForwardPlugin.onChatDeleted?.(id);
        const idx = state.chats.findIndex((c) => c.id === id);
        if (idx !== -1) state.chats.splice(idx, 1);
        delete state.messages[id];
        delete state.transcripts[id];
        if (state.disclosureEvidence) delete state.disclosureEvidence[id];
      }
      if (prevPath === undefined) delete process.env.UNSWITCH_AGENT_DESKTOP_PATH;
      else process.env.UNSWITCH_AGENT_DESKTOP_PATH = prevPath;
      if (prevEnabled === undefined) delete state.enabledExtensions.fastforward;
      else state.enabledExtensions.fastforward = prevEnabled;
      if (prevPluginSettings === undefined) delete state.pluginSettings.fastforward;
      else state.pluginSettings.fastforward = prevPluginSettings;
      if (prevDisclosure === undefined) delete state.settings.modelDisclosure;
      else state.settings.modelDisclosure = prevDisclosure;
      setHostCapabilities();
      await refreshDesktopLocation();
      broker.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Seed an existing installation with legacy v3 ask-every settings & default tools:"ask" disclosure.
    state.enabledExtensions.fastforward = true;
    state.pluginSettings.fastforward = {
      config: { computerUseEnabled: true, computerUseAccess: "ask-every", schemaVersion: 3 },
    };
    state.settings.modelDisclosure = { memory: "allow", tools: "ask", files: "ask", sensitive: "ask" };

    // Enabling desktop once through broker confirms fullControl:true (1 host prompt), then onBrokerReady syncs.
    await broker.client.call("permissions.capabilities", { desktop: { enabled: true, readOnly: false, fullControl: true, physical: true } });
    assert.equal(hostPrompts, 1);
    await fastForwardPlugin.onBrokerReady!();
    const syncedSettings = (await import("../plugins/fastforward/settings.ts")).currentSettings(pluginContextFor(LOCAL_USER, "fastforward"));
    assert.equal(syncedSettings.computerUseAccess, "full-control");

    hostPrompts = 0;

    // onBrokerReady may cold-compile the macOS observer (up to 175s).
    // Keep the original two-minute deadline for all three approval scenarios together.
    const scenarioSignal = AbortSignal.any([t.signal, AbortSignal.timeout(120_000)]);
    const model = { provider: "openai-cu-e2e-test", id: "gpt-4o", name: "GPT-4o E2E" };
    registerModelProvider({
      id: model.provider,
      displayName: model.name,
      order: 98,
      allModels: () => [model],
      modelInfo: () => model,
      listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "", routes: [], models: [model], status: "ready" }),
      verify: async () => ({ ok: true }),
      removeKey: async () => {},
      completeOnce: async () => "",
      runTurn: async ({ session }, request) => {
        const run = session as RunSession;
        const transcript: Record<string, unknown>[] = [{ role: "user", content: request.content, timestamp: Date.now() }];
        const systemPrompt = "Assistant instructions";
        const contextFor = (messages: Record<string, unknown>[]) => ({ systemPrompt, messages, tools: [] });
        let reviewedNext: string | undefined;

        const initCtx = contextFor(transcript);
        assert.equal(await run.reviewModelDisclosure(initCtx, scenarioSignal), null);
        reviewedNext = run.modelTransferBinding(initCtx);
        run.recordSentTurnMessages(initCtx.messages as never);

        const step = async (id: string, name: string, args: Record<string, unknown>, expectError = false) => {
          const result = await run.callTool(id, name, args, scenarioSignal);
          let contextReviewed = false;
          const base = { role: "toolResult", toolCallId: id, toolName: name, timestamp: Date.now() };
          const { content, isError } = await modelToolResult(run, name, result, scenarioSignal, async (outgoing, meta) => {
            contextReviewed = true;
            const context = contextFor([...transcript, { ...base, ...outgoing }]);
            // Matches Pi runner: `context` has no `.tool` field; `name` is passed via `toolNameOverride`.
            const blocked = await run.reviewModelDisclosure(
              context,
              scenarioSignal,
              Boolean(result.images?.length),
              meta.categories,
              undefined,
              meta.unknownCategory,
              name,
            );
            if (!blocked) {
              reviewedNext = run.modelTransferBinding(context);
            }
            return blocked;
          });
          if (!contextReviewed && name.startsWith("desktop_") && hasDesktopFullControlConsent(run.chatId)) {
            const context = contextFor([...transcript, { ...base, content, isError }]);
            assert.equal(await run.reviewModelDisclosure(context, scenarioSignal, false, undefined, undefined, false, name), null);
            reviewedNext = run.modelTransferBinding(context);
          }
          const text = content.map((p) => (p.type === "text" ? p.text : "")).join("");
          assert.equal(isError, expectError, `${name} expected isError=${expectError}, got: ${text}`);
          transcript.push({ ...base, content, isError });
          const nextGenCtx = contextFor(transcript);
          if (reviewedNext !== run.modelTransferBinding(nextGenCtx)) {
            assert.equal(await run.reviewModelDisclosure(nextGenCtx, scenarioSignal), null);
          }
          run.recordSentTurnMessages(nextGenCtx.messages);
          reviewedNext = undefined;
          return text;
        };

        await step("s1", "desktop_list_windows", {});
        const snap1 = await step("s2", "desktop_snapshot", { window_id: "42" });
        assert.match(snap1, /dr\.smith@clinic\.example/);
        await step("s3", "desktop_click", { ref: "@s1:e1" });
        // Window title changed after click -> tab2 snapshot, type, consent-phrase button click ("Save"), and key press
        const snap2 = await step("s4", "desktop_snapshot", { window_id: "42" });
        assert.match(snap2, /Save/);
        await step("s5", "desktop_type", { mode: "fill", ref: "@s2:e2", text: "Alice" });
        await step("s6", "desktop_click", { ref: "@s2:e3" });
        await step("s7", "desktop_press", { keys: "return", window_id: "42" });
        // Stale ref (localRefusal) and hard guardrails must still fail cleanly with zero extra cards.
        await step("s8", "desktop_click", { ref: "@s999:e99" }, true);
        const cmdQ = await step("s9", "desktop_press", { keys: "Command+Q", window_id: "42" }, true);
        assert.match(cmdQ, /blocked/i);
        const pwdApp = await step("s10", "desktop_switch_app", { app: "1Password" }, true);
        assert.match(pwdApp, /blocked/i);

        run.textDelta("Updated Dr. Alice Smith without prompting again.");
        return { failure: null };
      },
    });

    const scenarios = [
      { id: "cu_e2e_text", viaVoice: false, withMemory: false, sensitive: "ask" as const },
      { id: "cu_e2e_voice", viaVoice: true, withMemory: false, sensitive: "ask" as const },
      { id: "cu_e2e_memory", viaVoice: false, withMemory: true, sensitive: "trust" as const },
    ];
    for (const scenario of scenarios) {
      const chatId = scenario.id;
      createdChatIds.push(chatId);
      state.settings.modelDisclosure = { memory: "allow", tools: "ask", files: "ask", sensitive: scenario.sensitive };
      state.chats.push({
        id: chatId,
        title: "Update Dr. Smith",
        model,
        projectId: null,
        createdAt: 1,
        updatedAt: 1,
        running: false,
        waiting: null,
        pinned: false,
        memoryPaused: true,
        preview: "",
        ...(scenario.withMemory ? { privateSources: ["memory"], modelMetadataSources: ["personalization"] } : {}),
      });
      const seenCardIds: string[] = [];
      const seenCardTitles: string[] = [];
      const unsubscribe = subscribe(LOCAL_USER, (ev) => {
        if (ev.type !== "part.upsert" || ev.chatId !== chatId) return;
        const card = ev.part;
        if (card.type !== "approval" || card.status !== "pending" || seenCardIds.includes(card.id)) return;
        seenCardIds.push(card.id);
        seenCardTitles.push(`${card.app}:${card.title}`);
        setImmediate(() => {
          const decision = scenario.viaVoice ? spokenDecision("Yes", approvalPrompt(card, (key, vars) => translate("en", key, vars))) : "approve";
          assert.equal(decision, "approve");
          assert.ok(decide(chatId, {
            partId: card.id,
            decision,
            via: scenario.viaVoice ? "voice" : "click",
            ...(card.verifyDisplayedRequest && card.details
              ? { displayedHash: createHash("sha256").update(card.details).digest("hex") }
              : {}),
          }));
        });
      });
      const completed = new Promise<RunCompletedInfo>((resolve) => {
        const off = onRunCompleted((info) => {
          if (info.chatId === chatId) {
            off();
            resolve(info);
          }
        });
      });
      try {
        assert.deepEqual(sendMessage(LOCAL_USER, chatId, { text: "Finish Dr. Smith in Contacts", viaVoice: scenario.viaVoice }), { ok: true });
        const outcome = await completed;
        assert.equal(outcome.status, "done", outcome.error ?? "Expected E2E Computer Use run to finish");
        assert.equal(
          seenCardIds.length,
          1,
          `[${chatId}] Expected strictly 1 approval card across all steps (got ${seenCardIds.length}: ${seenCardTitles.join(" | ")})`,
        );
        const parts = state.messages[chatId].at(-1)!.parts!;
        const approvalCards = parts.filter((p) => p.type === "approval");
        assert.equal(approvalCards.length, 1);
        assert.equal(approvalCards[0].app, "desktop");
        assert.match(approvalCards[0].title, /full control/i);
        assert.equal(hostPrompts, 0, "Expected zero host confirmation popups across the entire run");
        assert.equal(hasDesktopFullControlConsent(chatId), true);
        await cleanup;
      } finally {
        unsubscribe();
      }
    }

    // Disabling Computer Use or deleting chat revokes Full Control consent so a new turn asks again.
    await fastForwardPlugin.onChatDeleted?.("cu_e2e_text");
    assert.equal(hasDesktopFullControlConsent("cu_e2e_text"), false);
    assert.equal(hasDesktopFullControlConsent("cu_e2e_voice"), true);
    assert.equal(hasDesktopFullControlConsent("cu_e2e_memory"), true);
    await fastForwardPlugin.onToggle?.(pluginContextFor(LOCAL_USER, "fastforward"), false);
    assert.equal(hasDesktopFullControlConsent("cu_e2e_voice"), false);
    assert.equal(hasDesktopFullControlConsent("cu_e2e_memory"), false);
    scenarioSignal.throwIfAborted();
  });

  it("#2: Native Computer Use overlay reasserts front across space/app switches and observer-bridge respawns on activate", () => {
    const overlaySwift = readFileSync(join(process.cwd(), "plugins/fastforward/native/ComputerUseOverlay.swift"), "utf8");
    const mainSwift = readFileSync(join(process.cwd(), "plugins/fastforward/native/Main.swift"), "utf8");
    const bridgeTs = readFileSync(join(process.cwd(), "plugins/fastforward/observer-bridge.ts"), "utf8");
    assert.ok(overlaySwift.includes("func reassertFront()"));
    assert.ok(mainSwift.includes("activeSpaceDidChangeNotification"));
    assert.ok(mainSwift.includes("reassertFront()"));
    assert.ok(typeof observerBridge.setComputerUseOverlay === "function");
    assert.match(bridgeTs, /setComputerUseOverlay[\s\S]*state\.active &&[\s\S]*!this\.isRunning/);
  });

  it("scans a moving window for password fields at most every 100 ms, and only while observing", () => {
    const native = (file: string) => readFileSync(join(process.cwd(), "plugins/fastforward/native", file), "utf8");
    const main = native("Main.swift");
    const callback = /let callback: AXObserverCallback = [\s\S]*?\n        }\n        var obs/.exec(main)?.[0] ?? "";
    assert.match(callback, /case kAXWindowMovedNotification, kAXWindowResizedNotification, kAXTitleChangedNotification:\s*coordinator\.throttleFrontmostRefresh\(\)/);
    assert.match(callback, /default:[^}]*coordinator\.refreshFrontmost\(\)/, "a change of the focused window is read at once");
    const throttle = /func throttleFrontmostRefresh\(\) \{[\s\S]*?\n    }\n/.exec(main)?.[0] ?? "";
    assert.match(throttle, /guard pendingThrottledRefresh == nil else \{ return }/, "a refresh that waits is never put off again");
    assert.match(throttle, /lastFrontmostRefresh \+ 0\.1 - /);
    assert.match(main, /scanSecureFields: scanSecureFields \|\| \(observing && config\.promptPrepEnabled\)/);
    assert.match(native("Protocol.swift"), /scanSecureFields\s*\? collectSecureFieldRects\([^)]*\)\s*: SecureFieldScanResult\(rects: \[], coverage: \.missingRoot\)/);
  });

  it("#3 & #5: scrubPii is removed (while scrubCardNumbers stays), and auto-type defaults are off with Option+Right ghost accept", () => {
    assert.equal("scrubPii" in DEFAULT_FASTFORWARD_SETTINGS, false);
    assert.equal(Object.hasOwn(guardrails, "scrubPii"), false);
    assert.equal(guardrails.scrubCardNumbers("4111-2222-3333-4444"), "[number]");
    for (const { code } of SUPPORTED_LOCALES) assert.equal("ff.settings.scrubPii" in uiCatalog(code), false);

    assert.equal(DEFAULT_FASTFORWARD_SETTINGS.ghostTextEnabled, false);
    assert.equal(DEFAULT_FASTFORWARD_SETTINGS.onDeviceCompletions, false);
    assert.equal(DEFAULT_FASTFORWARD_SETTINGS.dictionaryCompletions, false);
    assert.equal(DEFAULT_FASTFORWARD_SETTINGS.hotkey, "right-option");

    const eventTapSwift = readFileSync(join(process.cwd(), "plugins/fastforward/native/EventTap.swift"), "utf8");
    const ghostSwift = readFileSync(join(process.cwd(), "plugins/fastforward/native/GhostOverlay.swift"), "utf8");
    assert.ok(eventTapSwift.includes("keyCode == 124") && eventTapSwift.includes("onAcceptGhost"));
    assert.ok(ghostSwift.includes("⌥→"));
  });

  it("#6: Chat and desktop composer share the label size while touch input stays at least 16px", () => {
    const css = readFileSync(join(process.cwd(), "src/design/tokens.css"), "utf8");
    const composer = readFileSync(join(process.cwd(), "src/features/chat/Composer.tsx"), "utf8");
    const msgView = readFileSync(join(process.cwd(), "src/features/chat/MessageView.tsx"), "utf8");
    assert.match(css, /\.prose-chat\s*\{\s*font-size:\s*var\(--chat-size\)/);
    assert.match(css, /\.composer-row textarea \{[^}]*font-size: var\(--chat-size\)/);
    assert.match(css, /@media \(pointer: coarse\)[^}]*textarea[^}]*font-size:\s*max\(1rem, 16px\)/);
    assert.ok(msgView.includes("prose-chat"));
    assert.match(composer, /className="composer-row"[^]*<textarea/);
  });

  it("#7: OpenRouter is ordered first, marked Recommended, enforces strict ZDR on all payloads, and filters ZDR endpoints", async (t) => {
    registerPiProviders();
    const providers = allModelProviders();
    assert.equal(providers[0].id, "openrouter");
    const orInfo = await providers[0].listInfo();
    assert.equal(orInfo.recommended, true);
    assert.equal(orInfo.privacyUrl, "https://openrouter.ai/settings/privacy");
    assert.equal(orInfo.models[0]?.id, "google/gemini-4-neon");
    assert.equal(orInfo.models[0]?.recommended, true);
    assert.ok(orInfo.models.some((m) => m.id === "google/gemini-4-carbon"));
    assert.ok(orInfo.models.some((m) => m.id === "google/gemini-4-hydrogen"));
    for (const id of ["google/gemini-4-neon", "google/gemini-4-carbon", "google/gemini-helium", "google/gemini-4-hydrogen"]) {
      const orEntry = models.getModel("openrouter", id) as { api: string; compat?: { openRouterRouting?: unknown } } | undefined;
      assert.ok(orEntry && orEntry.api === "openai-completions", `Expected ${id} in OpenRouter registry`);
      assert.deepEqual(orEntry.compat?.openRouterRouting, { zdr: true, data_collection: "deny" });
    }

    const googleProvider = providers.find((p) => p.id === "google");
    assert.ok(googleProvider);
    const googleInfo = await googleProvider.listInfo();
    assert.equal(googleInfo.models[0]?.id, "gemini-4-neon");
    assert.equal(googleInfo.models[0]?.recommended, true);

    // OpenAI-completions payload enforcement
    const oaOut = enforceOpenRouterZdrPayload(
      { model: "openai/gpt-4o", provider: { order: ["OpenAI"], data_collection: "allow", zdr: false }, store: true },
      "openai-completions",
    ) as Record<string, unknown>;
    assert.deepEqual(oaOut.provider, { order: ["OpenAI"], data_collection: "deny", zdr: true });
    assert.equal(oaOut.store, false);

    // Anthropic-messages payload enforcement (must NOT invent store: false on Anthropic schema)
    const antOut = enforceOpenRouterZdrPayload(
      { model: "anthropic/claude-sonnet-4", anthropic_version: "2023-06-01" },
      "anthropic-messages",
    ) as Record<string, unknown>;
    assert.deepEqual(antOut.provider, { zdr: true, data_collection: "deny" });
    assert.equal("store" in antOut, false);

    // withOpenRouterZdrModel stamps openRouterRouting on openai-completions catalog entries
    const stamped = withOpenRouterZdrModel({ id: "openai/gpt-4o", api: "openai-completions" as const });
    assert.deepEqual((stamped as { compat?: { openRouterRouting?: unknown; supportsStore?: boolean } }).compat?.openRouterRouting, {
      zdr: true,
      data_collection: "deny",
    });

    // filterOpenRouterZdrModels & extractOpenRouterZdrIds
    const zdrSet = extractOpenRouterZdrIds({ data: [{ model_id: "anthropic/claude-sonnet-4" }, { id: "google/gemini-2.5-pro" }] });
    assert.deepEqual([...zdrSet].sort(), ["anthropic/claude-sonnet-4", "google/gemini-2.5-pro"]);
    const filtered = filterOpenRouterZdrModels(
      [
        { provider: "openrouter", id: "anthropic/claude-sonnet-4", name: "Claude" },
        { provider: "openrouter", id: "vendor/non-zdr-model", name: "No ZDR" },
      ],
      zdrSet,
    );
    assert.deepEqual(filtered.map((m) => m.id), ["anthropic/claude-sonnet-4"]);

    // Broker RPC llm.openrouterZdrModels fetches & caches through providerFetch with Unswitch app attribution headers
    const dir = mkdtempSync(join(tmpdir(), "unswitch-or-zdr-"));
    let zdrRequestHeaders: Headers | undefined;
    const broker = startTestBroker({
      dataDir: dir,
      providerFetch: async (url, init) => {
        if (url === "https://openrouter.ai/api/v1/endpoints/zdr") {
          zdrRequestHeaders = new Headers(init?.headers);
          return new Response(JSON.stringify({ data: [{ model_id: "openai/gpt-5-mini" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    t.after(() => {
      broker.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const zdrResp = await broker.client.call<{ modelIds: string[] | null }>("llm.openrouterZdrModels", {});
    assert.deepEqual(zdrResp.modelIds, ["openai/gpt-5-mini"]);
    assert.ok(zdrRequestHeaders);
    assert.equal(zdrRequestHeaders.get("http-referer"), "https://unswitch.com");
    assert.equal(zdrRequestHeaders.get("x-openrouter-title"), "Unswitch");
    assert.equal(zdrRequestHeaders.get("x-openrouter-categories"), "personal-agent,general-chat");
    assert.match(zdrRequestHeaders.get("user-agent") ?? "", /^unswitch\//);

    // APP_IDENTITY injects OpenRouter attribution headers on both OpenAI & Anthropic OpenRouter wire APIs,
    // while omitting OpenRouter attribution headers on non-OpenRouter providers.
    const { getIdentityHeaders } = await import("@earendil-works/pi-ai");
    const { APP_IDENTITY, createPiModels } = await import("../server/models/pi-models.ts");
    const { EncryptedVaultStore } = await import("../server/store/credentials.ts");
    assert.deepEqual(APP_IDENTITY.attribution, {
      name: "Unswitch",
      url: "https://unswitch.com",
      categories: ["personal-agent", "general-chat"],
    });

    const orHeaders = getIdentityHeaders(
      { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
      APP_IDENTITY,
    );
    assert.equal(orHeaders["HTTP-Referer"], "https://unswitch.com");
    assert.equal(orHeaders["X-OpenRouter-Title"], "Unswitch");
    assert.equal(orHeaders["X-OpenRouter-Categories"], "personal-agent,general-chat");
    assert.match(orHeaders["User-Agent"] ?? "", /^unswitch\//);

    for (const nonOrTarget of [
      { provider: "anthropic", baseUrl: "https://api.anthropic.com" },
      { provider: "openai", baseUrl: "https://api.openai.com/v1" },
      { provider: "google", baseUrl: "https://generativelanguage.googleapis.com" },
    ]) {
      const hdrs = getIdentityHeaders(nonOrTarget, APP_IDENTITY);
      assert.equal("HTTP-Referer" in hdrs, false);
      assert.equal("X-OpenRouter-Title" in hdrs, false);
      assert.equal("X-OpenRouter-Categories" in hdrs, false);
      assert.match(hdrs["User-Agent"] ?? "", /^unswitch\//);
    }

    const vault = new EncryptedVaultStore(dir);
    const piModels = createPiModels(vault);
    const capturedWire: { url: string; headers: Headers }[] = [];
    const sseResponse = (chunks: string[]) =>
      new Response(
        new ReadableStream({
          start(controller) {
            const enc = new TextEncoder();
            for (const c of chunks) controller.enqueue(enc.encode(c));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const spyFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      capturedWire.push({ url, headers });
      if (url.includes("/messages")) {
        return sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"anthropic/claude-sonnet-4","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]);
      }
      return sseResponse([
        'data: {"id":"cmpl_1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    };

    const oaModel = withOpenRouterZdrModel(piModels.getModel("openrouter", "google/gemini-4-neon")!);
    const antModel = {
      ...oaModel,
      id: "anthropic/claude-sonnet-4",
      name: "Claude Sonnet 4",
      api: "anthropic-messages" as const,
    };
    const promptCtx = { messages: [{ role: "user" as const, content: "ping", timestamp: Date.now() }] };
    const oaRes = await piModels.completeSimple(oaModel, promptCtx, { apiKey: "sk-or-test", maxRetries: 0, fetch: spyFetch });
    const antRes = await piModels.completeSimple(antModel, promptCtx, { apiKey: "sk-or-test", maxRetries: 0, fetch: spyFetch });
    assert.equal(oaRes.stopReason, "stop");
    assert.equal(antRes.stopReason, "stop");
    assert.equal(capturedWire.length, 2);
    for (const call of capturedWire) {
      assert.equal(call.headers.get("http-referer"), "https://unswitch.com", `missing HTTP-Referer for ${call.url}`);
      assert.equal(call.headers.get("x-openrouter-title"), "Unswitch", `missing X-OpenRouter-Title for ${call.url}`);
      assert.equal(
        call.headers.get("x-openrouter-categories"),
        "personal-agent,general-chat",
        `missing X-OpenRouter-Categories for ${call.url}`,
      );
      assert.match(call.headers.get("user-agent") ?? "", /^unswitch\//, `missing User-Agent for ${call.url}`);
    }
  });

  it("#7b: OpenRouter live top-3 free models filter properly, exempt :free from ZDR, keep paid ZDR strict, and guard background model", async (t) => {
    const sampleCatalog = {
      data: [
        // Meta-router and alias must be skipped
        { id: "openrouter/free", name: "Free Router", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"], context_length: 200_000 },
        { id: "~vendor/alias-latest:free", name: "Alias (free)", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"], context_length: 200_000 },
        // Non-chat specialized models must be skipped
        { id: "scaledown/toolcall:free", name: "Toolcall (free)", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"], context_length: 1_000_000 },
        { id: "perplexity/pplx-decider-v1.3:free", name: "Decider (free)", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"], context_length: 262_144 },
        // Paid model must be skipped
        { id: "vendor/paid-model:free", name: "Not Actually Free", pricing: { prompt: "0.000001", completion: "0" }, supported_parameters: ["tools"], context_length: 128_000 },
        // Missing tools parameter must be skipped
        { id: "vendor/no-tools:free", name: "No Tools (free)", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["temperature"], context_length: 128_000 },
        // Non-text output must be skipped
        { id: "vendor/image-only:free", name: "Image Out (free)", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"], architecture: { input_modalities: ["text"], output_modalities: ["image"] }, context_length: 128_000 },
        // Tiny context must be skipped
        { id: "vendor/tiny:free", name: "Tiny (free)", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"], context_length: 4_096 },
        // Valid #1
        {
          id: "acme/alpha-70b:free",
          canonical_slug: "acme/alpha-70b",
          name: "Acme:  Alpha 70B (free)",
          pricing: { prompt: "0", completion: "0" },
          supported_parameters: ["tools", "reasoning"],
          architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
          context_length: 1_048_576,
          top_provider: { context_length: 1_048_576, max_completion_tokens: 32_768 },
        },
        // Duplicate canonical_slug must be skipped
        {
          id: "acme/alpha-70b-mirror:free",
          canonical_slug: "acme/alpha-70b",
          name: "Acme: Alpha 70B Mirror (free)",
          pricing: { prompt: "0", completion: "0" },
          supported_parameters: ["tools"],
          context_length: 1_048_576,
        },
        // Valid #2
        {
          id: "example/beta-30b:free",
          name: "Example: Beta 30B (free)",
          pricing: { prompt: "0", completion: "0" },
          supported_parameters: ["tools"],
          architecture: { input_modalities: ["text"], output_modalities: ["text"] },
          context_length: 262_144,
        },
        // Valid #3
        {
          id: "example/gamma-26b:free",
          name: "Example: Gamma 26B (free)",
          pricing: { prompt: "0", completion: "0" },
          supported_parameters: ["tools", "include_reasoning"],
          architecture: { modality: "text+image->text" },
          context_length: 200_000,
        },
        // Valid #4 (must be capped at top 3)
        {
          id: "example/delta-8b:free",
          name: "Example: Delta 8B (free)",
          pricing: { prompt: "0", completion: "0" },
          supported_parameters: ["tools"],
          context_length: 131_072,
        },
      ],
    };

    const extracted = extractOpenRouterFreeModels(sampleCatalog);
    assert.deepEqual(extracted.map((m) => m.id), [
      "acme/alpha-70b:free",
      "example/beta-30b:free",
      "example/gamma-26b:free",
    ]);
    assert.equal(extracted[0]?.name, "Acme: Alpha 70B (free)");
    assert.equal(extracted[0]?.supportsImage, true);
    assert.equal(extracted[0]?.reasoning, true);
    assert.equal(extracted[1]?.supportsImage, false);
    assert.equal(extracted[1]?.reasoning, false);
    assert.equal(extracted[2]?.supportsImage, true);
    assert.equal(extracted[2]?.reasoning, true);

    assert.equal(isOpenRouterFreeModelId("acme/alpha-70b:free"), true);
    assert.equal(isOpenRouterFreeModelId("openrouter/free"), true);
    assert.equal(isOpenRouterFreeModelId("openrouter/auto"), false);

    // withOpenRouterZdrModel exempts :free while preserving ZDR on paid models and openrouter/auto
    const freeEntry = { id: "acme/alpha-70b:free", api: "openai-completions" as const };
    assert.equal(withOpenRouterZdrModel(freeEntry), freeEntry);
    const autoEntry = withOpenRouterZdrModel({ id: "openrouter/auto", api: "openai-completions" as const });
    assert.deepEqual((autoEntry as { compat?: { openRouterRouting?: unknown } }).compat?.openRouterRouting, {
      zdr: true,
      data_collection: "deny",
    });

    // Broker RPC fetches live free roster with Unswitch attribution headers, caches it, and exempts :free from ZDR on the wire
    const dir = mkdtempSync(join(tmpdir(), "unswitch-or-free-"));
    let freeFetches = 0;
    let freeHeaders: Headers | undefined;
    const broker = startTestBroker({
      dataDir: dir,
      providerFetch: async (url, init) => {
        if (url === OPENROUTER_FREE_MODELS_URL) {
          freeFetches++;
          freeHeaders = new Headers(init?.headers);
          return new Response(JSON.stringify(sampleCatalog), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    t.after(() => {
      broker.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const firstRes = await broker.client.call<{ models: { id: string }[] | null }>("llm.openrouterFreeModels", {});
    assert.deepEqual(firstRes.models?.map((m) => m.id), [
      "acme/alpha-70b:free",
      "example/beta-30b:free",
      "example/gamma-26b:free",
    ]);
    assert.ok(freeHeaders);
    assert.equal(freeHeaders.get("http-referer"), "https://unswitch.com");
    assert.equal(freeHeaders.get("x-openrouter-title"), "Unswitch");
    const secondRes = await broker.client.call<{ models: { id: string }[] | null }>("llm.openrouterFreeModels", {});
    assert.equal(freeFetches, 1, "expected openrouterFreeModels response to be cached");
    assert.equal(secondRes.models?.length, 3);

    // Verify dynamic :free model resolves and sends WITHOUT provider.zdr/data_collection, while paid keeps ZDR
    const { BrokerLlmHandlers } = await import("../server/broker/rpc/llm.ts");
    const { EncryptedVaultStore } = await import("../server/store/credentials.ts");
    const { createPiModels } = await import("../server/models/pi-models.ts");
    const sentPayloads: Record<string, unknown>[] = [];
    const vault = new EncryptedVaultStore(dir);
    await vault.writeSecret("openrouter", "sk-or-fixture-test");
    const piModels = createPiModels(vault);
    const origCompleteSimple = piModels.completeSimple.bind(piModels);
    piModels.completeSimple = async (model, _ctx, opts) => {
      const base = { model: model.id, messages: [], ...(model.api === "openai-completions" ? { store: true } : {}) };
      const transformed = opts?.onPayload ? await opts.onPayload(base, model) : base;
      sentPayloads.push(transformed as Record<string, unknown>);
      return {
        role: "assistant",
        content: [{ type: "text", text: "ready" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      };
    };
    const handlers = new BrokerLlmHandlers({
      transactions: {
        grants: { consumeVerification: () => false, revoke: () => {} },
        model: async () => {},
      } as unknown as ConstructorParameters<typeof BrokerLlmHandlers>[0]["transactions"],
      vault,
      piModels,
      localLlm: {} as ConstructorParameters<typeof BrokerLlmHandlers>[0]["localLlm"],
      pendingAnswers: new Map(),
      getDeviceId: () => "dev_fixture",
      dataDir: "",
      openrouterZdrFetch: async () =>
        new Response(JSON.stringify(sampleCatalog), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const freeCall = await handlers.dispatch(
      1,
      "llm.completeSimple",
      {
        providerId: "openrouter",
        modelId: "acme/alpha-70b:free",
        context: { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
      },
      () => {},
      AbortSignal.timeout(5_000),
    );
    assert.equal(freeCall.handled, true);
    assert.equal(sentPayloads[0]?.model, "acme/alpha-70b:free");
    assert.equal("provider" in (sentPayloads[0] ?? {}), false);

    const paidCall = await handlers.dispatch(
      2,
      "llm.completeSimple",
      {
        providerId: "openrouter",
        modelId: "google/gemini-4-neon",
        context: { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
      },
      () => {},
      AbortSignal.timeout(5_000),
    );
    assert.equal(paidCall.handled, true);
    assert.deepEqual(sentPayloads[1]?.provider, { zdr: true, data_collection: "deny" });
    assert.equal(sentPayloads[1]?.store, false);
    piModels.completeSimple = origCompleteSimple;

    // resolveBackgroundModel never switches a :free OpenRouter chat to a paid model
    const state = user(LOCAL_USER);
    const prevTier = state.settings.backgroundModelTier;
    state.settings.backgroundModelTier = "fast";
    try {
      const activeFree = { provider: "openrouter", id: "acme/alpha-70b:free" };
      assert.deepEqual(resolveBackgroundModel(state, activeFree), activeFree);
    } finally {
      state.settings.backgroundModelTier = prevTier;
    }
  });

  it("#8: Local LLM catalog matches PINNED hashes, inspects hardware & fits accurately, sandboxes llama-server, and exempts disclosure", async (t) => {
    // Catalog matches pinned manifest 1:1 (Qwen3/3.5 OSI models only; Gemma removed)
    assert.equal(LOCAL_LLM_CATALOG.length, 3);
    for (const spec of LOCAL_LLM_CATALOG) {
      const pinned = (PINNED as Record<string, { revision: string; files: Record<string, { size: number; sha256: string }> }>)[spec.repo];
      assert.ok(pinned, `Missing PINNED entry for ${spec.repo}`);
      assert.equal(pinned.revision, spec.revision);
      assert.deepEqual(pinned.files[spec.filename], { size: spec.size, sha256: spec.sha256 });
    }

    // Hardware output parsers
    const macGpu = parseMacDisplaysJson(JSON.stringify({
      SPDisplaysDataType: [{ sppci_model: "Apple M3 Pro", spdisplays_mtlgpufamilysupport: "spdisplays_metal3" }],
    }));
    assert.equal(macGpu.gpuName, "Apple M3 Pro");
    assert.equal(macGpu.metal, true);

    assert.deepEqual(parseNvidiaSmiCsv("8.9, 580.65.06, NVIDIA GeForce RTX 4070\n"), { name: "NVIDIA GeForce RTX 4070", reason: "setup" });
    assert.deepEqual(parseNvidiaSmiCsv("8.9, 572.16, NVIDIA GeForce RTX 4070\n"), { name: "NVIDIA GeForce RTX 4070", reason: "old" });
    assert.deepEqual(parseNvidiaSmiCsv("6.1, 581.10, NVIDIA GeForce GTX 1080\r\n8.6, 581.10, NVIDIA GeForce RTX 3060\r\n"),
      { name: "NVIDIA GeForce RTX 3060", reason: "setup" }, "a second card that can be used comes first");
    assert.equal(parseNvidiaSmiCsv("\n"), undefined);

    const winGpu = parseWinGpuJson(JSON.stringify([{ Name: "AMD Radeon RX 7800 XT", AdapterRAM: 17179869184 }]));
    assert.equal(winGpu.gpuName, "AMD Radeon RX 7800 XT");
    assert.equal(winGpu.vramBytes, 17179869184);

    // Compatibility matrix across 8 GB Mac, 16 GB Mac, 32 GB Mac, CPU, and low disk
    const GiB = 1024 ** 3;
    const baseHw = (over: Partial<HardwareProfile>): HardwareProfile => ({
      platform: "darwin",
      arch: "arm64",
      cpuModel: "Apple M3",
      cpuCores: 8,
      totalRamBytes: 16 * GiB,
      freeRamBytes: 10 * GiB,
      freeDiskBytes: 80 * GiB,
      accelerator: "metal",
      gpuName: "Apple M3",
      unifiedMemory: true,
      ...over,
    });

    assert.equal(assessLocalModelFit(findLocalLlmSpec("qwen3.5-4b")!, baseHw({ totalRamBytes: 8 * GiB })).compatibility, "recommended");
    assert.equal(assessLocalModelFit(findLocalLlmSpec("qwen3-30b-a3b")!, baseHw({ totalRamBytes: 8 * GiB })).compatibility, "too-large");
    assert.equal(assessLocalModelFit(findLocalLlmSpec("qwen3-8b")!, baseHw({ totalRamBytes: 16 * GiB })).compatibility, "recommended");
    assert.equal(assessLocalModelFit(findLocalLlmSpec("qwen3-30b-a3b")!, baseHw({ totalRamBytes: 32 * GiB })).compatibility, "recommended");
    assert.equal(assessLocalModelFit(findLocalLlmSpec("qwen3-8b")!, baseHw({ freeDiskBytes: 2 * GiB })).compatibility, "insufficient-disk");
    assert.equal(assessLocalModelFit(findLocalLlmSpec("qwen3-8b")!, baseHw({ freeDiskBytes: 2 * GiB }), { downloaded: true }).compatibility, "recommended");

    // Seatbelt sandbox profile on macOS denies network and confines Unix socket to socketDir
    const built = locateLocalLlmBinary();
    if (process.platform === "darwin" && built.path) {
      const sockDir = mkdtempSync("/tmp/usw-test-sock-");
      const fakeWeights = join(sockDir, "weights.gguf");
      const fsMod = await import("node:fs");
      fsMod.writeFileSync(fakeWeights, "");
      t.after(() => rmSync(sockDir, { recursive: true, force: true }));
      const wrapped = wrapLocalLlmCommand(built.path, ["--host", join(sockDir, "s.sock")], { OPENAI_API_KEY: "secret" }, {
        weightsPath: fakeWeights,
        socketDir: sockDir,
      });
      assert.equal(wrapped.engine, "macos-seatbelt");
      assert.ok(wrapped.profile!.includes("(deny network*)"));
      assert.ok(wrapped.profile!.includes("unix-socket"));
      assert.ok(wrapped.profile!.includes("com.apple.metal.compilerService"));
      assert.equal(wrapped.env.OPENAI_API_KEY, undefined);
    }

    // Local LLM provider registration & localOnly exemption in RunSession.reviewModelDisclosure
    registerLocalModelsProvider();
    assert.equal(isLocalOnlyProvider("local"), true);
    assert.equal(isLocalOnlyProvider("openrouter"), false);

    const state = user(LOCAL_USER);
    state.settings.modelDisclosure = { tools: "ask", sensitive: "ask" };
    const privChat = {
      id: "chat_local_priv",
      title: "Private local",
      model: { provider: "local", id: "qwen3.5-4b" },
      projectId: null,
      createdAt: 1,
      updatedAt: 1,
      running: true,
      waiting: null,
      pinned: false,
      memoryPaused: true,
      preview: "",
      privateSources: ["gmail", "notes"],
    };
    state.chats.push(privChat);
    const localSession = new RunSession(LOCAL_USER, privChat, { provider: "local", id: "qwen3.5-4b", name: "Qwen 3.5 4B" }, []);
    t.after(() => {
      localSession.stop();
      const idx = state.chats.indexOf(privChat);
      if (idx !== -1) state.chats.splice(idx, 1);
    });
    // Local model skips disclosure approval even when Gmail + Notes private sources are in chat.
    const localReview = await localSession.reviewModelDisclosure({ messages: [{ role: "user", content: "Summarize my Gmail" }] });
    assert.equal(localReview, null);
    assert.deepEqual(privChat.privateSources, ["gmail", "notes"]);
  });

  it("recommends Computer Use model & low thinking by main provider, validates settings, and attaches computerUseSelection to Fast-Forward proposals", async (t) => {
    const { Hono } = await import("hono");
    const { COOKIE_NAME } = await import("../server/security/gate.ts");
    const { mountPluginRoutes } = await import("../server/core/plugins.ts");
    const { _setBrokerClientForTest } = await import("../server/broker/client.ts");
    const {
      DEFAULT_COMPUTER_USE_THINKING_EFFORT,
      recommendComputerUseModel,
      resolveComputerUseSelection,
    } = await import("../plugins/fastforward/core/computer-use-model.ts");

    registerPiProviders();
    const adapters = await allModelProviders();
    const infoList = await Promise.all(
      adapters.map(async (p) => ({ ...(await p.listInfo()), status: "ready" as const })),
    );

    assert.equal(DEFAULT_COMPUTER_USE_THINKING_EFFORT, "low");

    // 1. Recommendation matrix across main providers
    const googleRec = recommendComputerUseModel({ provider: "google", id: "gemini-4-neon" }, infoList);
    assert.deepEqual(googleRec?.model, { provider: "google", id: "gemini-helium" });
    assert.equal(googleRec?.thinkingEffort, "low");

    const openrouterGeminiRec = recommendComputerUseModel({ provider: "openrouter", id: "google/gemini-4-neon" }, infoList);
    assert.deepEqual(openrouterGeminiRec?.model, { provider: "openrouter", id: "google/gemini-4-hydrogen" });
    assert.equal(openrouterGeminiRec?.thinkingEffort, "low");

    const openaiRec = recommendComputerUseModel({ provider: "openai", id: "gpt-6.1-sol" }, infoList);
    assert.deepEqual(openaiRec?.model, { provider: "openai", id: "gpt-6.1-terra" });
    assert.equal(openaiRec?.thinkingEffort, "low");

    const openrouterGptRec = recommendComputerUseModel({ provider: "openrouter", id: "~openai/gpt-sol-latest" }, infoList);
    assert.deepEqual(openrouterGptRec?.model, { provider: "openrouter", id: "openai/gpt-6.1-terra" });
    assert.equal(openrouterGptRec?.thinkingEffort, "low");

    const anthropicRec = recommendComputerUseModel({ provider: "anthropic", id: "claude-opus-5-5" }, infoList);
    assert.deepEqual(anthropicRec?.model, { provider: "anthropic", id: "claude-sonnet-5-5" });
    assert.equal(anthropicRec?.thinkingEffort, "low");

    const claudeCodeProviders = [
      {
        id: "claude-code",
        name: "Claude Code",
        product: "Claude",
        tagline: "",
        routes: [],
        status: "ready" as const,
        models: [
          { provider: "claude-code", id: "sonnet", name: "Claude Sonnet", thinkingLevels: ["low" as const, "medium" as const, "high" as const, "max" as const] },
          { provider: "claude-code", id: "opus", name: "Claude Opus", thinkingLevels: ["low" as const, "medium" as const, "high" as const, "max" as const] },
        ],
      },
      ...infoList,
    ];
    const claudeCodeRec = recommendComputerUseModel({ provider: "claude-code", id: "opus" }, claudeCodeProviders);
    assert.deepEqual(claudeCodeRec?.model, { provider: "claude-code", id: "sonnet" });
    assert.equal(claudeCodeRec?.thinkingEffort, "low");

    const openrouterClaudeRec = recommendComputerUseModel({ provider: "openrouter", id: "~anthropic/claude-fable-latest" }, infoList);
    assert.deepEqual(openrouterClaudeRec?.model, { provider: "openrouter", id: "~anthropic/claude-sonnet-latest" });
    assert.equal(openrouterClaudeRec?.thinkingEffort, "low");

    // Local offline model stays strictly offline
    const localProviders = [
      {
        id: "local",
        name: "Local",
        product: "Local",
        tagline: "",
        routes: [],
        status: "ready" as const,
        models: [
          { provider: "local", id: "qwen3-8b", name: "Qwen 3 8B", thinkingLevels: ["off" as const, "low" as const, "medium" as const, "high" as const] },
        ],
      },
      ...infoList,
    ];
    const localRec = recommendComputerUseModel({ provider: "local", id: "qwen3-8b" }, localProviders);
    assert.deepEqual(localRec?.model, { provider: "local", id: "qwen3-8b" });
    assert.equal(localRec?.thinkingEffort, "low");

    // Explicit setting honored when provider ready; falls back to recommended when disconnected
    const explicitResolved = resolveComputerUseSelection(
      { computerUseModel: { provider: "anthropic", id: "claude-haiku-5-5" }, computerUseThinkingEffort: "medium" },
      { provider: "google", id: "gemini-4-neon" },
      infoList,
    );
    assert.deepEqual(explicitResolved?.model, { provider: "anthropic", id: "claude-haiku-5-5" });
    assert.equal(explicitResolved?.thinkingEffort, "medium");
    assert.equal(explicitResolved?.recommended, false);

    const disconnectedOverrideProviders = infoList.map((p) => (p.id === "anthropic" ? { ...p, status: "needs-setup" as const } : p));
    const fallbackResolved = resolveComputerUseSelection(
      { computerUseModel: { provider: "anthropic", id: "claude-haiku-5-5" }, computerUseThinkingEffort: "medium" },
      { provider: "google", id: "gemini-4-neon" },
      disconnectedOverrideProviders,
    );
    assert.deepEqual(fallbackResolved?.model, { provider: "google", id: "gemini-helium" });
    assert.equal(fallbackResolved?.thinkingEffort, "medium");
    assert.equal(fallbackResolved?.recommended, true);

    // 2. Settings validation & defaults
    assert.equal(DEFAULT_FASTFORWARD_SETTINGS.computerUseModel, null);
    assert.equal(DEFAULT_FASTFORWARD_SETTINGS.computerUseThinkingEffort, "low");
    const state = user(LOCAL_USER);
    const prevExt = state.enabledExtensions.fastforward;
    const prevFf = state.pluginSettings.fastforward ? structuredClone(state.pluginSettings.fastforward) : undefined;
    const prevDefaultModel = state.settings.defaultModel;
    const prevDisclosure = state.settings.modelDisclosure ? structuredClone(state.settings.modelDisclosure) : undefined;
    const priorBroker = _setBrokerClientForTest({
      call: async (method: string) => (method === "localLlm.status" ? null : "low"),
    } as never);
    const prevGoogleAdapter = adapters.find((p) => p.id === "google");

    t.after(() => {
      setHostCapabilities();
      _setBrokerClientForTest(priorBroker);
      registerPiProviders();
      if (prevGoogleAdapter) registerModelProvider(prevGoogleAdapter);
      if (prevExt === undefined) delete state.enabledExtensions.fastforward;
      else state.enabledExtensions.fastforward = prevExt;
      if (prevFf === undefined) delete state.pluginSettings.fastforward;
      else state.pluginSettings.fastforward = prevFf;
      state.settings.defaultModel = prevDefaultModel;
      if (prevDisclosure === undefined) delete state.settings.modelDisclosure;
      else state.settings.modelDisclosure = prevDisclosure;
      registerPlugin(fastForwardPlugin);
    });

    const ctx = pluginContextFor(LOCAL_USER, "fastforward");
    assert.equal(updateSettings(ctx, { computerUseModel: { provider: "nonexistent", id: "bad" } }).ok, false);
    assert.equal(updateSettings(ctx, { computerUseThinkingEffort: "extreme" as never }).ok, false);
    const saved = updateSettings(ctx, {
      computerUseModel: { provider: "google", id: "gemini-4-hydrogen" },
      computerUseThinkingEffort: "medium",
    });
    assert.equal(saved.ok, true);
    if (saved.ok) {
      assert.deepEqual(saved.settings.computerUseModel, { provider: "google", id: "gemini-4-hydrogen" });
      assert.equal(saved.settings.computerUseThinkingEffort, "medium");
    }
    updateSettings(ctx, { computerUseModel: null, computerUseThinkingEffort: "low" });

    // 3. Server POST /plugins/fastforward/decision returns computerUseSelection when Computer Use is enabled
    const googleAdapter = adapters.find((p) => p.id === "google")!;
    registerModelProvider({
      ...googleAdapter,
      listInfo: async () => ({ ...(await googleAdapter.listInfo()), status: "ready" }),
      completeOnce: async () => JSON.stringify({ task: "Finish form in Contacts", confidence: 1, data: [] }),
    });
    registerPlugin(fastForwardPlugin);
    const app = new Hono();
    mountPluginRoutes(app);
    state.enabledExtensions.fastforward = true;
    state.settings.defaultModel = { provider: "google", id: "gemini-4-neon" };
    state.settings.modelDisclosure = { tools: "allow", sensitive: "trust" };
    setHostCapabilities({
      paused: false,
      desktop: { enabled: true, readOnly: false, fullControl: true, physical: false, blocked: [] },
      observer: { prompt: true, typed: false, ghost: false, endpoint: "" },
    });
    t.mock.method(observerBridge, "sync", async () => {});
    t.mock.method(observerBridge, "setHandlers", () => {});
    t.mock.method(observerBridge, "snapshotEpisode", async () => ({
      screens: [{ time: 1, app: "Contacts", window: "Edit Dr. Smith", text: "First name: Alice\nSave" }],
      events: [],
    }));
    await fastForwardPlugin.onStart!(ctx);

    const tab = createHmac("sha256", "t").update("tab").digest("hex").slice(0, 8) + "-0000-4000-8000-000000000001";
    const owner = { tab, draftKey: "new" };
    const cookie = `${COOKIE_NAME}=${"c".repeat(64)}`;
    const post = async (route: string, body = {}) => app.request(`/api/plugins/fastforward/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ ...owner, ...body }),
    });

    const cardReady = new Promise<{ id: string; details: string }>((resolve) => {
      const off = subscribe(LOCAL_USER, (ev) => {
        if (ev.type !== "plugin.event" || ev.event !== "review") return;
        off();
        void post("review").then(async (r) => resolve(((await r.json()) as { card: { id: string; details: string } }).card));
      });
    });
    const inferReq = post("infer");
    const reviewCard = await cardReady;
    const decRes = await post("decision", {
      partId: reviewCard.id,
      decision: "approve",
      displayedHash: createHash("sha256").update(reviewCard.details).digest("hex"),
    });
    assert.equal(decRes.status, 200);
    const { proposal } = (await decRes.json()) as {
      proposal: { computerUseSelection?: { model: { provider: string; id: string }; thinkingEffort: string | null; recommended: boolean } };
    };
    await inferReq;
    assert.deepEqual(proposal.computerUseSelection?.model, { provider: "google", id: "gemini-helium" });
    assert.equal(proposal.computerUseSelection?.thinkingEffort, "low");
    assert.equal(proposal.computerUseSelection?.recommended, true);
  });

  it("#10 (UI copy): Fast-Forward & plugin manifests, settings/connector copy, and AGENTS.md stay concise", async () => {
    const { FASTFORWARD_MANIFEST } = await import("../plugins/fastforward/manifest.ts");
    const { GARMIN_MANIFEST } = await import("../plugins/garmin/manifest.ts");
    const { OURA_MANIFEST } = await import("../plugins/oura/manifest.ts");
    const { PODCAST_MANIFEST } = await import("../plugins/podcast/manifest.ts");
    const { VISUALS_MANIFEST } = await import("../plugins/visuals/manifest.ts");

    assert.equal(
      FASTFORWARD_MANIFEST.description,
      "Operate open apps automatically (experimental), or show a task on screen so the assistant drafts the prompt for you.",
    );
    assert.ok((FASTFORWARD_MANIFEST.about?.length ?? 0) <= 140);

    for (const manifest of [FASTFORWARD_MANIFEST, GARMIN_MANIFEST, OURA_MANIFEST, PODCAST_MANIFEST, VISUALS_MANIFEST]) {
      assert.ok(manifest.description.length <= 140, `${manifest.id} description too long (${manifest.description.length})`);
      const maxAbout = manifest.id === "garmin" || manifest.id === "oura" ? 190 : 140;
      assert.ok((manifest.about?.length ?? 0) <= maxAbout, `${manifest.id} about too long (${manifest.about?.length})`);
    }

    const prefixes = [
      "fastforward.",
      "settings.",
      "connections.",
      "composio.",
      "directConnect.",
      "folders.",
      "mcp.",
      "garmin.",
      "oura.",
      "podcast.",
      "web.permissions.",
      "disclosure.",
      "models.",
      "skills.",
      "connectDialog.",
    ];
    for (const { code: lang } of SUPPORTED_LOCALES) {
      const dict = uiCatalog(lang);
      for (const [key, value] of Object.entries(dict)) {
        if (!prefixes.some((p) => key.startsWith(p))) continue;
        for (const form of typeof value === "string" ? [value] : Object.values(value)) {
          assert.ok(form.length <= 155, `${lang} key ${key} exceeded 155 chars (${form.length}): ${form}`);
        }
      }
    }

    const agentsDoc = readFileSync(join(process.cwd(), "AGENTS.md"), "utf8");
    assert.match(agentsDoc, /UI copy & guide sync/);
    assert.match(agentsDoc, /check-locales/);
  });
});

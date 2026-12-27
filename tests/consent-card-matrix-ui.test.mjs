// Exhaustive DOM parity test rendering real RunSession-emitted ApprovalParts across all RememberOffer
// kinds (including a live 7-step partial:true GMAIL_BATCH_MODIFY_MESSAGES card) AND canonical one-time cards
// in both Text chat (<ApprovalCard>) and Voice mode (<VoiceApprovalCard>) for all supported locales.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { DISCLOSURE_TRUST_OWNERS, ONE_TIME_ONLY_REASONS, PLUGIN_READ_POLICIES, REMEMBER_OFFER_UI, deriveRememberOffer, offerTrust } from "../shared/consent-registry.ts";
import { setOtherApp } from "../server/connectors/access.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { WebApprovals } from "../server/egress/approval.ts";
import { webAction } from "../server/egress/request.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { confirmedBatch } from "./helpers/batch-receipt.ts";
import { translate } from "../src/locales/index.ts";
import { translator } from "../shared/messages.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";
import { bg } from "../src/locales/bg.ts";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "HTMLSelectElement",
    "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

async function waitForCard(session) {
  for (let i = 0; i < 80; i++) {
    const card = session.current.parts?.find((p) => p.type === "approval" && p.status === "pending");
    if (card) return card;
    await setImmediate();
  }
  throw new Error("Timed out waiting for approval card");
}

it("renders interactive remember controls on every RememberOffer kind (including live 7-step Gmail batch) and hides them on one-time cards in Text & Voice UI", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { ApprovalCard, ScheduleApprovalNote } = await import("../src/features/chat/Parts.tsx");
  const { VoiceApprovalCard } = await import("../src/features/voice/VoiceCards.tsx");
  const { resolveApprovalPresentation } = await import("../src/features/chat/approvalPresentation.ts");
  const { consentControlId, offerControlId } = await import("../src/features/connections/consentControls.ts");
  const { approvalPrompt, spokenDecision } = await import("../src/features/voice/voiceApproval.ts");
  const { rememberApproval } = await import("../src/lib/webApproval.ts");

  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  const sentDecisions = [];
  t.mock.method(api, "decide", async (chatId, body) => {
    sentDecisions.push({ chatId, body });
    return { ok: true };
  });

  async function clickDecision(button, part, label, voiceResult) {
    assert.ok(button, `${label}: missing decision button`);
    const index = sentDecisions.length;
    await act(async () => {
      button.click();
      // A DOM click returns before WebCrypto finishes hashing the displayed request.
      if (!voiceResult) {
        await t.waitFor(() => assert.ok(sentDecisions[index], `${label}: expected decision POST`),
          { interval: 5, timeout: 3000 });
      }
    });
    if (voiceResult) {
      assert.equal(sentDecisions.length, index, `${label}: voice card must use its callback`);
      return voiceResult();
    }
    assert.equal(sentDecisions.length, index + 1, `${label}: expected exactly one decision POST`);
    const { chatId, body } = sentDecisions[index];
    assert.equal(chatId, "matrix-ui", label);
    assert.equal(body.partId, part.id, label);
    return body;
  }

  // 1. Produce REAL 7-step GMAIL_BATCH_MODIFY_MESSAGES cards straight from RunSession!
  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER);
  const gmail = state.connections.find((c) => c.app === "gmail");
  Object.assign(gmail, {
    state: "ready",
    access: "ask",
    readPolicy: "allow",
    disclosurePolicy: "ask",
    standing: [],
    accounts: [{ id: "acc_g", composioId: "ca_gmail_primary", label: "alice@example.test", status: "active", connectedAt: 100 }],
  });
  const batchSchema = {
    name: "COMPOSIO_MULTI_EXECUTE_TOOL",
    inputSchema: { type: "object", properties: { tools: { items: { properties: { account: { type: "string" } } } } } },
  };
  const specs = composioSpecs(LOCAL_USER, [batchSchema], async (_n, args) => confirmedBatch(args));
  const sevenStepBatch = {
    tools: Array.from({ length: 7 }, (_, i) => ({
      tool_slug: "GMAIL_BATCH_MODIFY_MESSAGES",
      account: "alice@example.test",
      arguments: { userId: "me", messageIds: [`msg_fixture_000${i}`], addLabelIds: ["Label_Demo"] },
    })),
  };

  async function produceGmailCard(chatId, privateSources, disclosurePolicy, batchPayload) {
    gmail.disclosurePolicy = disclosurePolicy;
    const chat = {
      id: chatId, title: chatId, projectId: null, createdAt: 1, updatedAt: 1, model: null,
      pinned: false, memoryPaused: false, running: false, waiting: null, preview: "", privateSources,
    };
    state.chats.push(chat);
    const session = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, specs);
    try {
      const p = session.callTool(`call-${chatId}`, "COMPOSIO_MULTI_EXECUTE_TOOL", batchPayload);
      const card = await waitForCard(session);
      const cloned = structuredClone(card);
      session.decide({ partId: card.id, decision: "deny", via: "click" });
      await p;
      return cloned;
    } finally {
      session.stop();
    }
  }

  const liveStandingBatchCard = await produceGmailCard("ui-gmail-standing", ["gmail:ca_gmail_primary"], "trust", sevenStepBatch);
  const liveDisclosureBatchCard = await produceGmailCard("ui-gmail-disclosure", ["scheduled-task", "gmail:ca_gmail_primary"], "ask", sevenStepBatch);
  const liveSensitiveBatchCard = await produceGmailCard("ui-gmail-sensitive", ["gmail:ca_gmail_primary"], "trust", {
    tools: [
      { tool_slug: "GMAIL_BATCH_MODIFY_MESSAGES", account: "alice@example.test", arguments: { userId: "me", messageIds: ["m1"], addLabelIds: ["TRASH"] } },
      { tool_slug: "GMAIL_BATCH_MODIFY_MESSAGES", account: "alice@example.test", arguments: { userId: "me", messageIds: ["m2"], addLabelIds: ["TRASH"] } },
    ],
  });
  const liveUnverifiedCard = await produceGmailCard("ui-gmail-unverified", [], "trust", {
    tools: [{ tool_slug: "GMAIL_UNKNOWN_CUSTOM_OP", account: "alice@example.test", arguments: { foo: "bar" } }],
  });

  // Also produce a live 3-step Mercury MCP cross-source batch card (exact Screenshot 1 flow)!
  state.knownComposioToolkits = [...new Set([...(state.knownComposioToolkits ?? []), "mercury_mcp"])];
  setOtherApp(LOCAL_USER, "mercury_mcp", "ask", "ask", "Mercury mcp");
  const liveMercuryCrossBatchCard = await produceGmailCard("ui-mercury-cross-batch", ["attachment"], "ask", {
    tools: [
      { tool_slug: "MERCURY_MCP_GET_CURRENT_DATE", account: "mercury_mcp_acct1", arguments: {} },
      { tool_slug: "MERCURY_MCP_GET_ACCOUNTS", account: "mercury_mcp_acct1", arguments: {} },
      { tool_slug: "MERCURY_MCP_LIST_CREDIT", account: "mercury_mcp_acct1", arguments: {} },
    ],
  });
  assert.equal(liveMercuryCrossBatchCard.canAlways, true, "Mercury MCP cross-source batch must offer Always trust");
  assert.deepEqual(liveMercuryCrossBatchCard.disclosureTrustTarget, {
    kind: "other-app",
    id: "mercury_mcp",
    label: "Mercury MCP",
  });

  // Exercise the actual gate. The pointer review used to offer session access
  // that the subsequent card builder silently stripped.
  const { registerBuiltInPlugins } = await import("../plugins/index.ts");
  const { browserBridge } = await import("../plugins/browser/session-bridge.ts");
  const { browserTools } = await import("../plugins/browser/tools.ts");
  registerBuiltInPlugins();
  const browserChat = { id: "matrix-ui", title: "Browser", projectId: null, createdAt: 1, updatedAt: 1,
    model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" };
  const actionOrigin = "https://product-catalog-and-scheduling-portal.example.test";
  state.chats.push(browserChat);
  state.enabledExtensions.browser = true;
  browserBridge.updateSnapshot({
    scopeId: "scope_demo", chatId: browserChat.id, mode: "agent", modeEpoch: 1, docEpoch: 1, permissionRevision: 3,
    currentUrl: actionOrigin + "/form", approvedOrigins: [actionOrigin], viewport: { width: 1280, height: 800 },
  });
  const browserRun = new RunSession(LOCAL_USER, browserChat, { provider: "test", id: "fixture", name: "Fixture" }, browserTools());
  t.after(() => { browserRun.stop(); browserBridge.updateSnapshot(null); });
  const pointerGate = browserRun.gate("grid", "browser_pointer", { action: "click", x: 20, y: 75 }, t.signal);
  const pointer = structuredClone(await waitForCard(browserRun));
  assert.deepEqual(pointer.remember, { kind: "browser-site", site: { origin: actionOrigin, permission: "actions" } });
  assert.deepEqual(pointer.browserSession, { scopeId: "scope_demo", origin: actionOrigin, revision: 3, actions: true });
  assert.ok(browserRun.decide({ partId: pointer.id, decision: "deny", via: "click" }));
  await pointerGate;

  // The site is already approved. Only disclosure of the private URL triggers this card.
  const privateId = "76152389";
  const privateUrl = actionOrigin + "/#!/reviews/" + privateId + "/90816234";
  browserRun.recordPromptSource("notes", false, privateUrl);
  t.mock.method(browserBridge, "liveScope", async () => "scope_demo"); // No broker runs here to report the session.
  const linkGate = browserRun.gate("review-link", "browser_open", { url: privateUrl }, t.signal);
  const link = structuredClone(await waitForCard(browserRun));
  assert.deepEqual(link.remember, { kind: "browser-site", site: { origin: actionOrigin, permission: "links" } });
  assert.equal(link.browserSession, undefined);
  assert.ok(browserRun.decide({ partId: link.id, decision: "deny", via: "click" }));
  await linkGate;

  // Include every RememberOffer kind plus canonical one-time cards.
  const site = "https://docs.example.test:8443";
  const pageUrl = site + "/" + "article-".repeat(22) + "briefing";
  const webApprovals = new WebApprovals();
  const sha = value => createHash("sha256").update(value).digest("hex");
  function webCase(search, webChoice, only) {
    const action = search ? webAction("web_search", { query: "weather" }) : webAction("web_fetch", { url: pageUrl });
    const exact = search ? { kind: "query", value: sha("weather") } : { kind: "page", value: sha(pageUrl) };
    const destination = search ? { kind: "searches" } : { kind: "domain", value: site };
    const primary = only === "destination" ? destination : exact;
    const alternatives = only ? [] : [destination];
    const { id, details } = webApprovals.stage("matrix-ui", action, false, only === "destination" ? destination.kind : true);
    return {
      label: action.operation + " " + webChoice + (only ? " only" : ""),
      expectedKind: "web-scope", settings: "/connections?builtin=" + action.operation, webChoice,
      part: {
        type: "approval", id, app: "web", kind: "send", title: search ? "Search the web?" : "Open this page?",
        fields: [search ? { label: "Query", value: "weather" } : { label: "URL", value: pageUrl }],
        canAlways: true, status: "pending", scheduled: true, verifyDisplayedRequest: true, details,
        remember: { kind: "web-scope", primary, alternatives },
      },
    };
  }
  const rememberCases = [
    { label: "private browser link", part: link, expectedKind: "browser-site" },
    { label: "live 7-step Gmail batch (standing)", part: liveStandingBatchCard, expectedKind: "standing" },
    { label: "live 7-step Gmail batch (standing with trust)", part: liveDisclosureBatchCard, expectedKind: "standing", trusts: "Gmail" },
    { label: "live 3-step Mercury MCP cross-source batch (other-app disclosure-trust)", part: liveMercuryCrossBatchCard, expectedKind: "disclosure-trust" },
    { label: "live Gmail TRASH batch (sensitive)", part: liveSensitiveBatchCard, expectedKind: "sensitive" },
    ...["account-read-auto", "attachment-storage"].map(kind => ({
      label: kind, expectedKind: kind, settings: "/connections?details=gmail",
      part: {
        type: "approval", id: "allow-" + kind, app: "gmail", kind: "read", readDuration: "once",
        account: "alice@example.test", title: "Read account?", fields: [], canAlways: true, status: "pending",
        temporaryStorage: kind === "attachment-storage", remember: { kind, app: "gmail" }, scheduled: true,
      },
    })),
    ...[
      ["podcast", { kind: "plugin", pluginId: "podcast", label: "ElevenLabs" }, "/skills?plugin=podcast"],
      ["music", { kind: "plugin", pluginId: "music", label: "ElevenLabs" }, "/skills?plugin=music"],
      ["standup", { kind: "plugin", pluginId: "standup", label: "ElevenLabs" }, "/skills?plugin=standup"],
      ["shop", { kind: "plugin", pluginId: "shop", label: "Shop" }, "/skills?plugin=shop"],
      ["outlook", { kind: "connection", app: "outlook", label: "Outlook" }, "/connections?details=outlook"],
      ["mcp", { kind: "mcp", serverId: "demo", label: "Demo server" }, "/settings?section=advanced"],
      ["web", { kind: "web", connector: "web_fetch", label: "Website reading" }, "/connections?builtin=web_fetch"],
      ["composio", { kind: "composio", label: "Composio", scheduled: true }, "/connections?scheduledAccess=1"],
    ].map(([app, target, settings]) => ({
      label: app + " disclosure", expectedKind: "disclosure-trust", settings,
      part: {
        type: "approval", id: "trust-" + app, app, kind: "share", title: "Share data?", fields: [],
        canAlways: true, status: "pending", scheduled: true, remember: { kind: "disclosure-trust", target },
      },
    })),
    {
      label: "browser-site typing",
      expectedKind: "browser-site",
      part: {
        type: "approval", id: "card-browser-site", app: "browser", kind: "send", title: "Type into Title",
        fields: [], canAlways: true, status: "pending",
        remember: { kind: "browser-site", site: { origin: "https://portal.example.test", permission: "typing" } },
      },
    },
    {
      label: "image sent to the chat model for text recognition",
      expectedKind: "model-disclosure", settings: "/connections?modelPermissions=1", image: true,
      part: {
        type: "approval", id: "card-ocr", app: "model-provider", kind: "send", account: "fixture / vision",
        title: "Send this image to read unclear text?", fields: [{ label: "Page", value: "3" }],
        canAlways: true, status: "pending", scheduled: true, modelDisclosureProvider: "fixture",
        remember: { kind: "model-disclosure", scope: "images" },
        previews: [{ id: "page-3", label: "fixture.pdf", mimeType: "image/jpeg", data: "/9j/4AAQ" }],
      },
    },
    {
      label: "browser image upload",
      expectedKind: "browser-site",
      part: {
        type: "approval", id: "card-upload", app: "browser", kind: "send", title: "Upload files to this site?",
        fields: [{ label: "Website", value: "https://portal.example.test" }, { label: "File", value: "photo.jpg (1200 bytes)" }],
        canAlways: true, status: "pending",
        remember: { kind: "browser-site", site: { origin: "https://portal.example.test", permission: "uploads" } },
      },
    },
    ...["once", "page", "domain"].map(choice => webCase(false, choice)),
    ...["once", "query", "searches"].map(choice => webCase(true, choice)),
    webCase(false, "page", "exact"),
    webCase(false, "domain", "destination"),
    webCase(true, "searches", "destination"),
    {
      label: "folder-write partial:true",
      expectedKind: "folder-write",
      part: {
        type: "approval", id: "card-folder-write", app: "local-files", kind: "write", partial: true,
        title: "Save report.md?", fields: [{ label: "File", value: "/tmp/Reports/report.md" }],
        canAlways: true, folderScope: "/tmp/Reports", folderScopeScheduled: true, status: "pending",
        remember: { kind: "folder-write", path: "/tmp/Reports", scheduled: true },
      },
    },
    {
      label: "other-app-chat",
      expectedKind: "other-app-chat",
      part: {
        type: "approval", id: "card-other-chat", app: "composio", kind: "write", reason: "unverified-tool",
        title: "Allow this call to Linear?", fields: [{ label: "Action", value: "Create issue" }],
        canAlways: true, status: "pending",
        chatGrantTarget: { kind: "other-app", id: "linear", label: "Linear" },
        remember: { kind: "other-app-chat", target: { kind: "other-app", id: "linear", label: "Linear" } },
      },
    },
    {
      label: "health-read-auto",
      expectedKind: "health-read-auto",
      part: {
        type: "approval", id: "card-health", app: "garmin", kind: "read",
        title: "Read Garmin health data?", fields: [{ label: "Source", value: "Garmin" }],
        canAlways: true, status: "pending",
        healthReadTarget: { provider: "garmin", label: "Garmin", scheduled: true },
        remember: { kind: "health-read-auto", target: { provider: "garmin", label: "Garmin", scheduled: true } },
      },
    },
    ...[
      ["telegram", "Telegram", "readPolicy", "once", "messaging.remember"],
      ["telebee", "Telebee", "readPolicy", "once", "messaging.remember"],
      ["openbudget", "OpenBudget", "readPolicy", "once", "openbudget.rememberBank"],
      ["openbudget", "OpenBudget", "investmentReadPolicy", "once", "openbudget.rememberInvestments"],
    ].map(([app, name, policyKey, readDuration, rememberLabel]) => ({
      label: app + " " + policyKey, expectedKind: "plugin-read-auto", rememberLabel,
      part: {
        type: "approval", id: "card-" + app + "-" + policyKey, app, kind: "read", readDuration,
        ...(app === "openbudget" ? { details: JSON.stringify({
          operation: policyKey === "readPolicy" ? "list_accounts" : "search_investment_holdings", arguments: {},
        }) } : {}),
        title: "Read " + name + " data?", fields: [{ label: "Source", value: "Private fixture" }],
        canAlways: true, status: "pending",
        remember: { kind: "plugin-read-auto", target: { pluginId: app, policyKey, label: name } },
      },
    })),
    {
      label: "model-disclosure",
      expectedKind: "model-disclosure",
      part: {
        type: "approval", id: "card-model", app: "model-provider", kind: "send",
        title: "Send this private context to OpenAI?", fields: [{ label: "Destination", value: "openai / gpt-5" }],
        canAlways: true, status: "pending", modelDisclosureSensitive: true,
        remember: { kind: "model-disclosure", scope: "sensitive" },
      },
    },
  ];

  // Keep coverage in sync with the canonical registry.
  assert.deepEqual(
    [...new Set(rememberCases.map((c) => c.expectedKind))].sort(),
    Object.keys(REMEMBER_OFFER_UI).sort(),
    "UI matrix must cover every RememberOffer kind",
  );
  assert.deepEqual(
    [...new Set(rememberCases.filter(c => c.expectedKind === "disclosure-trust").map(c => c.part.remember.target.kind))].sort(),
    Object.keys(DISCLOSURE_TRUST_OWNERS).sort(),
    "Every destination must have a disclosure explanation and settings location",
  );
  assert.deepEqual(
    rememberCases.filter(c => c.expectedKind === "plugin-read-auto")
      .map(c => c.part.remember.target.pluginId + "." + c.part.remember.target.policyKey).sort(),
    Object.entries(PLUGIN_READ_POLICIES).flatMap(([id, policies]) => policies.map(policy => id + "." + policy)).sort(),
    "Every plugin read scope needs an independently verified opt-in and owner in text and voice",
  );

  const oneTimeCases = [
    { label: "live unverified Gmail op", part: liveUnverifiedCard, reason: "unverified-tool" },
    {
      label: "Hosted Browser model suggestion",
      reason: "browser-model-switch",
      part: {
        type: "approval", id: "card-browser-model", app: "model-provider", kind: "send", account: "OpenRouter",
        fields: [], canAlways: false, oneTimeReason: "browser-model-switch", status: "pending",
      },
    },
    {
      label: "destructive delete",
      reason: "destructive-delete",
      part: {
        type: "approval", id: "card-del", app: "local-files", kind: "delete",
        title: "Delete report.md?", fields: [{ label: "File", value: "/tmp/Reports/report.md" }],
        canAlways: false, oneTimeReason: "destructive-delete", status: "pending",
      },
    },
    {
      label: "account-read-policy",
      reason: "account-read-policy",
      part: {
        type: "approval", id: "card-read-pol", app: "gmail", kind: "read", readDuration: "chat",
        title: "Allow Gmail reads in this chat?", fields: [{ label: "Permission", value: "Reads for this chat." }],
        canAlways: false, oneTimeReason: "account-read-policy", status: "pending",
      },
    },
  ];
  for (const reason of Object.keys(ONE_TIME_ONLY_REASONS)) {
    if (oneTimeCases.some(c => c.reason === reason)) continue;
    oneTimeCases.push({
      label: reason, reason,
      part: { type: "approval", id: "once-" + reason, app: "gmail", kind: "read", title: "Read data?",
        fields: [], canAlways: false, oneTimeReason: reason, status: "pending" },
    });
  }

  async function renderAndSettle(node) {
    await act(async () => {
      root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, node)));
    });
    await act(async () => new Promise((r) => setTimeout(r, 10)));
  }

  async function renderScheduledStop(part, actionable) {
    const { app, account, kind, title, fields, remember, oneTimeReason } = part;
    const stoppedFor = { app, account, kind, title, fields, remember, oneTimeReason,
      ...(actionable ? { permissionId: "permission_" + part.id } : {}) };
    const chatId = "matrix-ui";
    await act(async () => {
      useApp.setState({ schedules: [{ id: "task_matrix", lastRunStatus: "needs-approval", lastRunChatId: chatId, stoppedFor }] });
    });
    await renderAndSettle(el(ScheduleApprovalNote, { message: { chatId, stoppedFor } }));
  }

  for (const [locale, dict] of [["en", en], ["pt-BR", ptBR], ["bg", bg]]) {
    const tFn = translate.bind(null, locale);
    await act(async () => {
      useApp.getState().set({
        settings: { ...state.settings, locale },
        connections: structuredClone(state.connections),
      });
    });

    // A receipt from an older version should stay readable without offering a retired permission.
    const retired = {
      type: "approval", id: "retired-read", app: "retired-plugin", kind: "read", status: "approved",
      title: "Read archived items", fields: [], canAlways: true, savedConsent: true,
      remember: { kind: "plugin-read-auto", target: { pluginId: "retired-plugin", policyKey: "readPolicy", label: "Archive" } },
    };
    const archived = resolveApprovalPresentation(retired, undefined, tFn);
    assert.equal(archived.serviceName, dict["parts.approval.thisApp"]);
    assert.equal(archived.hasRememberOption, false);
    await renderAndSettle(el(ApprovalCard, { part: retired, chatId: "matrix-ui" }));
    assert.ok(document.body.textContent.includes(retired.title));
    assert.equal(document.querySelector("a, input, button"), null);

    for (const { label, part, expectedKind, rememberLabel, settings, webChoice, trusts } of rememberCases) {
      assert.equal(offerTrust(part.remember)?.label, trusts, label);
      // Text, voice and scheduled cards must all say that a combined choice also trusts the app.
      const alsoTrust = tFn("parts.permission.alsoTrust", { name: trusts ?? "" });
      const assertTrustNamed = () => assert.equal(document.body.textContent.includes(alsoTrust), !!trusts, `${locale} ${label}: trust wording`);
      const conn = state.connections.find((c) => c.app === part.app);
      assert.equal(deriveRememberOffer(part)?.kind, expectedKind, `${locale} ${label}`);
      const pres = resolveApprovalPresentation(part, conn, tFn);
      assert.equal(pres.hasRememberOption, true, `${locale} ${label}: expected hasRememberOption:true`);
      if (rememberLabel) {
        assert.equal(pres.alwaysChoiceLabel, tFn(rememberLabel, { name: part.remember.target.label }));
        assert.equal(pres.yesLabel, dict[part.readDuration === "chat" ? "parts.approval.readChat" : "parts.approval.readOnce"]);
      }

      // Verified Gmail batch cards must NEVER render "Allow this call"!
      if (part.app === "gmail" && part.reason !== "unverified-tool") {
        assert.notEqual(pres.yesLabel, dict["parts.approval.allowCall"], `${locale} ${label}: verified batch showed Allow this call`);
      }

      // Render Text chat <ApprovalCard>
      await renderAndSettle(el("div", { key: `t-${locale}-${part.id}`, "data-decision-view": `t-${locale}-${part.id}` }, el(ApprovalCard, { part, chatId: "matrix-ui" })));
      const info = () => document.querySelector(`[data-approval-consent="${expectedKind}"]`);
      const explanation = info().textContent;
      assert.equal(info().dataset.approvalOwner, offerControlId(part.remember));
      assert.ok(explanation.includes(" → "), label + " needs a settings path");
      const target = part.remember.target;
      const explanationKey = target?.kind === "plugin" ? "parts.permission.pluginTrust" : "parts.permission." + expectedKind;
      assert.ok(explanation.includes(tFn(explanationKey, { name: target?.label ?? "", plugin: target?.pluginId ?? "" })));
      if (part.scheduled) assert.ok(explanation.includes(dict["parts.permission.schedule"]));
      if (expectedKind === "account-read-auto" || expectedKind === "attachment-storage") {
        assert.ok(pres.alwaysChoiceLabel.includes(part.account));
        const spoken = approvalPrompt(part, tFn, locale);
        assert.equal(spokenDecision(pres.alwaysChoiceLabel, spoken), undefined);
        assert.equal(spokenDecision(spoken.approve, spoken), "approve");
        assert.equal(spokenDecision(spoken.deny, spoken), "deny");
        assert.ok(!spoken.speech.includes(part.account));
        if (expectedKind === "attachment-storage") {
          assert.equal(pres.yesLabel, dict["parts.approval.download"]);
          assert.equal(spoken.question, dict["voice.approval.download"]);
        }
      }
      assertTrustNamed();
      if (trusts) {
        assert.ok(explanation.includes(tFn("parts.permission.disclosure-trust", { name: trusts })), label);
        assert.ok(explanation.includes(dict["disclosure.sensitiveCheck"]) && explanation.includes(dict["connections.exceptions"]), label + " needs both settings paths");
      }
      const controlSpec = REMEMBER_OFFER_UI[expectedKind];
      const chooseWebScope = async () => {
        const { primary, alternatives } = part.remember;
        const radios = [...document.querySelectorAll('[role="radio"]')];
        const scopes = [primary, ...alternatives];
        assert.deepEqual(radios.map(r => r.value), ["once", ...scopes.map(scope => scope.kind)], label);
        assert.deepEqual(radios.map(r => r.textContent), [
          dict["web.permissions.once"], ...scopes.map(scope => tFn("web.remember." + scope.kind, { site })),
        ], label);
        assert.equal(radios[0].getAttribute("aria-checked"), "true");
        assert.equal(radios[1].textContent, pres.alwaysChoiceLabel);
        // Switching back from the broadest choice must clear it before submission.
        await act(async () => radios.at(-1).click());
        await act(async () => radios.find(r => r.value === webChoice).click());
        assert.deepEqual(radios.filter(r => r.getAttribute("aria-checked") === "true").map(r => r.value), [webChoice]);
      };
      let buttonLabel = pres.yesLabel;
      if (controlSpec.control === "checkbox") {
        const box = document.querySelector('input[type="checkbox"]');
        assert.ok(box, `${locale} ${label}: expected checkbox in ApprovalCard`);
        assert.equal(box.checked, false);
        assert.ok(document.body.textContent.includes(pres.alwaysChoiceLabel), `${locale} ${label}: missing label "${pres.alwaysChoiceLabel}"`);
        await act(async () => box.click());
      } else if (controlSpec.control === "radios") {
        await chooseWebScope();
      } else {
        buttonLabel = pres.secondaryAlwaysButtonLabel;
      }
      const button = [...document.querySelectorAll("button")].find(b => b.textContent === buttonLabel);
      const body = await clickDecision(button, part, `${locale} ${label} "${buttonLabel}"`);
      assert.equal(body.decision, "approve");
      assert.equal(body.always, webChoice === "once" ? undefined : true, label);
      assert.equal(body.via, "click", `${locale} ${label}: expected via:"click"`);
      if (part.app === "openbudget" && part.kind === "read") {
        assert.deepEqual(body.openBudgetRead, { ...JSON.parse(part.details), policyKey: part.remember.target.policyKey });
      }
      if (expectedKind === "web-scope") {
        assert.equal(body.webPermissionKind, webChoice === "once" ? undefined : webChoice);
        assert.equal(body.displayedHash, sha(part.details));
        const raw = JSON.stringify(body);
        const observed = webApprovals.observeDecisionOutcome("/api/chats/matrix-ui/decisions", sha(raw), raw);
        assert.ok(observed, label + " must pass broker verification");
        assert.equal(observed.trustDisclosure, undefined);
        assert.deepEqual(observed.scope, [part.remember.primary, ...part.remember.alternatives].find(scope => scope.kind === webChoice));
      }

      // Render Voice mode <VoiceApprovalCard>
      const voiceDecisions = [];
      const prompt = approvalPrompt(part, tFn, locale);
      if (part.remember.primary?.kind === "page" || part === link) {
        assert.equal(pres.yesLabel, dict["web.approve.fetch"]);
        assert.equal(pres.alwaysChoiceLabel, part === link ? tFn("browser.site.linksHint", { site: actionOrigin }) : dict["web.remember.page"]);
        assert.equal(prompt.question, dict["voice.approval.open"]);
        assert.equal(spokenDecision(dict["voice.approval.openWord"], prompt), "approve");
        assert.equal(spokenDecision(prompt.approve, prompt), "approve");
        assert.equal(spokenDecision(prompt.deny, prompt), "deny");
        assert.equal(spokenDecision(pres.alwaysChoiceLabel, prompt), undefined);
        assert.ok(!prompt.speech.includes(actionOrigin));
        assert.ok(!prompt.speech.includes(privateId));
        assert.ok(!prompt.speech.includes(pageUrl));
      }
      if (rememberLabel) {
        assert.equal(spokenDecision(prompt.approve, prompt), "approve");
        assert.equal(spokenDecision(prompt.deny, prompt), "deny");
        assert.equal(spokenDecision(pres.alwaysChoiceLabel, prompt), undefined);
        assert.ok(!prompt.speech.includes("Private fixture"));
      }
      await renderAndSettle(
        el("div", { key: `v-${locale}-${part.id}`, "data-decision-view": `v-${locale}-${part.id}` }, el(VoiceApprovalCard, {
          approval: part,
          prompt,
          busy: false,
          status: "Listening",
          onDecide: (choice, remember, webKind) => voiceDecisions.push({ choice, remember, webKind }),
        })),
      );
      assert.equal(info().textContent, explanation, label + " must have identical consent guidance in both modes");
      assertTrustNamed();
      assert.ok(!prompt.speech.includes(explanation));
      if (controlSpec.control === "checkbox") {
        const vBox = document.querySelector('input[type="checkbox"]');
        assert.ok(vBox, `${locale} ${label}: expected checkbox in VoiceApprovalCard`);
        assert.equal(vBox.checked, false);
        if (rememberLabel || part === link) assert.ok(document.body.textContent.includes(pres.alwaysChoiceLabel));
        await act(async () => vBox.click());
        const yesBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === prompt.approve);
        assert.ok(yesBtn);
        await act(async () => yesBtn.click());
        assert.equal(voiceDecisions[0]?.remember, true, `${locale} ${label}: voice click checkbox must pass remember:true`);
      } else if (controlSpec.control === "radios") {
        await chooseWebScope();
        const yesBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === prompt.approve);
        assert.ok(yesBtn);
        await act(async () => yesBtn.click());
        assert.equal(voiceDecisions[0]?.choice, "approve");
        assert.deepEqual(rememberApproval(voiceDecisions[0]?.remember), webChoice === "once" ? {} : { always: true, webPermissionKind: webChoice });
      } else {
        const vAlways = [...document.querySelectorAll("button")].find((b) => b.textContent === pres.secondaryAlwaysButtonLabel);
        assert.ok(vAlways, `${locale} ${label}: expected secondary always button in VoiceApprovalCard`);
        await act(async () => vAlways.click());
        assert.equal(voiceDecisions[0]?.remember, true, `${locale} ${label}: voice secondary button must pass remember:true`);
      }

      if (expectedKind === "account-read-auto" || expectedKind === "health-read-auto" || part.readDuration === "chat") {
        const health = expectedKind === "health-read-auto";
        await renderAndSettle(el(ApprovalCard, { chatId: "matrix-ui",
          part: { ...part, status: "approved", savedConsent: false, readDuration: "chat" } }));
        assert.ok(info().textContent.includes(dict["parts.permission.chat"]));
        assert.ok(info().textContent.includes(dict[health ? "connections.healthChats" : "connections.chatReads"]));
        assert.equal(info().dataset.approvalOwner, consentControlId(health ? "health-chat" : "account-read-chat"));
        assert.equal(info().querySelector("a")?.getAttribute("href"), "/connections?chatPermissions=" + (health ? "health" : "reads"));
      }
      // Only a current server-issued permission can be saved without a fresh run.
      const { remember } = part;
      const liveOnly = ["browser-site", "other-app-chat", "web-scope"].includes(expectedKind) ||
        target?.kind === "web" || part.app === "telegram";
      await renderScheduledStop(part, !liveOnly);
      const scheduledChoice = document.querySelector('input[type="checkbox"]');
      if (liveOnly) {
        assert.equal(scheduledChoice, null, label);
        if (part.app === "web") assert.ok(document.body.textContent.includes(dict["parts.permission.rememberOnRun"]));
      } else {
        assert.equal(scheduledChoice?.checked, false, label + " must start unchecked");
        const copy = scheduledChoice.closest("label").textContent;
        assert.ok(copy.includes(pres.alwaysChoiceLabel || pres.secondaryAlwaysButtonLabel), label);
        const scheduledOnly = ["folder-write", "health-read-auto"].includes(expectedKind) || target?.kind === "composio";
        const hint = scheduledOnly ? "parts.permission.scheduledOnly" :
          target?.kind === "connection" ? "parts.permission.allAccounts" : "parts.permission.allRuns";
        assert.ok(copy.includes(dict[hint]), label);
        assert.ok([...document.querySelectorAll("button")].some(b => b.textContent === dict["parts.permission.save"] && b.disabled));
      }
      if (settings) {
        await renderScheduledStop(part, false);
        assert.equal(info().textContent, explanation);
        assert.equal(info().querySelector("a")?.getAttribute("href"), settings);
        assert.equal(document.querySelector('input[type="checkbox"],[role="radio"]'), null, "Snapshots alone cannot grant stale access");
        assert.ok(document.body.textContent.includes(dict["parts.permission.rerun"]));
        for (const savedConsent of [true, false, undefined]) {
          const selected = webChoice && [remember.primary, ...remember.alternatives].find(scope => scope.kind === webChoice);
          const receipt = savedConsent && selected ? { kind: "web-scope", primary: selected, alternatives: [] } : remember;
          await renderAndSettle(el(ApprovalCard, { chatId: "matrix-ui", part: { ...part, remember: receipt, status: "approved", savedConsent } }));
          if (savedConsent === undefined) assert.equal(info(), null, "Older approvals cannot claim a saved decision");
          else {
            assert.ok(info().textContent.includes(dict[savedConsent ? "parts.permission.saved" : "parts.permission.unsaved"]));
            if (selected) assert.equal(info().textContent.includes(tFn("web.remember." + webChoice, { site })), savedConsent);
            assert.equal(info().querySelector("a")?.getAttribute("href"), settings);
          }
          assert.equal(document.querySelector('input[type="checkbox"],button'), null);
        }
      }
    }

    await renderAndSettle(el(ApprovalCard, { chatId: "matrix-ui", part: { ...link, status: "approved", savedConsent: true } }));
    const linkReceipt = document.querySelector('[data-approval-consent="browser-site"]');
    assert.ok(linkReceipt.textContent.includes(dict["browser.site.links"]));
    assert.ok(linkReceipt.textContent.includes(actionOrigin));
    assert.ok(!linkReceipt.textContent.includes(privateId));
    assert.equal(linkReceipt.querySelector("a").getAttribute("href"), "/settings?section=browser");

    // Browser session choices are independent of saved access and require an explicit click.
    const origin = "https://portal.example.test";
    for (const permission of ["access", "links", undefined]) {
      const opening = Boolean(permission);
      const part = {
        type: "approval", id: "card-session-" + permission, app: "browser", kind: "send", title: "Browser action",
        fields: [], canAlways: opening, status: "pending",
        browserSession: { scopeId: opening ? null : "scope_demo", revision: 0, origin, actions: true, ...(opening ? { resources: true } : {}) },
        ...(opening ? { remember: { kind: "browser-site", site: { origin, permission } } } : { oneTimeReason: "browser-committing-action" }),
      };
      const prompt = approvalPrompt(part, tFn, locale);
      for (const voice of [false, true]) {
        let clicked;
        const card = voice ? el(VoiceApprovalCard, { approval: part, prompt, busy: false, status: "Listening",
          onDecide: (_choice, remember) => { clicked = rememberApproval(remember); } })
          : el(ApprovalCard, { part, chatId: "matrix-ui" });
        const key = [locale, part.id, voice].join("-");
        await renderAndSettle(el("div", { key, "data-decision-view": key }, card));
        const boxes = [...document.querySelectorAll('input[type="checkbox"]')];
        assert.equal(boxes.length, opening ? 3 : 1);
        assert.ok(boxes.every(b => !b.checked));
        await act(async () => boxes[0].click());
        if (opening) {
          await act(async () => boxes[1].click());
          const extra = () => [...document.querySelectorAll('input[type="checkbox"]')].find(input => !boxes.includes(input));
          assert.equal(extra().checked, false, "allowing resources for now must not save them");
          await act(async () => extra().click());
          await act(async () => boxes[1].click());
          assert.equal(extra(), undefined);
          await act(async () => boxes[1].click());
          assert.equal(extra().checked, false, "removing a session grant clears its persistence choice");
          await act(async () => extra().click());
        }
        const label = voice ? prompt.approve : resolveApprovalPresentation(part, undefined, tFn).yesLabel;
        const approve = [...document.querySelectorAll("button")].find(b => b.textContent === label);
        const choice = await clickDecision(approve, part, key, voice ? () => clicked : undefined);
        assert.deepEqual(choice.browserSession, opening ? { actions: true, resources: true } : { actions: true });
        assert.equal(choice.rememberBrowserResources, opening ? true : undefined);
        assert.ok(!choice.always);
      }
    }

    const actionPrompt = approvalPrompt(pointer, tFn, locale);
    const actionLabel = tFn("browser.site.actionsHint", { site: actionOrigin });
    assert.equal(actionPrompt.question, dict["voice.approval.browser"]);
    assert.equal(spokenDecision(actionPrompt.approve, actionPrompt), "approve");
    assert.equal(spokenDecision(actionPrompt.deny, actionPrompt), "deny");
    assert.equal(spokenDecision(actionLabel, actionPrompt), undefined);
    assert.ok(!actionPrompt.speech.includes(actionOrigin));
    for (const voice of [false, true]) {
      for (const mode of ["once", "session", "site", "both", "deny"]) {
        let clicked;
        const card = voice ? el(VoiceApprovalCard, { approval: pointer, prompt: actionPrompt, busy: false, status: "Listening",
          onDecide: (decision, remember) => { clicked = { decision, ...rememberApproval(remember) }; } })
          : el(ApprovalCard, { part: pointer, chatId: "matrix-ui" });
        const key = [locale, pointer.id, voice, mode].join("-");
        await renderAndSettle(el("div", { key, "data-decision-view": key }, card));
        const boxes = [...document.querySelectorAll('input[type="checkbox"]')];
        assert.deepEqual(boxes.map(b => b.checked), [false, false]);
        assert.ok(boxes[0].closest("label").textContent.includes(dict["browser.session.actions"]));
        assert.equal(boxes[1].closest("label").textContent, actionLabel);
        if (["session", "both", "deny"].includes(mode)) await act(async () => boxes[0].click());
        if (["site", "both", "deny"].includes(mode)) await act(async () => boxes[1].click());
        const pres = resolveApprovalPresentation(pointer, undefined, tFn);
        const label = mode === "deny" ? (voice ? actionPrompt.deny : pres.noLabel) : (voice ? actionPrompt.approve : pres.yesLabel);
        const button = [...document.querySelectorAll("button")].find(b => b.textContent === label);
        const choice = await clickDecision(button, pointer, key, voice ? () => clicked : undefined);
        assert.equal(choice.decision, mode === "deny" ? "deny" : "approve");
        assert.equal(choice.always, mode === "site" || mode === "both" ? true : undefined);
        assert.deepEqual(choice.browserSession, mode === "session" || mode === "both" ? { actions: true } : undefined);
        assert.equal(choice.browserChatTyping, undefined);
      }
    }
    for (const savedConsent of [false, true]) {
      await renderAndSettle(el(ApprovalCard, { chatId: "matrix-ui", part: {
        ...pointer, status: "approved", savedConsent, requestedBrowserSession: { actions: true },
      } }));
      const receipt = document.querySelector('[data-approval-consent="browser-site"]');
      assert.ok(receipt.textContent.includes(dict["browser.session.actionsRequested"]));
      assert.ok(!receipt.textContent.includes(dict["parts.permission.unsaved"]));
      assert.equal(receipt.textContent.includes(actionOrigin), savedConsent);
      assert.equal(receipt.querySelector("a").getAttribute("href"), "/settings?section=browser");
    }

    // Typing can be granted independently for the chat, VM session and exact site.
    const typing = {
      type: "approval", id: "browser-type", app: "browser", kind: "send", title: "Type in response?",
      fields: [{ label: "Text", value: "Synthetic response" }], canAlways: true, status: "pending",
      browserSession: { scopeId: "scope_demo", revision: 0, origin, actions: true },
      browserChatTyping: true, remember: { kind: "browser-site", site: { origin, permission: "typing" } },
    };
    const prompt = approvalPrompt(typing, tFn, locale);
    assert.equal(spokenDecision(prompt.approve, prompt), "approve");
    assert.equal(spokenDecision(prompt.deny, prompt), "deny");
    assert.equal(spokenDecision(dict["browser.chatTyping.label"], prompt), undefined);
    assert.ok(!prompt.speech.includes("Synthetic response"));
    for (const voice of [false, true]) {
      for (const mode of ["chat", "all", "site", "deny"]) {
        let clicked;
        const card = voice ? el(VoiceApprovalCard, { approval: typing, prompt, busy: false, status: "Listening",
          onDecide: (decision, remember) => { clicked = { decision, ...rememberApproval(remember) }; } })
          : el(ApprovalCard, { part: typing, chatId: "matrix-ui" });
        const key = [locale, typing.id, voice, mode].join("-");
        await renderAndSettle(el("div", { key, "data-decision-view": key }, card));
        const boxes = [...document.querySelectorAll('input[type="checkbox"]')];
        assert.equal(boxes.length, 3);
        assert.ok(boxes.every(box => !box.checked));
        const labels = boxes.map(box => box.closest("label").textContent);
        assert.ok(labels[0].includes(dict["browser.chatTyping.label"]) && labels[0].includes(dict["browser.chatTyping.hint"]));
        assert.ok(labels[1].includes(dict["browser.session.actions"]));
        assert.ok(labels[2].includes(tFn("browser.site.alwaysType", { site: origin })));
        await act(async () => boxes[0].click());
        assert.deepEqual(boxes.map(box => box.checked), [true, false, false]);
        if (mode === "site") await act(async () => boxes[0].click());
        if (mode === "all") await act(async () => boxes[1].click());
        if (mode === "all" || mode === "site") await act(async () => boxes[2].click());
        const pres = resolveApprovalPresentation(typing, undefined, tFn);
        const label = mode === "deny" ? (voice ? prompt.deny : pres.noLabel) : (voice ? prompt.approve : pres.yesLabel);
        const button = [...document.querySelectorAll("button")].find(b => b.textContent === label);
        const choice = await clickDecision(button, typing, key, voice ? () => clicked : undefined);
        assert.equal(choice.decision, mode === "deny" ? "deny" : "approve");
        assert.equal(choice.browserChatTyping, mode === "all" || mode === "chat" ? true : undefined);
        assert.deepEqual(choice.browserSession, mode === "all" ? { actions: true } : undefined);
        assert.equal(!!choice.always, mode === "site" || mode === "all");
      }
    }
    for (const savedConsent of [false, true]) {
      await renderAndSettle(el(ApprovalCard, { chatId: "matrix-ui", part: {
        ...typing, status: "approved", savedConsent, savedBrowserChatTyping: true,
      } }));
      const typingReceipt = document.querySelector('[data-approval-consent="browser-typing-chat"]');
      assert.equal(typingReceipt.dataset.approvalOwner, consentControlId("browser-typing-chat"));
      assert.ok(typingReceipt.textContent.includes(dict[savedConsent ? "browser.chatTyping.savedBoth" : "browser.chatTyping.saved"]));
      assert.equal(typingReceipt.querySelector("a").getAttribute("href"), "/settings?section=browser");
    }
    await renderAndSettle(el(ApprovalCard, { chatId: "matrix-ui", part: { ...typing, browserChatTyping: undefined } }));
    assert.equal(document.querySelectorAll('input[type="checkbox"]').length, 2);
    assert.ok(!document.body.textContent.includes(dict["browser.chatTyping.label"]));

    // Desktop session auto-approve choices are click-only on both commit-gate and ask-every cards across Text & Voice UI.
    for (const scope of ["commit-gate", "actions"]) {
      const part = {
        type: "approval", id: "card-desktop-session-" + scope, app: "desktop", kind: "write",
        title: "Click coordinate in Microsoft Excel", fields: [{ label: "App", value: "Microsoft Excel", source: "server" }],
        canAlways: false, oneTimeReason: scope === "commit-gate" ? "desktop-commit-action" : "desktop-action",
        desktopSession: { app: "Microsoft Excel", scope }, status: "pending",
      };
      const desktopPrompt = approvalPrompt(part, tFn, locale);
      const boxLabel = tFn("desktop.session.autoApprove", { app: "Microsoft Excel" });
      const boxHint = dict["desktop.session.hint"];
      assert.equal(spokenDecision(boxLabel, desktopPrompt), undefined, "Voice speech must not match desktop session checkbox");
      for (const voice of [false, true]) {
        let clicked;
        const card = voice
          ? el(VoiceApprovalCard, { approval: part, prompt: desktopPrompt, busy: false, status: "Listening",
              onDecide: (_choice, remember) => { clicked = rememberApproval(remember); } })
          : el(ApprovalCard, { part, chatId: "matrix-ui" });
        const key = [locale, part.id, voice].join("-");
        await renderAndSettle(el("div", { key, "data-decision-view": key }, card));
        const boxes = [...document.querySelectorAll('input[type="checkbox"]')];
        assert.equal(boxes.length, 1, `${key}: expected desktop session checkbox`);
        assert.equal(boxes[0].checked, false);
        const labelText = boxes[0].closest("label").textContent;
        assert.ok(labelText.includes(boxLabel) && labelText.includes(boxHint), `${key}: expected localized label & hint`);
        await act(async () => boxes[0].click());
        const approveLabel = voice ? desktopPrompt.approve : resolveApprovalPresentation(part, undefined, tFn).yesLabel;
        const approveBtn = [...document.querySelectorAll("button")].find(b => b.textContent === approveLabel);
        const choice = await clickDecision(approveBtn, part, key, voice ? () => clicked : undefined);
        assert.equal(choice.desktopSession, true, `${key}: checking box must send desktopSession:true`);
        assert.equal(choice.always, undefined, `${key}: desktop session must not set always`);
      }
      await renderAndSettle(el(ApprovalCard, { chatId: "matrix-ui", part: { ...part, status: "approved", savedDesktopSession: true } }));
      const receipt = document.querySelector('[data-approval-consent="desktop-session"]');
      assert.ok(receipt && receipt.textContent.includes(tFn("desktop.session.saved", { app: "Microsoft Excel" })), `${locale} ${scope}: expected saved receipt`);
    }

    // One-time cards MUST render ZERO remember checkboxes, radios, or secondary always buttons!
    for (const { label, part: fixture, reason } of oneTimeCases) {
      const part = { ...fixture };
      if (reason === "browser-model-switch") {
        const runtime = translator(locale);
        part.title = runtime("plugin.browser.modelSwitch.title");
        part.body = runtime("plugin.browser.modelSwitch.body", { provider: part.account });
      }
      assert.ok(Object.hasOwn(ONE_TIME_ONLY_REASONS, reason));
      assert.equal(part.oneTimeReason, reason);
      const conn = state.connections.find((c) => c.app === part.app);
      const pres = resolveApprovalPresentation(part, conn, tFn);
      assert.equal(pres.hasRememberOption, false, `${locale} ${label}: one-time card must have hasRememberOption:false`);
      await renderAndSettle(el("div", { key: `ot-${locale}-${part.id}` }, el(ApprovalCard, { part, chatId: "matrix-ui" })));
      const once = dict["parts.oneTime." + reason];
      const checkCard = () => {
        if (reason === "browser-model-switch") {
          assert.match(part.title, /Gemini Helium/);
          assert.ok(part.body.includes(part.account) && document.body.textContent.includes(part.body));
          assert.ok(!document.body.textContent.includes(dict["disclosure.manageModelPermissions"]));
          assert.deepEqual([...document.querySelectorAll("button")].map(b => b.textContent).sort(),
            [dict["browser.modelSwitch.switch"], dict["browser.modelSwitch.keep"]].sort());
        }
      };
      checkCard();
      assert.ok(once && document.body.textContent.includes(once), label + " must explain why access cannot be saved");
      assert.equal(document.querySelector('input[type="checkbox"]'), null, `${locale} ${label}: unexpected checkbox`);
      assert.equal(document.querySelector('[role="radio"]'), null, `${locale} ${label}: unexpected radio`);
      await renderAndSettle(el(VoiceApprovalCard, { approval: part, prompt: approvalPrompt(part, tFn, locale), busy: false, onDecide: () => {},
        onTogglePreview: () => assert.fail("Cannot exclude the image under review") }));
      checkCard();
      assert.ok(document.body.textContent.includes(once));
      assert.equal(document.querySelector('input[type="checkbox"],[role="radio"]'), null);
      assert.equal(document.querySelectorAll("button").length, 2, "Only Yes and No are allowed");
      if (reason === "browser-model-switch") {
        const prompt = approvalPrompt(part, tFn, locale);
        assert.equal(prompt.question, tFn("voice.approval.browserModelSwitch", { provider: part.account }));
        assert.match(prompt.speech, /Gemini Helium/);
        assert.match(prompt.speech, /OpenRouter/);
        assert.doesNotMatch(approvalPrompt({ ...part, account: "private account" }, tFn, locale).speech, /private account/);
        assert.equal(spokenDecision(dict["common.yes"], prompt), "approve");
        assert.equal(spokenDecision(dict["voice.approval.switchWord"], prompt), "approve");
        assert.equal(spokenDecision(dict["common.no"], prompt), "deny");
        assert.equal(spokenDecision(dict["parts.approval.sendYes"], prompt), undefined);
        await renderAndSettle(el(ApprovalCard, { part: { ...part, status: "approved", savedConsent: false }, chatId: "matrix-ui" }));
        assert.equal(document.body.textContent, dict["browser.modelSwitch.switched"] + " · OpenRouter");
        for (const status of ["denied", "expired"]) {
          await renderAndSettle(el(ApprovalCard, { part: { ...part, status }, chatId: "matrix-ui" }));
          assert.equal(document.body.textContent, dict["browser.modelSwitch.kept"]);
        }
      }
      await renderScheduledStop(part, false);
      assert.ok(document.body.textContent.includes(once));
      assert.equal(document.querySelector('input[type="checkbox"],[role="radio"]'), null);
      assert.ok(!document.body.textContent.includes(dict["parts.permission.rememberOnRun"]));
    }
  }
});

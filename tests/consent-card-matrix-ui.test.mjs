// Exhaustive DOM parity test rendering real RunSession-emitted ApprovalParts across all RememberOffer
// kinds (including a live 7-step partial:true GMAIL_BATCH_MODIFY_MESSAGES card) AND canonical one-time cards
// in both Text chat (<ApprovalCard>) and Voice mode (<VoiceApprovalCard>) for all supported locales.

import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { ONE_TIME_ONLY_REASONS, REMEMBER_OFFER_UI, deriveRememberOffer } from "../shared/consent-registry.ts";
import { setOtherApp } from "../server/connectors/access.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { confirmedBatch } from "./helpers/batch-receipt.ts";
import { translate } from "../src/locales/index.ts";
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
  const { ApprovalCard } = await import("../src/features/chat/Parts.tsx");
  const { VoiceApprovalCard } = await import("../src/features/voice/VoiceCards.tsx");
  const { resolveApprovalPresentation } = await import("../src/features/chat/approvalPresentation.ts");
  const { approvalPrompt, spokenDecision } = await import("../src/features/voice/voiceApproval.ts");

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

  const liveStandingBatchCard = await produceGmailCard("ui-gmail-standing", ["gmail:ca_gmail_primary"], "ask", sevenStepBatch);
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

  // Include every RememberOffer kind plus canonical one-time cards.
  const rememberCases = [
    { label: "live 7-step Gmail batch (standing)", part: liveStandingBatchCard, expectedKind: "standing" },
    { label: "live 7-step Gmail batch (disclosure-trust)", part: liveDisclosureBatchCard, expectedKind: "disclosure-trust" },
    { label: "live 3-step Mercury MCP cross-source batch (other-app disclosure-trust)", part: liveMercuryCrossBatchCard, expectedKind: "disclosure-trust" },
    { label: "live Gmail TRASH batch (sensitive)", part: liveSensitiveBatchCard, expectedKind: "sensitive" },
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
      label: "web-scope radios",
      expectedKind: "web-scope",
      part: {
        type: "approval", id: "card-web-scope", app: "web", kind: "read", title: "Search the web?",
        fields: [{ label: "Query", value: "weather" }], canAlways: true, status: "pending",
        webPermission: { kind: "query", value: "weather" },
        webPermissionAlternatives: [{ kind: "searches" }],
        remember: { kind: "web-scope", primary: { kind: "query", value: "weather" }, alternatives: [{ kind: "searches" }] },
      },
    },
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
      ["signal", "Signal", "readPolicy", "chat", "messaging.remember"],
      ["openbudget", "OpenBudget", "readPolicy", "once", "openbudget.rememberBank"],
      ["openbudget", "OpenBudget", "investmentReadPolicy", "once", "openbudget.rememberInvestments"],
    ].map(([app, name, policyKey, readDuration, rememberLabel]) => ({
      label: app + " " + policyKey, expectedKind: "plugin-read-auto", rememberLabel,
      part: {
        type: "approval", id: "card-" + app + "-" + policyKey, app, kind: "read", readDuration,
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

  const oneTimeCases = [
    { label: "live unverified Gmail op", part: liveUnverifiedCard, reason: "unverified-tool" },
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

  async function renderAndSettle(node) {
    await act(async () => {
      root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, node)));
    });
    await act(async () => new Promise((r) => setTimeout(r, 10)));
  }

  for (const [locale, dict] of [["en", en], ["pt-BR", ptBR], ["bg", bg]]) {
    const tFn = translate.bind(null, locale);
    await act(async () => {
      useApp.getState().set({
        settings: { ...state.settings, locale },
        connections: structuredClone(state.connections),
      });
    });

    for (const { label, part, expectedKind, rememberLabel } of rememberCases) {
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
      const controlSpec = REMEMBER_OFFER_UI[expectedKind];
      const beforeCount = sentDecisions.length;
      if (controlSpec.control === "checkbox") {
        const box = document.querySelector('input[type="checkbox"]');
        assert.ok(box, `${locale} ${label}: expected checkbox in ApprovalCard`);
        assert.equal(box.checked, false);
        assert.ok(document.body.textContent.includes(pres.alwaysChoiceLabel), `${locale} ${label}: missing label "${pres.alwaysChoiceLabel}"`);
        await act(async () => box.click());
        const approveBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === pres.yesLabel);
        assert.ok(approveBtn, `${locale} ${label}: expected approve button "${pres.yesLabel}"`);
        await act(async () => approveBtn.click());
      } else if (controlSpec.control === "radios") {
        const radios = document.querySelectorAll('[role="radio"]');
        assert.ok(radios.length >= 2, `${locale} ${label}: expected radio options in ApprovalCard`);
        await act(async () => radios[1].click());
        const approveBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === pres.yesLabel);
        assert.ok(approveBtn, `${locale} ${label}: expected approve button "${pres.yesLabel}"`);
        await act(async () => approveBtn.click());
      } else {
        const alwaysBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === pres.secondaryAlwaysButtonLabel);
        assert.ok(alwaysBtn, `${locale} ${label}: expected secondary always button "${pres.secondaryAlwaysButtonLabel}"`);
        await act(async () => alwaysBtn.click());
      }
      assert.equal(sentDecisions.length, beforeCount + 1, `${locale} ${label}: expected decision POST`);
      assert.equal(sentDecisions.at(-1).body.decision, "approve");
      assert.equal(sentDecisions.at(-1).body.always, true, `${locale} ${label}: expected always:true`);
      assert.equal(sentDecisions.at(-1).body.via, "click", `${locale} ${label}: expected via:"click"`);

      // Render Voice mode <VoiceApprovalCard>
      const voiceDecisions = [];
      const prompt = approvalPrompt(part, tFn, locale);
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
      if (controlSpec.control === "checkbox") {
        const vBox = document.querySelector('input[type="checkbox"]');
        assert.ok(vBox, `${locale} ${label}: expected checkbox in VoiceApprovalCard`);
        assert.equal(vBox.checked, false);
        if (rememberLabel) assert.ok(document.body.textContent.includes(pres.alwaysChoiceLabel));
        await act(async () => vBox.click());
        const yesBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === prompt.approve);
        assert.ok(yesBtn);
        await act(async () => yesBtn.click());
        assert.equal(voiceDecisions[0]?.remember, true, `${locale} ${label}: voice click checkbox must pass remember:true`);
      } else if (controlSpec.control === "radios") {
        const vRadios = document.querySelectorAll('[role="radio"]');
        assert.ok(vRadios.length >= 2, `${locale} ${label}: expected radios in VoiceApprovalCard`);
        await act(async () => vRadios[1].click());
        const yesBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === prompt.approve);
        assert.ok(yesBtn);
        await act(async () => yesBtn.click());
        assert.ok(voiceDecisions[0]?.remember, `${locale} ${label}: voice click radio must pass selected remember scope`);
      } else {
        const vAlways = [...document.querySelectorAll("button")].find((b) => b.textContent === pres.secondaryAlwaysButtonLabel);
        assert.ok(vAlways, `${locale} ${label}: expected secondary always button in VoiceApprovalCard`);
        await act(async () => vAlways.click());
        assert.equal(voiceDecisions[0]?.remember, true, `${locale} ${label}: voice secondary button must pass remember:true`);
      }
    }

    // Browser session choices are independent of saved access and require an explicit click.
    const origin = "https://portal.example.test";
    for (const opening of [true, false]) {
      const part = {
        type: "approval", id: "card-session-" + opening, app: "browser", kind: "send", title: "Browser action",
        fields: [], canAlways: opening, status: "pending",
        browserSession: { scopeId: opening ? null : "scope_demo", revision: 0, origin, actions: true, ...(opening ? { resources: true } : {}) },
        ...(opening ? { remember: { kind: "browser-site", site: { origin, permission: "access" } } } : { oneTimeReason: "browser-committing-action" }),
      };
      const prompt = approvalPrompt(part, tFn, locale);
      const { rememberApproval } = await import("../src/lib/webApproval.ts");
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
        if (opening) await act(async () => boxes[1].click());
        const label = voice ? prompt.approve : resolveApprovalPresentation(part, undefined, tFn).yesLabel;
        const approve = [...document.querySelectorAll("button")].find(b => b.textContent === label);
        await act(async () => approve.click());
        const choice = voice ? clicked : sentDecisions.at(-1).body;
        assert.deepEqual(choice.browserSession, opening ? { actions: true, resources: true } : { actions: true });
        assert.ok(!choice.always);
      }
    }

    // One-time cards MUST render ZERO remember checkboxes, radios, or secondary always buttons!
    for (const { label, part, reason } of oneTimeCases) {
      assert.ok(Object.hasOwn(ONE_TIME_ONLY_REASONS, reason));
      assert.equal(part.oneTimeReason, reason);
      const conn = state.connections.find((c) => c.app === part.app);
      const pres = resolveApprovalPresentation(part, conn, tFn);
      assert.equal(pres.hasRememberOption, false, `${locale} ${label}: one-time card must have hasRememberOption:false`);
      await renderAndSettle(el("div", { key: `ot-${locale}-${part.id}` }, el(ApprovalCard, { part, chatId: "matrix-ui" })));
      assert.equal(document.querySelector('input[type="checkbox"]'), null, `${locale} ${label}: unexpected checkbox`);
      assert.equal(document.querySelector('[role="radio"]'), null, `${locale} ${label}: unexpected radio`);
    }
  }
});

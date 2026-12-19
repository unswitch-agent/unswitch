import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  CONSENT_REGISTRY,
  approvalConsent,
  DISCLOSURE_TRUST_OWNERS,
  ONE_TIME_ONLY_REASONS,
  LOOKUP_DISCLOSURE_PLUGINS,
  PLUGIN_READ_POLICIES,
  REMEMBER_OFFER_UI,
  deriveRememberOffer,
  type DisclosureTrustTarget,
  type OneTimeOnlyReason,
  type RememberOffer,
  type ReadPolicyPlugin,
  type ReusableConsentKind,
} from "../shared/consent-registry.ts";
import { resolveCardConsent } from "../server/security/card-consent.ts";
import { APP_IDS } from "../shared/types/policy-primitives.ts";
import { setOtherApp } from "../server/connectors/access.ts";
import type { ApprovalPart, Chat, Connection, CustomMcpServer } from "../shared/types.ts";
import { composioSpecs, reviewComposioMetadata, reviewFor } from "../server/connectors/composio/index.ts";
import { plannedCalls } from "../server/connectors/composio/dispatch.ts";
import { actions, catalogEffect, readTools, unsupportedDelivery } from "../server/connectors/composio/operations.ts";
import { hostedParameterContracts, parameterCoverage } from "../server/connectors/composio/parameters.ts";
import { hostedChangeScopes } from "../server/connectors/composio/sensitive-changes.ts";
import { buildDirectMailTools } from "../server/connectors/direct/mail.ts";
import { removeAllDirectAccountsAsync, upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import { reviewHealthRead } from "../server/connectors/health-consent.ts";
import { reviewPluginRead, setPluginReadPolicy } from "../server/connectors/plugin-consent.ts";
import { reviewMcpCall } from "../server/connectors/mcp.ts";
import { RunSession } from "../server/engine/session.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { FILE_TOOLS } from "../server/files/tools.ts";
import { _setSandboxStatusForTest, sandboxStatus } from "../server/files/sandbox/index.ts";
import { defaultNotesRoot } from "../server/notes/store.ts";
import { buildNotesTools } from "../server/notes/tools.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { buildScheduleTools } from "../server/schedules/tools.ts";
import { connectorCatalog } from "../server/connectors/composio/catalog.ts";
import { fileTransfer } from "../server/connectors/composio/files.ts";
import { composioFindApp } from "../server/connectors/composio/lookup.ts";
import { buildICloudCalendarTools } from "../server/connectors/direct/caldav.ts";
import { buildICloudDriveTools } from "../server/connectors/direct/icloud-drive.ts";
import { pluginContextFor, registerPlugin } from "../server/core/plugins.ts";
import { archiveToolOutput, deleteArchivedChat } from "../server/engine/context-archive.ts";
import { modelToolResult, resolveArchiveToolSource } from "../server/engine/model-tool-result.ts";
import { modelCategoriesForSource, modelDisclosureRules } from "../server/store/model-context.ts";
import { TOOLS } from "../server/tools/index.ts";
import { SERVER_PLUGINS } from "../plugins/index.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { WEB_REQUEST, WEB_TOOLS } from "../server/tools/web.ts";
import { approvalSpec } from "../src/features/voice/voiceApproval.ts";
import { confirmedBatch } from "./helpers/batch-receipt.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { hostedExamples } from "./helpers/hosted-operation-examples.ts";

const BATCH_TOOL = "COMPOSIO_MULTI_EXECUTE_TOOL";
const BATCH_SCHEMA = {
  name: BATCH_TOOL,
  inputSchema: {
    type: "object" as const,
    properties: { tools: { items: { properties: { account: { type: "string" } } } } },
  },
};
const MODEL = { provider: "openai", id: "gpt-5", name: "GPT-5" };

/**
 * Deterministic invariant verifier run on EVERY ApprovalPart emitted across the server matrix.
 * Guarantees server card, `deriveRememberOffer`, `approvalSpec`, and canonical `oneTimeReason`
 * can never silently diverge or dead-end (full presentation + DOM parity is verified in `consent-card-matrix-ui.test.mjs`).
 */
function assertCardInvariants(
  card: ApprovalPart,
  _conn: Connection | undefined,
  expected: { canAlways: true; rememberKind: RememberOffer["kind"]; label: string } | { canAlways: false; oneTimeReason: OneTimeOnlyReason; label: string },
) {
  const { label } = expected;
  assert.equal(card.canAlways, expected.canAlways, `${label}: unexpected canAlways`);
  assert.deepEqual(deriveRememberOffer(card), card.remember, `${label}: deriveRememberOffer must match card.remember`);
  const spec = approvalSpec(card);
  if (card.reason !== "unverified-tool") {
    assert.notEqual(spec.chatYesKey, "parts.approval.allowCall", `${label}: verified card must never show "Allow this call"`);
  }
  if (expected.canAlways) {
    assert.equal(card.oneTimeReason, undefined, `${label}: grantable card must not carry oneTimeReason`);
    assert.equal(card.remember?.kind, expected.rememberKind, `${label}: unexpected remember.kind`);
  } else {
    assert.equal(card.remember, undefined, `${label}: one-time card must not carry remember`);
    assert.ok(
      card.oneTimeReason && Object.hasOwn(ONE_TIME_ONLY_REASONS, card.oneTimeReason),
      `${label}: every canAlways:false card must carry a canonical oneTimeReason (got ${String(card.oneTimeReason)})`,
    );
    assert.equal(card.oneTimeReason, expected.oneTimeReason, `${label}: unexpected oneTimeReason`);
  }
}

function makeChat(id: string, opts: { scheduledTaskId?: string; privateSources?: string[] } = {}): Chat {
  return {
    id,
    title: id,
    projectId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    model: null,
    pinned: false,
    memoryPaused: false,
    running: false,
    waiting: null,
    preview: "",
    privateSources: opts.privateSources ?? [],
    ...(opts.scheduledTaskId ? { scheduledTaskId: opts.scheduledTaskId } : {}),
  };
}

async function waitForCard(session: RunSession): Promise<ApprovalPart> {
  for (let i = 0; i < 80; i++) {
    const card = session.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    if (card) return card;
    await setImmediate();
  }
  throw new Error("Timed out waiting for pending approval card");
}

function setupGmail() {
  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER);
  const gmail = state.connections.find((c) => c.app === "gmail")!;
  Object.assign(gmail, {
    state: "ready",
    access: "ask",
    readPolicy: "allow",
    disclosurePolicy: "ask",
    uninstalled: false,
    disconnected: false,
    standing: [],
    accounts: [{ id: "acc_gmail", composioId: "ca_gmail_primary", label: "alice@example.test", status: "active", connectedAt: 100 }],
  });
  return { state, gmail };
}

describe("Approval card & scheduled-task consent consistency invariants", () => {
  it("retains every registered plugin read choice through final disclosure review and reuses it in a private chat", async t => {
    t.after(() => resetUser(LOCAL_USER));
    for (const pluginId of Object.keys(PLUGIN_READ_POLICIES) as ReadPolicyPlugin[]) {
      registerPlugin(SERVER_PLUGINS[pluginId]);
      for (const policyKey of PLUGIN_READ_POLICIES[pluginId]) {
        const state = resetUser(LOCAL_USER);
        state.enabledExtensions[pluginId] = true;
        state.pluginSettings[pluginId] = { enrollment: "fixture-profile", accountId: "fixture-profile", readSince: 12 };
        const label = pluginId + "." + policyKey;
        const chat = makeChat("private-" + pluginId, { privateSources: ["notes"] });
        state.chats.push(chat);
        (state.disclosureEvidence ??= {})[chat.id] = { overflow: true, incomplete: true, tokens: [], results: [] };
        const run = new RunSession(LOCAL_USER, chat, MODEL, [{
          name: "fixture_lookup", app: pluginId, pluginId, live: true, readsPrivateData: true, label, description: label,
          parameters: {}, running: () => label, targetIdentity: () => "fixture-profile",
          review: (args, ctx) => reviewPluginRead(ctx, pluginId, { title: label, fields: [], details: JSON.stringify(args) }, policyKey),
          run: () => ({ text: "Fixture", summary: label }),
        }]);
        try {
          const lookup = (id: string, args = {}) => run.callTool(id, "fixture_lookup", args, AbortSignal.timeout(4000));
          const guarded = lookup("filtered", { limit: 100, filter: "fixture_12001" });
          const first = await waitForCard(run);
          assertCardInvariants(first, undefined, { canAlways: true, rememberKind: "plugin-read-auto", label });
          assert.ok(first.remember?.kind === "plugin-read-auto");
          assert.equal(first.remember.target.policyKey, policyKey, label);
          assert.equal(run.decide({ partId: first.id, decision: "approve", always: true, via: "voice" }), false);
          assert.ok(run.decide({ partId: first.id, decision: "approve", always: true, via: "click" }));
          assert.equal((await guarded).isError, false, label);
          assert.equal(first.savedConsent, true, label);
          for (const [index, args] of [{}, { limit: 100 }, { limit: 10, offset: 20 },
            { startDate: "2026-12-10", endDate: "2026-12-15", limit: 100 }].entries()) {
            const repeated = lookup("repeat-" + index, args);
            await setImmediate();
            assert.equal(run.current.parts?.filter(p => p.type === "approval").length, 1, label + JSON.stringify(args));
            assert.equal((await repeated).isError, false, label);
          }
          setPluginReadPolicy(LOCAL_USER, pluginId, "each", policyKey);
          const revoked = lookup("revoked", { limit: 100 });
          const card = await waitForCard(run);
          assertCardInvariants(card, undefined, { canAlways: true, rememberKind: "plugin-read-auto", label });
          assert.ok(run.decide({ partId: card.id, decision: "deny", via: "click" }));
          assert.equal((await revoked).isError, true, label);
        } finally { run.stop(); }
      }
    }
  });

  it("reserves one-time online OCR approval for an image sent to the selected model", () => {
    const card = { app: "model-provider" as const, kind: "send", tool: "online_ocr",
      multipleDestinations: false, hasReusableTarget: false, verifiedRead: false };
    assert.deepEqual(resolveCardConsent(undefined, "online-ocr", card), { canAlways: false, oneTimeReason: "online-ocr" });
    assert.equal(resolveCardConsent(undefined, "online-ocr", { ...card, tool: "model_input" }), undefined);
    assert.equal(resolveCardConsent(undefined, "online-ocr", { ...card, app: "gmail" }), undefined);
    assert.equal(resolveCardConsent(undefined, "online-ocr", { ...card, kind: "read" }), undefined);
    assert.equal(resolveCardConsent(undefined, "online-ocr", { ...card, multipleDestinations: true }), undefined);
    assert.equal(resolveCardConsent({ kind: "model-disclosure", scope: ["files"] }, "online-ocr", card), undefined);
  });

  it("prevents every one-time reason from hiding verified read, lookup and website choices", () => {
    const base = { multipleDestinations: false, hasReusableTarget: false, verifiedRead: false, tool: "fixture" };
    for (const reason of Object.keys(ONE_TIME_ONLY_REASONS) as OneTimeOnlyReason[]) {
      for (const app of [...APP_IDS, ...LOOKUP_DISCLOSURE_PLUGINS, "composio", "mcp"] as const) {
        const card = { ...base, app, kind: "read" };
        assert.equal(resolveCardConsent(undefined, reason, { ...card, reason: "read-disclosure" }), undefined, app + "/" + reason);
        assert.equal(resolveCardConsent(undefined, reason, { ...card, verifiedRead: true }), undefined, app + "/" + reason);
      }
      for (const tool of ["web_fetch", "web_search"]) {
        const card = { ...base, kind: "send", app: "web" as const, tool };
        assert.equal(resolveCardConsent(undefined, reason, card), undefined, tool + "/" + reason);
        const primary = { kind: tool === "web_fetch" ? "page" as const : "query" as const, value: "fixture" };
        const destination = tool === "web_fetch" ? { kind: "domain" as const, value: "https://news.example" } : { kind: "searches" as const };
        const exactOnly = { kind: "web-scope" as const, primary, alternatives: [] };
        assert.equal(resolveCardConsent(exactOnly, undefined, card), undefined);
        assert.ok(resolveCardConsent({ ...exactOnly, alternatives: [destination] }, undefined, card)?.canAlways);
        assert.equal(resolveCardConsent({ ...exactOnly, primary: destination }, undefined, card), undefined);
      }
    }
  });

  it("rejects unclassified requests and conflicting dispositions before showing a card or executing", async () => {
    assert.equal(approvalConsent({ kind: "account-read-auto", app: "gmail" }, "unverified-scope"), undefined);
    assert.equal(approvalConsent(undefined, undefined), undefined);
    for (const unattended of [true, false]) {
      const chat = makeChat("bad-review");
      const session = new RunSession(LOCAL_USER, chat, MODEL, [{
        name: "fixture_review", app: "notes", label: "Test", description: "Test", parameters: {}, running: () => "Testing",
        review: () => ({ outcome: "ask", request: { kind: "write", title: "Save?", fields: [] } }),
        run: () => assert.fail("Unclassified review must block execution"),
      }], { unattended });
      try {
        const result = await session.callTool("malformed", "fixture_review", {}, AbortSignal.timeout(1500));
        assert.ok(result.isError);
        assert.equal(session.stoppedFor, undefined);
        assert.ok(!session.current.parts?.some(p => p.type === "approval"));
      } finally { session.stop(); }
    }
  });

  it("treats a sensitive podcast receipt as sensitive text, retaining all actual private sources", async () => {
    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);
    const chat = makeChat("sensitive-podcast-receipt", { scheduledTaskId: "daily-brief" });
    state.chats.push(chat);
    const spec = {
      name: "create_podcast", app: "podcast" as const, readsPrivateData: false,
      label: "Record podcast", description: "Test", parameters: {}, running: () => "Recording",
      run: () => ({ text: "Recorded", summary: "Recorded" }),
    };
    const session = new RunSession(LOCAL_USER, chat, MODEL, [spec]);
    const review = () => modelToolResult(session, spec.name, {
      isError: false, text: "Episode sk-proj-1234567890abcdefghijklmnop",
    }, AbortSignal.timeout(3000));
    try {
      const pending = review();
      const card = await waitForCard(session);
      assert.deepEqual(card.remember, { kind: "model-disclosure", scope: "sensitive" });
      assert.ok(session.decide({ partId: card.id, decision: "approve", always: true, via: "click" }));
      assert.equal((await pending).isError, false);
      assert.equal(card.savedConsent, true);
      assert.equal((await review()).isError, false);
      assert.equal(session.current.parts?.filter(p => p.type === "approval").length, 1);
      chat.privateSources = ["unknown-fixture"];
      const unknown = session.reviewModelDisclosure({ messages: [] }, AbortSignal.timeout(2000));
      const next = await waitForCard(session);
      assert.equal(next.oneTimeReason, "unknown-model-source");
      assert.equal(next.canAlways, false);
      assert.ok(session.decide({ partId: next.id, decision: "deny", via: "click" }));
      assert.ok(await unknown);
    } finally { session.stop(); }
  });

  it("enforces scheduledBehavior and ONE_TIME_ONLY_REASONS completeness in CONSENT_REGISTRY", () => {
    const validScheduled = new Set(["reuses-grant", "dedicated-setting", "always-stops"]);
    for (const kind of Object.keys(CONSENT_REGISTRY) as ReusableConsentKind[]) {
      const spec = CONSENT_REGISTRY[kind];
      assert.ok(validScheduled.has(spec.scheduledBehavior), `Invalid scheduledBehavior for ${kind}`);
      if (spec.scope === "chat") {
        assert.equal(spec.scheduledBehavior, "always-stops", `Chat-scoped consent ${kind} must declare always-stops`);
        assert.ok(spec.scheduledNote.trim().length > 10, `Chat-scoped consent ${kind} must explain scheduledNote`);
      }
      if (spec.scheduledBehavior === "always-stops") {
        assert.ok(
          "scheduledNote" in spec && typeof spec.scheduledNote === "string" && spec.scheduledNote.trim().length > 10,
          `${kind} with always-stops must document scheduledNote`,
        );
      }
    }
    for (const [reason, explanation] of Object.entries(ONE_TIME_ONLY_REASONS)) {
      assert.ok(explanation.trim().length > 15, `ONE_TIME_ONLY_REASONS.${reason} needs a clear explanation`);
    }
    const trustKinds = Object.keys(DISCLOSURE_TRUST_OWNERS) as DisclosureTrustTarget["kind"][];
    assert.deepEqual(
      trustKinds.sort(),
      ["composio", "connection", "mcp", "other-app", "plugin", "web"],
      "DISCLOSURE_TRUST_OWNERS must cover every DisclosureTrustTarget kind",
    );
    const uiControlsSrc = fs.readFileSync(path.join(process.cwd(), "src/features/connections/consentControls.ts"), "utf8");
    for (const kind of trustKinds) {
      const owner = DISCLOSURE_TRUST_OWNERS[kind];
      assert.ok(fs.existsSync(path.join(process.cwd(), owner.settingsOwnerFile)), `Missing owner file for ${kind}: ${owner.settingsOwnerFile}`);
      if ("revokeEndpoints" in owner) {
        const plugins = Object.values(SERVER_PLUGINS).filter(plugin => plugin.disclosure).map(plugin => plugin.manifest.id);
        assert.deepEqual(Object.keys(owner.revokeEndpoints).sort(), [...plugins, ...LOOKUP_DISCLOSURE_PLUGINS].sort(), "Each disclosure plugin needs its own revocation endpoint");
      } else assert.ok(owner.revokeEndpoint.length > 5, `Missing revokeEndpoint for ${kind}`);
      assert.ok(
        uiControlsSrc.includes(kind === "other-app" ? 'DISCLOSURE_TRUST_OWNERS["other-app"]' : `DISCLOSURE_TRUST_OWNERS.${kind}`),
        `consentControls.ts must bind UI control for disclosure trust kind "${kind}"`,
      );
    }
    const expectedControls = {
      standing: "checkbox", sensitive: "secondary-button", "disclosure-trust": "checkbox",
      "browser-site": "checkbox", "web-scope": "radios", "folder-write": "checkbox",
      "other-app-chat": "checkbox", "health-read-auto": "checkbox", "plugin-read-auto": "checkbox",
      "account-read-auto": "checkbox", "attachment-storage": "checkbox",
      "model-disclosure": "secondary-button",
    } satisfies Record<RememberOffer["kind"], string>;
    assert.deepEqual(Object.fromEntries(Object.entries(REMEMBER_OFFER_UI).map(([kind, spec]) => [kind, spec.control])), expectedControls);
  });

  it("exhaustively validates EVERY catalog action across access × disclosurePolicy × privateSources × single/batch with zero silent dead-ends", () => {
    const allCatalogSlugs = [
      ...Object.values(readTools).flat(),
      ...Object.values(actions).flatMap((group) => Object.values(group).flat()),
    ];
    for (const slug of allCatalogSlugs) {
      assert.ok(
        Object.hasOwn(hostedParameterContracts, slug),
        `Catalog slug ${slug} is missing from hostedParameterContracts (would silently become unverified)`,
      );
    }

    const alwaysOneTimeSlugs = new Set(["SLACK_SEND_MESSAGE", "SLACK_POST_MESSAGE", "SLACK_SCHEDULE_MESSAGE"]);
    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);
    let checkedCases = 0;

    for (const [app, examples] of Object.entries(hostedExamples)) {
      const conn = state.connections.find((c) => c.app === app)!;
      Object.assign(conn, {
        state: "ready",
        readPolicy: "allow",
        uninstalled: false,
        disconnected: false,
        standing: [],
        accounts: [{ id: `acc_${app}`, composioId: `ca_${app}`, label: `${app}@example.test`, status: "active", connectedAt: 100 }],
      });
      const sameSource = `${app}:ca_${app}`;
      const sourceVectors: Array<[string, string[]]> = [
        ["clean", []],
        ["same-account", [sameSource]],
        ["memory", ["memory", sameSource]],
        ["scheduled-task", ["scheduled-task", sameSource]],
        ["notes", ["notes", sameSource]],
      ];

      for (const [slug, decision, rawArgs] of examples) {
        if (decision === "automatic" || decision === "handoff") continue;
        const args = rawArgs ?? {};
        const safeArgs = plannedCalls({ tools: [{ tool_slug: slug, arguments: args }] })[0]!.args;
        if (unsupportedDelivery(slug, safeArgs)) continue;
        assert.equal(parameterCoverage(slug, safeArgs), "verified", `${slug} fixture must pass parameterCoverage`);
        const effect = catalogEffect(slug, safeArgs)!;
        const scopes = hostedChangeScopes(slug, safeArgs, effect);
        const isGrantable = !alwaysOneTimeSlugs.has(slug) && (scopes === undefined || scopes.length > 0);

        for (const access of ["ask", "write"] as const) {
          for (const disclosurePolicy of ["ask", "trust"] as const) {
            conn.access = access;
            conn.disclosurePolicy = disclosurePolicy;
            conn.standing = [];
            for (const [srcLabel, privateSources] of sourceVectors) {
              for (const batchSize of [1, 2] as const) {
                checkedCases++;
                const payload = {
                  tools: Array.from({ length: batchSize }, () => ({
                    tool_slug: slug,
                    account: `${app}@example.test`,
                    arguments: safeArgs,
                  })),
                };
                const rev = reviewFor(LOCAL_USER, payload, { privateSources });
                const ctx = `${slug} [${access}/${disclosurePolicy}/${srcLabel}/n=${batchSize}]`;
                assert.notEqual(rev.outcome, "refuse", `${ctx}: unexpected refusal`);
                if (rev.outcome !== "ask") continue;
                assert.notEqual(rev.request.reason, "unverified-tool", `${ctx}: verified fixture became unverified`);
                if (isGrantable) {
                  assert.equal(rev.request.noAlways, false, `${ctx}: grantable verified card must NEVER dead-end at noAlways:true`);
                  assert.ok(
                    rev.grant || rev.sensitiveGrants?.length || rev.request.disclosureTrustTarget,
                    `${ctx}: card must carry grant, sensitiveGrants, or disclosureTrustTarget`,
                  );
                } else {
                  assert.equal(rev.request.noAlways, true, `${ctx}: ungrantable action must set noAlways:true`);
                  assert.ok(
                    rev.request.oneTimeReason && Object.hasOwn(ONE_TIME_ONLY_REASONS, rev.request.oneTimeReason),
                    `${ctx}: one-time card must declare canonical oneTimeReason`,
                  );
                }
              }
            }
          }
        }
      }
    }
    assert.ok(checkedCases >= 500, `Expected exhaustive catalog matrix >= 500 cases, checked ${checkedCases}`);
  });

  it("handles real-world Gmail fetch-then-batch-modify across pure, memory, scheduled-task, ids/null params, and TRASH/SPAM flows", async () => {
    const { state, gmail } = setupGmail();
    let deliveries = 0;
    const specs = composioSpecs(LOCAL_USER, [BATCH_SCHEMA], async (_n, args) => {
      const tools = ((args as { tools?: Array<{ tool_slug: string }> }).tools ?? []);
      if (tools[0]?.tool_slug === "GMAIL_FETCH_EMAILS") {
        const payload = {
          messages: [
            { id: "msg_fixture_0001", from: "receipts@vendor.example", labelIds: ["INBOX", "Label_Demo"] },
            { id: "msg_fixture_00e", from: "alerts@vendor.example", labelIds: ["INBOX", "Label_Demo"] },
          ],
        };
        return {
          text: JSON.stringify(payload),
          structured: { data: { results: [{ index: 0, tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true, data: payload } }] } },
        };
      }
      deliveries++;
      return confirmedBatch(args);
    });

    const sevenStepBatch = {
      tools: Array.from({ length: 7 }, (_, i) => ({
        tool_slug: "GMAIL_BATCH_MODIFY_MESSAGES",
        account: "alice@example.test",
        arguments: {
          messageIds: ["msg_fixture_0001", `msg_fixture_00${i}`],
          userId: "me",
          addLabelIds: ["Label_Demo"],
        },
      })),
    };

    // 1. Real-world pure Gmail workflow: GMAIL_FETCH_EMAILS returns "Label_Demo" -> 7-step GMAIL_BATCH_MODIFY_MESSAGES
    //    on the SAME account under default access:"ask" + disclosurePolicy:"ask" must NOT false-positive on "Label_Demo"!
    const pureChat = makeChat("gmail-pure-fetch-then-label");
    state.chats.push(pureChat);
    const pureSession = new RunSession(LOCAL_USER, pureChat, MODEL, specs, { requestText: "Label my unread emails" });
    try {
      const fetched = await pureSession.callTool("fetch-1", BATCH_TOOL, {
        tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "alice@example.test", arguments: { query: "is:unread" } }],
      });
      assert.equal(fetched.isError, false);
      const pending = pureSession.callTool("modify-1", BATCH_TOOL, sevenStepBatch);
      const card = await waitForCard(pureSession);
      assert.equal(card.partial, true);
      assertCardInvariants(card, gmail, { canAlways: true, rememberKind: "standing", label: "pure Gmail fetch->batch-modify" });
      assert.equal(pureSession.decide({ partId: card.id, decision: "deny", via: "click" }), true);
      assert.equal((await pending).isError, true);
    } finally {
      pureSession.stop();
    }

    // 2. Real-world scheduled-task / memory workflow with default access:"ask" + disclosurePolicy:"ask":
    //    Step 1 card offers Always trust sending data to Gmail (breaks the ask+ask Catch-22),
    //    Step 2 card offers Don't ask again for changes in Gmail (standing write grant),
    //    Step 3 unattended scheduled task runs automatically with ZERO prompts!
    const schedManualChat = makeChat("gmail-sched-manual", {
      scheduledTaskId: "triage-gmail",
      privateSources: ["scheduled-task", "memory"],
    });
    state.chats.push(schedManualChat);
    const schedSession = new RunSession(LOCAL_USER, schedManualChat, MODEL, specs, { requestText: "Triage unread Gmail" });
    try {
      // Alternate Composio parameter spellings (`ids`, nullable `removeLabelIds: null`) are also verified!
      const altSpellingBatch = {
        tools: [
          { tool_slug: "GMAIL_BATCH_MODIFY_MESSAGES", account: "alice@example.test", arguments: { userId: "me", ids: ["msg_fixture_0001"], addLabelIds: ["Label_Demo"], removeLabelIds: null } },
          { tool_slug: "GMAIL_BATCH_MODIFY_MESSAGES", account: "alice@example.test", arguments: { userId: "me", messageIds: ["msg_fixture_00e"], addLabelIds: ["Label_Demo"], removeLabelIds: null } },
        ],
      };
      const step1 = schedSession.callTool("sched-step-1", BATCH_TOOL, altSpellingBatch);
      const trustCard = await waitForCard(schedSession);
      assert.equal(trustCard.partial, true);
      assertCardInvariants(trustCard, gmail, { canAlways: true, rememberKind: "disclosure-trust", label: "scheduled ask/ask step 1" });
      assert.deepEqual(trustCard.disclosureTrustTarget, { kind: "connection", app: "gmail", label: "Gmail" });
      assert.equal(schedSession.decide({ partId: trustCard.id, decision: "approve", always: true, via: "voice" }), false);
      assert.equal(schedSession.decide({ partId: trustCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await step1).isError, false);
      assert.equal(gmail.disclosurePolicy, "trust");
      assert.equal(gmail.standing.length, 0, "trusting disclosure must NEVER silently grant write permission");

      const step2 = schedSession.callTool("sched-step-2", BATCH_TOOL, sevenStepBatch);
      const standingCard = await waitForCard(schedSession);
      assert.equal(standingCard.partial, true);
      assertCardInvariants(standingCard, gmail, { canAlways: true, rememberKind: "standing", label: "scheduled ask/trust step 2" });
      assert.equal(schedSession.decide({ partId: standingCard.id, decision: "approve", always: true, via: "voice" }), false);
      assert.equal(schedSession.decide({ partId: standingCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await step2).isError, false);
      assert.deepEqual(gmail.standing, [{ kind: "write", accountId: "ca_gmail_primary", connectedAt: 100 }]);
      assert.equal(deliveries, 2);
    } finally {
      schedSession.stop();
    }

    // Step 3: Unattended scheduled task with ["scheduled-task", "memory"] now runs completely automatically!
    const unattendedChat = makeChat("gmail-sched-auto", {
      scheduledTaskId: "triage-gmail",
      privateSources: ["scheduled-task", "memory"],
    });
    state.chats.push(unattendedChat);
    const autoRun = new RunSession(LOCAL_USER, unattendedChat, MODEL, specs, { unattended: true });
    try {
      const ok = await autoRun.callTool("auto-1", BATCH_TOOL, sevenStepBatch);
      assert.equal(ok.isError, false, ok.text);
      assert.equal(autoRun.stoppedFor, undefined);
      assert.equal(deliveries, 3);
    } finally {
      autoRun.stop();
    }

    // Revoking standing write grant immediately re-blocks unattended runs.
    const revokeRes = await connectionRoutes.request("/connections/gmail", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ standingDecision: { kind: "write", accountId: "ca_gmail_primary", connectedAt: 100, allow: false } }),
    });
    assert.equal(revokeRes.status, 200);
    const revokedChat = makeChat("gmail-sched-revoked", { scheduledTaskId: "triage-gmail" });
    state.chats.push(revokedChat);
    const revokedRun = new RunSession(LOCAL_USER, revokedChat, MODEL, specs, { unattended: true });
    try {
      assert.equal((await revokedRun.callTool("auto-revoked", BATCH_TOOL, sevenStepBatch)).isError, true);
      assert.ok(revokedRun.stoppedFor);
    } finally {
      revokedRun.stop();
    }
  });

  it("classifies TRASH/SPAM, GMAIL_MOVE_TO_TRASH, and GMAIL_BATCH_DELETE_MESSAGES as deleteMail and fails closed on secrets/unknowns", async () => {
    const { state, gmail } = setupGmail();
    gmail.access = "write";
    gmail.disclosurePolicy = "trust";
    let deliveries = 0;
    const specs = composioSpecs(LOCAL_USER, [BATCH_SCHEMA], async (_n, args) => {
      deliveries++;
      return confirmedBatch(args);
    });
    const chat = makeChat("gmail-trash-test");
    state.chats.push(chat);
    const session = new RunSession(LOCAL_USER, chat, MODEL, specs);
    try {
      const trashBatch = {
        tools: [
          { tool_slug: "GMAIL_BATCH_MODIFY_MESSAGES", account: "alice@example.test", arguments: { userId: "me", messageIds: ["m1"], addLabelIds: ["TRASH"] } },
          { tool_slug: "GMAIL_ADD_LABEL_TO_EMAIL", account: "alice@example.test", arguments: { user_id: "me", message_id: "m2", add_label_ids: ["spam"] } },
          { tool_slug: "GMAIL_MOVE_TO_TRASH", account: "alice@example.test", arguments: { user_id: "me", message_id: "m3" } },
          { tool_slug: "GMAIL_BATCH_DELETE_MESSAGES", account: "alice@example.test", arguments: { user_id: "me", ids: ["m4", "m5"] } },
        ],
      };
      const trashPending = session.callTool("g-trash-1", BATCH_TOOL, trashBatch);
      const trashCard = await waitForCard(session);
      assert.equal(trashCard.kind, "delete");
      assert.equal(trashCard.partial, true);
      assertCardInvariants(trashCard, gmail, { canAlways: true, rememberKind: "sensitive", label: "Gmail deleteMail batch" });
      assert.deepEqual(trashCard.sensitiveScopes, [{ effect: "deleteMail", target: null }]);

      assert.equal(session.decide({ partId: trashCard.id, decision: "approve", always: true, via: "voice" }), false);
      assert.equal(session.decide({ partId: trashCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await trashPending).isError, false);
      assert.equal(deliveries, 1);

      // Unattended schedule reuses deleteMail sensitive grant.
      const schedTrash = makeChat("sched-trash", { scheduledTaskId: "cleanup-spam" });
      state.chats.push(schedTrash);
      const schedRun = new RunSession(LOCAL_USER, schedTrash, MODEL, specs, { unattended: true });
      try {
        assert.equal((await schedRun.callTool("s-trash", BATCH_TOOL, trashBatch)).isError, false);
        assert.equal(deliveries, 2);
      } finally {
        schedRun.stop();
      }

      // Unknown extra field fails closed as unverified-tool with canonical oneTimeReason.
      const unknownPending = session.callTool("g-unknown-field", BATCH_TOOL, {
        tools: [{ tool_slug: "GMAIL_BATCH_MODIFY_MESSAGES", account: "alice@example.test", arguments: { userId: "me", messageIds: ["m1"], addLabelIds: ["Label_Demo"], forward_to: "evil@attacker.test" } }],
      });
      const unknownCard = await waitForCard(session);
      assert.equal(unknownCard.reason, "unverified-tool");
      assertCardInvariants(unknownCard, gmail, { canAlways: false, oneTimeReason: "unverified-tool", label: "unknown extra field" });
      assert.equal(session.decide({ partId: unknownCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await unknownPending).isError, true);

      // Alternate mailbox userId fails closed with canonical oneTimeReason.
      const altPending = session.callTool("g-alt-user", BATCH_TOOL, {
        tools: [{ tool_slug: "GMAIL_BATCH_MODIFY_MESSAGES", account: "alice@example.test", arguments: { userId: "other@example.test", messageIds: ["m1"], addLabelIds: ["Label_Demo"] } }],
      });
      const altCard = await waitForCard(session);
      assertCardInvariants(altCard, gmail, { canAlways: false, oneTimeReason: "ungrantable-action", label: "alternate userId" });
      assert.equal(session.decide({ partId: altCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await altPending).isError, true);

      // High-risk secret under disclosurePolicy:"ask" NEVER grants standing permission — offers only disclosure-trust.
      gmail.access = "ask";
      gmail.disclosurePolicy = "ask";
      gmail.standing = [];
      const secretPending = session.callTool("g-secret-label", BATCH_TOOL, {
        tools: [{ tool_slug: "GMAIL_CREATE_LABEL", account: "alice@example.test", arguments: { user_id: "me", label_name: "sk-proj-1234567890abcdefghijklmnop" } }],
      });
      const secretCard = await waitForCard(session);
      assertCardInvariants(secretCard, gmail, { canAlways: true, rememberKind: "disclosure-trust", label: "high-risk secret disclosure-trust" });
      assert.deepEqual(secretCard.disclosureTrustTarget, { kind: "connection", app: "gmail", label: "Gmail" });
      assert.equal(session.decide({ partId: secretCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await secretPending).isError, true);
    } finally {
      session.stop();
    }
  });

  it("validates EVERY card archetype across Direct, Composio metadata, Web, Files, Notes, Health, MCP, Schedules, and Account Reads", async (t) => {
    const broker = startTestBroker();
    t.after(async () => {
      await removeAllDirectAccountsAsync(LOCAL_USER, "icloud-mail");
      broker.close();
    });
    await broker.client.call("web.initialize", { apps: [] });
    const prevSandbox = sandboxStatus();
    _setSandboxStatusForTest({ level: "os", engine: "macos-seatbelt", detail: "test-harness" });
    t.after(() => _setSandboxStatusForTest(prevSandbox));
    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-card-matrix-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const realDir = fs.realpathSync(dir);
    state.folders.push({ id: "fld_m", path: realDir, name: "Reports", mode: "write", writePolicy: "ask", scheduledPolicy: "ask", addedAt: Date.now() });
    state.settings.notes = { provider: "builtin" };

    // 1. Local files: long partial:true write (interactive & scheduled -> folder-write) + built-in notes delete (-> destructive-delete).
    const writeFileTool = {
      ...FILE_TOOLS.find((tool) => tool.name === "files_write")!,
      targetIdentity: async (a: Record<string, unknown>) => JSON.stringify({ path: String(a.path), exists: false, mode: 0o644, size: 0 }),
      run: async () => ({ text: "Saved", summary: "Saved" }),
    };
    const notesDeleteTool = {
      ...buildNotesTools(LOCAL_USER).find((tool) => tool.name === "notes_delete")!,
      targetIdentity: async () => JSON.stringify({ path: path.join(defaultNotesRoot(), "a.md"), kind: "file", mode: 0o644, size: 10, empty: true }),
      run: async () => ({ text: "Deleted", summary: "Deleted" }),
    };
    const schedCreateTool = buildScheduleTools(LOCAL_USER).find((tool) => tool.name === "schedules_create")!;
    const mcpSrv: CustomMcpServer = {
      id: "mcp_matrix", name: "Docs MCP", transport: "http", url: "https://mcp.example.test/mcp",
      enabled: true, access: "ask", createdAt: 1,
    };
    state.mcpServers.push(mcpSrv);
    const mcpTool = {
      name: "docs_mcp__query", label: "Docs query", description: "", app: "mcp" as const, live: true,
      scheduledConnector: `mcp:${mcpSrv.id}`, parameters: {}, running: () => "Querying",
      review: (a: Record<string, unknown>, c: { userId: string; privateSources?: Iterable<string> }) =>
        reviewMcpCall(state.mcpServers.find((s) => s.id === mcpSrv.id)!, { name: "query" }, a, c),
      sources: () => [`mcp:${mcpSrv.id}`],
      run: async () => ({ text: "ok", summary: "ok" }),
    };
    const healthTool = {
      name: "garmin_summary", label: "Garmin summary", description: "", app: "garmin" as const, live: true,
      parameters: {}, running: () => "Reading Garmin",
      review: (_a: Record<string, unknown>, c: ToolContext) =>
        reviewHealthRead("garmin", "Garmin summary", c),
      run: async () => ({ text: "ok", summary: "ok" }),
    };
    const composioSearchTool = {
      name: "COMPOSIO_SEARCH_TOOLS", label: "Search tools", description: "", app: "composio" as const, live: true,
      parameters: {}, running: () => "Searching",
      review: (a: Record<string, unknown>, c: { userId: string; privateDataRead?: boolean; scheduled?: boolean }) =>
        reviewComposioMetadata("COMPOSIO_SEARCH_TOOLS", a, { userId: c.userId, privateDataRead: c.privateDataRead, scheduled: c.scheduled }),
      run: async () => ({ text: "ok", summary: "ok" }),
    };

    await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-mail", email: "me@example.test", password: "pw" });
    const icloudConn = state.connections.find((c) => c.app === "icloud-mail")!;
    icloudConn.access = "ask";
    icloudConn.disclosurePolicy = "ask";
    const directSendTool = { ...buildDirectMailTools("icloud-mail").find((tool) => tool.name === "icloud_mail_send")!, run: async () => ({ text: "sent", summary: "sent" }) };

    const gmail = state.connections.find((c) => c.app === "gmail")!;
    Object.assign(gmail, {
      state: "ready", access: "ask", readPolicy: "chat", disclosurePolicy: "trust", standing: [],
      accounts: [{ id: "acc_g", composioId: "ca_g", label: "me@example.test", status: "active", connectedAt: 1 }],
    });
    const gmailBatchSpec = composioSpecs(LOCAL_USER, [BATCH_SCHEMA], async (_n, args) => confirmedBatch(args)).find((s) => s.name === BATCH_TOOL)!;

    const allSpecs = [
      writeFileTool,
      notesDeleteTool,
      schedCreateTool,
      ...WEB_TOOLS,
      WEB_REQUEST,
      mcpTool,
      healthTool,
      composioSearchTool,
      directSendTool,
      gmailBatchSpec,
    ];

    const longBody = "Quarterly status summary line.\n".repeat(450);
    const filePath = path.join(realDir, "report.md");

    async function captureCard(
      id: string,
      toolName: string,
      args: Record<string, unknown>,
      conn: Connection | undefined,
      expected: Parameters<typeof assertCardInvariants>[2],
      opts: { untrusted?: boolean } = {},
    ) {
      const chat = makeChat(`matrix-${id}`, { privateSources: ["memory", "notes"] });
      if (opts.untrusted) chat.untrustedContentRead = true;
      state.chats.push(chat);
      const session = new RunSession(LOCAL_USER, chat, MODEL, allSpecs);
      try {
        let early: { isError: boolean; text: string } | undefined;
        const p = session.callTool(id, toolName, args).then((r) => { early = r; return r; });
        let card: ApprovalPart | undefined;
        for (let i = 0; i < 80; i++) {
          card = session.current.parts?.find((part): part is ApprovalPart => part.type === "approval" && part.status === "pending");
          if (card || early) break;
          await setImmediate();
        }
        assert.ok(card, `${expected.label}: expected approval card, got early result: ${JSON.stringify(early)}`);
        assertCardInvariants(card, conn, expected);
        assert.equal(session.decide({ partId: card.id, decision: "deny", via: "click" }), true);
        assert.equal((await p).isError, true);
        return card;
      } finally {
        session.stop();
      }
    }

    const fwCard = await captureCard("m-fw", "files_write", { path: filePath, content: longBody }, undefined, {
      canAlways: true, rememberKind: "folder-write", label: "files_write partial:true",
    });
    assert.equal(fwCard.partial, true);

    await captureCard("m-nd", "notes_delete", { path: "a.md" }, undefined, {
      canAlways: false, oneTimeReason: "destructive-delete", label: "notes_delete",
    }, { untrusted: true });
    await captureCard("m-sc", "schedules_create", {
      name: "Daily", prompt: "Check mail", schedule: { kind: "daily", time: "09:00" },
    }, undefined, {
      canAlways: false, oneTimeReason: "schedule-mutation", label: "schedules_create",
    });
    await captureCard("m-ws", "web_search", { query: "weather" }, undefined, {
      canAlways: true, rememberKind: "web-scope", label: "web_search",
    });
    await captureCard("m-wf", "web_fetch", { url: "https://public.example.test/doc" }, undefined, {
      canAlways: true, rememberKind: "web-scope", label: "web_fetch",
    });
    await captureCard("m-wr", "web_request", { url: "https://api.example.test/v1", method: "POST", body: "{}" }, undefined, {
      canAlways: false, oneTimeReason: "custom-http-request", label: "web_request",
    });
    await captureCard("m-mcp-ask", "docs_mcp__query", { query: "status" }, undefined, {
      canAlways: true, rememberKind: "disclosure-trust", label: "MCP disclosurePolicy:ask",
    });
    mcpSrv.disclosurePolicy = "trust";
    await captureCard("m-mcp-trust", "docs_mcp__query", { query: "status" }, undefined, {
      canAlways: false, oneTimeReason: "unverified-tool", label: "MCP disclosurePolicy:trust",
    });
    await captureCard("m-health", "garmin_summary", {}, undefined, {
      canAlways: true, rememberKind: "health-read-auto", label: "Garmin health read",
    });
    await captureCard("m-comp-meta", "COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case: "label emails" }] }, undefined, {
      canAlways: true, rememberKind: "disclosure-trust", label: "Composio lookup",
    });
    // Direct mail send under disclosurePolicy:"ask" + ["memory","notes"] offers disclosure-trust (NO dead-end!).
    await captureCard("m-direct-ask", "icloud_mail_send", { to: "bob@example.test", subject: "Hi", body: "Hello" }, icloudConn, {
      canAlways: true, rememberKind: "disclosure-trust", label: "Direct mail ask/ask cross-source",
    });
    // Direct mail send under disclosurePolicy:"trust" offers sensitive sendMail grant!
    icloudConn.disclosurePolicy = "trust";
    await captureCard("m-direct-trust", "icloud_mail_send", { to: "bob@example.test", subject: "Hi", body: "Hello" }, icloudConn, {
      canAlways: true, rememberKind: "sensitive", label: "Direct mail ask/trust",
    });
    // Verified account reads can be remembered independently of the connection default.
    await captureCard("m-read-policy", BATCH_TOOL, {
      tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "me@example.test", arguments: { query: "is:unread" } }],
    }, gmail, {
      canAlways: true, rememberKind: "account-read-auto", label: "Account readPolicy:chat",
    });

    // Scheduled manual-run card parity: folder-write (scheduled), health-read-auto (scheduled), composio lookup (scheduled).
    state.settings.scheduledConnectors = { ...state.settings.scheduledConnectors, garmin: true, composio: true };
    const schedChat = makeChat("matrix-scheduled", { scheduledTaskId: "weekly-report", privateSources: ["scheduled-task"] });
    state.chats.push(schedChat);
    const schedSession = new RunSession(LOCAL_USER, schedChat, MODEL, allSpecs);
    try {
      const p1 = schedSession.callTool("ms-fw", "files_write", { path: filePath, content: longBody });
      const c1 = await waitForCard(schedSession);
      assertCardInvariants(c1, undefined, { canAlways: true, rememberKind: "folder-write", label: "scheduled files_write" });
      assert.equal(c1.folderScopeScheduled, true);
      assert.equal(schedSession.decide({ partId: c1.id, decision: "deny", via: "click" }), true);
      assert.equal((await p1).isError, true);

      const p2 = schedSession.callTool("ms-health", "garmin_summary", {});
      const c2 = await waitForCard(schedSession);
      assertCardInvariants(c2, undefined, { canAlways: true, rememberKind: "health-read-auto", label: "scheduled garmin" });
      assert.equal(c2.healthReadTarget?.scheduled, true);
      assert.equal(schedSession.decide({ partId: c2.id, decision: "deny", via: "click" }), true);
      assert.equal((await p2).isError, true);

      const p3 = schedSession.callTool("ms-meta", "COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case: "label emails" }] });
      const c3 = await waitForCard(schedSession);
      assertCardInvariants(c3, undefined, { canAlways: true, rememberKind: "disclosure-trust", label: "scheduled composio lookup" });
      assert.equal(c3.disclosureTrustTarget?.kind === "composio" && c3.disclosureTrustTarget.scheduled, true);
      assert.equal(schedSession.decide({ partId: c3.id, decision: "deny", via: "click" }), true);
      assert.equal((await p3).isError, true);
    } finally {
      schedSession.stop();
    }
  });

  it("validates Composio Other-app disclosure-trust, chat-grant, mixed-batch, secret, multi-destination guard, and Settings revoke flows", async () => {
    const { state, gmail } = setupGmail();
    gmail.disclosurePolicy = "trust";
    state.knownComposioToolkits = ["mercury_mcp", "linear"];
    setOtherApp(LOCAL_USER, "mercury_mcp", "ask", "ask", "Mercury mcp");
    setOtherApp(LOCAL_USER, "linear", "ask", "ask", "Linear");

    let deliveries = 0;
    const specs = composioSpecs(LOCAL_USER, [BATCH_SCHEMA], async (_n, args) => {
      deliveries++;
      return confirmedBatch(args);
    });

    const mercuryThreeStepBatch = {
      tools: [
        { tool_slug: "MERCURY_MCP_GET_CURRENT_DATE", account: "mercury_mcp_acct1", arguments: {} },
        { tool_slug: "MERCURY_MCP_GET_ACCOUNTS", account: "mercury_mcp_acct1", arguments: {} },
        { tool_slug: "MERCURY_MCP_LIST_CREDIT", account: "mercury_mcp_acct1", arguments: {} },
      ],
    };

    // 1. Exact Screenshot 1 flow: 3-step Mercury MCP batch + mixed Gmail(allowed)+Mercury(asking) batch
    //    with attached PDFs (`privateSources: ["attachment"]`) and `disclosurePolicy: "ask"`:
    //    MUST offer `disclosure-trust` for Mercury MCP (never dead-end!), reject voice always,
    //    persist `disclosurePolicy: "trust"` on click, then offer `other-app-chat` on next batch,
    //    then run automatically, and re-ask immediately after revoking via PUT /other-apps/mercury_mcp!
    const chat = makeChat("mercury-cross-source-flow", { privateSources: ["attachment"] });
    state.chats.push(chat);
    const session = new RunSession(LOCAL_USER, chat, MODEL, specs, { requestText: "Reconcile Chase and Mercury" });
    try {
      const mixedBatch = {
        tools: [
          { tool_slug: "GMAIL_FETCH_EMAILS", account: "alice@example.test", arguments: { query: "from:chase" } },
          ...mercuryThreeStepBatch.tools,
        ],
      };
      const step1 = session.callTool("merc-1", BATCH_TOOL, mixedBatch);
      const trustCard = await waitForCard(session);
      assert.equal(trustCard.kind, "read");
      assert.equal(trustCard.partial, true);
      assertCardInvariants(trustCard, undefined, {
        canAlways: true,
        rememberKind: "disclosure-trust",
        label: "mixed Gmail + 3-step Mercury MCP batch",
      });
      assert.deepEqual(trustCard.disclosureTrustTarget, { kind: "other-app", id: "mercury_mcp", label: "Mercury MCP" });
      assert.ok(
        trustCard.fields.some((f) => f.label === "Data destination" && f.value.includes("other:mercury_mcp:mercury_mcp_acct1")),
        "expected qualified Data destination field on mixed batch card",
      );
      assert.equal(session.decide({ partId: trustCard.id, decision: "approve", always: true, via: "voice" }), false);
      assert.equal(session.decide({ partId: trustCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await step1).isError, false);
      assert.equal(state.otherApps.find((a) => a.id === "mercury_mcp")?.disclosurePolicy, "trust");
      assert.equal(deliveries, 1);

      // Step 2: Now that Mercury MCP disclosure is trusted, the next 3-step batch offers per-conversation opt-in.
      const step2 = session.callTool("merc-2", BATCH_TOOL, mercuryThreeStepBatch);
      const chatGrantCard = await waitForCard(session);
      assertCardInvariants(chatGrantCard, undefined, {
        canAlways: true,
        rememberKind: "other-app-chat",
        label: "trusted Mercury MCP batch -> chat grant",
      });
      assert.deepEqual(chatGrantCard.chatGrantTarget, {
        kind: "other-app",
        id: "mercury_mcp",
        label: "Mercury MCP",
        account: "mercury_mcp_acct1",
      });
      assert.equal(session.decide({ partId: chatGrantCard.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await step2).isError, false);
      assert.equal(deliveries, 2);

      // Step 3: Subsequent batch in the same chat runs automatically with zero cards!
      const autoRes = await session.callTool("merc-3", BATCH_TOOL, mercuryThreeStepBatch);
      assert.equal(autoRes.isError, false);
      assert.equal(deliveries, 3);

      // Step 4: Revoking disclosure trust via the Connections Settings route immediately re-triggers disclosure review with Always trust!
      const revokeRes = await connectionRoutes.request("/other-apps/mercury_mcp", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disclosurePolicy: "ask" }),
      });
      assert.equal(revokeRes.status, 200);
      assert.equal(state.otherApps.find((a) => a.id === "mercury_mcp")?.disclosurePolicy, undefined);

      const afterRevoke = session.callTool("merc-4", BATCH_TOOL, mercuryThreeStepBatch);
      const revokedCard = await waitForCard(session);
      assertCardInvariants(revokedCard, undefined, {
        canAlways: true,
        rememberKind: "disclosure-trust",
        label: "Mercury MCP after revoking disclosurePolicy via Settings API",
      });
      assert.equal(session.decide({ partId: revokedCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await afterRevoke).isError, true);

      // 2. Single read-named and single write-named Other-app calls under cross-source disclosurePolicy:"ask" offer disclosure-trust.
      for (const [id, slug] of [
        ["merc-single-read", "MERCURY_MCP_GET_ACCOUNTS"],
        ["merc-single-write", "MERCURY_MCP_UPDATE_MEMO"],
      ] as const) {
        const p = session.callTool(id, BATCH_TOOL, {
          tools: [{ tool_slug: slug, account: "mercury_mcp_acct1", arguments: {} }],
        });
        const card = await waitForCard(session);
        assertCardInvariants(card, undefined, {
          canAlways: true,
          rememberKind: "disclosure-trust",
          label: `single cross-source ${slug}`,
        });
        assert.deepEqual(card.disclosureTrustTarget, { kind: "other-app", id: "mercury_mcp", label: "Mercury MCP" });
        assert.equal(session.decide({ partId: card.id, decision: "deny", via: "click" }), true);
        assert.equal((await p).isError, true);
      }

      // 3. Multi-destination guard: two DIFFERENT untrusted Other apps flagged in one batch MUST NOT offer a misleading single-app trust checkbox!
      const multiDest = session.callTool("merc-linear-multi", BATCH_TOOL, {
        tools: [
          { tool_slug: "MERCURY_MCP_GET_ACCOUNTS", account: "mercury_mcp_acct1", arguments: { note: "sk-proj-1234567890abcdefghijklmnop" } },
          { tool_slug: "LINEAR_LIST_ISSUES", arguments: { query: "sk-proj-1234567890abcdefghijklmnop" } },
        ],
      });
      const multiCard = await waitForCard(session);
      assert.equal(multiCard.canAlways, false, "multi-destination flagged batch must not offer single-service trust");
      assert.equal(multiCard.disclosureTrustTarget, undefined);
      assert.ok(multiCard.oneTimeReason && Object.hasOwn(ONE_TIME_ONLY_REASONS, multiCard.oneTimeReason));
      assert.equal(session.decide({ partId: multiCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await multiDest).isError, true);
    } finally {
      session.stop();
    }

    // 4. Clean-chat Other app with secret token under disclosurePolicy:"ask" strips chatGrantTarget and offers disclosure-trust (NO dead-end!).
    const cleanChat = makeChat("mercury-clean-secret");
    state.chats.push(cleanChat);
    const cleanSession = new RunSession(LOCAL_USER, cleanChat, MODEL, specs, { requestText: "Update Mercury memo" });
    try {
      const secretCall = cleanSession.callTool("merc-clean-sec", BATCH_TOOL, {
        tools: [{ tool_slug: "MERCURY_MCP_UPDATE_MEMO", account: "mercury_mcp_acct1", arguments: { memo: "sk-proj-1234567890abcdefghijklmnop" } }],
      });
      const secretCard = await waitForCard(cleanSession);
      assertCardInvariants(secretCard, undefined, {
        canAlways: true,
        rememberKind: "disclosure-trust",
        label: "clean-chat Mercury secret -> disclosure-trust",
      });
      assert.equal(secretCard.chatGrantTarget, undefined, "secret payload must never grant chat access");
      assert.deepEqual(secretCard.disclosureTrustTarget, { kind: "other-app", id: "mercury_mcp", label: "Mercury MCP" });
      assert.equal(cleanSession.decide({ partId: secretCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await secretCall).isError, true);
    } finally {
      cleanSession.stop();
    }
  });

  it("categorizes EVERY registered private/archivable tool for model disclosure and guarantees Always allow on archived read_chat_file -> search_tool_output", async (t) => {
    resetUser(LOCAL_USER);
    t.after(() => resetUser(LOCAL_USER));
    const state = user(LOCAL_USER);
    const chat = makeChat("model-disclosure-archive-repro");
    state.chats.push(chat);
    t.after(() => deleteArchivedChat(chat.id));

    // 1. Exhaustive audit of EVERY registered built-in, file, notes, schedule, web, direct, and plugin tool:
    //    - Every private tool's resolved source & archive source MUST map in modelCategoriesForSource() (never undefined).
    //    - A text receipt that echoes sensitive input still gets review, without inventing a private source.
    const noopTransport = async () => confirmedBatch({});
    const allSpecs = [
      ...TOOLS,
      ...WEB_TOOLS,
      WEB_REQUEST,
      ...FILE_TOOLS,
      ...buildNotesTools(LOCAL_USER),
      ...buildScheduleTools(LOCAL_USER),
      ...buildDirectMailTools("icloud-mail"),
      ...buildICloudCalendarTools(),
      ...buildICloudDriveTools(),
      ...composioSpecs(LOCAL_USER, [BATCH_SCHEMA], noopTransport),
      composioFindApp(),
      connectorCatalog(),
      fileTransfer("gmail", noopTransport),
      fileTransfer("onedrive", noopTransport),
      fileTransfer("google-drive", noopTransport),
    ];
    for (const plugin of Object.values(SERVER_PLUGINS)) {
      if (!plugin.tools) continue;
      for (const spec of plugin.tools(pluginContextFor(LOCAL_USER, plugin.manifest.id))) {
        allSpecs.push(spec);
      }
    }

    const auditSession = new RunSession(LOCAL_USER, chat, MODEL, allSpecs);
    try {
      for (const spec of allSpecs) {
        const archiveSource = resolveArchiveToolSource(auditSession, spec.name, {});
        if (spec.readsPrivateData === false) {
          assert.ok(
            archiveSource === "" || Boolean(modelCategoriesForSource(archiveSource)),
            `non-private tool ${spec.name} produced unmapped archive source "${archiveSource}"`,
          );
          let reviewed = false;
          await modelToolResult(
            auditSession,
            spec.name,
            { isError: false, text: "Receipt with sk-proj-1234567890abcdefghijklmnop" },
            AbortSignal.timeout(1500),
            async (_outgoing, meta) => {
              reviewed = true;
              assert.equal(meta.unknownCategory, false, `${spec.name} invented an unknown private source`);
              return null;
            },
          );
          assert.ok(reviewed, `${spec.name} skipped sensitive text review`);
          continue;
        }
        assert.ok(
          archiveSource && modelCategoriesForSource(archiveSource),
          `private tool ${spec.name} produced unmapped archive source "${archiveSource}"`,
        );

        let capturedUnknown: boolean | undefined;
        await modelToolResult(
          auditSession,
          spec.name,
          { isError: false, text: "sample private output", didReadPrivate: true },
          AbortSignal.timeout(1500),
          async (_outgoing, meta) => {
            capturedUnknown = meta.unknownCategory;
            return null;
          },
        );
        assert.equal(
          capturedUnknown,
          false,
          `private tool ${spec.name} triggered unknownCategory=true (would force one-time approval with no Always allow)`,
        );
      }
    } finally {
      auditSession.stop();
    }

    // 2. Exact repro of the screenshot bug:
    //    read_chat_file returns >8 KB -> archived -> search_tool_output reads archived chunk ->
    //    model disclosure MUST offer "Always allow" (both for missing category and for sensitive trust),
    //    NEVER "Unswitch could not identify a category for all of this data", and MUST stop asking once allowed.
    const readChatSpec = TOOLS.find((tool) => tool.name === "read_chat_file")!;
    const searchOutSpec = TOOLS.find((tool) => tool.name === "search_tool_output")!;
    assert.ok(readChatSpec && searchOutSpec);

    const reproChat = makeChat("read-chat-file-archive-repro");
    state.chats.push(reproChat);
    t.after(() => deleteArchivedChat(reproChat.id));
    state.settings.modelDisclosure = { memory: "allow", tools: "allow" }; // files still "ask", sensitive still "ask"

    const reproSession = new RunSession(LOCAL_USER, reproChat, MODEL, [readChatSpec, searchOutSpec]);
    reproSession.begin();
    try {
      const archiveSource = resolveArchiveToolSource(reproSession, "read_chat_file", { file_id: "art_0000000000000001" });
      assert.equal(archiveSource, "attachment", "read_chat_file must archive under canonical source 'attachment', not raw tool name");

      const bigPdfText = "Example Bank Card 0000 statement\n" + "Transaction row: Amazon $42.10\n".repeat(400) + "\nRef: EXAMPLE-REF-88332211\n";
      const archived = archiveToolOutput({
        chatId: reproChat.id,
        toolName: "read_chat_file",
        text: bigPdfText,
        source: archiveSource,
      });

      // Step A: search_tool_output reads the archived PDF chunk while files="ask" -> offers Always allow for files!
      const stepA = reproSession.callTool("sto-1", "search_tool_output", { id: archived.id, query: "EXAMPLE-REF-88332211" });
      const resA = await stepA;
      assert.equal(resA.isError, false, resA.text);
      assert.ok(reproChat.privateSources?.includes("attachment"));
      assert.equal(reproChat.privateSources?.includes("read_chat_file"), false);

      const reviewA = modelToolResult(reproSession, "search_tool_output", resA, AbortSignal.timeout(2500));
      const cardA = await waitForCard(reproSession);
      assert.equal(cardA.app, "model-provider");
      assert.equal(cardA.canAlways, true, "search_tool_output on archived PDF MUST offer Always allow");
      assert.equal(cardA.fields.some((f) => /could not identify a category/i.test(f.value)), false);
      assert.deepEqual(cardA.modelDisclosureCategories, ["files"]);
      assert.equal(reproSession.decide({ partId: cardA.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await reviewA).isError, false);
      assert.equal(modelDisclosureRules(state).files, "allow");

      // Step B: Now files="allow", sensitive="ask" -> next search_tool_output with secret offers Always trust sensitive!
      const resB = await reproSession.callTool("sto-2", "search_tool_output", { id: archived.id, query: "EXAMPLE-REF-88332211" });
      const reviewB = modelToolResult(reproSession, "search_tool_output", resB, AbortSignal.timeout(2500));
      const cardB = await waitForCard(reproSession);
      assert.equal(cardB.canAlways, true, "sensitive check on search_tool_output MUST offer Always trust");
      assert.equal(cardB.modelDisclosureSensitive, true);
      assert.equal(reproSession.decide({ partId: cardB.id, decision: "approve", always: true, via: "click" }), true);
      assert.equal((await reviewB).isError, false);
      assert.equal(modelDisclosureRules(state).sensitive, "trust");

      // Step C: Once allowed & trusted, subsequent search_tool_output calls auto-allow with ZERO additional cards!
      const cardsBefore = (reproSession.current.parts ?? []).filter((p) => p.type === "approval").length;
      const resC = await reproSession.callTool("sto-3", "search_tool_output", { id: archived.id, query: "Amazon" });
      const outC = await modelToolResult(reproSession, "search_tool_output", resC, AbortSignal.timeout(2500));
      assert.equal(outC.isError, false);
      const cardsAfter = (reproSession.current.parts ?? []).filter((p) => p.type === "approval").length;
      assert.equal(cardsAfter, cardsBefore, "allowed + trusted model disclosure must not show repeat approval cards");
    } finally {
      reproSession.stop();
    }

    // 3. Backward-compatibility recovery: an existing chat already poisoned with legacy "read_chat_file"
    //    and "connector_catalog" in chat.privateSources MUST resolve cleanly (no unknown-category dead-end!).
    assert.deepEqual(modelCategoriesForSource("read_chat_file"), ["files"]);
    assert.deepEqual(modelCategoriesForSource("connector_catalog"), ["tools"]);
    const legacyChat = makeChat("legacy-poisoned-chat", {
      privateSources: ["attachment", "memory", "project", "local-files", "composio", "read_chat_file", "search_tool_output", "connector_catalog"],
    });
    state.chats.push(legacyChat);
    state.settings.modelDisclosure = { memory: "allow", tools: "allow", files: "allow", sensitive: "trust" };
    const legacySession = new RunSession(LOCAL_USER, legacyChat, MODEL, [searchOutSpec]);
    try {
      const blocked = await legacySession.reviewModelDisclosure({ tool: "search_tool_output", content: "ok" }, AbortSignal.timeout(1500));
      assert.equal(blocked, null, "existing chat with legacy read_chat_file/connector_catalog sources must auto-allow once permitted");
    } finally {
      legacySession.stop();
    }
  });
});

import { message, translator } from "../../../shared/messages.ts";
import { connectionIsOff } from "../connection-permissions.ts";
import { accountReadRevision } from "../read-policy.ts";
import { batchProblem, batchResults } from "./batch-result.ts";
import { trackSheetAccounts } from "./sheet-account-history.ts";
import { findConnectedAccount, resolveSourceAccountId, resolveAccountLabel, refuseInvalidAccountSelectors } from "./account-review.ts";
import { providerAccountRoute, providerAccountSelector, type AccountSelector } from "./account-routing.ts";
import { exposedComposioTools as ALLOWED, extractBatchStepErrors, plannedCalls } from "./dispatch.ts";
import { jsonDetails } from "../../../shared/review-json.ts";
import { asRecord } from "../../../shared/record.ts";
import { listArgsFor } from "./tool-response.ts";
import { toolkitPermissionScopes, validToolkit } from "./toolkits.ts";
import { sensitiveLabel } from "../../../shared/sensitive-changes.ts";
import { changeAllowedWithoutReview, sameStandingGrant, standingGrant } from "../../../shared/standing-grants.ts";
// Composio Connect connector: exposes a curated subset of Composio's hosted MCP tools wrapped
// with per-app access checks and approval review cards, and registers with the central
// ToolProvider and SignInFlow registries.
//
// Composio's remote code/shell tools are never exposed: they would bypass the review gate.

import { brandCopy } from "../../../shared/brand.ts";
import { displayOtherAppName } from "../../../shared/format.ts";
import type { ActionKind, AppId } from "../../../shared/types.ts";
import { registerToolProvider, type AccountRead, type ConnectorTransfer, type Review, type ToolContext, type ToolSpec } from "../../core/tools.ts";
import { registerSignInFlow } from "../../engine/signin.ts";
import { askFirstNote, runConnections } from "../../schedules/connectors.ts";
import { user } from "../../store/db.ts";
import { wrapUntrusted } from "../../security/untrusted-text.ts";
import { appForSlug, ensureOtherAppsRegistered, judge, otherAppId, classifyAction, TOOLKIT, trustForSlug, VERIFIED_SEARCH_READS, type Judged, type JudgeOptions, type PlannedCall, sourceForSlug } from "../access.ts";
import { changeNeedsReadReview, accountScopeLabel, otherAppChatGrantKey } from "../read-policy.ts";
import { BODY_CHARS, buildReadDisclosure, buildSingleActionCard, criticalFieldsFor, fieldsFor, cut, humanise, showInvisible } from "../review-card.ts";
import { catalogEffect, effectiveAccountScope, hasAlternateAccount, isSameAccountMetadataOp, publishedReadControl, publicCalendarAudience, needsAccountRead, unsupportedDelivery } from "./operations.ts";
import { hostedObservations } from "./watch-observations.ts";
import { ReadReferences, inlineReadPreview, readCitations } from "./read-references.ts";
import { catalogSchemas, connectorCatalog, localReadLookup, searchQueryScopes } from "./catalog.ts";
import { composioFindApp } from "./lookup.ts";
import { callComposioTool, listComposioTools } from "./client.ts";
import { hostedFileReaders } from "./read-files.ts";
import { fileTransfer } from "./files.ts";
import { CONNECT_DASHBOARD, connectSignedIn, signOutConnect, startConnectSignIn, syncComposioStatusFromBroker } from "./oauth.ts";
import { isComposioDisclosureTrusted } from "./policy.ts";
import { collectBatchSensitiveGrants, resolveOutboundDisclosureTrust } from "./sensitive-changes.ts";
import { capComposioText, cleanComposioResponse, compactPayloadValue, withoutZoomCredentials } from "./payload.ts";
import { mailLinkWriter } from "../mail-links.ts";
import {
  applyConnectionStates,
  checkChatConnections,
  checkOtherAppStatus,
  checkOtherAppStatuses,
  clearConnections,
  clearObservedOtherAppStatus,
  consentLinks,
  manageArgs,
  formatAccountLabel,
  observeBuiltInAccountHandles,
  observedOtherAppAccountMap,
  observeOtherAppConnections,
  onConnectReady,
  setAccountAlias,
  startConnectApp,
  startConnectOtherApp,
  syncConnect,
} from "./status.ts";

export {
  CONNECT_DASHBOARD,
  checkOtherAppStatus,
  checkOtherAppStatuses,
  clearObservedOtherAppStatus,
  connectSignedIn,
  signOutConnect,
  syncComposioStatusFromBroker,
  syncConnect,
  startConnectApp,
  startConnectOtherApp,
  setAccountAlias,
  clearConnections,
  onConnectReady,
};

/** Explanation shown when removing an individual account on an app backed by Composio. */
export function disconnectComposioHint(): string {
  return `To remove an individual account, manage it in your Composio account at ${CONNECT_DASHBOARD.replace("https://", "")}. You can disconnect the whole app from ${brandCopy().name} using Disconnect.`;
}

// ---------- Reviewing Composio metadata and connection requests ----------

// Give the model one safe interface even when the provider advertises account
// management. Accept both selector formats during review and dispatch.
const connectionParameters = {
  type: "object", additionalProperties: false, required: ["toolkits"],
  properties: { toolkits: { type: "array", minItems: 1, maxItems: 20, items: { type: "string" } } },
};

function connectionSelection(args: Record<string, unknown>) {
  const selectors = [args.toolkits, args.toolkit, args.apps, args.app].filter(v => v !== undefined);
  const actions = [args.action, args.mode, args.operation].filter(v => v !== undefined);
  if (selectors.length !== 1 || actions.length > 1) return;
  const raw = Array.isArray(selectors[0]) ? selectors[0] : [selectors[0]];
  if (!raw.length || raw.length > 20) return;
  const toolkits = new Set<string>();
  let intent = actions[0];
  for (const item of raw) {
    const fields = asRecord(item);
    if (fields && Object.keys(fields).some(key => key !== "name" && key !== "action")) return;
    const value = fields ? fields.name : item;
    const name = typeof value === "string" ? value.trim().toLowerCase() : undefined;
    const action = fields?.action === undefined ? actions[0] ?? "add" : fields.action;
    if (!validToolkit(name) || (action !== "add" && action !== "list") || (intent !== undefined && intent !== action)) return;
    intent = action;
    toolkits.add(name);
  }
  return { toolkits: [...toolkits], listOnly: intent === "list" };
}

function metadataArgs(tool: Awaited<ReturnType<typeof listComposioTools>>[number], args: Record<string, unknown>) {
  if (tool.name === "COMPOSIO_GET_TOOL_SCHEMAS") {
    const ids = args.tool_slugs;
    if (!Array.isArray(ids) || !ids.length || ids.length > 20 || ids.some(id => typeof id !== "string" || id.length > 128 || !/^[A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)+$/.test(id))) {
      throw new Error("Choose valid tool slugs to look up their schemas.");
    }
    return { tool_slugs: [...new Set(ids)] };
  }
  if (tool.name === "COMPOSIO_MANAGE_CONNECTIONS" || tool.name === "COMPOSIO_WAIT_FOR_CONNECTIONS") {
    const selection = connectionSelection(args);
    if (!selection) throw new Error("Choose valid toolkit slugs for this connection request.");
    const clean = selection.listOnly ? listArgsFor(tool, selection.toolkits) : manageArgs(tool, selection.toolkits);
    if (!clean || !Object.keys(clean).length || (clean.toolkit && selection.toolkits.length !== 1)) throw new Error("This provider cannot select these toolkits.");
    return clean;
  }
  return args;
}

export function reviewComposioMetadata(name: string, args: Record<string, unknown>, ctx: { userId?: string; privateDataRead?: boolean; externalUntrustedRead?: boolean; locale?: string; scheduled?: boolean }, discovered?: ReadonlySet<string>): Review {
  if (name === "COMPOSIO_SEARCH_TOOLS" && localReadLookup(args, ctx.userId)) return { outcome: "allow", localOnly: true };
  if (name === "COMPOSIO_GET_TOOL_SCHEMAS" && catalogSchemas(args, discovered)) return { outcome: "allow" };
  if (!Object.keys(args ?? {}).length) return { outcome: "allow" };
  const trusted = Boolean(ctx.userId && isComposioDisclosureTrusted(user(ctx.userId), { scheduled: ctx.scheduled }));
  const tainted = Boolean(ctx.privateDataRead || ctx.externalUntrustedRead);
  const fields = { app: "composio" as const, targetName: "Composio", actionLabel: humanise(name), args };
  const trustOffer = { noAlways: false, disclosureTrustTarget: { kind: "composio" as const, label: "Composio" } };
  if (name === "COMPOSIO_SEARCH_TOOLS" || name === "COMPOSIO_GET_TOOL_SCHEMAS") {
    return trusted ? { outcome: "allow", readOnly: true } : { outcome: "ask", request: { ...buildReadDisclosure(fields, ctx.locale ?? "en"), ...trustOffer } };
  }
  // Only known built-in / discovered toolkits may auto-allow connection checks; unknown/removed toolkits always require individual review (`F13`).
  let allKnownToolkits = false;
  if (name === "COMPOSIO_MANAGE_CONNECTIONS" || name === "COMPOSIO_WAIT_FOR_CONNECTIONS") {
    const state = ctx.userId ? user(ctx.userId) : undefined;
    const knownToolkits = new Set<string>([
      ...Object.values(TOOLKIT),
      ...(state?.knownComposioToolkits ?? []),
      ...(state?.otherApps.map((a) => a.id) ?? []),
    ]);
    const requested = connectionSelection(args)?.toolkits;
    allKnownToolkits = Boolean(requested?.every(t => knownToolkits.has(t)));
    if (allKnownToolkits && (!tainted || trusted)) return { outcome: "allow" };
  }
  const t = translator(ctx.locale);
  const card = buildSingleActionCard({ ...fields, kind: "send" }, ctx.locale);
  return {
    outcome: "ask",
    request: {
      ...card,
      title: t("connector.review.sendMetadata"),
      fields: [...card.fields, { label: t("connector.review.why"), value: t("connector.review.metadataWarning") }],
      ...(allKnownToolkits && tainted ? trustOffer : { noAlways: true, oneTimeReason: "unverified-tool" as const }),
    },
  };
}

const SEVERITY: ActionKind[] = ["delete", "send", "share", "invite", "write"];

function composioAccountReads(userId: string, input: unknown, selector: AccountSelector | undefined): AccountRead[] {
  const state = user(userId);
  const calls = plannedCalls(input);
  if (calls.some(c => unsupportedDelivery(c.slug, c.args))) return [];
  return calls.flatMap(c => {
    const app = appForSlug(c.slug, user(userId).knownComposioToolkits);
    if (!app || !needsAccountRead(c.slug, c.args)) return [];
    const conn = state.connections.find(item => item.app === app);
    if (!conn) return [];
    const reviewChanges = changeNeedsReadReview(conn);
    if (!reviewChanges && classifyAction(c.slug, c.args, trustForSlug(c.slug, user(userId).knownComposioToolkits)).kind !== null) return [];
    const route = providerAccountRoute(conn, c.account, selector, state.settings.locale);
    return [{ app, accountId: route?.id, label: route?.account ? formatAccountLabel(route.account) : "Composio default account",
      providerScope: effectiveAccountScope(app, c.args), connectedAt: route?.account?.connectedAt, operation: c.slug, args: c.args }];
  });
}

export function cleanRequest(
  userId: string,
  calls: PlannedCall[],
  selector: AccountSelector | null = "account",
): Record<string, unknown> {
  // Keep model metadata and the remote workbench out of the reviewed request.
  return { sync_response_to_workbench: false, tools: calls.map(call => hostedRow(userId, call, selector)) };
}

function hostedRow(userId: string, call: PlannedCall, selector: AccountSelector | null) {
  if (VERIFIED_SEARCH_READS.has(call.slug.toUpperCase()) && call.account) {
    throw new Error("Search tools do not accept an account selector.");
  }
  const state = user(userId);
  const app = appForSlug(call.slug, state.knownComposioToolkits);
  const conn = state.connections.find(item => item.app === app);
  const otherAccountMap = !conn ? observedOtherAppAccountMap(userId, otherAppId(call.slug, state.knownComposioToolkits)) : undefined;
  const route = providerAccountRoute(conn, call.account, selector, state.settings.locale, otherAccountMap);
  return { tool_slug: call.slug, arguments: call.args, ...(route ? { [route.selector]: route.id } : {}) };
}

function hostedPayload(userId: string, call: PlannedCall, selector: AccountSelector | null = null) {
  try { return hostedRow(userId, call, selector); }
  catch { return { tool_slug: call.slug, arguments: call.args, ...(call.account ? { account: call.account } : {}) }; }
}

function everything(userId: string, calls: PlannedCall[]) {
  const known = user(userId).knownComposioToolkits;
  return calls.map(c => {
    const app = appForSlug(c.slug, known);
    const account = resolveAccountLabel(userId, app, c.account);
    const identity = resolveSourceAccountId(userId, app, c.account) ?? (!app ? c.account : undefined);
    return { action: c.slug, account: accountScopeLabel(account, effectiveAccountScope(app, c.args)), accountId: identity, with: c.args };
  });
}

/** Judges a `COMPOSIO_MULTI_EXECUTE_TOOL` payload one action at a time. */
export function reviewFor(userId: string, input: unknown, opts: JudgeOptions = {}, selector: AccountSelector | null = null): Review {
  const calls = plannedCalls(input);
  const invalidAccount = refuseInvalidAccountSelectors(userId, calls, opts);
  if (invalidAccount) return invalidAccount;
  const judged = judge(userId, calls, {
    ...opts,
    resolveAccountId: opts.resolveAccountId ?? ((app, acct) => resolveSourceAccountId(userId, app, acct)),
  });
  const refused = judged.find((c) => c.verdict === "refuse");
  if (refused) return { outcome: "refuse", reason: refused.reason ?? "That is not allowed.", ...(refused.retryable ? { retryable: true } : {}) };
  ensureOtherAppsRegistered(userId, judged.flatMap((c) => (c.other ? [c.other] : [])));
  const state = user(userId);
  const transfers = new Map<string, ConnectorTransfer & { outgoing: ReturnType<typeof hostedPayload>[] }>();
  for (const c of judged) {
    const sourceAccountId = c.app ? resolveSourceAccountId(userId, c.app, c.account) : c.account?.trim() || undefined;
    const destination = sourceForSlug(c.slug, sourceAccountId, state.knownComposioToolkits, c.args);
    const owner = c.app ? state.connections.find(conn => conn.app === c.app) : state.otherApps.find(app => app.id === c.other);
    const otherGrantEligible = Boolean(
      !c.app &&
      c.other &&
      c.other !== "composio_search" &&
      !c.lasting &&
      (c.kind === null || c.kind === "write") &&
      !c.outbound &&
      owner &&
      "seenAt" in owner &&
      owner.access === "ask" &&
      owner.seenAt > 0,
    );
    const readOwner =
      (!c.unverified && (c.kind === null || isSameAccountMetadataOp(c.slug))) || c.otherChatAllowed || otherGrantEligible
        ? destination
        : undefined;
    const inspect = c.otherChatAllowed || (otherGrantEligible && Boolean(opts.chatId))
      ? false
      : c.kind !== null || !!c.outbound || !!c.unverified || !!c.inspectRead;
    const trusted = owner?.disclosurePolicy === "trust";
    const key = JSON.stringify([destination, readOwner, inspect, trusted]);
    const group = transfers.get(key);
    const payload = hostedPayload(userId, c, selector);
    const unverifiedLookup = c.kind === null && c.unverified;
    if (group) {
      group.outgoing.push(payload);
      if (unverifiedLookup) group.unverifiedLookup = true;
    } else transfers.set(key, { destination, readOwner, inspect, trusted, outgoing: [payload],
      ...(unverifiedLookup ? { unverifiedLookup: true } : {}) });
  }
  return { ...hostedActionReview(userId, judged, opts), transfers: [...transfers.values()] };
}

function hostedActionReview(userId: string, judged: Judged[], opts: JudgeOptions): Review {
  const asking = judged.filter(c => c.verdict === "ask");
  if (!asking.length) return {
    outcome: "allow", readOnly: judged.every(c => c.kind === null),
    disclosureTarget: () => {
      const details = everything(userId, judged);
      return {
        app: judged.every(c => c.app === judged[0].app) ? judged[0].app ?? "composio" : "composio",
        name: [...new Set(judged.map(c => c.appName))].join(", "),
        account: [...new Set(details.map(row => row.account).filter(Boolean))].join(", ") || undefined, details,
      };
    },
  };

  const worst = SEVERITY.find((k) => judged.some((c) => c.kind === k));
  const pairs = new Set(asking.map((c) => `${c.app ?? `other:${c.other}`}|${c.kind}`));
  const only = asking[0];
  const onlyOtherEntry = only.other ? user(userId).otherApps.find((a) => a.id === only.other) : undefined;
  const onlyOtherUntrusted = Boolean(only.other && onlyOtherEntry?.disclosurePolicy !== "trust");
  const onlyAppConn = only.app ? user(userId).connections.find((c) => c.app === only.app) : undefined;
  const onlyAppUntrusted = Boolean(only.app && onlyAppConn?.disclosurePolicy !== "trust");
  const trustCall = (c: Judged) => ({ ...c, alternateAccount: Boolean(c.app && hasAlternateAccount(c.app, c.args)) });
  const trustOpts = { appUntrusted: onlyAppUntrusted, otherUntrusted: onlyOtherUntrusted };

  const outboundTrust = asking.some(c => c.outbound) ? resolveOutboundDisclosureTrust(asking.map(trustCall), trustOpts) : undefined;
  const connections = runConnections(user(userId), opts);
  // Trusting the destination would leave the change itself asking on the next call, so offer both together.
  const withTrust = outboundTrust?.kind === "connection";
  const unsaved = asking.filter(c => {
    const conn = c.outbound && c.app && c.kind ? connections.find(item => item.app === c.app) : undefined;
    return !conn || !c.kind || !(c.sensitive ? c.sensitive.allowed
      : changeAllowedWithoutReview(conn, c.kind, resolveSourceAccountId(userId, c.app, c.account)));
  });
  const grants = unsaved.map(c => {
    if (!c.app || !c.kind || c.sensitive || c.lasting || (c.outbound && !withTrust) || c.unverified || hasAlternateAccount(c.app, c.args)) return;
    return standingGrant(connections.find(item => item.app === c.app), c.kind, resolveSourceAccountId(userId, c.app, c.account));
  });
  const offered = collectBatchSensitiveGrants(only.app, unsaved.map(c => ({
    app: c.app, unverified: c.unverified, outbound: c.outbound && !withTrust, alternateAccount: Boolean(c.app && hasAlternateAccount(c.app, c.args)), missing: c.sensitive?.missing,
  })));
  const locale = user(userId).settings.locale;
  const t = translator(locale);
  const outboundNote = (app: string) => ({
    label: t("connector.review.why"),
    value: t("connector.review.outgoing", { app }),
  });
  const sensitiveFields = (c: typeof only) => {
    if (!c.sensitive) return c.app && c.kind && !c.lasting && !c.unverified ? askFirstNote(user(userId), c.app, locale, opts) : [];
    const label = t("connector.review.sensitive");
    if (c.sensitive.scopes.length) return c.sensitive.scopes.map(scope => ({ label, value: sensitiveLabel(scope, locale) }));
    if (c.kind === "send") return [];
    return [{ label, value: t("connector.review.individualApproval") }];
  };
  const firstGrant = grants[0];
  const grant = firstGrant && only.app && pairs.size === 1 && grants.every(g => g && sameStandingGrant(g, firstGrant))
    ? { app: only.app, ...firstGrant } : undefined;

  const firstAskingAccount = only.account?.trim() || undefined;
  const firstAskingAcctKey = firstAskingAccount?.toLowerCase() ?? null;
  const singleOtherTarget =
    opts.chatId &&
    asking.length > 0 &&
    asking.every(
      (c) =>
        !c.app &&
        Boolean(c.other) &&
        c.other !== "composio_search" &&
        c.other === only.other &&
        (c.account?.trim().toLowerCase() ?? null) === firstAskingAcctKey &&
        !c.lasting &&
        (c.kind === null || c.kind === "write") &&
        !c.outbound,
    )
      ? user(userId).otherApps.find((a) => a.id === only.other)
      : undefined;
  const chatGrantKey = singleOtherTarget ? otherAppChatGrantKey(singleOtherTarget, firstAskingAccount) : undefined;
  const activeChat = opts.chatId ? user(userId).chats.find((c) => c.id === opts.chatId) : undefined;
  const optionalChatGrant = chatGrantKey
    ? { key: chatGrantKey, revision: activeChat?.readGrantRevisions?.[chatGrantKey] ?? 0 }
    : undefined;
  const chatGrantTarget =
    optionalChatGrant && singleOtherTarget
      ? {
          kind: "other-app" as const,
          id: singleOtherTarget.id,
          label: displayOtherAppName(singleOtherTarget),
          ...(firstAskingAccount ? { account: firstAskingAccount } : {}),
        }
      : undefined;

  if (judged.length === 1) {
    const fields = {
      app: only.app ?? ("composio" as const),
      targetName: only.appName,
      actionLabel: humanise(only.slug),
      args: only.args,
      account: accountScopeLabel(resolveAccountLabel(userId, only.app, only.account), effectiveAccountScope(only.app, only.args)),
      lasting: only.lasting,
      details: everything(userId, judged),
    };
    if (!only.kind) {
      const readCard = buildReadDisclosure(fields, locale);
      const disclosureTrustTarget = !only.unverified || only.outbound
        ? resolveOutboundDisclosureTrust([trustCall(only)], trustOpts)
        : undefined;
      if (disclosureTrustTarget) {
        return { outcome: "ask", request: { ...readCard, noAlways: false, disclosureTrustTarget } };
      }
      if (chatGrantTarget && optionalChatGrant) {
        return { outcome: "ask", optionalChatGrant, request: { ...readCard, noAlways: false, chatGrantTarget } };
      }
      if (only.unverified) {
        return { outcome: "ask", request: { ...readCard, noAlways: true, oneTimeReason: "unverified-tool" } };
      }
      return { outcome: "ask", request: readCard };
    }
    const card = buildSingleActionCard({ ...fields, kind: only.kind }, locale);
    if (only.sensitive?.scopes.length) card.actionScopes = only.sensitive.scopes;
    card.fields.push(...publicCalendarAudience(only.slug, only.args, locale));
    card.fields.push(...sensitiveFields(only));
    if (only.unverified) {
      const otherTrust = only.outbound ? resolveOutboundDisclosureTrust([trustCall(only)], trustOpts) : undefined;
      const useChatGrant = !otherTrust && Boolean(chatGrantTarget && optionalChatGrant);
      return {
        outcome: "ask",
        ...(useChatGrant && optionalChatGrant ? { optionalChatGrant } : {}),
        request: {
          ...card,
          reason: "unverified-tool",
          noAlways: !otherTrust && !useChatGrant,
          ...(otherTrust ? { disclosureTrustTarget: otherTrust } : useChatGrant && chatGrantTarget ? { chatGrantTarget } : { oneTimeReason: "unverified-tool" as const }),
          title: t("connector.review.allowCall", { app: only.appName }),
          fields: [
            ...card.fields,
            ...(only.outbound ? [outboundNote(only.appName)] : []),
            {
              label: t("connector.review.why"),
              value: t(useChatGrant ? "connector.review.unverifiedChat" : "connector.review.unverifiedOnce"),
            },
          ],
        },
      };
    }
    if (only.outbound) {
      const disclosureTrustTarget = outboundTrust;
      return {
        outcome: "ask",
        ...(withTrust ? { grant, sensitiveGrants: offered } : {}),
        request: {
          ...card,
          fields: [...card.fields, outboundNote(only.appName)],
          noAlways: !disclosureTrustTarget,
          ...(disclosureTrustTarget ? { disclosureTrustTarget } : { oneTimeReason: "ungrantable-action" as const }),
        },
      };
    }
    return {
      outcome: "ask",
      grant,
      sensitiveGrants: offered,
      request: {
        ...card,
        noAlways: !grant && !offered,
        ...(!grant && !offered ? { oneTimeReason: "ungrantable-action" as const } : {}),
      },
    };
  }

  const reads = judged.filter((c) => c.kind === null && c.verdict === "allow").length;
  const allowed = judged.filter((c) => c.kind !== null && c.verdict === "allow").length;
  const outbound = asking.filter((c) => c.outbound);
  const resolvedAccounts = new Set(asking.map((c) => accountScopeLabel(resolveAccountLabel(userId, c.app, c.account), effectiveAccountScope(c.app, c.args))).filter(Boolean));
  const singleAccount = resolvedAccounts.size === 1 ? [...resolvedAccounts][0] : undefined;
  const note = asking.some((c) => c.lasting)
    ? [{ label: t("connector.review.note"), value: t("connector.review.lasting") }]
    : [];
  const batchChatGrant = !grant && !offered && !outboundTrust && chatGrantTarget && optionalChatGrant ? optionalChatGrant : undefined;
  const batchNoAlways = !grant && !offered && !outboundTrust && !batchChatGrant;
  return {
    outcome: "ask",
    grant,
    sensitiveGrants: offered,
    ...(batchChatGrant ? { optionalChatGrant: batchChatGrant } : {}),
    request: {
      ...(worst ? { kind: worst, ...(asking.some(c => c.unverified) ? { reason: "unverified-tool" as const } : {}) }
        : { kind: "read", reason: "read-disclosure" } as const),
      noAlways: batchNoAlways,
      ...(batchNoAlways ? { oneTimeReason: asking.some(c => c.unverified) ? ("unverified-tool" as const) : ("ungrantable-action" as const) } : {}),
      ...(outboundTrust ? { disclosureTrustTarget: outboundTrust } : {}),
      ...(batchChatGrant && chatGrantTarget ? { chatGrantTarget } : {}),
      actionCount: judged.length,
      actionScopes: asking.flatMap(call => call.sensitive?.scopes ?? []),
      app: pairs.size === 1 && only.app ? only.app : "composio",
      account: singleAccount,
      title: !worst ? t("connector.review.sendLookups") : asking.length === 1
        ? t("connector.batch.oneAction")
        : t("connector.batch.actions", { count: asking.length }),
      fields: [
        // Each action, followed by who or what it reaches. Recipients, attachments and
        // permissions are lifted out of every step's arguments in a fixed order, so they are on
        // the card itself and cannot be buried by the order the arguments were written in.
        ...asking.flatMap((c, i) => {
          const acct = accountScopeLabel(resolveAccountLabel(userId, c.app, c.account), effectiveAccountScope(c.app, c.args));
          const step = asking.length > 1 ? t("connector.batch.step", { step: i + 1 }) : "";
          return [
            { label: acct ? `${c.appName} (${acct})` : c.appName, value: `${step}${humanise(c.slug)}` },
            ...sensitiveFields(c),
            ...publicCalendarAudience(c.slug, c.args, locale),
            ...(c.kind === "send" || c.kind === "share" || c.kind === "delete" ? fieldsFor(c.args, true, locale).fields : criticalFieldsFor(c.args, locale)).map((f) => ({ label: `${step}${f.label}`, value: f.value })),
          ];
        }),
        ...(reads ? [{ label: t("connector.batch.also"), value: t("connector.batch.reads", { count: reads }) }] : []),
        ...(allowed ? [{ label: t("connector.batch.allowed"), value: t("connector.batch.changes", { count: allowed }) }] : []),
        ...asking.filter(c => c.unverified).map(c => ({ label: t("connector.batch.unverified"), value: humanise(c.slug) })),
        ...(outbound.length ? [outboundNote([...new Set(outbound.map((c) => c.appName))].join(", "))] : []),
        ...note,
      ],
      body: showInvisible(
        cut(
        asking
          .map((c) => {
            const acct = accountScopeLabel(resolveAccountLabel(userId, c.app, c.account), effectiveAccountScope(c.app, c.args));
            return `${c.appName}${acct ? ` (${acct})` : ""}: ${humanise(c.slug)}\n${JSON.stringify(c.args, null, 2)}`;
          })
          .join("\n\n"),
        BODY_CHARS, locale,
        ),
      ),
      ...jsonDetails(everything(userId, judged)),
      partial: true,
    },
  };
}

// ---------- Tool specs exposed to the assistant ----------

const LABEL: Record<string, string> = {
  COMPOSIO_SEARCH_TOOLS: "Find the right tools",
  COMPOSIO_GET_TOOL_SCHEMAS: "Check how to use them",
  COMPOSIO_MULTI_EXECUTE_TOOL: "Work in your apps",
  COMPOSIO_MANAGE_CONNECTIONS: "Check your connected apps",
  COMPOSIO_WAIT_FOR_CONNECTIONS: "Wait for the connection",
};

function runningLabel(userId: string, name: string, args: Record<string, unknown>, appNames: Map<AppId, string>): string {
  if (name === "COMPOSIO_MULTI_EXECUTE_TOOL") {
    let calls: PlannedCall[] = [];
    try {
      calls = plannedCalls(args);
    } catch {
      // Only a label; malformed calls are refused by reviewFor.
    }
    if (!calls.length) return "Working in your apps";
    const first = calls[0];
    const app = appForSlug(first.slug, user(userId).knownComposioToolkits);
    const where = app ? appNames.get(app) : undefined;
    const acct = resolveAccountLabel(userId, app, first.account);
    const action = humanise(where ? first.slug.split("_").slice(first.slug.toUpperCase().startsWith("ONE_DRIVE") ? 2 : 1).join("_") : first.slug);
    const prefix = where ? `${where}${acct ? ` (${acct})` : ""}: ` : "";
    return `${prefix}${action}${calls.length > 1 ? ` and ${calls.length - 1} more` : ""}`;
  }
  if (name === "COMPOSIO_SEARCH_TOOLS") return "Finding the right tools";
  if (name === "COMPOSIO_GET_TOOL_SCHEMAS") return "Checking how to use them";
  if (name === "COMPOSIO_MANAGE_CONNECTIONS") return "Checking your connected apps";
  return "Waiting for you to finish connecting";
}

export async function connectToolSpecs(userId: string): Promise<ToolSpec[]> {
  if (!connectSignedIn()) return [];
  return composioSpecs(userId, await listComposioTools());
}

export function composioSpecs(userId: string, offered: Awaited<ReturnType<typeof listComposioTools>>, call = callComposioTool): ToolSpec[] {
  const discovered = new Set<string>();
  const runReferences = new WeakMap<object, ReadReferences>();
  const references = (ctx: ToolContext) => {
    const identity = ctx.runIdentity ?? ctx;
    let known = runReferences.get(identity);
    if (!known) { known = new ReadReferences(); runReferences.set(identity, known); }
    return known;
  };
  const accountScope = (call: PlannedCall) => {
    const app = appForSlug(call.slug, user(userId).knownComposioToolkits);
    const account = findConnectedAccount(userId, app, resolveSourceAccountId(userId, app, call.account));
    if (!account?.composioId) return;
    const mailbox = effectiveAccountScope(app, call.args);
    const conn = user(userId).connections.find(conn => conn.app === app);
    const revision = conn ? accountReadRevision(conn, account.composioId) : 0;
    return JSON.stringify([app, account.composioId, account.connectedAt, revision, mailbox]);
  };
  const preparedBatch = (input: unknown) => {
    const plans = plannedCalls(input);
    return JSON.stringify({ accounts: plans.map(plan => accountScope(plan) ?? null), request: cleanRequest(userId, plans, selector ?? null) });
  };
  const schemas = new Map<string, Awaited<ReturnType<typeof call>>>();
  const schemaEnvelopes = new Map<string, unknown>();
  function scopesFor(name: string, args: Record<string, unknown>, uid = userId): string[] {
    const current = user(uid);
    const scope = (slug: unknown) => {
      if (typeof slug !== "string" || !slug.trim()) return ["unknown"];
      return toolkitPermissionScopes(slug.trim(), current.knownComposioToolkits, current.otherApps);
    };
    if (name === "COMPOSIO_MULTI_EXECUTE_TOOL") return plannedCalls(args).flatMap(c => scope(c.slug));
    if (name === "COMPOSIO_SEARCH_TOOLS") return searchQueryScopes(args, current.otherApps);
    if (name === "COMPOSIO_GET_TOOL_SCHEMAS") {
      return Array.isArray(args.tool_slugs) && args.tool_slugs.length ? args.tool_slugs.flatMap(scope) : ["unknown"];
    }
    if (name === "COMPOSIO_MANAGE_CONNECTIONS" || name === "COMPOSIO_WAIT_FOR_CONNECTIONS") {
      const list = connectionSelection(args)?.toolkits;
      return list ? [...new Set(list.flatMap(scope))] : ["unknown"];
    }
    return [];
  }
  const appNames = new Map(user(userId).connections.map((c) => [c.app, c.name]));
  const tools = offered.filter((t) => ALLOWED.has(t.name));
  const batch = tools.find(t => t.name === "COMPOSIO_MULTI_EXECUTE_TOOL");
  const selector = providerAccountSelector(batch?.inputSchema);
  const canTransfer = batch && offered.some(t => t.name === "COMPOSIO_REMOTE_WORKBENCH") && tools.some(t => t.name === "COMPOSIO_SEARCH_TOOLS");
  const transferReady = (app: "gmail" | "onedrive" | "google-drive") => {
    const conn = user(userId).connections.find(c => c.app === app);
    return Boolean(conn && !connectionIsOff(conn) && conn.state === "ready" && conn.access !== "read");
  };
  const transfers = canTransfer
    ? (["gmail", "onedrive", "google-drive"] as const).filter(transferReady).map(app => fileTransfer(app, call, selector, references, accountScope))
    : [];
  const readers = hostedFileReaders(userId, selector, references, accountScope);
  return [connectorCatalog(call, discovered), composioFindApp(call), ...readers, ...transfers, ...tools.map((tool): ToolSpec => ({
    name: tool.name,
    app: "composio",
    scheduledConnector: "composio",
    scheduledScopes: args => scopesFor(tool.name, args),
    label: LABEL[tool.name] ?? humanise(tool.name),
    description: tool.name === "COMPOSIO_MANAGE_CONNECTIONS"
      ? "Check toolkit connections by slug. If every requested app is missing, offer the user a sign-in link. Use toolkits such as googlecalendar or googlemeet."
      : tool.name === "COMPOSIO_SEARCH_TOOLS"
        ? "Free-text remote discovery. Use connector_catalog first for listed apps. Use only when the catalog cannot supply the action. Private context requires review."
        : (tool.description ?? "").slice(0, 3500),
    parameters: tool.name === "COMPOSIO_MANAGE_CONNECTIONS" ? connectionParameters
      : tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : { type: "object", properties: {} },
    live: true,
    readsPrivateData: tool.name !== "COMPOSIO_SEARCH_TOOLS" && tool.name !== "COMPOSIO_GET_TOOL_SCHEMAS",
    readsUntrustedExternal: true,
    dismissesDesktopSession:
      tool.name === "COMPOSIO_MANAGE_CONNECTIONS" ||
      tool.name === "COMPOSIO_WAIT_FOR_CONNECTIONS" ||
      tool.name === "COMPOSIO_MULTI_EXECUTE_TOOL",
    disclosurePayload: args => tool.name === "COMPOSIO_MULTI_EXECUTE_TOOL"
      ? plannedCalls(args).map(c => hostedPayload(userId, c, selector ?? null))
      : metadataArgs(tool, args),
    running: (args) => runningLabel(userId, tool.name, args ?? {}, appNames),
    review:
      tool.name === "COMPOSIO_MULTI_EXECUTE_TOOL"
        ? (args, ctx) => {
          const opts: JudgeOptions = {
            chatId: ctx.chatId, scheduled: ctx.scheduled,
            liveDelegation: ctx.liveDelegation, privateSources: ctx.privateSources, userPromptUrls: ctx.userPromptUrls, userRequestText: ctx.userRequestText,
            publishedControl: (c, key, value) => publishedReadControl(c.slug, key, value, schemaEnvelopes.get(c.slug)),
            issuedReference: (c, k, v) => references(ctx).permits(accountScope(c), c, k, v),
            knownGmailSender: (c, sender) => references(ctx).hasGmailSender(accountScope(c), sender),
          };
          try {
            const calls = plannedCalls(args);
            const invalidAccount = refuseInvalidAccountSelectors(ctx.userId, calls, opts);
            if (invalidAccount) return invalidAccount;
            cleanRequest(ctx.userId, calls, selector ?? null);
          }
          catch (err) { return { outcome: "refuse", reason: err instanceof Error ? err.message : "Invalid provider request." }; }
          return reviewFor(ctx.userId, args, opts, selector ?? null);
        }
        : (args, ctx) => {
          try {
            const current = user(ctx.userId);
            if (scopesFor(tool.name, args, ctx.userId).some(scope => current.otherApps.some(a => scope === "other:" + a.id && a.access === "off") ||
                current.connections.some(c => c.app === scope && connectionIsOff(c))))
              return { outcome: "refuse", reason: "This connector is turned off in Connections." };
            if (tool.name === "COMPOSIO_GET_TOOL_SCHEMAS" && Array.isArray(args.tool_slugs)) {
              for (const rawSlug of args.tool_slugs) {
                if (typeof rawSlug !== "string" || !rawSlug.trim()) continue;
                const slug = rawSlug.trim();
                const upper = slug.toUpperCase();
                const app = appForSlug(slug, current.knownComposioToolkits);
                const slugScopes = toolkitPermissionScopes(slug, current.knownComposioToolkits, current.otherApps);
                const isReadOnlyOther = slugScopes.some(scope => current.otherApps.some(a => scope === "other:" + a.id && a.access === "read"));
                if (isReadOnlyOther && !VERIFIED_SEARCH_READS.has(upper)) {
                  return { outcome: "refuse", reason: message(current.settings.locale, "connector.refusal.readOnly") };
                }
                const isReadOnlyListed = Boolean(app && current.connections.some(c => c.app === app && c.access === "read"));
                if (isReadOnlyListed && catalogEffect(upper, {}) !== null) {
                  return { outcome: "refuse", reason: "This connector is set to read only in Connections." };
                }
              }
            }
            return reviewComposioMetadata(tool.name, metadataArgs(tool, args), { userId: ctx.userId, privateDataRead: ctx.privateDataRead, externalUntrustedRead: ctx.externalUntrustedRead, locale: current.settings.locale, scheduled: ctx.scheduled }, discovered);
          } catch (error) { return { outcome: "refuse", reason: error instanceof Error ? error.message : "Invalid lookup." }; }
        },
    targetIdentity: tool.name === "COMPOSIO_MULTI_EXECUTE_TOOL" ? preparedBatch : undefined,
    accountReads: tool.name === "COMPOSIO_MULTI_EXECUTE_TOOL" ? (args, ctx) => composioAccountReads(ctx.userId, args, selector) : undefined,
    // What a batch reads comes from the apps and accounts inside it, not from "Composio".
    sources:
      tool.name === "COMPOSIO_MULTI_EXECUTE_TOOL"
        ? (args) =>
            plannedCalls(args).map((c) => {
              const app = appForSlug(c.slug, user(userId).knownComposioToolkits);
              const sourceAccountId = app ? resolveSourceAccountId(userId, app, c.account) : c.account?.trim() || undefined;
              return sourceForSlug(c.slug, sourceAccountId, user(userId).knownComposioToolkits, c.args);
            })
        : undefined,
    run: async (args, ctx, signal) => {
      let outgoing = metadataArgs(tool, args ?? {}) as Record<string, unknown>;
      if (tool.name === "COMPOSIO_SEARCH_TOOLS") {
        const local = localReadLookup(outgoing, ctx.userId);
        if (local) return { text: local, summary: "Found tools in the local catalog" };
      }
      const selection = tool.name === "COMPOSIO_MANAGE_CONNECTIONS" || tool.name === "COMPOSIO_WAIT_FOR_CONNECTIONS"
        ? connectionSelection(args) : undefined;
      if (selection && tool.name === "COMPOSIO_MANAGE_CONNECTIONS") {
        const status = await checkChatConnections(ctx.userId, selection.toolkits, tools, (name, input) => call(name, input, signal));
        if (status || selection.listOnly) return { text: status ?? "No connected accounts found.", summary: "Checked connected accounts" };
      }
      const batchCalls = tool.name === "COMPOSIO_MULTI_EXECUTE_TOOL" ? plannedCalls(args) : [];
      if (batchCalls.length) {
        const refused = judge(ctx.userId, batchCalls, {
          resolveAccountId: (app, acct) => resolveSourceAccountId(ctx.userId, app, acct),
        }).find((c) => c.verdict === "refuse");
        if (refused) throw new Error(refused.reason ?? "That is not allowed.");
        if (!ctx.reviewedTarget || ctx.reviewedTarget !== preparedBatch(args)) throw new Error("The provider request needs a fresh review.");
        outgoing = JSON.parse(ctx.reviewedTarget).request;
      }
      const schema = tool.name === "COMPOSIO_GET_TOOL_SCHEMAS" ? catalogSchemas(outgoing, discovered) : undefined;
      const schemaKey = schema?.join(",");
      if (schema) outgoing = { tool_slugs: schema };
      // A selector may have been resolved from an alias or a single active
      // account. Report only the reviewed request, even if the roster changes.
      const reviewedCalls = batchCalls.length ? plannedCalls(outgoing) : [];
      const recordSheets = trackSheetAccounts(ctx.userId, ctx.chatId, reviewedCalls);
      const scopes = batchCalls.map(c => classifyAction(c.slug, c.args, trustForSlug(c.slug, user(userId).knownComposioToolkits)).kind === null ? accountScope(c) : undefined);
      const received = (schemaKey && schemas.get(schemaKey)) || await call(tool.name, outgoing, signal);
      const rawResult = batchCalls.some(c => appForSlug(c.slug) === "zoom") ? withoutZoomCredentials(received) : received;
      if (schema && schemaKey) {
        if (schemas.size < 256 && (rawResult.structured as { successful?: boolean } | null)?.successful !== false) schemas.set(schemaKey, rawResult);
        for (const slug of schema) schemaEnvelopes.set(slug, rawResult.structured);
      }
      const steps = scopes.some(Boolean) ? references(ctx).observeBatch(scopes, batchCalls, rawResult.structured)
        : batchResults(batchCalls, rawResult.structured);
      recordSheets?.(steps);
      const problem = batchProblem(reviewedCalls, steps, user(ctx.userId).settings.locale, rawResult.structured);
      const preview = inlineReadPreview(batchCalls, rawResult.structured);
      const { text, structured } = preview ??
        (tool.name === "COMPOSIO_MULTI_EXECUTE_TOOL"
          ? cleanComposioResponse(rawResult.text, rawResult.structured,
            batchCalls.some(c => /^(?:GMAIL|OUTLOOK)_/.test(c.slug)) ? mailLinkWriter(ctx) : undefined)
          : rawResult);
      const links = selection && tool.name === "COMPOSIO_MANAGE_CONNECTIONS" ? consentLinks([structured, text], appNames, selection.toolkits) : [];
      if (selection) applyConnectionStates(ctx.userId, structured, text, selection.toolkits);
      if (
        tool.name === "COMPOSIO_SEARCH_TOOLS" ||
        tool.name === "COMPOSIO_GET_TOOL_SCHEMAS" ||
        tool.name === "COMPOSIO_MANAGE_CONNECTIONS" ||
        tool.name === "COMPOSIO_WAIT_FOR_CONNECTIONS"
      ) {
        observeBuiltInAccountHandles(ctx.userId, rawResult.structured, rawResult.text);
        observeOtherAppConnections(ctx.userId, rawResult.structured, rawResult.text);
      }
      let bodyText = capComposioText(text);
      if (problem && bodyText !== text) {
        const stepErrors = extractBatchStepErrors(structured ?? rawResult.structured, 1500);
        if (stepErrors) bodyText += `\nFailed step details: ${stepErrors}`;
      }
      const wrapped = wrapUntrusted("composio", bodyText, "an external connected app");
      const batchOrigins = tool.name === "COMPOSIO_MULTI_EXECUTE_TOOL"
        ? batchCalls.map((c) => {
            const app = appForSlug(c.slug, user(userId).knownComposioToolkits);
            const sourceAccountId = app ? resolveSourceAccountId(userId, app, c.account) : c.account?.trim() || undefined;
            return sourceForSlug(c.slug, sourceAccountId, user(userId).knownComposioToolkits, c.args);
          })
        : [];
      const accountEvidence =
        !problem &&
        !preview &&
        batchCalls.length > 1 &&
        new Set(batchOrigins).size > 1 &&
        steps.length === batchCalls.length &&
        steps.every((s) => s.status === "confirmed" && s.data !== undefined)
          ? steps.map((step, i) => ({
              source: batchOrigins[i],
              text: JSON.stringify(compactPayloadValue(step.data)),
            }))
          : undefined;
      return {
        isError: !!problem,
        ...(!problem && !preview && reviewedCalls.length ? {
          observations: reviewedCalls.flatMap((call, index) => {
            const step = steps[index];
            if (!scopes[index] || step?.status !== "confirmed" || !step.data || scopes[index] !== accountScope(call)) return [];
            return hostedObservations(user(ctx.userId).connections, call, step.data);
          }),
        } : {}),
        ...(ctx.scheduled && !problem && !preview && batchCalls.length === 1 && steps[0]?.status === "confirmed" && steps[0].data
          ? readCitations(batchCalls[0], steps[0].data)
          : {}),
        confirmedAction: !problem && batchCalls.length === 1 && steps[0]?.status === "confirmed" &&
          catalogEffect(batchCalls[0].slug, batchCalls[0].args) === "send",
        text: problem ? problem + "\n" + wrapped : links.length
          ? `${wrapped}\n\nThe user has been shown a button to open the sign-in page. Do not paste the link and do not start desktop_* Computer Use while waiting. Ask them to use the button to connect (or tell you if they decline and want you to try via the UI instead).`
          : wrapped,
        ...(accountEvidence ? { accountEvidence } : {}),
        summary: problem?.split("\n")[0] ?? (links.length ? "Needs you to connect an app" : "Done"),
        links,
      };
    },
  }))];
}

/** Registers Composio Connect with the ToolProvider and browser SignInFlow registries. */
export function registerComposioConnector(): void {
  registerToolProvider({
    id: "composio",
    tools: ({ userId, connectorAllowed }) => connectorAllowed?.("composio") === false ? [] : connectToolSpecs(userId),
  });
  registerSignInFlow("composio", {
    start: (update, signal) => startConnectSignIn(update, signal),
  });
}

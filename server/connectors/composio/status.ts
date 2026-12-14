import { connectionIsOff, commitConnectionWithdrawal, installConnection, reportConnectionHealth, reconcileAccountGrants, resolveRetainedHostedConnector } from "../connection-permissions.ts";
// Syncing connected app status and starting app OAuth flows through Composio Connect.
// Supports multiple connected accounts per app (e.g. work and personal Gmail, Outlook, Calendar, or Drive).

import { createHash } from "node:crypto";
import type { Tool } from "@earendil-works/pi-mcp";
import type { AppId, ConnectedAccount, Connection } from "../../../shared/types.ts";
import { getBrokerClient } from "../../broker/client.ts";
import { publishExtensions } from "../../core/plugins.ts";
import { installedWebConnectors } from "../../../shared/web-policy.ts";
import { emit, generation, isResetting, save, user } from "../../store/db.ts";
import { invalidatePendingSends, permissionRevision } from "../../security/permission-revision.ts";
import { clearOtherAppsOnSignOut } from "../access.ts";
import { resetComposioDisclosurePolicy } from "./policy.ts";
import { appForSlug, isBuiltInToolkit, isBuiltInToolkitHandle, isExactBuiltInToolkitName, TOOLKIT, validToolkit } from "./toolkits.ts";
import { callComposioTool, listComposioTools } from "./client.ts";
import { CONNECT_DASHBOARD } from "./oauth.ts";
import { asRecord } from "../../../shared/record.ts";
import { COMPOSIO_ACCOUNT_ID_RE, OTHER_APP_ACCOUNT_ALIAS_RE } from "./account-routing.ts";
import { DEFAULT_ACCOUNT_LABEL, opaqueAccountLabel, refreshAccountLabels } from "./account-labels.ts";
import {
  cleanAlias,
  cleanString,
  connectionFlags,
  consentLinks,
  extractJsonPayload,
  extractResponseError,
  GOOGLE_OAUTH_APPS,
  hasRealError,
  listArgsFor,
  manageArgs,
  PROFILE_KEYS,
  propsOf,
  supportsToolkitAction,
  STATUS_WORDS,
} from "./tool-response.ts";
import { checkOtherAppStatuses, resetObservedOtherAppsForUser } from "./other-apps-status.ts";
export { formatAccountLabel, summarizeAccounts } from "./account-labels.ts";
export {
  consentLinks,
  extractJsonPayload,
  hasRealError,
  manageArgs,
} from "./tool-response.ts";
export {
  checkOtherAppStatus,
  checkOtherAppStatuses,
  clearObservedOtherAppStatus,
  getObservedOtherAppStatuses,
  observeOtherAppConnections,
  observedOtherAppAccountMap,
  parseOtherAppConnectionDetails,
  parseOtherAppConnectionStatus,
  parseOtherAppRecordStatus,
  startConnectOtherApp,
} from "./other-apps-status.ts";

const NESTED_LIST_KEYS = new Set([
  "connected_accounts",
  "connectedAccounts",
  "accounts",
  "connections",
  "items",
  "active_connections",
  "activeConnections",
  "active_accounts",
  "activeAccounts",
]);
const HANDLE_LIST_KEYS = NESTED_LIST_KEYS;
const SINGLE_CONNECTION_KEYS = new Set([
  "active_connection",
  "activeConnection",
  "connected_account",
  "connectedAccount",
  "connection",
]);
const STRINGIFIED_JSON_KEYS = new Set(["result", "output", "text", "body", "content", "payload", "data"]);
const TOOLKIT_CONTAINER_KEYS = new Set([
  "results",
  "toolkits",
  "toolkit_connection_statuses",
  "toolkitConnectionStatuses",
  "connection_statuses",
  "connectionStatuses",
  "toolkit_statuses",
  "toolkitStatuses",
]);
const ACTIVE_STATUS_RE = /^(active|connected|enabled|success|already_active|already_connected|authorized|authenticated|ready|completed)$/i;
const ATTENTION_STATUS_RE = /^(expired|revoked|needs?_?reauth|attention|invalid)$/i;
const INACTIVE_STATUS_RE = /^(inactive|disconnected|not_connected|disabled|pending|initiated|failed|error)$/i;
const INITIATION_STATUS_RE = /^(pending|initiated)$/i;
const STATUS_MSG_NEGATIVE_RE = /\b(?:no active connection|not connected|no connection|disconnected|call composio_manage_connections)\b/i;
const STATUS_MSG_ATTENTION_RE = /\b(?:expired|revoked|needs?[-_\s]*reauth|re-?authenticate)\b/i;
const STATUS_MSG_POSITIVE_RE = /\b(?:active connection|already connected|already active|is connected|has active connection|\d+\s+active connections?)\b/i;
const GENERIC_HANDLE_WORDS = new Set(["me", "default", "primary"]);
const ALL_CAPS_TOOL_SLUG_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const MAX_PROVIDER_ALIASES = 8;
const PENDING_ALIAS_TTL_MS = 10 * 60_000;

function isValidBuiltInAccountId(raw: unknown, app: AppId): string | undefined {
  const cleaned = cleanString(raw);
  if (!cleaned || STATUS_WORDS.test(cleaned) || ALL_CAPS_TOOL_SLUG_RE.test(cleaned)) return undefined;
  const lower = cleaned.toLowerCase();
  const toolkit = TOOLKIT[app];
  if (
    GENERIC_HANDLE_WORDS.has(lower) ||
    lower === app ||
    isExactBuiltInToolkitName(lower) ||
    (toolkit && (lower === toolkit || lower === toolkit.replaceAll("_", "")))
  ) {
    return undefined;
  }
  return cleaned;
}

const pendingAliases = new Map<string, { alias: string; at: number }>();

function readPendingAlias(userId: string, app: AppId): string | undefined {
  const key = `${userId}:${app}`;
  const entry = pendingAliases.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.at > PENDING_ALIAS_TTL_MS) {
    pendingAliases.delete(key);
    return undefined;
  }
  return entry.alias;
}

interface ParsedAccount extends ConnectedAccount {
  hasIdentity: boolean;
  unfinished?: boolean;
}

interface SeenApp {
  sessionId?: string;
  accounts: ParsedAccount[];
  hasExplicitList: boolean;
  activeCount?: number;
  incomplete?: boolean;
  explicitInactive: boolean;
  needsAttention?: boolean;
  fallbackActive: boolean;
}

function parseStatusMessage(rawMessage: unknown): ConnectedAccount["status"] | undefined {
  const msg = cleanString(rawMessage);
  if (!msg) return undefined;
  if (STATUS_MSG_NEGATIVE_RE.test(msg)) return "inactive";
  if (STATUS_MSG_ATTENTION_RE.test(msg)) return "needs-attention";
  if (STATUS_MSG_POSITIVE_RE.test(msg)) return "active";
  return undefined;
}

function parseActiveCount(record: Record<string, unknown>): number | undefined {
  return [
    record.active_connection_count,
    record.active_connections_count,
    record.activeConnectionCount,
    record.activeConnectionsCount,
    record.active_account_count,
    record.activeAccountCount,
  ].find((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
}

function isPendingInitiationRecord(record: Record<string, unknown>): boolean {
  if (connectionFlags(record).length) return false;
  const rawStatus = [record.status, record.connection_status, record.connectionStatus, record.state].find((v): v is string => typeof v === "string");
  if (!rawStatus || !INITIATION_STATUS_RE.test(rawStatus.trim())) return false;
  return Boolean(cleanString(record.redirect_url) ?? cleanString(record.redirectUrl));
}

function parseAccountStatus(record: Record<string, unknown>): ConnectedAccount["status"] | undefined {
  const [flag] = connectionFlags(record);
  const rawStatus = [record.status, record.connection_status, record.connectionStatus, record.state].find((v): v is string => typeof v === "string");
  if (rawStatus !== undefined) {
    const trimmed = rawStatus.trim();
    if (ATTENTION_STATUS_RE.test(trimmed)) return "needs-attention";
    if (INACTIVE_STATUS_RE.test(trimmed)) return "inactive";
    if (flag === undefined && ACTIVE_STATUS_RE.test(trimmed)) return "active";
  }
  if (flag !== undefined) return flag ? "active" : "inactive";
  const count = parseActiveCount(record);
  if (count !== undefined) return count > 0 ? "active" : "inactive";
  const msgStatus = parseStatusMessage(record.status_message) ?? parseStatusMessage(record.statusMessage) ?? parseStatusMessage(record.message);
  if (msgStatus !== undefined) return msgStatus;
  const hasRedirect = Boolean(cleanString(record.redirect_url) ?? cleanString(record.redirectUrl));
  const activeAccountId = [record.connected_account_id, record.connectedAccountId, record.active_connection_id]
    .map(cleanString)
    .find(Boolean);
  if (!hasRedirect && activeAccountId) return "active";
  return undefined;
}

function parseTimestamp(record: Record<string, unknown>): number | undefined {
  for (const raw of [record.connected_at, record.connectedAt, record.created_at, record.createdAt]) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
    if (typeof raw === "string") {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

function extractAccountLabel(record: Record<string, unknown>, rawId?: string): { rawLabel?: string; reference?: string } {
  const profiles = [...PROFILE_KEYS].map(key => asRecord(record[key])).filter(p => p !== undefined);
  const [primary] = profiles;
  const candidates = [
    // Retain the original reference order for accounts without an explicit provider ID.
    primary?.email, primary?.emailAddress, primary?.email_address, primary?.userPrincipalName, primary?.mail, primary?.username, primary?.name,
    record.email, record.email_address, record.account_email, record.account, record.username, record.workspace_name, record.team_name,
    ...profiles.flatMap(p => [p.email, p.emailAddress, p.email_address, p.userPrincipalName, p.mail]),
    record.emailAddress, record.accountEmail,
    ...profiles.flatMap(p => [p.displayName, p.display_name, p.name, p.username]),
    record.displayName, record.display_name, record.account_name, record.accountName,
  ].map(cleanString).filter((v): v is string => !!v && v !== DEFAULT_ACCOUNT_LABEL && !STATUS_WORDS.test(v));
  const names = candidates.filter(v => !opaqueAccountLabel(v, rawId));
  const rawLabel = names.find(v => /^[^\s@]+@[^\s@]+$/.test(v)) ?? names[0];
  return { rawLabel, reference: candidates[0] };
}

// Never identify a person by a display label, user alias or workspace name.
// Keep the provider's raw subject out of the connection sent to the UI.
function googleIdentity(record: Record<string, unknown>, app: AppId): string | undefined {
  if (!GOOGLE_OAUTH_APPS.has(app)) return;
  const profiles = [...PROFILE_KEYS].map(key => asRecord(record[key])).filter(p => p !== undefined);
  const sub = profiles.map(p => cleanString(p.sub)).find(Boolean);
  const email = profiles.filter(p => p.email_verified === true).map(p => cleanString(p.email)).find(Boolean);
  const key = sub ? `sub:${sub}` : email ? `email:${email.toLowerCase()}` : undefined;
  if (key) return createHash("sha256").update(`${app}:${key}`).digest("hex");
}

function extractAccount(record: Record<string, unknown>, app: AppId, status: ConnectedAccount["status"]): ParsedAccount {
  const rawId = [
    record.connected_account_id,
    record.connectedAccountId,
    record.active_connection_id,
    record.activeConnectionId,
    record.account_id,
    record.accountId,
    record.id,
  ]
    .map((v) => isValidBuiltInAccountId(v, app))
    .find((v): v is string => Boolean(v));

  const rawAlias = [record.alias, record.account_alias, record.accountAlias, record.connection_alias, record.account_label]
    .map(cleanString)
    .find(v => v && !STATUS_WORDS.test(v) && !opaqueAccountLabel(v, rawId));
  const alias = cleanAlias(rawAlias);
  const { rawLabel, reference } = extractAccountLabel(record, rawId);

  const label = rawLabel ?? DEFAULT_ACCOUNT_LABEL;
  // Some status responses only supply an account reference in a display field.
  // Preserve its local identity without treating it as a verified dispatch selector.
  const id = rawId ?? (reference ? `acct:${reference.toLowerCase()}` : alias ? `alias:${alias.toLowerCase()}` : `default:${app}`);
  const connectedAt = parseTimestamp(record);
  return {
    id,
    composioId: rawId,
    label,
    alias,
    status,
    connectedAt,
    providerIdentity: googleIdentity(record, app),
    unfinished: status === "inactive" && /^(pending|initiated|failed)$/i.test(cleanString(record.status) ?? ""),
    hasIdentity: Boolean(rawId || reference || alias),
  };
}

function sameAccount(a: ConnectedAccount, b: ConnectedAccount): boolean {
  if (a.composioId && b.composioId) return a.composioId === b.composioId;
  return a.id === b.id || (!a.fallbackNumber && !b.fallbackNumber && b.label !== DEFAULT_ACCOUNT_LABEL &&
    a.label.toLowerCase() === b.label.toLowerCase());
}

function upsertParsed(list: ParsedAccount[], next: ParsedAccount): void {
  const idx = list.findIndex(a => sameAccount(a, next));
  if (idx === -1) {
    list.push(next);
    return;
  }
  const prev = list[idx];
  if (!prev) {
    list.push(next);
    return;
  }
  list[idx] = {
    id: next.composioId ?? prev.composioId ?? (prev.hasIdentity ? prev.id : next.id),
    composioId: next.composioId ?? prev.composioId,
    label: next.label !== DEFAULT_ACCOUNT_LABEL ? next.label : prev.label,
    alias: next.alias ?? prev.alias,
    status: prev.status === "active" ? next.status : prev.status,
    connectedAt: next.connectedAt ?? prev.connectedAt,
    providerIdentity: next.providerIdentity ?? prev.providerIdentity,
    providerAliases: next.providerAliases ?? prev.providerAliases,
    unfinished: prev.unfinished && next.unfinished,
    hasIdentity: prev.hasIdentity || next.hasIdentity,
  };
}

function isPlaceholder(account: ConnectedAccount, app: AppId): boolean {
  return account.id === `default:${app}` && !account.composioId && (account.label === DEFAULT_ACCOUNT_LABEL || !!account.fallbackNumber);
}

// Older refreshes recorded unfinished sign-ins as inactive accounts. A bare
// handle with no evidence of enrollment doesn't outlive a complete inventory.
function unconfirmedAccount(a: ConnectedAccount): boolean {
  return a.status === "inactive" && !a.connectedAt && !a.providerConnectedAt && !a.providerIdentity &&
    !a.alias && (Boolean(a.fallbackNumber) || a.label === DEFAULT_ACCOUNT_LABEL);
}

// Search returns an account handle, while Wait can return the ca_ ID for
// that very same sign-in. Only collapse a one-to-one match with both the
// verified Google identity and exact provider creation time. Two distinct
// authorizations of the same Google account must keep separate grants.
function alignGoogleSelectors(app: AppId, existing: ConnectedAccount[], seen: SeenApp) {
  if (!GOOGLE_OAUTH_APPS.has(app) || !seen.accounts.length) return { existing, seen };
  const byId = new Map(existing.map(a => [a.composioId, { identity: a.providerIdentity, created: a.providerConnectedAt }]));
  for (const a of seen.accounts) {
    const prev = byId.get(a.composioId);
    const changed = (a.connectedAt && prev?.created && a.connectedAt !== prev.created) ||
      (a.providerIdentity && prev?.identity && a.providerIdentity !== prev.identity);
    byId.set(a.composioId, {
      identity: a.providerIdentity ?? (changed ? undefined : prev?.identity),
      created: a.connectedAt ?? (changed ? undefined : prev?.created),
    });
  }
  const pairs = new Map<string, { canonical: string[]; handles: string[] }>();
  for (const [id, { identity, created }] of byId) {
    if (!id || !identity || !created) continue;
    const key = `${identity}:${created}`;
    const group = pairs.get(key) ?? { canonical: [], handles: [] };
    if (COMPOSIO_ACCOUNT_ID_RE.test(id)) group.canonical.push(id);
    else if (isBuiltInToolkitHandle(id) && appForSlug(id) === app) group.handles.push(id);
    pairs.set(key, group);
  }
  const aliases = new Map<string, string>();
  const handlesById = new Map<string, string>();
  for (const { canonical, handles } of pairs.values()) {
    if (canonical.length !== 1 || handles.length !== 1) continue;
    const handle = handles[0], id = canonical[0];
    if (!id || !handle) continue;
    const rows = seen.accounts.filter(a => a.id === handle || a.id === id);
    const first = rows[0];
    if (!first) continue;
    if (rows.some(a => a.status !== first.status)) return;
    if (existing.some(a => a.composioId !== id && a.providerAliases?.includes(handle))) continue;
    aliases.set(handle, id);
    handlesById.set(id, handle);
  }
  if (!aliases.size) return { existing, seen };
  const accounts: ParsedAccount[] = [];
  for (const a of seen.accounts) {
    const id = aliases.get(a.id) ?? a.id;
    const alias = handlesById.get(id);
    upsertParsed(accounts, alias ? { ...a, id, composioId: id, providerAliases: [alias] } : a);
  }
  const duplicateCount = seen.accounts.filter(a => a.status === "active").length - accounts.filter(a => a.status === "active").length;
  return {
    existing: existing.filter(a => !a.composioId || !aliases.has(a.composioId)),
    seen: { ...seen, accounts, activeCount: seen.activeCount === undefined ? undefined : Math.max(0, seen.activeCount - duplicateCount) },
  };
}

function mergeAccounts(
  existing: ConnectedAccount[],
  seen: SeenApp,
  connection: Connection,
  pendingAlias?: string,
): { accounts: ConnectedAccount[]; usedPendingAlias: boolean } {
  const app = connection.app;
  const nextActivation = () => {
    const latest = existing.reduce((last, account) => Math.max(last, account.connectedAt ?? 0), connection.lastAccountActivation ?? 0);
    return connection.lastAccountActivation = Math.max(Date.now(), latest + 1);
  };
  let usedPendingAlias = false;

  const hydrate = (inc: ParsedAccount): ConnectedAccount => {
    const prev = existing.find(a => sameAccount(a, inc));
    const providerChanged = (inc.connectedAt !== undefined && prev?.providerConnectedAt !== undefined &&
      inc.connectedAt !== prev.providerConnectedAt) || Boolean(inc.providerIdentity && prev?.providerIdentity &&
      inc.providerIdentity !== prev.providerIdentity);
    const newActivation = inc.status === "active" && (prev?.status !== "active" || !prev.connectedAt || providerChanged);
    let alias = providerChanged ? inc.alias : prev?.alias ?? inc.alias;
    if (!alias && !prev && !usedPendingAlias && pendingAlias && inc.status === "active") {
      alias = pendingAlias;
      usedPendingAlias = true;
    }
    const label = providerChanged || inc.label !== DEFAULT_ACCOUNT_LABEL ? inc.label : prev?.label ?? inc.label;
    const retained = !newActivation && !providerChanged ? prev?.providerAliases ?? [] : [];
    const providerAliases = [...new Set([...(inc.providerAliases ?? []), ...retained])].slice(0, MAX_PROVIDER_ALIASES);
    return {
      id: inc.composioId ?? prev?.composioId ?? inc.id,
      composioId: inc.composioId ?? prev?.composioId,
      label,
      fallbackNumber: !providerChanged && inc.label === DEFAULT_ACCOUNT_LABEL ? prev?.fallbackNumber : undefined,
      ...(alias ? { alias } : {}),
      ...(providerAliases.length ? { providerAliases } : {}),
      status: inc.status,
      connectedAt: newActivation ? nextActivation() : prev?.connectedAt,
      providerConnectedAt: inc.connectedAt ?? prev?.providerConnectedAt,
      providerIdentity: inc.providerIdentity ?? (providerChanged ? undefined : prev?.providerIdentity),
    };
  };

  // An app-level expiry applies to every account. A generic positive summary
  // cannot later restore an expired enrollment or erase a sibling's warning.
  if (seen.needsAttention && !seen.accounts.length) {
    const accounts = existing.length
      ? existing.map(a => ({ ...a, status: "needs-attention" as const }))
      : [{ id: `default:${app}`, label: DEFAULT_ACCOUNT_LABEL, status: "needs-attention" as const }];
    return { accounts, usedPendingAlias: false };
  }

  if (seen.accounts.length > 0) {
    const incomplete = seen.incomplete || (seen.activeCount ?? 0) > seen.accounts.filter(a => a.status === "active").length;
    if (seen.hasExplicitList && !incomplete) {
      const accounts = seen.accounts.filter(inc => {
        if (!inc.unfinished) return true;
        const prev = existing.find(a => sameAccount(a, inc));
        return prev && !unconfirmedAccount(prev);
      }).map(hydrate);
      // If only a subset survives, keep omitted siblings visible without
      // retaining their authority. A replacement inventory supersedes them.
      if (accounts.every(a => existing.some(prev => sameAccount(a, prev)))) {
        for (const prev of existing) {
          if (!prev.composioId || unconfirmedAccount(prev) || accounts.some(a => sameAccount(a, prev))) continue;
          accounts.push(prev.status === "active" ? { ...prev, status: "inactive" } : prev);
        }
      }
      // An expired enrollment can coexist with a working one for the same
      // identity. Distinct enrollments never share grants or aliases.
      const activeIdentities = new Set(accounts.filter(a => a.status === "active").map(a => a.providerIdentity));
      return { accounts: accounts.filter(a => a.status === "active" || !a.providerIdentity || !activeIdentities.has(a.providerIdentity)), usedPendingAlias };
    }
    // Single-account snippets and truncated lists cannot speak for omitted accounts.
    const merged = existing.filter((a) => !isPlaceholder(a, app)).map((a) => ({ ...a }));
    for (const inc of seen.accounts) {
      const next = hydrate(inc);
      const idx = merged.findIndex(a => sameAccount(a, next));
      if (idx === -1) merged.push(next);
      else merged[idx] = next;
    }
    return { accounts: merged, usedPendingAlias };
  }

  if (seen.fallbackActive) {
    if (existing.length) return { accounts: [...existing], usedPendingAlias: false };
    if (pendingAlias) usedPendingAlias = true;
    return {
      accounts: [
        {
          id: `default:${app}`,
          label: DEFAULT_ACCOUNT_LABEL,
          ...(pendingAlias ? { alias: pendingAlias } : {}),
          status: "active",
          connectedAt: nextActivation(),
        },
      ],
      usedPendingAlias,
    };
  }

  if (seen.explicitInactive) {
    return { accounts: [], usedPendingAlias: false };
  }

  return { accounts: existing, usedPendingAlias: false };
}

/** Reads per-app and per-account status out of a Composio result and updates both Connections and dependent Skills. */
export function applyConnectionStates(userId: string, value: unknown, text?: string, requestedToolkits?: readonly string[]): string[] {
  return reconcileConnectionStates(userId, value, { text, requestedToolkits });
}

function payloadHasExplicitToolkit(roots: readonly unknown[], knownToolkits?: readonly string[]): boolean {
  let found = false;
  const scan = (node: unknown, underContainer = false, depth = 0) => {
    if (found || depth > 10 || !node) return;
    if (typeof node === "string") {
      if (node.includes("{") || node.includes("[")) {
        const parsed = extractJsonPayload(node);
        if (parsed && typeof parsed === "object") scan(parsed, underContainer, depth + 1);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) scan(item, underContainer, depth + 1);
      return;
    }
    const rec = asRecord(node);
    if (!rec) return;
    const toolkitObj = asRecord(rec.toolkit);
    for (const raw of [rec.toolkit, toolkitObj?.slug, toolkitObj?.name, rec.toolkit_slug, rec.toolkitSlug, rec.appName, rec.app_name, rec.slug, rec.app]) {
      const cleaned = cleanString(raw);
      if (cleaned && (appForSlug(cleaned, knownToolkits) || validToolkit(cleaned.toLowerCase()))) {
        found = true;
        return;
      }
    }
    for (const [k, child] of Object.entries(rec)) {
      if (PROFILE_KEYS.has(k)) continue;
      if (underContainer && child && typeof child === "object" && !Array.isArray(child)) {
        const lowerKey = k.toLowerCase();
        if (appForSlug(k, knownToolkits) || validToolkit(lowerKey)) {
          found = true;
          return;
        }
      }
      if (typeof child === "string" && STRINGIFIED_JSON_KEYS.has(k) && (child.includes("{") || child.includes("["))) {
        const parsed = extractJsonPayload(child);
        if (parsed && typeof parsed === "object") scan(parsed, TOOLKIT_CONTAINER_KEYS.has(k), depth + 1);
        continue;
      }
      scan(child, TOOLKIT_CONTAINER_KEYS.has(k), depth + 1);
    }
  };
  for (const root of roots) scan(root);
  return found;
}

function reconcileConnectionStates(
  userId: string,
  value: unknown,
  options?: { text?: string; enrollingApp?: AppId; fallbackApp?: AppId; requestedToolkits?: readonly string[] },
): string[] {
  const { seen, roots, newToolkits } = parseConnectionStates(userId, value, options);
  if (options?.fallbackApp) {
    // A single-app authorization can include unrelated account summaries.
    for (const app of seen.keys()) if (app !== options.fallbackApp) seen.delete(app);
  }
  if (options?.requestedToolkits) {
    for (const app of seen.keys()) if (!options.requestedToolkits.includes(TOOLKIT[app] ?? "")) seen.delete(app);
  }
  return applySeenAccounts(userId, seen, roots, options?.enrollingApp, newToolkits);
}

function parseConnectionStates(userId: string, value: unknown, options?: { text?: string; fallbackApp?: AppId }) {
  const state = user(userId);
  let newToolkits = false;
  const seen = new Map<AppId, SeenApp>();
  const ensure = (app: AppId): SeenApp => {
    let entry = seen.get(app);
    if (!entry) {
      entry = { accounts: [], hasExplicitList: false, explicitInactive: false, fallbackActive: false };
      seen.set(app, entry);
    }
    return entry;
  };

  const visit = (node: unknown, key?: string, inheritedApp?: AppId, inList = false, containerKey?: string, parentActive = false, depth = 0) => {
    if (depth > 12) return;
    if (typeof node === "string") {
      if (inList && inheritedApp && (parentActive || containerKey?.toLowerCase().includes("active"))) {
        const handleId = isValidBuiltInAccountId(node, inheritedApp);
        if (handleId) {
          const entry = ensure(inheritedApp);
          entry.hasExplicitList = true;
          upsertParsed(entry.accounts, {
            id: handleId,
            composioId: handleId,
            label: DEFAULT_ACCOUNT_LABEL,
            status: "active",
            hasIdentity: true,
          });
          return;
        }
      }
      if (key && STRINGIFIED_JSON_KEYS.has(key) && (node.includes("{") || node.includes("["))) {
        const embedded = extractJsonPayload(node);
        if (embedded && typeof embedded === "object") visit(embedded, undefined, inheritedApp, inList, containerKey, parentActive, depth + 1);
      }
      return;
    }
    if (Array.isArray(node)) {
      // results[] and toolkit_connection_statuses[] are envelopes of app
      // summaries, not inventories. Only account collections replace a roster.
      const accountList = inList || (key !== undefined && NESTED_LIST_KEYS.has(key));
      for (const item of node) visit(item, undefined, inheritedApp, accountList, containerKey, parentActive, depth + 1);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    const toolkitObj = asRecord(record.toolkit);
    const providerToolkit = [record.toolkit, toolkitObj?.slug, record.toolkit_slug, record.toolkitSlug]
      .find((v): v is string => typeof v === "string")?.toLowerCase();
    const isErrorRecord = record.successful === false || hasRealError(record.error);
    if (isErrorRecord) return;
    if (validToolkit(providerToolkit) && !isBuiltInToolkit(providerToolkit)) {
      const known = state.knownComposioToolkits ??= [];
      if (known.length < 1024 && !known.includes(providerToolkit)) { known.push(providerToolkit); newToolkits = true; }
    }
    const ownSlug = [
      record.toolkit,
      toolkitObj?.slug,
      toolkitObj?.name,
      record.toolkit_slug,
      record.toolkitSlug,
      record.appName,
      record.app_name,
      record.slug,
      record.app,
      key,
    ].find((v): v is string => typeof v === "string" && Boolean(appForSlug(v, state.knownComposioToolkits)));
    const app = ownSlug ? appForSlug(ownSlug, state.knownComposioToolkits) : providerToolkit ? undefined : inheritedApp;

    const listEntries = Object.entries(record).filter(([k, child]) => NESTED_LIST_KEYS.has(k) && Array.isArray(child));
    const hasRedirect = Boolean(cleanString(record.redirect_url) ?? cleanString(record.redirectUrl));
    const inActiveList = Boolean(inList && (parentActive || containerKey?.toLowerCase().includes("active")));
    const inActiveSingle = Boolean(!inList && key && SINGLE_CONNECTION_KEYS.has(key) && (parentActive || key.toLowerCase().includes("active")));
    let status = app ? parseAccountStatus(record) : undefined;
    if (app && status === undefined && (inActiveList || inActiveSingle) && !hasRedirect) {
      const probed = extractAccount(record, app, "active");
      if (probed.hasIdentity) status = "active";
    }

    if (app && listEntries.length > 0) {
      const entry = ensure(app);
      entry.activeCount = parseActiveCount(record) ?? entry.activeCount;
      entry.incomplete ||= record.has_more === true || Boolean(cleanString(record.next_cursor) ?? cleanString(record.nextCursor)) ||
        listEntries.some(([, child]) => Array.isArray(child) && child.some(item => {
          const account = asRecord(item);
          return account?.successful === false || hasRealError(account?.error);
        }));
      const beforeCount = entry.accounts.length;
      const childrenInheritActive = status === "active" && !hasRedirect;
      for (const [k, child] of listEntries) visit(child, k, app, true, k, childrenInheritActive, depth + 1);
      if (entry.accounts.length === beforeCount && status === undefined && listEntries.every(([, child]) => Array.isArray(child) && !child.length)) {
        entry.explicitInactive = true;
      } else if (entry.accounts.length === beforeCount && status !== undefined) {
        if (status === "active") {
          entry.fallbackActive = true;
          const parsed = extractAccount(record, app, status);
          if (parsed.hasIdentity) upsertParsed(entry.accounts, parsed);
        } else if (status === "needs-attention") {
          entry.needsAttention = true;
        } else if (status === "inactive" && !isPendingInitiationRecord(record)) {
          entry.explicitInactive = true;
        }
      }
      for (const [k, child] of Object.entries(record)) {
        if (NESTED_LIST_KEYS.has(k) || PROFILE_KEYS.has(k)) continue;
        if (typeof child === "string" && STRINGIFIED_JSON_KEYS.has(k) && (child.includes("{") || child.includes("["))) {
          const parsed = extractJsonPayload(child);
          if (parsed && typeof parsed === "object") visit(parsed, undefined, app, false, undefined, false, depth + 1);
          continue;
        }
        const singleActive = SINGLE_CONNECTION_KEYS.has(k) && (childrenInheritActive || (k.toLowerCase().includes("active") && !hasRedirect));
        visit(child, k, app, false, SINGLE_CONNECTION_KEYS.has(k) ? k : undefined, singleActive, depth + 1);
      }
      return;
    }

    if (app && status !== undefined) {
      if (status === "inactive" && !inList && isPendingInitiationRecord(record)) {
        // An in-flight OAuth initiation does not invalidate existing active accounts.
      } else {
        const entry = ensure(app);
        entry.activeCount = parseActiveCount(record) ?? entry.activeCount;
        const parsed = extractAccount(record, app, status);
        if (parsed.hasIdentity) {
          if (inList) entry.hasExplicitList = true;
          upsertParsed(entry.accounts, parsed);
        } else if (status === "active") {
          entry.fallbackActive = true;
        } else if (status === "inactive") {
          entry.explicitInactive = true;
        } else {
          entry.needsAttention = true;
        }
      }
    }

    const childrenInheritActive = status === "active" && !hasRedirect;
    for (const [k, child] of Object.entries(record)) {
      if (PROFILE_KEYS.has(k)) continue;
      if (typeof child === "string" && STRINGIFIED_JSON_KEYS.has(k) && (child.includes("{") || child.includes("["))) {
        const parsed = extractJsonPayload(child);
        if (parsed && typeof parsed === "object") visit(parsed, undefined, app, false, undefined, false, depth + 1);
        continue;
      }
      const singleActive = SINGLE_CONNECTION_KEYS.has(k) && (childrenInheritActive || (k.toLowerCase().includes("active") && !hasRedirect));
      visit(child, k, app, false, SINGLE_CONNECTION_KEYS.has(k) ? k : undefined, singleActive, depth + 1);
    }
  };

  const roots: unknown[] = [];
  const primary = value !== undefined && value !== null ? extractJsonPayload(value) : undefined;
  if (primary && typeof primary === "object") roots.push(primary);
  if (options?.text) {
    const fromText = extractJsonPayload(options.text);
    if (fromText && typeof fromText === "object") {
      const sameAsPrimary = primary !== undefined && JSON.stringify(primary) === JSON.stringify(fromText);
      if (!sameAsPrimary) roots.push(fromText);
    }
  }
  const singleFallbackApp =
    options?.fallbackApp && !payloadHasExplicitToolkit(roots, state.knownComposioToolkits)
      ? options.fallbackApp
      : undefined;
  for (const root of roots) visit(root, undefined, singleFallbackApp, false, undefined, false, 0);

  return { seen, roots, newToolkits };
}

function applySeenAccounts(userId: string, seen: Map<AppId, SeenApp>, roots: unknown[] = [], enrollingApp?: AppId, newToolkits = false) {
  const state = user(userId);
  const newlyReady: string[] = [];
  for (const conn of state.connections) {
    const entry = seen.get(conn.app);
    if (!entry) continue; // A partial lookup says nothing about omitted accounts.
    const existing: ConnectedAccount[] =
      conn.accounts && conn.accounts.length > 0
        ? conn.accounts
        : conn.state === "ready" && conn.account
          ? [{ id: `acct:${conn.account.toLowerCase()}`, label: conn.account, status: "active", connectedAt: conn.connectedAt }]
          : [];

    const pendingAlias = readPendingAlias(userId, conn.app);
    const aligned = alignGoogleSelectors(conn.app, existing, entry);
    if (!aligned) {
      seen.delete(conn.app);
      continue;
    }
    if (conn.app === enrollingApp && (entry.fallbackActive || entry.accounts.some(a => a.status === "active"))) installConnection(conn, state);
    if (conn.uninstalled || conn.disconnected) continue;
    conn.live = true;
    const { accounts, usedPendingAlias } = mergeAccounts(aligned.existing, aligned.seen, conn, pendingAlias);
    if (usedPendingAlias) pendingAliases.delete(`${userId}:${conn.app}`);

    // A partial first sync can identify just one of several reported accounts.
    // Never promote that row (or an unnamed default) to an implicit selection.
    if ((aligned.seen.activeCount ?? 0) > 1 && accounts.length === 1 && accounts[0]?.status === "active") {
      const placeholder = { id: `default:${conn.app}`, label: DEFAULT_ACCOUNT_LABEL, status: "needs-attention" as const };
      if (isPlaceholder(accounts[0], conn.app)) accounts[0] = placeholder;
      else accounts.push(placeholder);
    }

    const activeAccounts = accounts.filter((a) => a.status === "active");
    reconcileAccountGrants(conn, accounts);
    const attentionAccounts = accounts.filter((a) => a.status === "needs-attention");

    if (activeAccounts.length > 0) {
      resolveRetainedHostedConnector(state, conn, true);
      conn.webProtectionInstalled = true;
      if (!conn.userDisabled && conn.state !== "ready" && conn.state !== "disabled") newlyReady.push(conn.app);
      reportConnectionHealth(conn, "ready");
      conn.accounts = accounts;
      conn.accountType = "Your Composio account";
      conn.attention = undefined;
      conn.connectedAt ??= Date.now();
    } else if (attentionAccounts.length > 0 || accounts.some(a => a.connectedAt)) {
      resolveRetainedHostedConnector(state, conn, true);
      reportConnectionHealth(conn, "needs-attention");
      conn.accounts = accounts;
      conn.accountType = "Your Composio account";
    } else {
      // An inactive account can become active again. Only a confirmed empty
      // inventory may release a missing row's temporary recovery restriction.
      if (aligned.seen.accounts.some(account => !account.unfinished)) {
        resolveRetainedHostedConnector(state, conn, true);
      } else if (aligned.seen.explicitInactive && !aligned.seen.incomplete && !aligned.seen.activeCount) {
        resolveRetainedHostedConnector(state, conn, false);
      }
      reportConnectionHealth(conn, "needs-setup");
      conn.accounts = undefined;
      conn.account = undefined;
      conn.accountType = undefined;
    }
    refreshAccountLabels(conn, state.settings.locale);
  }
  let handlesUpdated = false;
  for (const root of roots) {
    if (correlateBuiltInHandles(userId, root)) handlesUpdated = true;
  }
  if (newToolkits && !seen.size && !handlesUpdated) save();
  if (seen.size) {
    emit(userId, { type: "connections", connections: state.connections });
    publishExtensions(userId);
    save();
  } else if (handlesUpdated) {
    save();
  }
  return newlyReady;
}

interface ObservedBuiltInHandle {
  handle: string;
  caId?: string;
  providerIdentity?: string;
  createdAt?: number;
  label?: string;
  isDefault: boolean;
}

function sanitizeBuiltInProviderHandle(raw: unknown, app: AppId): string | undefined {
  const cleaned = cleanString(raw);
  if (!cleaned || STATUS_WORDS.test(cleaned)) return undefined;
  if (!OTHER_APP_ACCOUNT_ALIAS_RE.test(cleaned) || COMPOSIO_ACCOUNT_ID_RE.test(cleaned)) return undefined;
  if (ALL_CAPS_TOOL_SLUG_RE.test(cleaned)) return undefined;
  const lower = cleaned.toLowerCase();
  const toolkit = TOOLKIT[app];
  if (
    GENERIC_HANDLE_WORDS.has(lower) ||
    lower === app ||
    (toolkit && (lower === toolkit || lower === toolkit.replaceAll("_", "")))
  ) {
    return undefined;
  }
  return cleaned;
}

function collectBuiltInHandleEntries(userId: string, parsed: unknown): Map<AppId, ObservedBuiltInHandle[]> {
  const state = user(userId);
  const collected = new Map<AppId, ObservedBuiltInHandle[]>();

  const visit = (node: unknown, inheritedApp?: AppId, arrayKey?: string, key?: string, parentActive = false, depth = 0) => {
    if (depth > 12) return;
    if (typeof node === "string") {
      if (inheritedApp && arrayKey && HANDLE_LIST_KEYS.has(arrayKey) && (parentActive || arrayKey.toLowerCase().includes("active"))) {
        const handle = sanitizeBuiltInProviderHandle(node, inheritedApp);
        if (handle) {
          const list = collected.get(inheritedApp) ?? [];
          list.push({ handle, isDefault: false });
          collected.set(inheritedApp, list);
          return;
        }
      }
      if (key && STRINGIFIED_JSON_KEYS.has(key)) {
        const embedded = extractJsonPayload(node);
        if (embedded && typeof embedded === "object") visit(embedded, inheritedApp, arrayKey, undefined, parentActive, depth + 1);
      }
      return;
    }
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, inheritedApp, arrayKey, undefined, parentActive, depth + 1);
      return;
    }
    const rec = asRecord(node);
    if (!rec) return;
    if (rec.successful === false || hasRealError(rec.error)) return;
    const toolkitObj = asRecord(rec.toolkit);
    const providerToolkit = [rec.toolkit, toolkitObj?.slug, rec.toolkit_slug, rec.toolkitSlug]
      .find((v): v is string => typeof v === "string")?.toLowerCase();
    const ownSlug = [
      rec.toolkit,
      toolkitObj?.slug,
      toolkitObj?.name,
      rec.toolkit_slug,
      rec.toolkitSlug,
      rec.appName,
      rec.app_name,
      rec.slug,
      rec.app,
      key,
    ].find((v): v is string => typeof v === "string" && Boolean(appForSlug(v, state.knownComposioToolkits)));
    const app = ownSlug ? appForSlug(ownSlug, state.knownComposioToolkits) : providerToolkit ? undefined : inheritedApp;
    const hasRedirect = Boolean(cleanString(rec.redirect_url) ?? cleanString(rec.redirectUrl));
    const status = parseAccountStatus(rec);

    const listEntries = Object.entries(rec).filter(([k, child]) => HANDLE_LIST_KEYS.has(k) && Array.isArray(child));
    const childrenInheritActive = status === "active" && !hasRedirect;
    if (listEntries.length > 0) {
      for (const [k, child] of listEntries) visit(child, app, k, k, childrenInheritActive, depth + 1);
      for (const [k, child] of Object.entries(rec)) {
        if (HANDLE_LIST_KEYS.has(k) || PROFILE_KEYS.has(k)) continue;
        const singleActive = SINGLE_CONNECTION_KEYS.has(k) && (childrenInheritActive || (k.toLowerCase().includes("active") && !hasRedirect));
        visit(child, app, undefined, k, singleActive, depth + 1);
      }
      return;
    }

    const inAccountList = Boolean(arrayKey && HANDLE_LIST_KEYS.has(arrayKey));
    const inSingleConnection = Boolean(!inAccountList && key && SINGLE_CONNECTION_KEYS.has(key));
    const inActiveContext =
      Boolean(inAccountList && (parentActive || arrayKey!.toLowerCase().includes("active"))) ||
      Boolean(inSingleConnection && (parentActive || key!.toLowerCase().includes("active")));
    const caId = [
      rec.connected_account_id,
      rec.connectedAccountId,
      rec.active_connection_id,
      rec.activeConnectionId,
      rec.account_id,
      rec.accountId,
      rec.id,
    ]
      .map(cleanString)
      .find((v): v is string => Boolean(v && COMPOSIO_ACCOUNT_ID_RE.test(v)));

    if (app && status !== "inactive" && status !== "needs-attention") {
      const isActiveEntry = status === "active" || (status === undefined && inActiveContext && !hasRedirect);
      if (isActiveEntry && (inAccountList || inSingleConnection || Boolean(caId))) {
        const handle = [
          rec.account,
          rec.id,
          rec.account_id,
          rec.accountId,
          rec.connected_account_id,
          rec.connectedAccountId,
          rec.active_connection_id,
          rec.activeConnectionId,
          rec.alias,
          rec.account_alias,
          rec.accountAlias,
          rec.connection_alias,
          rec.connectionAlias,
        ]
          .map(v => sanitizeBuiltInProviderHandle(v, app))
          .find((v): v is string => Boolean(v));
        if (handle) {
          const list = collected.get(app) ?? [];
          list.push({
            handle,
            caId,
            providerIdentity: googleIdentity(rec, app),
            createdAt: parseTimestamp(rec),
            label: extractAccountLabel(rec, caId ?? handle).rawLabel,
            isDefault: rec.is_default === true || rec.isDefault === true,
          });
          collected.set(app, list);
        }
      }
    }

    for (const [k, child] of Object.entries(rec)) {
      if (PROFILE_KEYS.has(k)) continue;
      const singleActive = SINGLE_CONNECTION_KEYS.has(k) && (childrenInheritActive || (k.toLowerCase().includes("active") && !hasRedirect));
      visit(child, app, undefined, k, singleActive, depth + 1);
    }
  };

  visit(parsed);
  return collected;
}

function correlateBuiltInHandles(userId: string, parsed: unknown): boolean {
  const collected = collectBuiltInHandleEntries(userId, parsed);
  if (!collected.size) return false;

  const state = user(userId);
  let changed = false;

  for (const [app, entries] of collected) {
    const conn = state.connections.find(c => c.app === app);
    if (!conn || conn.uninstalled || conn.disconnected) continue;
    const allAccounts = conn.accounts ?? [];
    const activeLocal = allAccounts.filter(a => a.status === "active" && Boolean(a.composioId));
    if (!allAccounts.length) continue;

    // A handle may be reassigned. Compare all explicit claims before learning
    // any aliases so conflicting records cannot win by appearing first.
    const bindings = new Map<string, Pick<ObservedBuiltInHandle, "caId" | "providerIdentity"> | null>();
    const claim = (key: string, caId?: string, providerIdentity?: string) => {
      const prev = bindings.get(key);
      if (prev === null) return;
      const conflict = (prev?.caId && caId && prev.caId !== caId) ||
        (prev?.providerIdentity && providerIdentity && prev.providerIdentity !== providerIdentity);
      bindings.set(key, conflict ? null : { caId: caId ?? prev?.caId, providerIdentity: providerIdentity ?? prev?.providerIdentity });
    };

    const handlesByTimestamp = new Map<number, Set<string>>();
    const handlesBySecond = new Map<number, Set<string>>();
    const labelGroups = new Map<string, { handles: Set<string>; defaultHandles: Set<string> }>();
    const unlinkedHandles = new Set<string>();
    const unlinkedDefaultHandles = new Set<string>();
    for (const entry of entries) {
      const lowerHandle = entry.handle.toLowerCase();
      claim(lowerHandle, entry.caId, entry.providerIdentity);
      if (entry.caId === undefined) {
        unlinkedHandles.add(lowerHandle);
        if (entry.isDefault) unlinkedDefaultHandles.add(lowerHandle);
      }
      if (entry.createdAt !== undefined) {
        let set = handlesByTimestamp.get(entry.createdAt);
        if (!set) { set = new Set(); handlesByTimestamp.set(entry.createdAt, set); }
        set.add(lowerHandle);
        const sec = Math.floor(entry.createdAt / 1000);
        let secSet = handlesBySecond.get(sec);
        if (!secSet) { secSet = new Set(); handlesBySecond.set(sec, secSet); }
        secSet.add(lowerHandle);
      }
      if (entry.label) {
        const lowerLabel = entry.label.toLowerCase();
        let group = labelGroups.get(lowerLabel);
        if (!group) { group = { handles: new Set(), defaultHandles: new Set() }; labelGroups.set(lowerLabel, group); }
        group.handles.add(lowerHandle);
        if (entry.isDefault) group.defaultHandles.add(lowerHandle);
      }
    }

    for (const account of allAccounts) {
      for (const alias of account.providerAliases ?? []) {
        const key = alias.toLowerCase();
        if (bindings.has(key)) claim(key, account.composioId, account.providerIdentity);
      }
    }
    for (const account of allAccounts) {
      if (!account.providerAliases?.length) continue;
      const retained = account.providerAliases.filter(alias => bindings.get(alias.toLowerCase()) !== null);
      if (retained.length === account.providerAliases.length) continue;
      if (retained.length) account.providerAliases = retained;
      else delete account.providerAliases;
      changed = true;
    }

    for (const entry of entries) {
      const lowerHandle = entry.handle.toLowerCase();
      const binding = bindings.get(lowerHandle);
      if (!binding) continue;
      let target: ConnectedAccount | undefined;

      if (entry.caId !== undefined) {
        target = activeLocal.find(a => a.composioId === entry.caId);
      } else if (entry.createdAt !== undefined) {
        const labelCompatible = (a: ConnectedAccount) =>
          !entry.label || a.label === DEFAULT_ACCOUNT_LABEL || Boolean(a.fallbackNumber) || a.label.toLowerCase() === entry.label.toLowerCase();
        if ((handlesByTimestamp.get(entry.createdAt)?.size ?? 0) === 1) {
          const tsMatches = activeLocal.filter(a => a.providerConnectedAt === entry.createdAt && labelCompatible(a));
          if (tsMatches.length === 1) target = tsMatches[0];
        }
        if (!target) {
          const sec = Math.floor(entry.createdAt / 1000);
          if ((handlesBySecond.get(sec)?.size ?? 0) === 1) {
            const secMatches = activeLocal.filter(
              a => a.providerConnectedAt !== undefined && Math.floor(a.providerConnectedAt / 1000) === sec && labelCompatible(a),
            );
            if (secMatches.length === 1) target = secMatches[0];
          }
        }
      }

      if (!target && entry.caId === undefined && entry.label) {
        const lowerLabel = entry.label.toLowerCase();
        const group = labelGroups.get(lowerLabel);
        const uniqueForLabel = Boolean(
          group &&
            (group.handles.size === 1 ||
              (entry.isDefault && group.defaultHandles.size === 1 && group.defaultHandles.has(lowerHandle))),
        );
        if (uniqueForLabel) {
          const allLabelMatches = activeLocal.filter(a => a.label.toLowerCase() === lowerLabel);
          if (
            allLabelMatches.length === 1 &&
            (allLabelMatches[0]?.providerConnectedAt === undefined || entry.createdAt === undefined)
          ) {
            target = allLabelMatches[0];
          }
        }
      }

      // Single verified active account + unambiguous sole or default handle when either side lacks timestamp/email metadata.
      if (!target && entry.caId === undefined && activeLocal.length === 1 && allAccounts.length === 1) {
        const sole = activeLocal[0];
        if (sole?.composioId && COMPOSIO_ACCOUNT_ID_RE.test(sole.composioId)) {
          const timestampCompatible = sole.providerConnectedAt === undefined || entry.createdAt === undefined;
          const labelCompatible =
            !entry.label ||
            sole.label === DEFAULT_ACCOUNT_LABEL ||
            Boolean(sole.fallbackNumber) ||
            sole.label.toLowerCase() === entry.label.toLowerCase();
          if (
            timestampCompatible &&
            labelCompatible &&
            (unlinkedHandles.size === 1 ||
              (entry.isDefault && unlinkedDefaultHandles.size === 1 && unlinkedDefaultHandles.has(lowerHandle)))
          ) {
            target = sole;
          }
        }
      }

      if (!target || (binding.caId && binding.caId !== target.composioId) ||
          (binding.providerIdentity && target.providerIdentity && binding.providerIdentity !== target.providerIdentity)) continue;

      const ownedElsewhere = allAccounts.some(
        other =>
          other !== target &&
          [other.id, other.composioId, other.alias, other.label, ...(other.providerAliases ?? [])].some(
            v => v?.toLowerCase() === lowerHandle,
          ),
      );
      if (ownedElsewhere) continue;

      const alreadyOnTarget = [
        target.id,
        target.composioId,
        target.alias,
        target.label,
        ...(target.providerAliases ?? []),
      ].some(v => v?.toLowerCase() === lowerHandle);
      if (alreadyOnTarget) continue;

      if ((target.providerAliases?.length ?? 0) >= MAX_PROVIDER_ALIASES) continue;
      target.providerAliases = [...(target.providerAliases ?? []), entry.handle];
      changed = true;
    }
  }

  return changed;
}

/** Extracts provider-issued account handles for connected built-in apps without altering enrollment or permissions. */
export function observeBuiltInAccountHandles(userId: string, structured: unknown, text?: string): boolean {
  let anyChanged = false;
  if (structured !== undefined && structured !== null) {
    const parsedStructured = extractJsonPayload(structured);
    if (parsedStructured && typeof parsedStructured === "object" && correlateBuiltInHandles(userId, parsedStructured)) {
      anyChanged = true;
    }
  }
  if (!anyChanged && typeof text === "string" && text.trim()) {
    const parsedText = extractJsonPayload(text);
    if (parsedText && typeof parsedText === "object" && correlateBuiltInHandles(userId, parsedText)) {
      anyChanged = true;
    }
  }
  if (anyChanged) save();
  return anyChanged;
}

let lastSync = 0;

function hostedEnrollment(userId: string) {
  const rows = user(userId).connections;
  const revision = permissionRevision(rows);
  const start = generation(userId);
  return () => generation(userId) === start && permissionRevision(rows) === revision;
}

// Only the dedicated status lookup can refresh enrollments. Ignore all tool
// recommendations and every toolkit except the one being checked.
function accountSnapshot(conn: Connection, payload: unknown, revoked: Set<string>, listed: boolean): SeenApp | undefined {
  const root = asRecord(extractJsonPayload(payload));
  if (!root || root.successful === false || hasRealError(root.error)) return;
  const data = asRecord(root.data) ?? root;
  if (data.successful === false || hasRealError(data.error)) return;
  const toolkit = TOOLKIT[conn.app];
  if (!toolkit) return;
  // The action-based API returns a map. Only the matching result is an
  // inventory. Search instead returns candidates and can omit the requested app.
  const statuses = listed ? [asRecord(data.results)?.[toolkit]] : data.toolkit_connection_statuses;
  if (!Array.isArray(statuses)) return;
  const matches = statuses.map(asRecord).filter(row => row?.toolkit === toolkit || asRecord(row?.toolkit)?.slug === toolkit);
  const row = matches[0];
  if (matches.length !== 1 || !row || row.successful === false || hasRealError(row.error)) return;
  if ([root, data, row].some(r => r.has_more === true || cleanString(r.next_cursor) || cleanString(r.nextCursor))) return;

  const known = conn.accounts ?? [];
  const flags = connectionFlags(row);
  if (flags.includes(true) && flags.includes(false)) return;
  const listStatus = cleanString(row.status)?.toLowerCase();
  const emptyList = listed && Array.isArray(row.accounts) && !row.accounts.length && !flags.includes(true) &&
    (listStatus === "initiated" || listStatus === "inactive" || listStatus === "not_connected");
  const details = asRecord(row.connection_details);
  if ((emptyList || (row.has_active_connection === false && (row.accounts === undefined || (Array.isArray(row.accounts) && !row.accounts.length)))) &&
      !row.redirect_url && !row.redirectUrl && (emptyList || !row.status) && !parseActiveCount(row) &&
      (!row.connection_details || (details && !Object.keys(details).length)) &&
      !extractAccount(row, conn.app, "inactive").hasIdentity &&
      ![...SINGLE_CONNECTION_KEYS, ...NESTED_LIST_KEYS].some(k => row[k] && (!Array.isArray(row[k]) || row[k].length))) {
    return { accounts: [], hasExplicitList: true, explicitInactive: true, fallbackActive: false };
  }
  let records = row.accounts;
  // Some Search versions return a single connected account. A boolean,
  // suggested toolkit, profile or generic "id" cannot identify an enrollment.
  if (!listed && records === undefined && row.has_active_connection === true) {
    if (row.connection_details != null && !details) return;
    const id = details?.connected_account_id ?? row.connected_account_id;
    if (typeof id !== "string" || !id || (row.connected_account_id !== undefined && row.connected_account_id !== id) ||
        (details?.status !== undefined && cleanString(details.status)?.toLowerCase() !== "active") ||
        row.redirect_url || row.redirectUrl || details?.redirect_url || details?.redirectUrl ||
        [...SINGLE_CONNECTION_KEYS, ...NESTED_LIST_KEYS].some(key => row[key] || details?.[key])) return;
    records = [{ ...details, connected_account_id: id, status: "active", current_user_info: row.current_user_info }];
  }
  if (!Array.isArray(records)) return;
  const ids = new Set<string>();
  const accounts: ParsedAccount[] = [];
  for (const item of records) {
    const record = asRecord(item);
    if (!record || record.successful === false || hasRealError(record.error)) return;
    const status = cleanString(record.status)?.toUpperCase();
    if (!status || !["ACTIVE", "INACTIVE", "EXPIRED", "REVOKED", "DISABLED", "INITIATED", "PENDING", "FAILED"].includes(status)) return;
    const health = parseAccountStatus(record);
    if (!health || (health === "active") !== (status === "ACTIVE") || connectionFlags(record).some(flag => flag !== (status === "ACTIVE"))) return;
    const account = extractAccount(record, conn.app, health);
    if (!account.composioId || (record.id !== undefined && account.composioId !== record.id) || ids.has(account.composioId)) return;
    if (record.toolkit && record.toolkit !== toolkit && asRecord(record.toolkit)?.slug !== toolkit) return;
    ids.add(account.composioId);
    accounts.push(account);
  }
  // Retain the verified canonical selector if discovery supplied its bound handle.
  const claimed = new Set<string>();
  for (const account of accounts) {
    const matches = known.filter(a => a.providerAliases?.includes(account.id));
    if (!matches.length) continue;
    const owner = matches[0];
    if (matches.length !== 1 ||
        (owner?.providerIdentity && account.providerIdentity && owner.providerIdentity !== account.providerIdentity) ||
        (owner?.providerConnectedAt && account.connectedAt && owner.providerConnectedAt !== account.connectedAt)) {
      revoked.add(account.id);
      return;
    }
    const canonical = owner?.composioId;
    if (!canonical || claimed.has(canonical)) return;
    claimed.add(canonical);
    if (ids.has(canonical)) {
      // Both selectors must independently identify the same sign-in.
      const other = accounts.find(a => a.id === canonical);
      if (!account.providerIdentity || !account.connectedAt || other?.providerIdentity !== account.providerIdentity ||
        other.connectedAt !== account.connectedAt) return;
      continue;
    }
    ids.add(canonical);
    account.providerAliases = [account.id];
    account.id = account.composioId = canonical;
  }
  const active = accounts.filter(a => a.status === "active");
  if (!accounts.length || (parseActiveCount(row) ?? active.length) !== active.length) return;
  const health = parseAccountStatus(row);
  if (health && (health === "active") !== (active.length > 0)) return;

  // The roster can shrink when an abandoned OAuth attempt disappears, or
  // change IDs after a real repair. Never lose a working sibling to a partial
  // page, or substitute an unrelated account for a missing enrollment.
  const replaced = (a: ConnectedAccount) => a.providerIdentity && active.some(b =>
    b.providerIdentity === a.providerIdentity && (a.status !== "active" ||
      !known.some(k => k.status === "active" && k.composioId === b.id) ||
      (a.providerConnectedAt && a.providerConnectedAt === b.connectedAt &&
        COMPOSIO_ACCOUNT_ID_RE.test(a.id) !== COMPOSIO_ACCOUNT_ID_RE.test(b.id))));
  if (known.some(a => !ids.has(a.composioId ?? a.id) && !isPlaceholder(a, conn.app) && !unconfirmedAccount(a) && !replaced(a))) return;
  for (const account of accounts) {
    if (known.some(a => a.composioId === account.id)) continue;
    const handle = isBuiltInToolkitHandle(account.id) && appForSlug(account.id) === conn.app;
    const canonical = COMPOSIO_ACCOUNT_ID_RE.test(account.id);
    if (!handle && !canonical) return;
  }
  return { accounts, activeCount: active.length, hasExplicitList: true, explicitInactive: false, fallbackActive: false };
}

type StatusTool = typeof callComposioTool;

/** Only use operations that cannot start an OAuth flow. Missing/failed data is
 * different from an explicit report that a toolkit has no accounts. */
async function readAccountStatus(
  userId: string, targets: Connection[], tools: Tool[], callTool: StatusTool, enrollingApp?: AppId,
): Promise<Map<AppId, SeenApp>> {
  const isCurrent = hostedEnrollment(userId);
  const manage = tools.find(t => t.name === "COMPOSIO_MANAGE_CONNECTIONS");
  const search = tools.find(t => t.name === "COMPOSIO_SEARCH_TOOLS");
  const canList = manage && listArgsFor(manage, []);
  const batchSize = canList && manage ? ("toolkit" in propsOf(manage) ? 1 : targets.length) : 4;
  const checked = new Map<AppId, SeenApp>();
  const original = new Map(targets.map(conn => [conn, conn.accounts]));
  const revoked = new Map<Connection, Set<string>>();
  for (let i = 0; i < targets.length; i += batchSize) {
    const group = targets.slice(i, i + batchSize);
    const toolkits = group.flatMap(c => TOOLKIT[c.app] ?? []);
    const list = manage && listArgsFor(manage, toolkits);
    const tool = list ? manage : search;
    if (!tool) break;
    const args = list ?? {
      queries: toolkits.map(toolkit => ({ use_case: `Find tools for ${toolkit}` })),
      session: { generate_id: true },
      ...("search_strategy" in propsOf(tool) ? { search_strategy: "tool_search" } : {}),
      ...("toolkits" in propsOf(tool) ? { toolkits } : {}),
    };
    const response = await callTool(tool.name, args).catch(error => {
      if (targets.length === 1) throw error;
      // Failure of one lookup group cannot erase discoveries for other apps.
      return undefined;
    });
    if (!response) continue;
    const { structured, text } = response;
    if (isResetting() || !isCurrent()) return new Map();
    const itemList = !!(list && manage && supportsToolkitAction(manage, "list"));
    // For a keyed inventory, accountSnapshot checks the envelope and each
    // requested result separately. A sibling's error cannot invalidate them all.
    if (!itemList && (extractResponseError(structured) || extractResponseError(text))) continue;
    const parsed = list && !itemList ? parseConnectionStates(userId, structured, { text, fallbackApp: group.length === 1 ? group[0]?.app : undefined }) : undefined;
    const payload = asRecord(structured);
    const result = (payload && Object.keys(payload).length) || typeof structured === "string" ? structured : text;
    for (const conn of group) {
      const conflicts = new Set<string>();
      const entry = parsed ? parsed.seen.get(conn.app) : accountSnapshot(conn, result, conflicts, itemList);
      if (conflicts.size) revoked.set(conn, conflicts);
      if (!entry) continue;
      if (!list && enrollingApp === conn.app) {
        const root = asRecord(extractJsonPayload(result));
        entry.sessionId = cleanString(asRecord((asRecord(root?.data) ?? root)?.session)?.id);
      }
      checked.set(conn.app, entry);
    }
  }
  let revokedAlias = false;
  for (const conn of targets) {
    const entry = checked.get(conn.app);
    if (conn.accounts !== original.get(conn) || (conn.app !== enrollingApp && (conn.disconnected || conn.uninstalled))) {
      checked.delete(conn.app);
    } else if (revoked.has(conn)) {
      // A rejected snapshot cannot change grants, but a contradicted handle
      // must immediately stop resolving to the old account.
      for (const a of conn.accounts ?? []) {
        if (!a.providerAliases) continue;
        a.providerAliases = a.providerAliases.filter(alias => !revoked.get(conn)?.has(alias));
        if (!a.providerAliases.length) delete a.providerAliases;
      }
      revokedAlias = true;
    } else if (entry?.explicitInactive && !entry.accounts.length && !entry.needsAttention && !entry.fallbackActive) {
      // A discovery summary can omit expired accounts. Retain their identities
      // for repair, and never treat an empty response as permission to connect.
      if (conn.accounts?.length) checked.set(conn.app, { ...entry, needsAttention: true });
    }
  }
  if (checked.size) applySeenAccounts(userId, checked, [], enrollingApp);
  if (revokedAlias && !checked.size) {
    emit(userId, { type: "connections", connections: user(userId).connections });
    save();
  }
  return checked;
}

function confirmedEmpty(entry: SeenApp | undefined): boolean {
  return Boolean(entry?.explicitInactive && !entry.accounts.length && !entry.incomplete &&
    !entry.needsAttention && !entry.fallbackActive && !entry.activeCount);
}

/** Chat can request a sign-in link directly. Do not pass a mixed batch to
 * Manage: it can initiate auth for every toolkit it considers missing. */
export async function checkChatConnections(
  userId: string, toolkits: string[], tools: Tool[], callTool: StatusTool,
): Promise<string | undefined> {
  const current = hostedEnrollment(userId);
  const rows = user(userId).connections.filter(c => toolkits.includes(TOOLKIT[c.app] ?? ""));
  const other = toolkits.filter(t => !isBuiltInToolkit(t));
  const known = await readAccountStatus(userId, rows.filter(c => !connectionIsOff(c)), tools, callTool);
  const extra = await checkOtherAppStatuses(userId, other, { listTools: async () => tools, callTool, toolkitIdsOnly: true });
  if (!current() || isResetting()) throw new Error("Composio sign-in changed. Try again.");
  const statuses = toolkits.map(toolkit => {
    const conn = rows.find(c => TOOLKIT[c.app] === toolkit);
    if (!conn) {
      const result = extra[toolkit];
      return result?.status === "inactive" && !result.accountCount ? "missing" : result?.status ?? "unknown";
    }
    const entry = known.get(conn.app);
    if (connectionIsOff(conn) || !entry) return "unknown";
    if (confirmedEmpty(entry)) return !conn.accounts?.length && conn.state === "needs-setup" ? "missing" : "unknown";
    return conn.state === "ready" && conn.accounts?.every(a => a.status === "active") ? "active" : "needs-attention";
  });
  if (statuses.length && statuses.every(status => status === "missing")) return;
  const summary = toolkits.map((t, i) => {
    const status = statuses[i];
    const conn = rows.find(c => TOOLKIT[c.app] === t);
    const ids = status === "active" || status === "needs-attention" ? conn?.accounts?.flatMap(a => {
      const id = a.composioId;
      return a.status === "active" && id && (COMPOSIO_ACCOUNT_ID_RE.test(id) ||
        (isBuiltInToolkitHandle(id) && appForSlug(id) === conn.app)) ? [id] : [];
    }).slice(0, 10) : undefined;
    return `${t}: ${status}${ids?.length ? ` (active account IDs: ${ids.join(", ")})` : ""}`;
  }).join(", ");
  return `${summary}. No sign-in was started. Use Connections to check unavailable accounts or connect missing apps separately.`;
}

/** Discover accounts on this Composio sign-in, including a machine with no local enrollments. */
export async function syncConnect(
  userId: string,
  options?: { force?: boolean; app?: AppId; discover?: boolean },
  deps?: {
    listTools?: typeof listComposioTools;
    callTool?: typeof callComposioTool;
    protectConnectors?: (apps: AppId[]) => Promise<unknown>;
  },
): Promise<void> {
  if (isResetting()) return;
  const isCurrent = hostedEnrollment(userId);
  const state = user(userId);
  const eligible = state.connections.filter(c => c.connector === "composio" && !c.uninstalled && !c.disconnected);
  const discover = options?.discover || !eligible.some(c => c.accounts?.length);
  const targets = eligible.filter(c => options?.app ? c.app === options.app :
    c.state === "ready" || c.state === "needs-attention" || (discover && !c.userDisabled) || c.recoveryHold);
  for (const conn of eligible) conn.live = true;
  emit(userId, { type: "connections", connections: state.connections });
  publishExtensions(userId);
  save();

  if (!deps && !options?.force && Date.now() - lastSync < 15_000) return;
  if (!deps && !options?.app) lastSync = Date.now();

  const tools = await (deps?.listTools ?? listComposioTools)();
  if (isResetting() || !isCurrent()) return;
  const checked = await readAccountStatus(userId, targets, tools, deps?.callTool ?? callComposioTool);
  if (isResetting() || !isCurrent()) return;
  if (options?.app && TOOLKIT[options.app] && !checked.has(options.app)) throw new Error("Composio could not check this connection.");
  const protectedApps = installedWebConnectors(state.connections).map((c) => c.app);
  if (protectedApps.length) {
    const protect = deps?.protectConnectors ?? ((apps: AppId[]) => getBrokerClient().call("web.protectConnectors", { apps }));
    await protect(protectedApps).catch(() => undefined);
  }
}

const readyHandlers: ((userId: string, app: AppId) => void)[] = [];

/** Lets the runtime continue a chat that was waiting for an app to be connected. */
export function onConnectReady(handler: (userId: string, app: AppId) => void): void {
  readyHandlers.push(handler);
}

interface WatchTarget {
  addAnother: boolean;
  beforeCount: number;
  beforeKeys: Set<string>;
}

async function watchConnection(userId: string, app: AppId, target?: WatchTarget, sessionId?: string): Promise<void> {
  const toolkit = TOOLKIT[app];
  if (!toolkit) return;
  const isCurrent = hostedEnrollment(userId);
  const stale = () => isResetting() || !isCurrent();
  const tools = await listComposioTools();
  if (stale()) return;
  const wait = tools.find((t) => t.name === "COMPOSIO_WAIT_FOR_CONNECTIONS");
  const manage = tools.find(t => t.name === "COMPOSIO_MANAGE_CONNECTIONS");
  const isDone = () => {
    if (stale()) return false;
    const conn = user(userId).connections.find((c) => c.app === app);
    if (!conn || conn.state !== "ready") return false;
    if (!target?.addAnother) return true;
    const active = (conn.accounts ?? []).filter((a) => a.status === "active");
    return active.length > target.beforeCount || active.some((a) => !target.beforeKeys.has(a.composioId ?? a.id));
  };
  if (wait) {
    try {
      const { structured, text } = await callComposioTool(wait.name, manageArgs(wait, [toolkit], { sessionId }));
      if (stale()) return;
      // Wait may name the same authorization by a different selector. On
      // servers with an exact list operation, use it for the full roster below.
      if (!manage || !supportsToolkitAction(manage, "list")) {
        reconcileConnectionStates(userId, structured, { text, fallbackApp: app });
      }
    } catch {
      // Fall through to one direct check.
    }
    if (!stale() && !isDone()) {
      await syncConnect(userId, { app, force: true }).catch(() => undefined);
    }
  }
  if (!stale() && isDone()) for (const handler of readyHandlers) handler(userId, app);
}

/** Starts connecting one app (or an additional account for it) and returns the consent page to open (or "" if already done). */
export async function startConnectApp(
  userId: string,
  app: AppId,
  options?: { addAnother?: boolean; reinitiate?: boolean; repair?: boolean; alias?: string },
): Promise<{ redirectUrl: string; viaDashboard?: boolean }> {
  const toolkit = TOOLKIT[app];
  if (!toolkit) throw new Error("This app connects directly instead of through Composio.");
  const isCurrent = hostedEnrollment(userId);
  const tools = await listComposioTools();
  const state = user(userId);
  const conn = state.connections.find(c => c.app === app);
  if (!conn || isResetting() || !isCurrent()) throw new Error("Composio sign-in changed. Try again.");

  const dashboard = { redirectUrl: CONNECT_DASHBOARD, viaDashboard: true };
  const repair = options?.repair || options?.reinitiate;
  const adding = options?.addAnother && !repair && conn.state === "ready" && conn.accounts?.some(a => a.status === "active");
  let sessionId: string | undefined;
  if (!adding) {
    const previouslyLinked = Boolean(conn.accounts?.length || conn.state === "ready" || conn.state === "needs-attention");
    const checked = await readAccountStatus(userId, [conn], tools, callComposioTool, repair ? undefined : app);
    if (isResetting() || !isCurrent()) throw new Error("Composio sign-in changed. Try again.");
    const entry = checked.get(app);
    if (!entry) throw new Error("Composio could not verify your accounts. No sign-in was started. Try again.");
    sessionId = entry.sessionId;
    if ((conn.state === "ready" || conn.state === "disabled") && conn.accounts?.some(a => a.status === "active") && (!repair || conn.accounts.every(a => a.status === "active"))) {
      return { redirectUrl: "" };
    }
    // Never request a second enrollment to repair one. The Connect dashboard
    // can act on a specific account, whereas the MCP flags are toolkit-wide.
    // An abandoned prompt is not a linked account. Permit a fresh manual
    // attempt only when the entire verified roster consists of unfinished rows.
    const abandoned = entry.hasExplicitList && !entry.incomplete && !entry.needsAttention && !entry.fallbackActive &&
      !entry.activeCount && entry.accounts.length > 0 && entry.accounts.every(a => a.unfinished);
    if (repair || previouslyLinked || (!confirmedEmpty(entry) && !abandoned)) return dashboard;
  }
  const manage = tools.find(t => t.name === "COMPOSIO_MANAGE_CONNECTIONS");
  if (!manage) throw new Error("Composio did not offer a way to connect apps. Try again in a moment.");
  const beforeActive = (conn.accounts ?? []).filter(a => a.status === "active");
  const beforeCount = beforeActive.length;
  const beforeKeys = new Set(beforeActive.map((a) => a.composioId ?? a.id));

  const alias = cleanAlias(options?.alias);
  const appNames = new Map(state.connections.map((c) => [c.app, c.name]));
  const args = manageArgs(manage, [toolkit], { addAnother: adding, alias, sessionId });
  if (!args.toolkits && !args.toolkit && !args.apps) return dashboard;
  if (adding && !supportsToolkitAction(manage, "add") && !args.allow_multiple && !args.allow_multiple_connections && !args.add_account && !args.force_new) return dashboard;
  try {
    const { structured, text } = await callComposioTool(manage.name, args);
    if (isResetting() || !isCurrent()) throw new Error("Composio sign-in changed. Try again.");
    const [link] = consentLinks([structured, text], appNames, [toolkit]);
    const responseErr = extractResponseError(structured) ?? extractResponseError(text);
    if (alias) pendingAliases.set(`${userId}:${app}`, { alias, at: Date.now() });
    // An add result describes the new prompt only. It is not an inventory of
    // the user's other accounts, even when it includes an empty accounts array.
    if (!supportsToolkitAction(manage, "list")) {
      reconcileConnectionStates(userId, structured, { text, enrollingApp: app, fallbackApp: app });
    }
    const active = conn.accounts?.filter(a => a.status === "active") ?? [];
    if (conn.state === "ready" && (!adding || active.length > beforeCount || active.some(a => !beforeKeys.has(a.composioId ?? a.id)))) {
      return { redirectUrl: "" };
    }
    if (!link) {
      pendingAliases.delete(`${userId}:${app}`);
      if (responseErr) throw new Error(responseErr);
      return dashboard;
    }
    installConnection(conn, state);
    void watchConnection(userId, app, adding ? { addAnother: true, beforeCount, beforeKeys } : undefined, sessionId).catch(() => undefined);
    return { redirectUrl: link.url };
  } catch (err) {
    pendingAliases.delete(`${userId}:${app}`);
    throw err;
  }
}

/** Updates the human-friendly label/alias on one connected account so the user and assistant can distinguish accounts. */
export function setAccountAlias(userId: string, app: AppId, accountId: string, rawAlias: string): boolean {
  const state = user(userId);
  const conn = state.connections.find((c) => c.app === app);
  if (!conn) return false;
  if ((!conn.accounts || !conn.accounts.length) && conn.account && accountId === `default:${app}`) {
    conn.accounts = [{ id: `default:${app}`, label: conn.account, status: conn.state === "needs-attention" ? "needs-attention" : "active", connectedAt: conn.connectedAt }];
  }
  const acct = conn.accounts?.find((a) => a.id === accountId || a.composioId === accountId);
  if (!acct) return false;
  const alias = cleanAlias(rawAlias);
  acct.alias = alias && alias.toLowerCase() !== acct.label.toLowerCase() ? alias : undefined;
  refreshAccountLabels(conn, state.settings.locale);
  emit(userId, { type: "connections", connections: state.connections });
  publishExtensions(userId);
  save();
  return true;
}

/** Called after signing out of Composio: clears local Composio connection states and refreshes skills. */
export function clearConnections(userId: string): void {
  const state = user(userId);
  invalidatePendingSends(state.connections);
  pendingAliases.clear();
  lastSync = 0;
  resetObservedOtherAppsForUser(userId);
  for (const conn of state.connections) {
    if (conn.connector === "direct" || conn.uninstalled) continue;
    if (conn.disconnected) continue;
    if (conn.live || conn.access === "write" || conn.disclosurePolicy || conn.standing?.length) {
      commitConnectionWithdrawal(conn, "sign-out");
    }
  }
  clearOtherAppsOnSignOut(userId);
  resetComposioDisclosurePolicy(userId);
  emit(userId, { type: "connections", connections: state.connections });
  emit(userId, { type: "otherAppStatuses", statuses: {} });
  publishExtensions(userId);
}

import { commitConnectionWithdrawal, installConnection, reportConnectionHealth, reconcileAccountGrants, resolveRetainedHostedConnector } from "../connection-permissions.ts";
// Syncing connected app status and starting app OAuth flows through Composio Connect.
// Supports multiple connected accounts per app (e.g. work and personal Gmail, Outlook, Calendar, or Drive).

import type { Tool } from "@earendil-works/pi-mcp";
import type { AppId, ConnectedAccount, Connection } from "../../../shared/types.ts";
import { getBrokerClient } from "../../broker/client.ts";
import { publishExtensions } from "../../core/plugins.ts";
import { installedWebConnectors } from "../../../shared/web-policy.ts";
import { emit, generation, isResetting, save, user } from "../../store/db.ts";
import { invalidatePendingSends, permissionRevision } from "../../security/permission-revision.ts";
import { clearOtherAppsOnSignOut } from "../access.ts";
import { resetComposioDisclosurePolicy } from "./policy.ts";
import { appForSlug, isBuiltInToolkit, isExactBuiltInToolkitName, TOOLKIT, validToolkit } from "./toolkits.ts";
import { callComposioTool, listComposioTools } from "./client.ts";
import { CONNECT_DASHBOARD } from "./oauth.ts";
import { asRecord } from "../../../shared/record.ts";
import { COMPOSIO_ACCOUNT_ID_RE, OTHER_APP_ACCOUNT_ALIAS_RE } from "./account-routing.ts";
import { DEFAULT_ACCOUNT_LABEL, opaqueAccountLabel, refreshAccountLabels } from "./account-labels.ts";
import {
  cleanAlias,
  cleanString,
  consentLinks,
  extractJsonPayload,
  extractResponseError,
  hasRealError,
  listArgsFor,
  manageArgs,
  PROFILE_KEYS,
  propsOf,
  STATUS_WORDS,
  supportsReinitiate,
} from "./tool-response.ts";
import { resetObservedOtherAppsForUser } from "./other-apps-status.ts";
export { DEFAULT_ACCOUNT_LABEL, formatAccountLabel, summarizeAccounts } from "./account-labels.ts";
export {
  cleanAlias,
  type ConnectAppOptions,
  consentLinks,
  extractJsonPayload,
  hasRealError,
  manageArgs,
  normalizeToolkitKey,
} from "./tool-response.ts";
export {
  type ComposioOtherAppDeps,
  type ParsedOtherAppDetails,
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
}

interface SeenApp {
  accounts: ParsedAccount[];
  hasExplicitList: boolean;
  explicitInactive: boolean;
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

function parseActiveCount(record: Record<string, unknown>): ConnectedAccount["status"] | undefined {
  const count = [
    record.active_connection_count,
    record.active_connections_count,
    record.activeConnectionCount,
    record.activeConnectionsCount,
    record.active_account_count,
    record.activeAccountCount,
  ].find((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (count === undefined) return undefined;
  return count > 0 ? "active" : "inactive";
}

function hasExplicitBooleanFlag(record: Record<string, unknown>): boolean {
  return [
    record.has_active_connection,
    record.hasActiveConnection,
    record.is_active,
    record.isActive,
    record.active,
    record.connected,
    record.is_connected,
    record.isConnected,
  ].some((v) => typeof v === "boolean");
}

function isPendingInitiationRecord(record: Record<string, unknown>): boolean {
  if (hasExplicitBooleanFlag(record)) return false;
  const rawStatus = [record.status, record.connection_status, record.connectionStatus, record.state].find((v): v is string => typeof v === "string");
  if (!rawStatus || !INITIATION_STATUS_RE.test(rawStatus.trim())) return false;
  return Boolean(cleanString(record.redirect_url) ?? cleanString(record.redirectUrl));
}

function parseAccountStatus(record: Record<string, unknown>): ConnectedAccount["status"] | undefined {
  const flag = [
    record.has_active_connection,
    record.hasActiveConnection,
    record.is_active,
    record.isActive,
    record.active,
    record.connected,
    record.is_connected,
    record.isConnected,
  ].find((v): v is boolean => typeof v === "boolean");
  const rawStatus = [record.status, record.connection_status, record.connectionStatus, record.state].find((v): v is string => typeof v === "string");
  if (flag !== undefined) {
    if (flag) return "active";
    if (rawStatus && ATTENTION_STATUS_RE.test(rawStatus.trim())) return "needs-attention";
    return "inactive";
  }
  if (rawStatus !== undefined) {
    const trimmed = rawStatus.trim();
    if (ACTIVE_STATUS_RE.test(trimmed)) return "active";
    if (ATTENTION_STATUS_RE.test(trimmed)) return "needs-attention";
    if (INACTIVE_STATUS_RE.test(trimmed)) return "inactive";
  }
  const countStatus = parseActiveCount(record);
  if (countStatus !== undefined) return countStatus;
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
    status: next.status === "active" || prev.status === "active" ? "active" : next.status,
    connectedAt: next.connectedAt ?? prev.connectedAt,
    hasIdentity: prev.hasIdentity || next.hasIdentity,
  };
}

function isPlaceholder(account: ConnectedAccount, app: AppId): boolean {
  return account.id === `default:${app}` && !account.composioId && (account.label === DEFAULT_ACCOUNT_LABEL || !!account.fallbackNumber);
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
    const providerChanged = inc.connectedAt !== undefined && prev?.providerConnectedAt !== undefined &&
      inc.connectedAt !== prev.providerConnectedAt;
    const newActivation = inc.status === "active" && (prev?.status !== "active" || !prev.connectedAt || providerChanged);
    let alias = prev?.alias ?? inc.alias;
    if (!alias && !prev && pendingAlias && inc.status === "active") {
      alias = pendingAlias;
      usedPendingAlias = true;
    }
    const label = inc.label !== DEFAULT_ACCOUNT_LABEL ? inc.label : prev?.label ?? inc.label;
    const providerAliases = !newActivation && !providerChanged && prev?.providerAliases?.length
      ? [...prev.providerAliases]
      : undefined;
    return {
      id: inc.composioId ?? prev?.composioId ?? inc.id,
      composioId: inc.composioId ?? prev?.composioId,
      label,
      fallbackNumber: inc.label === DEFAULT_ACCOUNT_LABEL ? prev?.fallbackNumber : undefined,
      ...(alias ? { alias } : {}),
      ...(providerAliases ? { providerAliases } : {}),
      status: inc.status,
      connectedAt: newActivation ? nextActivation() : prev?.connectedAt,
      providerConnectedAt: inc.connectedAt ?? prev?.providerConnectedAt,
    };
  };

  if (seen.hasExplicitList) {
    if (seen.accounts.length > 0) {
      return { accounts: seen.accounts.map(hydrate), usedPendingAlias };
    }
    if (seen.fallbackActive) {
      const existingActive = existing.filter((a) => a.status === "active");
      if (existingActive.length > 0) return { accounts: existingActive, usedPendingAlias: false };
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
    return { accounts: [], usedPendingAlias: false };
  }

  // Non-list response (single toolkit object or single account snippet): merge without dropping other active accounts.
  if (seen.accounts.length > 0) {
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
    const existingActive = existing.filter((a) => a.status === "active");
    if (existingActive.length > 0) return { accounts: existingActive, usedPendingAlias: false };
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
export function applyConnectionStates(userId: string, value: unknown, text?: string): string[] {
  return reconcileConnectionStates(userId, value, text ? { text } : undefined);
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
  options?: { text?: string; enrollingApp?: AppId; fallbackApp?: AppId },
): string[] {
  const enrollingApp = options?.enrollingApp;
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
      for (const item of node) visit(item, undefined, inheritedApp, true, containerKey, parentActive, depth + 1);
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
      entry.hasExplicitList = true;
      const beforeCount = entry.accounts.length;
      const childrenInheritActive = status === "active" && !hasRedirect;
      for (const [k, child] of listEntries) visit(child, k, app, true, k, childrenInheritActive, depth + 1);
      if (entry.accounts.length === beforeCount && status !== undefined) {
        if (status === "active") {
          entry.fallbackActive = true;
          const parsed = extractAccount(record, app, status);
          if (parsed.hasIdentity) upsertParsed(entry.accounts, parsed);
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
        const parsed = extractAccount(record, app, status);
        if (inList) {
          entry.hasExplicitList = true;
          upsertParsed(entry.accounts, parsed);
        } else if (parsed.hasIdentity) {
          upsertParsed(entry.accounts, parsed);
        } else if (status === "active") {
          entry.fallbackActive = true;
        } else if (status === "inactive") {
          entry.explicitInactive = true;
        } else {
          upsertParsed(entry.accounts, parsed);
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

  const newlyReady: string[] = [];
  for (const conn of state.connections) {
    const entry = seen.get(conn.app);
    if (conn.app === enrollingApp && (entry?.fallbackActive || entry?.accounts.some(a => a.status === "active"))) installConnection(conn, state);
    if (!entry) continue; // A partial lookup says nothing about omitted accounts.
    if (conn.uninstalled || conn.disconnected) continue;
    conn.live = true;
    const existing: ConnectedAccount[] =
      conn.accounts && conn.accounts.length > 0
        ? conn.accounts
        : conn.state === "ready" && conn.account
          ? [{ id: `acct:${conn.account.toLowerCase()}`, label: conn.account, status: "active", connectedAt: conn.connectedAt }]
          : [];

    const pendingAlias = readPendingAlias(userId, conn.app);
    const { accounts, usedPendingAlias } = mergeAccounts(existing, entry, conn, pendingAlias);
    if (usedPendingAlias) pendingAliases.delete(`${userId}:${conn.app}`);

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
    } else if (attentionAccounts.length > 0) {
      resolveRetainedHostedConnector(state, conn, true);
      reportConnectionHealth(conn, "needs-attention");
      conn.accounts = accounts;
      conn.accountType = "Your Composio account";
    } else {
      resolveRetainedHostedConnector(state, conn, false);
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
    if (!activeLocal.length) continue;

    const handlesByTimestamp = new Map<number, Set<string>>();
    const handlesBySecond = new Map<number, Set<string>>();
    const labelGroups = new Map<string, { handles: Set<string>; defaultHandles: Set<string> }>();
    const unlinkedHandles = new Set<string>();
    const unlinkedDefaultHandles = new Set<string>();
    for (const entry of entries) {
      const lowerHandle = entry.handle.toLowerCase();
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

    for (const entry of entries) {
      const lowerHandle = entry.handle.toLowerCase();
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
      if (!target && entry.caId === undefined && activeLocal.length === 1) {
        const sole = activeLocal[0];
        if (sole) {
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

      if (!target) continue;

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

function listArgs(tool: Tool): Record<string, unknown> | null {
  const allToolkits = Object.values(TOOLKIT).filter((v): v is string => typeof v === "string");
  return listArgsFor(tool, allToolkits);
}

let lastSync = 0;

function hostedEnrollment(userId: string) {
  const rows = user(userId).connections;
  const revision = permissionRevision(rows);
  const start = generation(userId);
  return () => generation(userId) === start && permissionRevision(rows) === revision;
}

/** Marks Composio-backed apps as live and queries Composio for connected status (when side-effect free, or for a specific app after OAuth). */
export async function syncConnect(
  userId: string,
  options?: { force?: boolean; app?: AppId },
  deps?: {
    listTools?: typeof listComposioTools;
    callTool?: typeof callComposioTool;
    protectConnectors?: (apps: AppId[]) => Promise<unknown>;
  },
): Promise<void> {
  if (isResetting()) return;
  const isCurrent = hostedEnrollment(userId);
  const state = user(userId);
  for (const conn of state.connections) {
    if (conn.connector === "direct" || conn.uninstalled || conn.disconnected) continue;
    if (!conn.live) {
      conn.live = true;
      reportConnectionHealth(conn, "needs-setup");
      reconcileAccountGrants(conn, []);
      conn.account = undefined;
      conn.accounts = undefined;
      conn.accountType = undefined;
      conn.attention = undefined;
    }
  }
  emit(userId, { type: "connections", connections: state.connections });
  publishExtensions(userId);
  save();

  const minInterval = options?.force ? 2_000 : 15_000;
  if (!deps && Date.now() - lastSync < minInterval) return;
  if (!deps) lastSync = Date.now();

  const listTools = deps?.listTools ?? listComposioTools;
  const callTool = deps?.callTool ?? callComposioTool;
  const manage = (await listTools()).find((t) => t.name === "COMPOSIO_MANAGE_CONNECTIONS");
  if (!manage || isResetting() || !isCurrent()) return;
  const requestedToolkit = options?.app ? TOOLKIT[options.app] : undefined;
  const explicitList = listArgs(manage);
  const calls: { args: Record<string, unknown>; fallbackApp?: AppId }[] = [];
  if (explicitList) {
    calls.push({ args: explicitList });
  } else if (requestedToolkit) {
    calls.push({ args: manageArgs(manage, [requestedToolkit]), fallbackApp: options?.app });
  } else {
    // Re-sync already-connected built-in Composio apps without initiating OAuth for unconnected apps.
    const installed = state.connections
      .filter((c) => c.connector !== "direct" && !c.uninstalled && !c.disconnected && (c.state === "ready" || c.state === "needs-attention"))
      .map((c) => ({ app: c.app, toolkit: TOOLKIT[c.app] }))
      .filter((item): item is { app: AppId; toolkit: string } => typeof item.toolkit === "string");
    if (installed.length) {
      const props = propsOf(manage);
      if ("toolkits" in props || "apps" in props) {
        calls.push({
          args: manageArgs(manage, installed.map((i) => i.toolkit)),
          fallbackApp: installed.length === 1 ? installed[0]?.app : undefined,
        });
      } else if ("toolkit" in props) {
        for (const item of installed) {
          calls.push({ args: manageArgs(manage, [item.toolkit]), fallbackApp: item.app });
        }
      }
    }
  }
  if (!calls.length) return;
  for (const { args, fallbackApp } of calls) {
    const { structured, text } = await callTool(manage.name, args);
    if (isResetting() || !isCurrent()) return;
    reconcileConnectionStates(userId, structured, { text, fallbackApp });
  }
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

async function watchConnection(userId: string, app: AppId, target?: WatchTarget): Promise<void> {
  const toolkit = TOOLKIT[app];
  if (!toolkit) return;
  const isCurrent = hostedEnrollment(userId);
  const stale = () => isResetting() || !isCurrent();
  const tools = await listComposioTools();
  if (stale()) return;
  const wait = tools.find((t) => t.name === "COMPOSIO_WAIT_FOR_CONNECTIONS");
  const manage = tools.find((t) => t.name === "COMPOSIO_MANAGE_CONNECTIONS");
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
      const { structured, text } = await callComposioTool(wait.name, manageArgs(wait, [toolkit]));
      if (stale()) return;
      reconcileConnectionStates(userId, structured, { text, fallbackApp: app });
    } catch {
      // Fall through to one direct check.
    }
    if (!stale() && !isDone() && manage) {
      try {
        const explicitList = listArgs(manage);
        const checkArgs = explicitList ?? manageArgs(manage, [toolkit]);
        const { structured, text } = await callComposioTool(manage.name, checkArgs);
        if (stale()) return;
        reconcileConnectionStates(userId, structured, { text, fallbackApp: !explicitList ? app : undefined });
      } catch {
        // The person can click "I have finished" to check again.
      }
    }
  }
  if (!stale() && isDone()) for (const handler of readyHandlers) handler(userId, app);
}

/** Starts connecting one app (or an additional account for it) and returns the consent page to open (or "" if already done). */
export async function startConnectApp(
  userId: string,
  app: AppId,
  options?: { addAnother?: boolean; reinitiate?: boolean; alias?: string },
): Promise<{ redirectUrl: string; viaDashboard?: boolean }> {
  const toolkit = TOOLKIT[app];
  if (!toolkit) throw new Error("This app connects directly instead of through Composio.");
  const manage = (await listComposioTools()).find((t) => t.name === "COMPOSIO_MANAGE_CONNECTIONS");
  if (!manage) throw new Error("Composio did not offer a way to connect apps. Try again in a moment.");
  const state = user(userId);
  const conn = state.connections.find((c) => c.app === app);
  const beforeActive = (conn?.accounts ?? []).filter((a) => a.status === "active");
  const beforeCount = beforeActive.length || (conn?.state === "ready" ? 1 : 0);
  const beforeKeys = new Set(beforeActive.map((a) => a.composioId ?? a.id));

  const alias = cleanAlias(options?.alias);
  const appNames = new Map(state.connections.map((c) => [c.app, c.name]));
  const isActiveConn = () =>
    Boolean(
      conn &&
        !conn.uninstalled &&
        !conn.disconnected &&
        (conn.state === "ready" || conn.accounts?.some((a) => a.status === "active")),
    );
  const addedAnotherAccount = () => {
    const afterActive = (user(userId).connections.find((c) => c.app === app)?.accounts ?? []).filter((a) => a.status === "active");
    return afterActive.length > beforeCount || afterActive.some((a) => !beforeKeys.has(a.composioId ?? a.id));
  };

  const inspectAttempt = (
    res: { structured: unknown; text: string },
    reinitiated: boolean,
  ): { done?: { redirectUrl: string; viaDashboard?: boolean }; responseErr?: string } => {
    const links = consentLinks([res.structured, res.text], appNames);
    const link = links.find((l) => l.app === app) ?? links[0];
    const responseErr = extractResponseError(res.structured) ?? (res.text ? extractResponseError(res.text) : undefined);
    if (alias) pendingAliases.set(`${userId}:${app}`, { alias, at: Date.now() });
    reconcileConnectionStates(userId, res.structured, { text: res.text, enrollingApp: app, fallbackApp: app });

    if (!options?.addAnother && (!reinitiated || !link) && isActiveConn()) {
      return { done: { redirectUrl: "" } };
    }
    if (link) {
      if (conn) installConnection(conn, state);
      void watchConnection(userId, app, options?.addAnother ? { addAnother: true, beforeCount, beforeKeys } : undefined).catch(() => undefined);
      return { done: { redirectUrl: link.url } };
    }
    if (options?.addAnother && addedAnotherAccount()) {
      return { done: { redirectUrl: "" } };
    }
    return { responseErr };
  };

  try {
    const first = await callComposioTool(manage.name, manageArgs(manage, [toolkit], options));
    const firstOutcome = inspectAttempt(first, Boolean(options?.reinitiate));
    if (firstOutcome.done) return firstOutcome.done;
    if (firstOutcome.responseErr) {
      pendingAliases.delete(`${userId}:${app}`);
      throw new Error(firstOutcome.responseErr);
    }

    if (!options?.addAnother && !options?.reinitiate && supportsReinitiate(manage)) {
      const retry = await callComposioTool(manage.name, manageArgs(manage, [toolkit], { ...options, reinitiate: true }));
      const retryOutcome = inspectAttempt(retry, true);
      if (retryOutcome.done) return retryOutcome.done;
      if (retryOutcome.responseErr) {
        pendingAliases.delete(`${userId}:${app}`);
        throw new Error(retryOutcome.responseErr);
      }
    }

    if (conn) installConnection(conn, state);
    void watchConnection(userId, app, options?.addAnother ? { addAnother: true, beforeCount, beforeKeys } : undefined).catch(() => undefined);
    return { redirectUrl: CONNECT_DASHBOARD, viaDashboard: true };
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

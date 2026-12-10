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
import { appForSlug, isBuiltInToolkit, TOOLKIT, validToolkit } from "./toolkits.ts";
import { parseJson } from "../review-card.ts";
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
  hasRealError,
  listArgsFor,
  manageArgs,
  PROFILE_KEYS,
  STATUS_WORDS,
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

const NESTED_LIST_KEYS = new Set(["connected_accounts", "connectedAccounts", "accounts", "connections", "items"]);
const HANDLE_LIST_KEYS = new Set([
  ...NESTED_LIST_KEYS,
  "active_connections",
  "activeConnections",
  "active_accounts",
  "activeAccounts",
]);
const GENERIC_HANDLE_WORDS = new Set(["me", "default", "primary"]);
const ALL_CAPS_TOOL_SLUG_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const MAX_PROVIDER_ALIASES = 8;
const PENDING_ALIAS_TTL_MS = 10 * 60_000;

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

function parseAccountStatus(record: Record<string, unknown>): ConnectedAccount["status"] | undefined {
  const flag = [record.has_active_connection, record.is_active, record.active, record.connected].find((v): v is boolean => typeof v === "boolean");
  const rawStatus = [record.status, record.connection_status, record.connectionStatus, record.state].find((v): v is string => typeof v === "string");
  if (flag !== undefined) {
    if (flag) return "active";
    if (rawStatus && /^(expired|revoked|needs?_?reauth|attention|invalid)$/i.test(rawStatus.trim())) return "needs-attention";
    return "inactive";
  }
  if (rawStatus !== undefined) {
    const trimmed = rawStatus.trim();
    if (/^(active|connected|enabled|success)$/i.test(trimmed)) return "active";
    if (/^(expired|revoked|needs?_?reauth|attention|invalid)$/i.test(trimmed)) return "needs-attention";
    return "inactive";
  }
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
  const rawId = [record.connected_account_id, record.connectedAccountId, record.account_id, record.accountId, record.id]
    .map(cleanString)
    .find((v) => v && !appForSlug(v) && v.toLowerCase() !== app);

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
export function applyConnectionStates(userId: string, value: unknown): string[] {
  return reconcileConnectionStates(userId, value);
}

function reconcileConnectionStates(userId: string, value: unknown, enrollingApp?: AppId): string[] {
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

  const visit = (node: unknown, key?: string, inheritedApp?: AppId, inList = false) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, undefined, inheritedApp, true);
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
    const status = app ? parseAccountStatus(record) : undefined;

    if (app && listEntries.length > 0) {
      const entry = ensure(app);
      entry.hasExplicitList = true;
      const beforeCount = entry.accounts.length;
      for (const [k, child] of listEntries) visit(child, k, app, true);
      if (entry.accounts.length === beforeCount && status !== undefined) {
        if (status === "active") {
          entry.fallbackActive = true;
          const parsed = extractAccount(record, app, status);
          if (parsed.hasIdentity) upsertParsed(entry.accounts, parsed);
        } else if (status === "inactive") {
          entry.explicitInactive = true;
        }
      }
      for (const [k, child] of Object.entries(record)) {
        if (NESTED_LIST_KEYS.has(k) || PROFILE_KEYS.has(k)) continue;
        visit(child, k, app, false);
      }
      return;
    }

    if (app && status !== undefined) {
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

    for (const [k, child] of Object.entries(record)) {
      if (PROFILE_KEYS.has(k)) continue;
      visit(child, k, app, false);
    }
  };

  const parsedValue = typeof value === "string" ? parseJson(value) : value;
  visit(parsedValue);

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
  const handlesUpdated = parsedValue ? correlateBuiltInHandles(userId, parsedValue) : false;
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

  const visit = (node: unknown, inheritedApp?: AppId, arrayKey?: string, key?: string, depth = 0) => {
    if (depth > 12 || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, inheritedApp, arrayKey, undefined, depth + 1);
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

    const listEntries = Object.entries(rec).filter(([k, child]) => HANDLE_LIST_KEYS.has(k) && Array.isArray(child));
    if (listEntries.length > 0) {
      for (const [k, child] of listEntries) visit(child, app, k, k, depth + 1);
      for (const [k, child] of Object.entries(rec)) {
        if (HANDLE_LIST_KEYS.has(k) || PROFILE_KEYS.has(k)) continue;
        visit(child, app, undefined, k, depth + 1);
      }
      return;
    }

    const inAccountList = Boolean(arrayKey && HANDLE_LIST_KEYS.has(arrayKey));
    const inActiveList = Boolean(inAccountList && arrayKey!.toLowerCase().includes("active"));
    const hasRedirect = Boolean(cleanString(rec.redirect_url) ?? cleanString(rec.redirectUrl));
    const status = parseAccountStatus(rec);
    const caId = [rec.connected_account_id, rec.connectedAccountId, rec.active_connection_id, rec.account_id, rec.accountId, rec.id]
      .map(cleanString)
      .find((v): v is string => Boolean(v && COMPOSIO_ACCOUNT_ID_RE.test(v)));

    if (app && status !== "inactive" && status !== "needs-attention") {
      const isActiveEntry = status === "active" || (status === undefined && inActiveList && !hasRedirect);
      if (isActiveEntry && (inAccountList || Boolean(caId))) {
        const handle = [
          rec.account,
          rec.id,
          rec.account_id,
          rec.accountId,
          rec.connected_account_id,
          rec.connectedAccountId,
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
      visit(child, app, undefined, k, depth + 1);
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
    const labelGroups = new Map<string, { handles: Set<string>; defaultHandles: Set<string> }>();
    for (const entry of entries) {
      const lowerHandle = entry.handle.toLowerCase();
      if (entry.createdAt !== undefined) {
        let set = handlesByTimestamp.get(entry.createdAt);
        if (!set) { set = new Set(); handlesByTimestamp.set(entry.createdAt, set); }
        set.add(lowerHandle);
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
      } else if (
        entry.createdAt !== undefined &&
        (handlesByTimestamp.get(entry.createdAt)?.size ?? 0) === 1
      ) {
        const tsMatches = activeLocal.filter(
          a =>
            a.providerConnectedAt === entry.createdAt &&
            (!entry.label || a.label === DEFAULT_ACCOUNT_LABEL || a.label.toLowerCase() === entry.label.toLowerCase()),
        );
        if (tsMatches.length === 1) target = tsMatches[0];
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
          if (allLabelMatches.length === 1 && allLabelMatches[0]?.providerConnectedAt === undefined) {
            target = allLabelMatches[0];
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
  const candidates: unknown[] = [];
  if (structured !== undefined && structured !== null) {
    const parsedStructured = extractJsonPayload(structured);
    if (parsedStructured && typeof parsedStructured === "object") candidates.push(parsedStructured);
  }
  if (!candidates.length && typeof text === "string" && text.trim()) {
    const parsedText = extractJsonPayload(text);
    if (parsedText && typeof parsedText === "object") candidates.push(parsedText);
  }
  if (!candidates.length) return false;
  let anyChanged = false;
  for (const parsed of candidates) {
    if (correlateBuiltInHandles(userId, parsed)) anyChanged = true;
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
export async function syncConnect(userId: string, options?: { force?: boolean; app?: AppId }): Promise<void> {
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
  if (Date.now() - lastSync < minInterval) return;
  lastSync = Date.now();

  const manage = (await listComposioTools()).find((t) => t.name === "COMPOSIO_MANAGE_CONNECTIONS");
  if (!manage || isResetting() || !isCurrent()) return;
  const requestedToolkit = options?.app ? TOOLKIT[options.app] : undefined;
  const args = listArgs(manage) ?? (requestedToolkit ? manageArgs(manage, [requestedToolkit]) : null);
  if (!args) return;
  const { structured, text } = await callComposioTool(manage.name, args);
  if (isResetting() || !isCurrent()) return;
  applyConnectionStates(userId, structured ?? text);
  const protectedApps = installedWebConnectors(state.connections).map((c) => c.app);
  if (protectedApps.length) {
    await getBrokerClient().call("web.protectConnectors", { apps: protectedApps }).catch(() => undefined);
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
      applyConnectionStates(userId, structured ?? text);
    } catch {
      // Fall through to one direct check.
    }
  }
  if (!stale() && !isDone() && manage) {
    try {
      const checkArgs = listArgs(manage) ?? manageArgs(manage, [toolkit]);
      const { structured, text } = await callComposioTool(manage.name, checkArgs);
      if (stale()) return;
      applyConnectionStates(userId, structured ?? text);
    } catch {
      // The person can click "I have finished" to check again.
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
  const { structured, text } = await callComposioTool(manage.name, manageArgs(manage, [toolkit], options));
  const links = consentLinks(structured ?? text, new Map(state.connections.map((c) => [c.app, c.name])));
  if (conn && (links.length || options?.addAnother)) installConnection(conn);
  if (alias) pendingAliases.set(`${userId}:${app}`, { alias, at: Date.now() });
  reconcileConnectionStates(userId, structured ?? text, app);
  if (links[0]) {
    void watchConnection(userId, app, options?.addAnother ? { addAnother: true, beforeCount, beforeKeys } : undefined).catch(() => undefined);
    return { redirectUrl: links[0].url };
  }

  if (options?.addAnother) {
    const afterActive = (user(userId).connections.find((c) => c.app === app)?.accounts ?? []).filter((a) => a.status === "active");
    const added = afterActive.length > beforeCount || afterActive.some((a) => !beforeKeys.has(a.composioId ?? a.id));
    if (added) return { redirectUrl: "" };
    return { redirectUrl: CONNECT_DASHBOARD, viaDashboard: true };
  }

  if (conn && !conn.uninstalled && !conn.disconnected && (conn.state === "ready" || conn.accounts?.some(a => a.status === "active"))) return { redirectUrl: "" };
  pendingAliases.delete(`${userId}:${app}`);
  throw new Error("Composio did not return a sign-in page for this app. You can connect it from your Composio account instead.");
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

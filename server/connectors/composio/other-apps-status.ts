// Connection parsing, live observation, and status probes for unlisted Composio ("Other apps") toolkits.

import type { AppId, ConnectedAccount, OtherAppConnectResult, OtherAppStatusResult } from "../../../shared/types.ts";
import { asRecord } from "../../../shared/record.ts";
import { emit, generation, isResetting, save, user } from "../../store/db.ts";
import { COMPOSIO_ACCOUNT_ID_RE, OTHER_APP_ACCOUNT_ALIAS_RE } from "./account-routing.ts";
import { callComposioTool, listComposioTools } from "./client.ts";
import { CONNECT_DASHBOARD, connectSignedIn } from "./oauth.ts";
import { isBuiltInToolkit, validToolkit } from "./toolkits.ts";
import {
  cleanString,
  connectionFlags,
  consentLinks,
  extractJsonPayload,
  extractResponseError,
  hasRealError,
  listArgsFor,
  manageArgs,
  normalizeToolkitKey,
  PROFILE_KEYS,
  propsOf,
  STATUS_WORDS,
  supportsToolkitAction,
} from "./tool-response.ts";

const OTHER_APP_ACTIVE_RE = /^(active|connected|enabled|success|already_active|already_connected|authorized|authenticated|ready|completed|no_?auth(_?required)?|not_?required)$/i;
const OTHER_APP_ATTENTION_RE = /^(expired|revoked|needs?_?reauth|attention|invalid)$/i;
const OTHER_APP_INACTIVE_RE = /^(inactive|disconnected|not_connected|disabled)$/i;
const STATUS_MSG_NEGATIVE_RE = /\b(?:no active connection|not connected|no connection|disconnected|call composio_manage_connections)\b/i;
const STATUS_MSG_ATTENTION_RE = /\b(?:expired|revoked|needs?[-_\s]*reauth|re-?authenticate)\b/i;
const STATUS_MSG_POSITIVE_RE = /\b(?:active connection|already connected|already active|is connected|has active connection|\d+\s+active connections?|no auth(?:entication)? (?:is )?required|does not require auth(?:entication)?)\b/i;
const OTHER_APP_CONNECTION_ARRAY_KEYS = new Set([
  "active_connections",
  "activeConnections",
  "active_accounts",
  "activeAccounts",
  "connected_accounts",
  "connectedAccounts",
  "accounts",
  "connections",
]);
const OTHER_APP_CONNECTION_SINGLE_KEYS = new Set([
  "connection",
  "active_connection",
  "activeConnection",
  "connected_account",
  "connectedAccount",
]);
const OTHER_APP_TOOLKIT_ARRAY_KEYS = new Set(["connected_toolkits", "active_toolkits", "activeToolkits"]);
const TOOLKIT_CONTAINER_KEYS = new Set([
  "results",
  "toolkits",
  "connected_toolkits",
  "active_toolkits",
  "activeToolkits",
  "toolkit_connection_statuses",
  "toolkitConnectionStatuses",
  "connection_statuses",
  "connectionStatuses",
  "toolkit_statuses",
  "toolkitStatuses",
  "connections",
  "active_connections",
  "activeConnections",
  "active_accounts",
  "activeAccounts",
  "connected_accounts",
  "connectedAccounts",
  "accounts",
  "items",
]);
const STRINGIFIED_JSON_KEYS = new Set(["result", "output", "text", "body", "content", "payload", "data"]);

function validateOtherToolkitId(rawToolkit: string): string {
  const id = rawToolkit.trim().toLowerCase();
  if (!validToolkit(id) || isBuiltInToolkit(id) || id === "unknown" || id === "composio" || id === "composio_search") {
    throw new Error("Choose a valid Composio app identifier outside the built-in connections.");
  }
  return id;
}

function recordVerifiedToolkit(userId: string, id: string): void {
  const state = user(userId);
  const known = (state.knownComposioToolkits ??= []);
  if (known.length < 1024 && !known.includes(id)) {
    known.push(id);
    save();
  }
}

function parseStatusMessage(rawMessage: unknown): ConnectedAccount["status"] | undefined {
  const msg = cleanString(rawMessage);
  if (!msg) return undefined;
  if (STATUS_MSG_NEGATIVE_RE.test(msg)) return "inactive";
  if (STATUS_MSG_ATTENTION_RE.test(msg)) return "needs-attention";
  if (STATUS_MSG_POSITIVE_RE.test(msg)) return "active";
  return undefined;
}

function parseActiveCount(record: Record<string, unknown>): { status?: ConnectedAccount["status"]; count?: number } {
  const count = [
    record.active_connection_count,
    record.active_connections_count,
    record.activeConnectionCount,
    record.activeConnectionsCount,
    record.active_account_count,
    record.activeAccountCount,
  ].find((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (count === undefined) return {};
  return { status: count > 0 ? "active" : "inactive", count: Math.floor(count) };
}

function sanitizeOtherAppAccountRef(raw: unknown, target?: string): string | undefined {
  const cleaned = cleanString(raw);
  if (!cleaned || STATUS_WORDS.test(cleaned)) return undefined;
  if (target && normalizeToolkitKey(cleaned) === target) return undefined;
  if (COMPOSIO_ACCOUNT_ID_RE.test(cleaned) || OTHER_APP_ACCOUNT_ALIAS_RE.test(cleaned)) {
    return cleaned;
  }
  return undefined;
}

function extractRecordAccountRef(
  rec: Record<string, unknown>,
  target?: string,
): { display?: string; caId?: string; alias?: string } {
  const caId = [rec.connected_account_id, rec.connectedAccountId, rec.active_connection_id, rec.id]
    .map((v) => sanitizeOtherAppAccountRef(v, target))
    .find((v): v is string => Boolean(v && COMPOSIO_ACCOUNT_ID_RE.test(v)));
  const alias = [rec.account, rec.alias, rec.account_alias, rec.accountAlias, rec.connection_alias, rec.connectionAlias]
    .map((v) => sanitizeOtherAppAccountRef(v, target))
    .find(Boolean);
  const fallbackId = !caId
    ? [rec.connected_account_id, rec.connectedAccountId, rec.active_connection_id, rec.id]
        .map((v) => sanitizeOtherAppAccountRef(v, target))
        .find(Boolean)
    : undefined;
  return { display: alias ?? caId ?? fallbackId, caId, alias };
}

// A pending sign-in or a failed lookup is neither a verified account nor a reason to start OAuth.
function unresolvedAccount(record: Record<string, unknown>): boolean {
  const flags = connectionFlags(record);
  return record.successful === false || hasRealError(record.error) || (flags.includes(false) && flags.includes(true)) ||
    [record.status, record.connection_status, record.connectionStatus, record.state]
      .some(v => typeof v === "string" && (/^(pending|initiated|failed|error)$/i.test(v.trim()) ||
        (flags.includes(false) && OTHER_APP_ACTIVE_RE.test(v.trim()))));
}

function requiresNoAuth(record: Record<string, unknown>): boolean {
  return record.no_auth === true || record.noAuth === true || record.requires_auth === false || record.requiresAuth === false ||
    /^no_?auth$/i.test(cleanString(record.auth_scheme ?? record.authScheme) ?? "") ||
    /^(?:no_?auth(?:_?required)?|not_?required)$/i.test(cleanString(record.status) ?? "");
}

export function parseOtherAppRecordStatus(record: Record<string, unknown>): ConnectedAccount["status"] | undefined {
  if (unresolvedAccount(record)) return undefined;
  const [flag] = connectionFlags(record);
  const rawStatus = [record.status, record.connection_status, record.connectionStatus, record.state].find(
    (v): v is string => typeof v === "string",
  );
  if (flag !== undefined) {
    if (flag) return "active";
    if (rawStatus && OTHER_APP_ATTENTION_RE.test(rawStatus.trim())) return "needs-attention";
    return "inactive";
  }
  if (rawStatus !== undefined) {
    const trimmed = rawStatus.trim();
    if (OTHER_APP_ACTIVE_RE.test(trimmed)) return "active";
    if (OTHER_APP_ATTENTION_RE.test(trimmed)) return "needs-attention";
    if (OTHER_APP_INACTIVE_RE.test(trimmed)) return "inactive";
  }
  if (requiresNoAuth(record)) return "active";
  const countInfo = parseActiveCount(record);
  if (countInfo.status !== undefined) return countInfo.status;
  const msgStatus = parseStatusMessage(record.status_message) ?? parseStatusMessage(record.statusMessage) ?? parseStatusMessage(record.message);
  if (msgStatus !== undefined) return msgStatus;

  const hasRedirect = Boolean(cleanString(record.redirect_url) ?? cleanString(record.redirectUrl));
  const activeAccountId = [record.connected_account_id, record.connectedAccountId, record.active_connection_id]
    .map(cleanString)
    .find(Boolean);
  if (!hasRedirect && activeAccountId) return "active";

  const statusPriority = { inactive: 1, "needs-attention": 2, active: 3 } as const;
  let bestChild: ConnectedAccount["status"] | undefined;
  let sawEmptyList = false;
  for (const key of OTHER_APP_CONNECTION_SINGLE_KEYS) {
    const child = asRecord(record[key]);
    if (!child) continue;
    const childStatus = parseOtherAppRecordStatus(child);
    if (childStatus && (!bestChild || statusPriority[childStatus] > statusPriority[bestChild])) bestChild = childStatus;
  }
  for (const key of OTHER_APP_CONNECTION_ARRAY_KEYS) {
    const list = record[key];
    if (!Array.isArray(list)) continue;
    if (list.length === 0) {
      sawEmptyList = true;
      continue;
    }
    const isActiveList = key.toLowerCase().includes("active");
    for (const item of list) {
      if (typeof item === "string") {
        if (isActiveList && sanitizeOtherAppAccountRef(item) && !hasRedirect) {
          bestChild = "active";
        }
        continue;
      }
      const itemRec = asRecord(item);
      if (!itemRec || unresolvedAccount(itemRec)) continue;
      let itemStatus = parseOtherAppRecordStatus(itemRec);
      const itemHasRedirect = Boolean(cleanString(itemRec.redirect_url) ?? cleanString(itemRec.redirectUrl));
      if (!itemStatus && !itemHasRedirect) {
        const ref = extractRecordAccountRef(itemRec);
        if (ref.display && (isActiveList || ref.caId)) itemStatus = "active";
      }
      if (itemStatus && (!bestChild || statusPriority[itemStatus] > statusPriority[bestChild])) bestChild = itemStatus;
    }
  }
  if (bestChild) return bestChild;
  if (sawEmptyList && !hasRedirect) return "inactive";
  return undefined;
}

export interface ParsedOtherAppDetails {
  status: OtherAppStatusResult["status"];
  accounts: string[];
  accountCount?: number;
  aliasToId: Map<string, string>;
}

const OTHER_STATUS_PRIORITY = { unknown: 0, inactive: 1, "needs-attention": 2, active: 3 } as const;

function mergeParsedDetails(a: ParsedOtherAppDetails, b: ParsedOtherAppDetails): ParsedOtherAppDetails {
  const status = OTHER_STATUS_PRIORITY[b.status] > OTHER_STATUS_PRIORITY[a.status] ? b.status : a.status;
  const accounts = [...new Set([...a.accounts, ...b.accounts])].slice(0, 10);
  const aliasToId = new Map(a.aliasToId);
  for (const [k, v] of b.aliasToId) aliasToId.set(k, v);
  const rawMax = Math.max(a.accountCount ?? 0, b.accountCount ?? 0, accounts.length);
  const accountCount = rawMax > 0 ? rawMax : (a.accountCount === 0 || b.accountCount === 0 ? 0 : undefined);
  return { status, accounts, ...(accountCount !== undefined ? { accountCount } : {}), aliasToId };
}

/** Extracts connection status, non-secret account labels/IDs, and alias->ca_* mappings for a non-built-in toolkit. */
export function parseOtherAppConnectionDetails(value: unknown, toolkitId: string, requireToolkit = false): ParsedOtherAppDetails {
  const target = normalizeToolkitKey(toolkitId);
  const empty: ParsedOtherAppDetails = { status: "unknown", accounts: [], aliasToId: new Map() };
  const parsedRoot = extractJsonPayload(value);
  if (!parsedRoot || typeof parsedRoot !== "object") {
    if (typeof value === "string") {
      const lower = value.toLowerCase();
      if (lower.includes(target) || lower.includes(target.replace(/_/g, " "))) {
        const msgStatus = parseStatusMessage(value);
        if (msgStatus) return { ...empty, status: msgStatus };
      }
    }
    return empty;
  }

  const explicitToolkits = new Set<string>();
  const collectToolkits = (node: unknown, underToolkitContainer = false, inToolkitArray = false, depth = 0) => {
    if (depth > 10) return;
    if (typeof node === "string") {
      if (inToolkitArray) {
        const keyNorm = normalizeToolkitKey(node);
        if (validToolkit(keyNorm)) explicitToolkits.add(keyNorm);
      } else if (STRINGIFIED_JSON_KEYS.size && (node.includes("{") || node.includes("["))) {
        const nestedJson = extractJsonPayload(node);
        if (nestedJson && typeof nestedJson === "object") collectToolkits(nestedJson, underToolkitContainer, false, depth + 1);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) collectToolkits(item, underToolkitContainer, inToolkitArray, depth + 1);
      return;
    }
    const rec = asRecord(node);
    if (!rec) return;
    if (rec.successful === false || hasRealError(rec.error)) return;
    const toolkitObj = asRecord(rec.toolkit);
    for (const raw of [rec.toolkit, toolkitObj?.slug, rec.toolkit_slug, rec.toolkitSlug]) {
      const cleaned = cleanString(raw);
      if (cleaned) explicitToolkits.add(normalizeToolkitKey(cleaned));
    }
    for (const [key, child] of Object.entries(rec)) {
      if (PROFILE_KEYS.has(key)) continue;
      if (typeof child === "string" && STRINGIFIED_JSON_KEYS.has(key) && (child.includes("{") || child.includes("["))) {
        const parsed = extractJsonPayload(child);
        if (parsed && typeof parsed === "object") collectToolkits(parsed, TOOLKIT_CONTAINER_KEYS.has(key), false, depth + 1);
        continue;
      }
      if (OTHER_APP_TOOLKIT_ARRAY_KEYS.has(key) && Array.isArray(child)) {
        collectToolkits(child, true, true, depth + 1);
        continue;
      }
      if (underToolkitContainer && child && typeof child === "object" && !Array.isArray(child)) {
        const keyNorm = normalizeToolkitKey(key);
        if (validToolkit(keyNorm)) explicitToolkits.add(keyNorm);
      }
      collectToolkits(child, TOOLKIT_CONTAINER_KEYS.has(key), false, depth + 1);
    }
  };
  collectToolkits(parsedRoot);
  const singleUnknownToolkit = !requireToolkit && explicitToolkits.size === 0;

  let best: OtherAppStatusResult["status"] = "unknown";
  let incomplete = false;
  const accounts = new Set<string>();
  const aliasToId = new Map<string, string>();
  let observedCount: number | undefined;
  const upgrade = (next: OtherAppStatusResult["status"]) => {
    if (OTHER_STATUS_PRIORITY[next] > OTHER_STATUS_PRIORITY[best]) best = next;
  };
  const addAccountRef = (ref: { display?: string; caId?: string; alias?: string }) => {
    if (ref.display && accounts.size < 10) accounts.add(ref.display);
    if (ref.alias && ref.caId) aliasToId.set(ref.alias.toLowerCase(), ref.caId);
  };

  const visit = (node: unknown, inheritedMatch = false, underToolkitContainer = false, arrayKey?: string, depth = 0) => {
    if (depth > 12) return;
    if (typeof node === "string") {
      if (inheritedMatch && arrayKey && OTHER_APP_CONNECTION_ARRAY_KEYS.has(arrayKey) && arrayKey.toLowerCase().includes("active")) {
        const ref = sanitizeOtherAppAccountRef(node, target);
        if (ref) {
          addAccountRef({ display: ref, alias: COMPOSIO_ACCOUNT_ID_RE.test(ref) ? undefined : ref, caId: COMPOSIO_ACCOUNT_ID_RE.test(ref) ? ref : undefined });
          upgrade("active");
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, inheritedMatch, underToolkitContainer, arrayKey, depth + 1);
      return;
    }
    const rec = asRecord(node);
    if (!rec) return;
    const toolkitObj = asRecord(rec.toolkit);
    const primarySlugs = [rec.toolkit, toolkitObj?.slug, rec.toolkit_slug, rec.toolkitSlug]
      .map(cleanString)
      .filter((v): v is string => Boolean(v))
      .map(normalizeToolkitKey);

    let matchesHere = false;
    if (primarySlugs.length > 0) {
      matchesHere = primarySlugs.includes(target);
    } else if (inheritedMatch) {
      matchesHere = true;
    } else {
      const secondarySlugs = [rec.slug, rec.app, rec.app_name, rec.appName]
        .map(cleanString)
        .filter((v): v is string => Boolean(v))
        .map(normalizeToolkitKey);
      matchesHere = secondarySlugs.includes(target) || (secondarySlugs.length === 0 && singleUnknownToolkit);
    }

    if (unresolvedAccount(rec)) {
      if (matchesHere) incomplete = true;
      return;
    }
    if (matchesHere) {
      incomplete ||= rec.has_more === true || Boolean(cleanString(rec.next_cursor) ?? cleanString(rec.nextCursor));
      // A paused account is an existing enrollment. A zero active count alone
      // must not turn its repair into a new sign-in.
      if ([...OTHER_APP_CONNECTION_ARRAY_KEYS].some(k => Array.isArray(rec[k]) && rec[k].length) ||
          [...OTHER_APP_CONNECTION_SINGLE_KEYS].some(k => asRecord(rec[k]))) {
        upgrade("needs-attention");
      }
      const parsed = parseOtherAppRecordStatus(rec);
      if (parsed) upgrade(parsed);
      const countInfo = parseActiveCount(rec);
      if (countInfo.count !== undefined) {
        observedCount = Math.max(observedCount ?? 0, countInfo.count);
      }
      const inConnArray = Boolean(arrayKey && OTHER_APP_CONNECTION_ARRAY_KEYS.has(arrayKey));
      const inActiveArray = Boolean(arrayKey && OTHER_APP_CONNECTION_ARRAY_KEYS.has(arrayKey) && arrayKey.toLowerCase().includes("active"));
      const isSingleConn = Boolean(arrayKey && OTHER_APP_CONNECTION_SINGLE_KEYS.has(arrayKey));
      const ref = extractRecordAccountRef(rec, target);
      if (parsed === "inactive" && ref.display) upgrade("needs-attention");
      const hasRedirect = Boolean(cleanString(rec.redirect_url) ?? cleanString(rec.redirectUrl));
      const activeItem = parsed === "active" || (!parsed && !hasRedirect && Boolean(ref.display) && (inActiveArray || (inConnArray && Boolean(ref.caId)) || isSingleConn));
      if (activeItem && ref.display) {
        addAccountRef(ref);
        upgrade("active");
      }
    }

    for (const [key, child] of Object.entries(rec)) {
      if (PROFILE_KEYS.has(key)) continue;
      if (typeof child === "string" && STRINGIFIED_JSON_KEYS.has(key) && (child.includes("{") || child.includes("["))) {
        const nested = extractJsonPayload(child);
        if (nested && typeof nested === "object") {
          visit(nested, matchesHere, TOOLKIT_CONTAINER_KEYS.has(key), undefined, depth + 1);
          continue;
        }
      }
      if (OTHER_APP_TOOLKIT_ARRAY_KEYS.has(key) && Array.isArray(child)) {
        if (child.some((el) => typeof el === "string" && normalizeToolkitKey(el) === target)) {
          upgrade("active");
        }
        continue;
      }
      const keyIsToolkitMatch = (underToolkitContainer || TOOLKIT_CONTAINER_KEYS.has(key)) && normalizeToolkitKey(key) === target;
      const childInherited = keyIsToolkitMatch ? true : matchesHere;
      const nextArrayKey = Array.isArray(child) || OTHER_APP_CONNECTION_SINGLE_KEYS.has(key) ? key : undefined;
      visit(child, childInherited, TOOLKIT_CONTAINER_KEYS.has(key), nextArrayKey, depth + 1);
    }
  };

  visit(parsedRoot);
  if (incomplete && OTHER_STATUS_PRIORITY[best] < OTHER_STATUS_PRIORITY.active) return empty;
  const accountList = [...accounts];
  const accountCount = accountList.length
    ? Math.max(observedCount ?? 0, accountList.length)
    : observedCount;
  return {
    status: best,
    accounts: accountList,
    ...(accountCount !== undefined ? { accountCount } : {}),
    aliasToId,
  };
}

/** Reads the connection status of a non-built-in Composio toolkit out of a Composio response. */
export function parseOtherAppConnectionStatus(value: unknown, toolkitId: string): OtherAppStatusResult["status"] {
  return parseOtherAppConnectionDetails(value, toolkitId).status;
}

/** LIST reports "initiated" even before the first ADD. This means no account
 * only for a complete, empty inventory belonging to the requested toolkit. */
function listedOtherApps(ids: string[], structured: unknown, text: string): Map<string, ParsedOtherAppDetails> {
  const found = new Map<string, ParsedOtherAppDetails>();
  const payload = asRecord(structured);
  const root = asRecord(extractJsonPayload((payload && Object.keys(payload).length) || typeof structured === "string" ? structured : text));
  const data = asRecord(root?.data) ?? root;
  const results = asRecord(data?.results);
  const incomplete = (record: Record<string, unknown>) => record.successful === false || hasRealError(record.error) ||
    record.has_more === true || cleanString(record.next_cursor) || cleanString(record.nextCursor);
  if (!root || !data || !results || incomplete(root) || incomplete(data)) return found;
  for (const id of ids) {
    const row = asRecord(results[id]);
    if (!row || (row.toolkit !== id && asRecord(row.toolkit)?.slug !== id) || incomplete(row)) continue;
    if (requiresNoAuth(row) && (row.accounts === undefined || (Array.isArray(row.accounts) && !row.accounts.length))) {
      if (parseOtherAppRecordStatus(row) === "active") found.set(id, { status: "active", accounts: [], aliasToId: new Map() });
      continue;
    }
    if (!Array.isArray(row.accounts)) continue;
    if (!row.accounts.length) {
      const status = cleanString(row.status)?.toLowerCase();
      if (status !== "initiated" && status !== "inactive" && status !== "not_connected") continue;
      const details = asRecord(row.connection_details);
      if (connectionFlags(row).includes(true) || parseActiveCount(row).count || row.redirect_url || row.redirectUrl ||
          extractRecordAccountRef(row, id).display || (row.connection_details && (!details || Object.keys(details).length)) ||
          [...OTHER_APP_CONNECTION_SINGLE_KEYS, ...OTHER_APP_CONNECTION_ARRAY_KEYS].some(key =>
            row[key] && (!Array.isArray(row[key]) || row[key].length))) continue;
      found.set(id, { status: "inactive", accounts: [], aliasToId: new Map() });
      continue;
    }
    if (row.accounts.some(item => {
      const account = asRecord(item);
      return !account || incomplete(account) || (account.toolkit && account.toolkit !== id && asRecord(account.toolkit)?.slug !== id);
    })) continue;
    const details = parseOtherAppConnectionDetails(row, id, true);
    if (details.status === "active" && !details.accounts.length) continue;
    found.set(id, details);
  }
  return found;
}

interface ObservedOtherAppEntry {
  gen: number;
  result: OtherAppStatusResult;
  aliasToId: Map<string, string>;
}

const observedOtherApps = new Map<string, Map<string, ObservedOtherAppEntry>>();
const otherAppEpochs = new Map<string, Map<string, number>>();
const otherAppGlobalEpochs = new Map<string, number>();

export function resetObservedOtherAppsForUser(userId: string): void {
  bumpOtherAppEpoch(userId);
  observedOtherApps.delete(userId);
}

function otherAppEpoch(userId: string, id: string): string {
  return `${otherAppGlobalEpochs.get(userId) ?? 0}:${otherAppEpochs.get(userId)?.get(id) ?? 0}`;
}

function bumpOtherAppEpoch(userId: string, id?: string): void {
  if (id === undefined) {
    otherAppGlobalEpochs.set(userId, (otherAppGlobalEpochs.get(userId) ?? 0) + 1);
    otherAppEpochs.delete(userId);
    return;
  }
  let bucket = otherAppEpochs.get(userId);
  if (!bucket) {
    bucket = new Map();
    otherAppEpochs.set(userId, bucket);
  }
  bucket.set(id, (bucket.get(id) ?? 0) + 1);
}

function pruneObserved(userId: string): Map<string, ObservedOtherAppEntry> {
  const gen = generation(userId);
  let bucket = observedOtherApps.get(userId);
  if (!bucket) {
    bucket = new Map();
    observedOtherApps.set(userId, bucket);
    return bucket;
  }
  for (const [k, entry] of bucket) {
    if (entry.gen !== gen) bucket.delete(k);
  }
  return bucket;
}

function sameStringArray(a?: readonly string[], b?: readonly string[]): boolean {
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function sameObservedEntry(prev: ObservedOtherAppEntry | undefined, next: ObservedOtherAppEntry): boolean {
  if (!prev || prev.gen !== next.gen) return false;
  if (
    prev.result.status !== next.result.status ||
    prev.result.connected !== next.result.connected ||
    prev.result.accountCount !== next.result.accountCount ||
    !sameStringArray(prev.result.accounts, next.result.accounts)
  ) {
    return false;
  }
  if (prev.aliasToId.size !== next.aliasToId.size) return false;
  for (const [k, v] of next.aliasToId) {
    if (prev.aliasToId.get(k) !== v) return false;
  }
  return true;
}

/** Returns non-secret live connection statuses observed during the current Composio sign-in. */
export function getObservedOtherAppStatuses(userId: string): Record<string, OtherAppStatusResult> {
  if (!connectSignedIn()) return {};
  const bucket = pruneObserved(userId);
  const out: Record<string, OtherAppStatusResult> = {};
  for (const [id, entry] of bucket) {
    if (entry.result.status === "unknown") continue;
    out[id] = {
      id: entry.result.id,
      connected: entry.result.connected,
      status: entry.result.status,
      ...(entry.result.accountCount !== undefined ? { accountCount: entry.result.accountCount } : {}),
      ...(entry.result.accounts?.length ? { accounts: [...entry.result.accounts] } : {}),
    };
  }
  return out;
}

/** Returns any observed alias -> ca_* mapping for an unlisted Other app. */
export function observedOtherAppAccountMap(userId: string, toolkitId: string): ReadonlyMap<string, string> | undefined {
  if (!connectSignedIn()) return undefined;
  const id = normalizeToolkitKey(toolkitId);
  const entry = pruneObserved(userId).get(id);
  return entry && entry.aliasToId.size > 0 ? entry.aliasToId : undefined;
}

function sanitizeObservedStatus(result: OtherAppStatusResult): OtherAppStatusResult {
  const target = normalizeToolkitKey(result.id);
  const cleanAccounts = (result.accounts ?? [])
    .map((a) => sanitizeOtherAppAccountRef(a, target))
    .filter((a): a is string => Boolean(a))
    .slice(0, 10);
  const accountCount = cleanAccounts.length
    ? Math.max(result.accountCount ?? 0, cleanAccounts.length)
    : typeof result.accountCount === "number" && Number.isFinite(result.accountCount) && result.accountCount >= 0
      ? Math.floor(result.accountCount)
      : undefined;
  return {
    id: target,
    connected: result.status === "active",
    status: result.status,
    ...(accountCount !== undefined ? { accountCount } : {}),
    ...(cleanAccounts.length ? { accounts: cleanAccounts } : {}),
  };
}

function recordObservedOtherAppStatus(
  userId: string,
  result: OtherAppStatusResult,
  aliasToId?: ReadonlyMap<string, string>,
  skipEmit = false,
): boolean {
  if (result.status === "unknown") return false;
  const sanitized = sanitizeObservedStatus(result);
  const bucket = pruneObserved(userId);
  const nextAlias = new Map<string, string>();
  if (aliasToId) {
    for (const [k, v] of aliasToId) {
      if (OTHER_APP_ACCOUNT_ALIAS_RE.test(k) && COMPOSIO_ACCOUNT_ID_RE.test(v)) {
        nextAlias.set(k.toLowerCase(), v);
      }
    }
  }
  const prev = bucket.get(sanitized.id);
  // Preserve previously observed account list/count when a subsequent active ping lacks per-account detail.
  if (
    sanitized.status === "active" &&
    prev?.result.status === "active" &&
    (!sanitized.accounts?.length && prev.result.accounts?.length)
  ) {
    sanitized.accounts = [...prev.result.accounts];
    sanitized.accountCount = Math.max(sanitized.accountCount ?? 0, prev.result.accountCount ?? 0, prev.result.accounts.length);
  }
  if (sanitized.status === "active" && prev?.result.status === "active" && prev.aliasToId.size && !nextAlias.size) {
    for (const [k, v] of prev.aliasToId) nextAlias.set(k, v);
  }
  const entry: ObservedOtherAppEntry = { gen: generation(userId), result: sanitized, aliasToId: nextAlias };
  if (sameObservedEntry(prev, entry)) return false;
  bucket.set(sanitized.id, entry);
  if (!skipEmit && connectSignedIn()) {
    emit(userId, { type: "otherAppStatuses", statuses: getObservedOtherAppStatuses(userId) });
  }
  return true;
}

function collectNonBuiltInToolkits(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 8 || !value) return;
  if (typeof value === "string") {
    const parsed = extractJsonPayload(value);
    if (parsed && typeof parsed === "object") collectNonBuiltInToolkits(parsed, out, depth + 1);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNonBuiltInToolkits(item, out, depth + 1);
    return;
  }
  const rec = asRecord(value);
  if (!rec) return;
  if (rec.successful === false || hasRealError(rec.error)) return;
  const toolkitObj = asRecord(rec.toolkit);
  for (const raw of [rec.toolkit, toolkitObj?.slug, rec.toolkit_slug, rec.toolkitSlug]) {
    const cleaned = cleanString(raw)?.toLowerCase();
    if (cleaned && validToolkit(cleaned) && !isBuiltInToolkit(cleaned) && cleaned !== "unknown" && cleaned !== "composio" && cleaned !== "composio_search") {
      out.add(cleaned);
    }
  }
  for (const [key, child] of Object.entries(rec)) {
    if (PROFILE_KEYS.has(key)) continue;
    if (key === "results" && asRecord(child)) {
      for (const resultKey of Object.keys(child as Record<string, unknown>)) {
        const cleaned = resultKey.trim().toLowerCase();
        if (validToolkit(cleaned) && !isBuiltInToolkit(cleaned) && cleaned !== "unknown" && cleaned !== "composio" && cleaned !== "composio_search") {
          out.add(cleaned);
        }
      }
    }
    if (OTHER_APP_TOOLKIT_ARRAY_KEYS.has(key) && Array.isArray(child)) {
      for (const item of child) {
        const cleaned = cleanString(item)?.toLowerCase();
        if (cleaned && validToolkit(cleaned) && !isBuiltInToolkit(cleaned) && cleaned !== "unknown" && cleaned !== "composio" && cleaned !== "composio_search") {
          out.add(cleaned);
        }
      }
    }
    collectNonBuiltInToolkits(child, out, depth + 1);
  }
}

/** Observes non-secret connection states for unlisted Composio apps from any Composio tool response and broadcasts updates. */
export function observeOtherAppConnections(
  userId: string,
  structured: unknown,
  text?: string,
  options?: { skipEmit?: boolean; skipIds?: ReadonlySet<string> },
): boolean {
  const candidates = new Set<string>();
  const offOrSkipped = new Set<string>(options?.skipIds);
  for (const app of user(userId).otherApps) {
    if (app.access === "off") {
      offOrSkipped.add(app.id);
      continue;
    }
    if (!offOrSkipped.has(app.id) && validToolkit(app.id) && !isBuiltInToolkit(app.id) && app.id !== "composio_search") {
      candidates.add(app.id);
    }
  }
  const providerToolkits = new Set<string>();
  collectNonBuiltInToolkits(structured, providerToolkits);
  if (text) collectNonBuiltInToolkits(text, providerToolkits);
  for (const id of providerToolkits) {
    if (offOrSkipped.has(id)) continue;
    recordVerifiedToolkit(userId, id);
    candidates.add(id);
  }
  if (!candidates.size) return false;

  let changed = false;
  for (const id of candidates) {
    const fromStructured = parseOtherAppConnectionDetails(structured, id);
    const fromText = text ? parseOtherAppConnectionDetails(text, id) : { status: "unknown" as const, accounts: [], aliasToId: new Map<string, string>() };
    const merged = mergeParsedDetails(fromStructured, fromText);
    if (merged.status !== "unknown") {
      const updated = recordObservedOtherAppStatus(
        userId,
        {
          id,
          connected: merged.status === "active",
          status: merged.status,
          ...(merged.accountCount !== undefined ? { accountCount: merged.accountCount } : {}),
          ...(merged.accounts.length ? { accounts: merged.accounts } : {}),
        },
        merged.aliasToId,
        true,
      );
      if (updated) changed = true;
    }
  }
  if (changed && !options?.skipEmit && connectSignedIn()) {
    emit(userId, { type: "otherAppStatuses", statuses: getObservedOtherAppStatuses(userId) });
  }
  return changed;
}

export interface ComposioOtherAppDeps {
  listTools?: typeof listComposioTools;
  callTool?: typeof callComposioTool;
  /** Legacy callers may send these flags. Status is always read-only, and Connect never forces enrollment. */
  reinitiate?: boolean;
  readOnly?: boolean;
  /** A chat connection check only discloses the requested toolkit slugs. */
  toolkitIdsOnly?: boolean;
}

/** Starts connecting an unlisted Composio app and returns the Composio consent page URL (or connected state). */
export async function startConnectOtherApp(
  userId: string,
  rawToolkit: string,
  deps?: ComposioOtherAppDeps,
): Promise<OtherAppConnectResult> {
  const id = validateOtherToolkitId(rawToolkit);
  const startGen = generation(userId);
  const startEpoch = otherAppEpoch(userId, id);
  const isStaleOrOff = () =>
    isResetting() ||
    generation(userId) !== startGen ||
    otherAppEpoch(userId, id) !== startEpoch ||
    user(userId).otherApps.some((a) => a.id === id && a.access === "off");

  // Reuse the same tool schema for discovery and sign-in. Do not allow a second
  // asynchronous catalog lookup to invalidate the preflight.
  const tools = await (deps?.listTools ?? listComposioTools)();
  if (isStaleOrOff()) throw new Error("This app was removed or Composio sign-in changed. Try again.");
  const live = await checkOtherAppStatus(userId, id, { listTools: async () => tools, callTool: deps?.callTool }).catch(() => null);
  if (isStaleOrOff()) throw new Error("This app was removed or Composio sign-in changed. Try again.");
  if (live?.status === "active") {
    return {
      id,
      connected: true,
      redirectUrl: "",
      ...(live.accountCount !== undefined ? { accountCount: live.accountCount } : {}),
      ...(live.accounts?.length ? { accounts: live.accounts } : {}),
    };
  }
  // Use Composio to repair existing accounts or resolve inconclusive discovery.
  // Only an explicit report of no accounts can start the first sign-in.
  if (live?.status !== "inactive" || (live.accountCount ?? 0) > 0) {
    return { id, connected: false, redirectUrl: CONNECT_DASHBOARD, viaDashboard: true };
  }

  const manage = tools.find((t) => t.name === "COMPOSIO_MANAGE_CONNECTIONS");
  if (!manage) throw new Error("Composio did not offer a way to connect apps. Try again in a moment.");
  const args = manageArgs(manage, [id]);
  if (!args.toolkits && !args.toolkit && !args.apps) return { id, connected: false, redirectUrl: CONNECT_DASHBOARD, viaDashboard: true };
  const { structured, text } = await (deps?.callTool ?? callComposioTool)(
    manage.name,
    args,
  );
  if (isStaleOrOff()) throw new Error("This app was removed or Composio sign-in changed. Try again.");
  const appNames = new Map<AppId, string>();
  const links = consentLinks([structured, text], appNames, [id]);
  const requireToolkit = supportsToolkitAction(manage, "add");
  const details = mergeParsedDetails(
    parseOtherAppConnectionDetails(structured, id, requireToolkit),
    text ? parseOtherAppConnectionDetails(text, id, requireToolkit) : { status: "unknown", accounts: [], aliasToId: new Map() },
  );
  const err = extractResponseError(structured) ?? (text ? extractResponseError(text) : undefined);
  if (err && !links.length && details.status !== "active") {
    throw new Error(err);
  }
  recordVerifiedToolkit(userId, id);
  if (details.status === "active") {
    recordObservedOtherAppStatus(
      userId,
      {
        id,
        connected: true,
        status: "active",
        ...(details.accountCount !== undefined ? { accountCount: details.accountCount } : {}),
        ...(details.accounts.length ? { accounts: details.accounts } : {}),
      },
      details.aliasToId,
    );
    return {
      id,
      connected: true,
      redirectUrl: "",
      ...(details.accountCount !== undefined ? { accountCount: details.accountCount } : {}),
      ...(details.accounts.length ? { accounts: details.accounts } : {}),
    };
  }
  if (links[0] && details.status !== "needs-attention") {
    return { id, connected: false, redirectUrl: links[0].url };
  }
  return { id, connected: false, redirectUrl: CONNECT_DASHBOARD, viaDashboard: true };
}

function humanSearchLabel(userId: string, id: string): string {
  const savedName = user(userId).otherApps.find((a) => a.id === id)?.name?.trim();
  if (savedName && savedName.toLowerCase() !== id.replace(/_/g, " ") && savedName.toLowerCase() !== id) {
    return savedName;
  }
  const fromId = id
    .replace(/_mcp$/i, "")
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
  return fromId || id;
}

/** Both polling and the manual check must be read-only. Only Connect can initiate sign-in. */
export async function checkOtherAppStatus(
  userId: string,
  rawToolkit: string,
  deps?: ComposioOtherAppDeps,
): Promise<OtherAppStatusResult> {
  const id = validateOtherToolkitId(rawToolkit);
  const startGen = generation(userId);
  const startEpoch = otherAppEpoch(userId, id);
  const isStaleOrOff = () =>
    isResetting() ||
    generation(userId) !== startGen ||
    otherAppEpoch(userId, id) !== startEpoch ||
    user(userId).otherApps.some((a) => a.id === id && a.access === "off");
  if (isStaleOrOff()) return { id, connected: false, status: "unknown" };
  const listTools = deps?.listTools ?? listComposioTools;
  const callTool = deps?.callTool ?? callComposioTool;
  const tools = await listTools();
  if (isStaleOrOff()) return { id, connected: false, status: "unknown" };
  const manage = tools.find((t) => t.name === "COMPOSIO_MANAGE_CONNECTIONS");
  const search = tools.find((t) => t.name === "COMPOSIO_SEARCH_TOOLS");
  if (!manage && !search) {
    throw new Error("Composio did not offer a way to check apps. Try again in a moment.");
  }

  let bestDetails: ParsedOtherAppDetails = { status: "unknown", accounts: [], aliasToId: new Map() };
  let lastErr: string | undefined;
  const observeResult = (structured: unknown, text?: string): ParsedOtherAppDetails => {
    // A generic status from a discovery response may describe the search itself.
    const sDetails = parseOtherAppConnectionDetails(structured, id, true);
    const tDetails = text ? parseOtherAppConnectionDetails(text, id, true) : { status: "unknown" as const, accounts: [], aliasToId: new Map<string, string>() };
    bestDetails = mergeParsedDetails(bestDetails, mergeParsedDetails(sDetails, tDetails));
    const err = extractResponseError(structured) ?? (text ? extractResponseError(text) : undefined);
    if (err) lastErr ??= err;
    return bestDetails;
  };
  const buildResult = (details: ParsedOtherAppDetails): OtherAppStatusResult => {
    const count = details.accounts.length
      ? Math.max(details.accountCount ?? 0, details.accounts.length)
      : details.accountCount;
    return {
      id,
      connected: details.status === "active",
      status: details.status,
      ...(details.accounts.length ? { accounts: details.accounts } : {}),
      ...(count !== undefined ? { accountCount: count } : {}),
    };
  };

  const explicitListArgs = manage ? listArgsFor(manage, [id]) : null;
  const toolkitList = manage && supportsToolkitAction(manage, "list");
  if (manage && explicitListArgs) {
    const { structured, text } = await callTool(manage.name, explicitListArgs);
    if (isStaleOrOff()) return { id, connected: false, status: "unknown" };
    if (toolkitList) {
      bestDetails = listedOtherApps([id], structured, text).get(id) ?? bestDetails;
      lastErr = extractResponseError(structured) ?? extractResponseError(text);
    } else {
      observeResult(structured, text);
    }
  }

  // Tool search can describe recommendations or stale accounts. It must not
  // override an authoritative inventory or turn a failed LIST into an ADD.
  if (search && !toolkitList && bestDetails.status !== "active") {
    const searchProps = propsOf(search);
    const labels = [humanSearchLabel(userId, id), id];
    const queries: { use_case: string }[] = [];
    const seenTerms = new Set<string>();
    for (const label of labels) {
      const key = label.trim().toLowerCase();
      if (!key || seenTerms.has(key)) continue;
      seenTerms.add(key);
      queries.push({ use_case: `Find tools for ${label}` });
    }
    const { structured, text } = await callTool(search.name, {
      queries,
      ...("toolkits" in searchProps ? { toolkits: [id] } : {}),
      session: { generate_id: true },
    });
    if (isStaleOrOff()) return { id, connected: false, status: "unknown" };
    const observed = observeResult(structured, text);
    if (observed.status === "active") {
      recordVerifiedToolkit(userId, id);
      const res = buildResult(observed);
      recordObservedOtherAppStatus(userId, res, observed.aliasToId);
      return res;
    }
  }

  if (isStaleOrOff()) return { id, connected: false, status: "unknown" };
  if (bestDetails.status === "unknown" && lastErr) {
    throw new Error(lastErr);
  }
  const finalResult = buildResult(bestDetails);
  if (bestDetails.status !== "unknown") {
    recordVerifiedToolkit(userId, id);
    recordObservedOtherAppStatus(userId, finalResult, bestDetails.aliasToId);
  }
  return finalResult;
}

/** Clears any cached live status for a removed Other app and broadcasts the updated status map. */
export function clearObservedOtherAppStatus(userId: string, rawToolkit: string): void {
  const id = normalizeToolkitKey(rawToolkit);
  if (!validToolkit(id)) return;
  bumpOtherAppEpoch(userId, id);
  const deleted = pruneObserved(userId).delete(id);
  const known = user(userId).knownComposioToolkits;
  let removedKnown = false;
  if (known) {
    for (let i = known.length - 1; i >= 0; i--) {
      if (known[i]?.toLowerCase() === id) {
        known.splice(i, 1);
        removedKnown = true;
      }
    }
  }
  if (removedKnown) save();
  if (deleted && connectSignedIn()) {
    emit(userId, { type: "otherAppStatuses", statuses: getObservedOtherAppStatuses(userId) });
  }
}

/** Queries Composio across up to 100 unlisted Other apps in bounded batches and emits status updates once. */
export async function checkOtherAppStatuses(
  userId: string,
  rawToolkits: readonly string[],
  deps?: ComposioOtherAppDeps,
): Promise<Record<string, OtherAppStatusResult>> {
  const validIds: string[] = [];
  const seenIds = new Set<string>();
  for (const raw of rawToolkits) {
    if (validIds.length >= 100) break;
    let id: string;
    try {
      id = validateOtherToolkitId(raw);
    } catch {
      continue;
    }
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    validIds.push(id);
  }
  if (!validIds.length) return {};

  const startGen = generation(userId);
  const startEpochs = new Map(validIds.map((id) => [id, otherAppEpoch(userId, id)]));
  const isStaleOrOff = (id: string) =>
    isResetting() ||
    generation(userId) !== startGen ||
    otherAppEpoch(userId, id) !== startEpochs.get(id) ||
    user(userId).otherApps.some((a) => a.id === id && a.access === "off");

  const listTools = deps?.listTools ?? listComposioTools;
  const callTool = deps?.callTool ?? callComposioTool;
  const tools = await listTools();
  const manage = tools.find((t) => t.name === "COMPOSIO_MANAGE_CONNECTIONS");
  const search = tools.find((t) => t.name === "COMPOSIO_SEARCH_TOOLS");
  if (!manage && !search) {
    throw new Error("Composio did not offer a way to check apps. Try again in a moment.");
  }

  const bestById = new Map<string, ParsedOtherAppDetails>(
    validIds.map((id) => [id, { status: "unknown", accounts: [], aliasToId: new Map<string, string>() }]),
  );
  let anyChanged = false;
  let firstError: string | undefined;

  const observeResponse = (ids: readonly string[], structured: unknown, text?: string) => {
    const skipIds = new Set(validIds.filter(isStaleOrOff));
    if (observeOtherAppConnections(userId, structured, text, { skipEmit: true, skipIds })) anyChanged = true;
    const err = extractResponseError(structured) ?? (text ? extractResponseError(text) : undefined);
    if (err) firstError ??= err;
    for (const id of ids) {
      if (isStaleOrOff(id)) continue;
      const sDetails = parseOtherAppConnectionDetails(structured, id);
      const tDetails = text ? parseOtherAppConnectionDetails(text, id) : { status: "unknown" as const, accounts: [], aliasToId: new Map<string, string>() };
      bestById.set(id, mergeParsedDetails(bestById.get(id)!, mergeParsedDetails(sDetails, tDetails)));
    }
  };

  const buildResult = (id: string, details: ParsedOtherAppDetails): OtherAppStatusResult => {
    const count = details.accounts.length
      ? Math.max(details.accountCount ?? 0, details.accounts.length)
      : details.accountCount;
    return {
      id,
      connected: details.status === "active",
      status: details.status,
      ...(details.accounts.length ? { accounts: details.accounts } : {}),
      ...(count !== undefined ? { accountCount: count } : {}),
    };
  };

  const initialActive = validIds.filter((id) => !isStaleOrOff(id));
  const explicitListArgs = manage && initialActive.length ? listArgsFor(manage, initialActive) : null;
  const toolkitList = manage && supportsToolkitAction(manage, "list");
  if (manage && explicitListArgs) {
    const { structured, text } = await callTool(manage.name, explicitListArgs);
    if (toolkitList) {
      for (const [id, details] of listedOtherApps(initialActive, structured, text)) bestById.set(id, details);
      firstError = extractResponseError(structured) ?? extractResponseError(text);
    } else {
      observeResponse(initialActive, structured, text);
    }
  }

  const remainingForSearch = validIds.filter((id) => !isStaleOrOff(id) && bestById.get(id)!.status !== "active");
  if (search && !toolkitList && remainingForSearch.length) {
    const searchProps = propsOf(search);
    const chunks: string[][] = [];
    for (let i = 0; i < remainingForSearch.length; i += 4) {
      chunks.push(remainingForSearch.slice(i, i + 4));
    }
    for (let i = 0; i < chunks.length; i += 2) {
      await Promise.all(
        chunks.slice(i, i + 2).map(async (chunk) => {
          const liveChunk = chunk.filter((id) => !isStaleOrOff(id));
          if (!liveChunk.length) return;
          const queries: { use_case: string }[] = [];
          const seenTerms = new Set<string>();
          for (const id of liveChunk) {
            for (const label of deps?.toolkitIdsOnly ? [id] : [humanSearchLabel(userId, id), id]) {
              const key = label.trim().toLowerCase();
              if (!key || seenTerms.has(key)) continue;
              seenTerms.add(key);
              queries.push({ use_case: `Find tools for ${label}` });
            }
          }
          const { structured, text } = await callTool(search.name, {
            queries,
            ...("toolkits" in searchProps ? { toolkits: liveChunk } : {}),
            session: { generate_id: true },
          });
          observeResponse(liveChunk, structured, text);
        }),
      );
    }
  }

  const results: Record<string, OtherAppStatusResult> = {};
  let allUnknown = true;
  for (const id of validIds) {
    if (isStaleOrOff(id)) {
      results[id] = { id, connected: false, status: "unknown" };
      continue;
    }
    const details = bestById.get(id)!;
    if (details.status !== "unknown") {
      allUnknown = false;
      recordVerifiedToolkit(userId, id);
    }
    const res = buildResult(id, details);
    results[id] = res;
    if (details.status !== "unknown") {
      if (recordObservedOtherAppStatus(userId, res, details.aliasToId, true)) anyChanged = true;
    }
  }
  if (allUnknown && firstError && validIds.some((id) => !isStaleOrOff(id))) {
    throw new Error(firstError);
  }
  if (anyChanged && connectSignedIn()) {
    emit(userId, { type: "otherAppStatuses", statuses: getObservedOtherAppStatuses(userId) });
  }
  return results;
}

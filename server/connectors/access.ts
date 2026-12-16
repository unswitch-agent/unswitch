import { message } from "../../shared/messages.ts";
import { displayOtherAppName, formatOtherAppName } from "../../shared/format.ts";
import { commitPermission } from "../store/permission-commit.ts";
import { clearScheduledAccess } from "../schedules/connectors.ts";
import { hasOtherAppChatGrant, revokeOtherAppChatGrants } from "./read-policy.ts";
import { documentBatchPolicy } from "./composio/document-contract.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { parameterCoverage, invalidParameterFields } from "./composio/parameters.ts";
import { hostedChangeScopes } from "./composio/sensitive-changes.ts";
import { publishesSensitiveChange, type SensitiveScope } from "../../shared/sensitive-changes.ts";
import type { SensitiveGrant } from "../../shared/types.ts";
import { changeAllowedWithoutReview, sensitiveDecision } from "../../shared/standing-grants.ts";
// What the assistant may do in each connected app, decided one action at a time.
//
// Every app has an access level the person chooses:
//   "read"   look only. Anything that would change something is refused.
//   "ask"    look freely, and ask before anything that changes something (the default).
//   "write"  ordinary edits run without asking. Sensitive effects have separate account rules.
// Under "ask", the person can tick "don't ask again" for one kind of action in one app.
//
// Rules:
// - Built-in provider operations have declared effects. An unclassified native tool cannot use
//   read-only access or a standing grant. Its name alone cannot authorize execution.
// - For a listed provider, only a declared read may use read access. For other providers,
//   the conservative name classifier supplies a review category; custom MCP calls also pass
//   through their mandatory unverified-tool gate.
// - Each action in a request is judged on its own, against its own app. One permission never
//   covers another app or another kind of action in the same request.
// - Lasting changes need individual approval unless every effect is covered by an explicit sensitive-change grant.
// - Apps in the person's Composio account without a dedicated UI page are tracked by name,
//   start at "ask", and never get "don't ask again". A read in one of them asks first once the
//   chat holds private data from somewhere else, because the request itself could carry it out.

import { effectiveAccountScope, hasAlternateAccount, unsupportedDeliveryDetail, catalogEffect, routineReadArgument, scopedGmailQuery } from "./composio/operations.ts";
import { brandCopy } from "../../shared/brand.ts";
import type { AccessLevel, ActionKind, AppId, DisclosurePolicy, OtherApp } from "../../shared/types.ts";
import { emit, flushIfDirty, user } from "../store/db.ts";
import { isUserProvidedUrl } from "../tools/web.ts";

import { appForSlug, isBuiltInToolkit, otherAppId, toolkitForAction, toolkitPermissionScopes, validToolkit } from "./composio/toolkits.ts";
export { appForSlug, otherAppId, TOOLKIT } from "./composio/toolkits.ts";
import { decideWebDestination } from "../security/web-policy.ts";

import { isComposioControlSlug } from "./composio/operations.ts";
export { isComposioControlSlug };

/** Qualifies a source with a concrete connected account ID when known, isolating multi-account access. */
export function sourceForAccount(source: string, accountId?: string): string {
  const clean = accountId?.trim();
  return clean ? `${source}:${clean}` : source;
}

/** Extracts the Other-app toolkit id from a source string such as `"other:mercury_mcp"` or `"other:mercury_mcp:acct_1"`. */
export function otherAppIdFromSource(source: string): string | undefined {
  if (!source.startsWith("other:")) return undefined;
  const id = source.slice(6).split(/[:/]/)[0]?.trim();
  return id || undefined;
}

/** Where the data an action reads comes from, for tracking what a chat has seen. */
export function sourceForSlug(slug: string, accountId?: string, known?: readonly string[], args: Record<string, unknown> = {}): string {
  const app = appForSlug(slug, known);
  const source = sourceForAccount(app ?? `other:${otherAppId(slug, known)}`, accountId);
  const mailbox = effectiveAccountScope(app, args);
  return mailbox && mailbox !== "me" ? `${source}/mailbox/${encodeURIComponent(mailbox)}` : source;
}

const tidy = (id: string) => formatOtherAppName(id);

// ---------- What kind of action is it ----------

const DELETE = [
  "DELETE", "DELETES", "TRASH", "TRASHES", "REMOVE", "REMOVES", "CANCEL", "CANCELS", "EMPTY", "EMPTIES",
  "PURGE", "PURGES", "REVOKE", "REVOKES", "ARCHIVE", "ARCHIVES", "CLEAR", "CLEARS", "UNSHARE", "UNSHARES",
  "DESTROY", "DESTROYS", "WIPE", "WIPES", "ERASE", "ERASES",
];
const SEND = [
  "SEND", "SENDS", "REPLY", "FORWARD", "FORWARDS", "POST", "PUBLISH", "PUBLISHES",
  "SCHEDULE", "SCHEDULES", "BROADCAST", "BROADCASTS", "NOTIFY", "NOTIFIES",
];
const SHARE = ["SHARE", "SHARING", "GRANT", "GRANTS", "TRANSFER", "TRANSFERS"];
const SHARE_THING = ["PERMISSION", "PERMISSIONS", "COLLABORATOR", "COLLABORATORS", "LINK", "ACL", "ACCESS", "MEMBER", "MEMBERS", "PUBLIC", "ANYONE"];
const INVITE = ["INVITE", "INVITES"];
const INVITE_THING = ["ATTENDEE", "ATTENDEES", "GUEST", "GUESTS"];
/** Verbs that only read, whoever named the tool. */
const READ = ["GET", "LIST", "FIND", "SEARCH", "READ", "RETRIEVE", "DOWNLOAD", "CHECK", "LOOKUP", "COUNT", "VIEW", "SHOW", "DESCRIBE", "PREVIEW"];
const CHANGE = [
  "CREATE", "UPDATE", "PATCH", "INSERT", "ADD", "SET", "MAKE", "MODIFY", "MOVE", "COPY", "RENAME", "UPLOAD", "APPEND", "EDIT", "REPLACE", "MARK", "LABEL", "DRAFT", "IMPORT", "MERGE",
  "ENABLE", "DISABLE", "ACCEPT", "DECLINE", "RESPOND", "RSVP", "JOIN", "LEAVE", "WATCH", "STOP", "RESTORE", "UNTRASH", "STAR", "UNSTAR", "PIN", "UNPIN", "WRITE", "SAVE", "SUBMIT",
  "RUN", "EXECUTE", "EXEC", "EVAL", "SHELL", "SPAWN", "BASH", "SH", "CMD", "COMMAND", "TERMINAL", "SCRIPT", "CODE", "TRIGGER", "BATCH", "QUICK", "DUPLICATE", "COMPLETE", "REOPEN", "ASSIGN", "INVOKE",
  "KILL", "DROP", "TERMINATE", "TRUNCATE", "ALTER", "RESET", "RESTART", "REBOOT", "SHUTDOWN", "DEPLOY", "FOLLOW", "UNFOLLOW", "SUBSCRIBE", "UNSUBSCRIBE", "REREQUEST", "RERUN", "REDELIVER", "VOID", "REFUND", "CAPTURE", "CLOSE", "LOCK", "UNLOCK", "BLOCK", "UNBLOCK", "MUTE", "UNMUTE", "PAUSE", "RESUME", "CONFIRM", "DISCONNECT", "TRANSITION", "INSTALL", "UNINSTALL", "CHECKOUT", "PAY", "PURCHASE", "BUY", "SELL", "APPROVE", "REJECT", "NAVIGATE", "CLICK",
];
/** Things that keep acting after the chat is over. These always ask. */
const LASTING = [
  "FILTER", "FILTERS", "FORWARDING", "RULE", "RULES", "VACATION", "AUTOREPLY", "AUTORESPONDER", "WEBHOOK", "WEBHOOKS", "DELEGATE", "DELEGATES", "SETTINGS", "SENDAS", "SUBSCRIPTION", "SUBSCRIPTIONS", "AUTOMATION", "WORKFLOW",
  "WATCH", "ALIAS", "ALIASES", "HOOK", "HOOKS", "TRIGGER", "TRIGGERS",
];
/** Words that join two actions in one name: "find_and_kill_process" does more than find. */
const JOINERS = ["AND", "THEN", "OR", "PLUS"];

const ALL_VERBS = new Set([...DELETE, ...SEND, ...SHARE, ...INVITE, ...READ, ...CHANGE]);

/** Splits snake_case, kebab-case, camelCase, and PascalCase names into uppercase words, in order. */
function wordsOf(slug: string): string[] {
  const split = slug.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
  return split.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
}

/** The dictionary form of a verb written in the third person ("ARCHIVES", "PUBLISHES", "COPIES"), when this file knows it. */
function baseVerb(word: string): string | undefined {
  for (const candidate of [word, word.replace(/IES$/, "Y"), word.replace(/ES$/, ""), word.replace(/S$/, "")]) {
    if (ALL_VERBS.has(candidate)) return candidate;
  }
  return undefined;
}

/** Only the first action word can establish a read. */
function leadingVerb(words: string[], prefix: number): string | undefined {
  return words[prefix] && baseVerb(words[prefix]);
}

export interface NameTrust {
  /** The operation belongs to a listed provider and uses the trusted operation catalog. */
  knownApp?: boolean;
  /** How many leading words of the name are the app's own name. */
  prefix?: number;
}

/** How far to trust a Composio action's name: fully for the listed apps' toolkits, conservatively otherwise. */
export function trustForSlug(slug: string, known?: readonly string[]): NameTrust {
  const match = toolkitForAction(slug, known);
  return match ? { knownApp: Boolean(match.app), prefix: match.prefix } : { knownApp: false, prefix: 1 };
}

/**
 * The name to read verbs from. A Composio name (one judged with `trustForSlug`) is upper case by
 * definition, so it is put in that form first: its capital letters carry no meaning, and reading
 * them as word breaks would let "GMAIL_rEPLY_TO_ThREAD" pass as "TH READ". A custom MCP tool name
 * is left as written, because there the capitals are the word breaks ("getPage").
 */
function nameAsWritten(slug: string, trust: NameTrust): string {
  return trust.knownApp === undefined ? slug : slug.toUpperCase();
}

/**
 * What kind of change an action makes, or null when its name clearly says it only reads.
 * Anything not recognised counts as a change ("write"): unknown is never assumed to be safe.
 *
 * Listed provider tools require an exact catalog entry for a read. For other tools, a name
 * reads only when the verb it leads with is a read verb and nothing else in it says
 * otherwise: "SLACK_SETS_THE_READ_CURSOR" contains READ but leads with SET. Without `trust`,
 * the name is treated as coming from an unknown author (a custom MCP server): "fetch" and
 * "query" are not reads, and a name that joins two actions ("find_and_kill") is a change.
 */
export const VERIFIED_SEARCH_READS = new Set(["COMPOSIO_SEARCH_FETCH_URL_CONTENT", "COMPOSIO_SEARCH_WEB", "COMPOSIO_SEARCH_TAVILY_SEARCH"]);

export function reviewKind(slug: string, args: Record<string, unknown> = {}, trust: NameTrust = {}): ActionKind | null {
  if (trust.prefix === 2 && VERIFIED_SEARCH_READS.has(slug.toUpperCase())) return null;
  if (trust.knownApp) {
    const declared = catalogEffect(slug.toUpperCase(), args);
    if (declared !== undefined) return declared;
    const nested = documentBatchPolicy(slug.toUpperCase(), args);
    if (nested) return nested.kind;
  }
  const list = wordsOf(nameAsWritten(slug, trust));
  // "SEND_AS" names a mail identity, not the act of sending: GMAIL_LIST_SEND_AS only reads.
  const words = new Set(list.filter((w, i) => !(w === "SEND" && list[i + 1] === "AS")));
  const lead = leadingVerb(list, trust.prefix ?? 0);
  for (const word of words) { const base = baseVerb(word); if (base) words.add(base); }
  const has = (verbs: string[]) => verbs.some((w) => words.has(w)) || (lead !== undefined && lead !== "SEND" && verbs.includes(lead));
  const changes = has(CHANGE);
  if (has(DELETE)) return "delete";
  if (has(SEND)) return "send";
  if (has(SHARE) || (has(SHARE_THING) && changes)) return "share";
  if (has(INVITE) || (has(INVITE_THING) && changes)) return "invite";
  if ((words.has("EVENT") || words.has("EVENTS") || words.has("MEETING")) && changes && /attendee|invitee|guest|participant/.test(JSON.stringify(args).toLowerCase())) return "invite";

  const reads = lead !== undefined && READ.includes(lead);
  // "check_out_branch" and "check_in_guest" change something although CHECK alone reads.
  const paired = list.some((w, i) => w === "CHECK" && (list[i + 1] === "OUT" || list[i + 1] === "IN"));
  const joined = list.some((w) => JOINERS.includes(w));
  if (!trust.knownApp && reads && !changes && !paired && !joined) return null;
  return "write";
}

/** Whether the action sets up something that keeps working afterwards (a rule, a filter, forwarding). */
export function isLasting(slug: string, trust: NameTrust = {}): boolean {
  const list = wordsOf(nameAsWritten(slug, trust));
  const sendAs = list.some((w, i) => w === "SEND" && list[i + 1] === "AS");
  return (sendAs || LASTING.some((w) => list.includes(w))) && reviewKind(slug, {}, trust) !== null;
}

// ---------- Apps without a dedicated page ----------

function publish(userId: string): void {
  emit(userId, { type: "otherApps", apps: user(userId).otherApps });
}

const MAX_OTHER_APPS = 100;

const OTHER_APP_LEVELS = ["off", "read", "ask"] as const;

function normalizeOtherAppAccess(value: unknown): OtherApp["access"] {
  return value === "off" || value === "read" ? value : "ask";
}

function sanitizeOtherAppName(rawName: unknown): string | undefined {
  if (typeof rawName !== "string") return undefined;
  const cleaned = rawName.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return cleaned || undefined;
}

function otherApp(userId: string, id: string, access?: OtherApp["access"], disclosure?: DisclosurePolicy, rawName?: string): OtherApp | undefined {
  const state = user(userId);
  const saved = state.otherApps.find(a => a.id === id);
  if (!saved && state.otherApps.length >= MAX_OTHER_APPS) return;
  const explicitName = sanitizeOtherAppName(rawName);
  const defaultName = explicitName ?? (id === "composio_search" ? "Composio Search" : tidy(id));
  const entry: OtherApp = saved ?? { id, name: defaultName, access: "ask", seenAt: Date.now() };
  const currentAccess = normalizeOtherAppAccess(entry.access);
  const nextAccess = access !== undefined ? normalizeOtherAppAccess(access) : currentAccess;
  const nextDisclosure = disclosure ?? entry.disclosurePolicy ?? "ask";
  const nextName = saved ? (explicitName ?? entry.name) : defaultName;
  if (saved && nextAccess === entry.access && nextDisclosure === (entry.disclosurePolicy ?? "ask") && nextName === entry.name) return entry;
  const next = {
    access: nextAccess,
    disclosurePolicy: nextDisclosure === "trust" ? "trust" as const : undefined,
    ...(nextName !== entry.name ? { name: nextName } : {}),
  };
  const permissionChanged = !saved || nextAccess !== entry.access || nextDisclosure !== (entry.disclosurePolicy ?? "ask");
  if (permissionChanged) invalidatePendingSends(entry);
  if (saved) {
    commitPermission(entry, next, { access: OTHER_APP_LEVELS.indexOf(nextAccess) < OTHER_APP_LEVELS.indexOf(currentAccess) ? nextAccess : currentAccess,
      disclosurePolicy: nextDisclosure === "ask" ? undefined : entry.disclosurePolicy,
      ...(nextName !== entry.name ? { name: nextName } : {}) });
  } else {
    Object.assign(entry, next);
    const otherApps = [...state.otherApps, entry];
    const restricted = nextAccess === "off" || nextAccess === "read"
      ? { otherApps: [...state.otherApps, { ...entry, disclosurePolicy: undefined }] } : {};
    commitPermission(state, { otherApps }, restricted);
  }
  if (nextAccess === "off" || nextAccess === "read") {
    revokeOtherAppChatGrants(userId, id);
  }
  publish(userId);
  return entry;
}

export function setOtherApp(
  userId: string,
  rawId: string,
  access?: OtherApp["access"],
  disclosurePolicy?: DisclosurePolicy,
  name?: string,
): OtherApp | "full" | null {
  const id = rawId.trim().toLowerCase();
  if (!validToolkit(id) || id === "unknown" || id === "composio" || (id !== "composio_search" && isBuiltInToolkit(id))) return null;
  const entry = otherApp(userId, id, access, disclosurePolicy, name);
  flushIfDirty();
  return entry ?? "full";
}

export function removeOtherApp(userId: string, rawId: string): void {
  const id = rawId.trim().toLowerCase();
  const state = user(userId);
  const removed = state.otherApps.find((a) => a.id === id);
  const removingRestriction = removed?.access === "off" || removed?.access === "read";
  if (removed) invalidatePendingSends(removed);
  const next = { otherApps: state.otherApps.filter((a) => a.id !== id) };
  try {
    commitPermission(state, next, removingRestriction ? {} : next);
  } catch (err) {
    if (!removingRestriction) {
      try {
        if (clearScheduledAccess(state, "other:" + id)) {
          emit(userId, { type: "settings", settings: state.settings });
        }
      } catch {
        emit(userId, { type: "settings", settings: state.settings });
      }
      try { revokeOtherAppChatGrants(userId, id); } catch { /* retain in-memory revocation on save failure */ }
      publish(userId);
    }
    throw err;
  }
  try {
    revokeOtherAppChatGrants(userId, id);
    if (clearScheduledAccess(state, "other:" + id)) {
      emit(userId, { type: "settings", settings: state.settings });
    }
  } catch (err) {
    emit(userId, { type: "settings", settings: state.settings });
    publish(userId);
    throw err;
  }
  publish(userId);
}

/** Auto-registers newly seen Other apps after confirming a batch is not locally refused. */
export function ensureOtherAppsRegistered(userId: string, ids: readonly string[]): void {
  const state = user(userId);
  for (const id of new Set(ids)) {
    if (!id || state.otherApps.some((a) => a.id === id)) continue;
    otherApp(userId, id);
  }
}

/** Revokes reusable Other-app disclosure trust and expires in-flight sends on Composio sign-out. */
export function clearOtherAppsOnSignOut(userId: string): void {
  const state = user(userId);
  let changed = false;
  for (const entry of state.otherApps) {
    invalidatePendingSends(entry);
    const nextAccess = normalizeOtherAppAccess(entry.access);
    if (entry.disclosurePolicy !== undefined || entry.access !== nextAccess) {
      commitPermission(entry, { access: nextAccess, disclosurePolicy: undefined }, { access: nextAccess, disclosurePolicy: undefined });
      changed = true;
    }
  }
  if (revokeOtherAppChatGrants(userId)) changed = true;
  if (changed) publish(userId);
}

// ---------- Judging one request ----------

export interface PlannedCall {
  slug: string;
  args: Record<string, unknown>;
  account?: string;
}

export interface Judged extends PlannedCall {
  app?: AppId;
  other?: string;
  appName: string;
  kind: ActionKind | null;
  verdict: "allow" | "ask" | "refuse";
  reason?: string;
  retryable?: boolean;
  lasting: boolean;
  /** Built-in provider operation without a declared effect. Its name cannot authorize dispatch. */
  unverified?: boolean;
  /** The outgoing arguments require a separate disclosure decision. */
  outbound?: boolean;
  /** Authorized by an opt-in per-conversation Other-app grant. */
  otherChatAllowed?: boolean;
  inspectRead?: boolean;
  sensitive?: { scopes: SensitiveScope[]; allowed: boolean; missing: SensitiveGrant[] };
}

export interface JudgeOptions {
  liveDelegation?: boolean;
  /** Addresses the person typed in their own message this turn. Skips only the connector/MCP unprompted-URL check; private-context disclosure and built-in `web_fetch` review still apply. */
  userPromptUrls?: readonly string[];
  userRequestText?: string;
  /** Where the private data this chat has read came from (see `sourceForSlug`). */
  privateSources?: Iterable<string>;
  /** Bounded presentation controls from this provider tool's published schema. */
  publishedControl?: (call: PlannedCall, key: string, value: unknown) => boolean;
  knownGmailSender?: (call: PlannedCall, sender: string) => boolean;
  issuedReference?: (call: PlannedCall, key: string, value: string) => boolean;
  /** Chat ID for checking opt-in per-conversation grants on Other apps. */
  chatId?: string;
  /** Resolve the canonical account for cross-account isolation. */
  resolveAccountId?: (app: AppId, rawAccount?: string) => string | undefined;
}

const LIMIT_KEYS = new Set(["limit", "max_results", "maxresults", "page_size", "pagesize", "max_bytes"]);
const BOOLEAN_KEYS = new Set(["include_spam_trash", "includespamtrash", "unread_only", "expand_recurring", "singleevents"]);
function boundedCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;
}

/** Only for verified reads, after the tool has applied its own argument limits.
 * Only valid ISO calendar dates are accepted as strings. Cursors and other selectors require full review.
 * Even a valid offset must still be checked against retained private values. */
export function hasOnlyReadControls(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Object.getPrototypeOf(payload) !== Object.prototype) return false;
  return Object.entries(payload).every(([key, value]) => {
    const name = key.toLowerCase();
    if (LIMIT_KEYS.has(name) || name === "offset") return boundedCount(value);
    if (name === "startdate" || name === "enddate" || DATE_KEYS.has(name)) {
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const date = new Date(value);
      return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
    }
    return (BOOLEAN_KEYS.has(name) || name === "includeclosed") && typeof value === "boolean";
  });
}

const DATE_KEYS = new Set(["start", "end", "since", "before", "after", "timemin", "timemax"]);
const STANDARD_MAILBOX_FOLDERS = new Set([
  "inbox", "sent", "sent messages", "sent items", "drafts", "draft",
  "archive", "all mail", "trash", "deleted messages", "deleted items", "spam", "junk", "starred",
]);

const SEARCH_TEXT_KEY_RE = /^(?:q|query|search|search_query|search_text|subject|from|\$?filter|\$search|keyword|keywords|term|text|name|folder|folder_path|mailbox|path|channel|channel_name)$/i;

/** True when `needle` appears as a whole phrase (>= 3 chars) or exact text in the user's message. */
export function appearsAsUserPhrase(needle: string | number, userText?: string, exactCase = false): boolean {
  if (!userText) return false;
  const trimmed = String(needle).trim();
  if (!trimmed) return true;
  if (userText.trim() === trimmed || (!exactCase && userText.trim().toLowerCase() === trimmed.toLowerCase())) return true;
  if (trimmed.length < 3 && typeof needle !== "number") return false;
  const hay = exactCase ? userText : userText.toLowerCase();
  const q = exactCase ? trimmed : trimmed.toLowerCase();
  for (let start = hay.indexOf(q); start !== -1; start = hay.indexOf(q, start + 1)) {
    const end = start + q.length;
    const before = start > 0 ? (hay[start - 1] ?? "") : "";
    const after = end < hay.length ? (hay[end] ?? "") : "";
    if (!/[\p{L}\p{M}\p{N}_]/u.test(before) && !/[\p{L}\p{M}\p{N}_]/u.test(after)) return true;
  }
  return false;
}

/** A search or parameterized read can send prose to a second service/account even when it only reads there. */
export function reviewsSearchText(targetSource: string, args: Record<string, unknown>, userText?: string, knownArgument?: (key: string, value: unknown) => boolean): boolean {
  const baseApp = targetSource.split(":")[0];

  const inspectString = (key: string, value: string): boolean => {
    const trimmed = value.trim();
    if (!trimmed) return false;
    const lowerKey = key.toLowerCase();
    if (lowerKey === "folder" || lowerKey === "mailbox") {
      if (STANDARD_MAILBOX_FOLDERS.has(trimmed.toLowerCase())) return false;
    }
    // Closed mailbox filters are enough to summarize unread mail. Arbitrary text still gets a card.
    if (appearsAsUserPhrase(trimmed, userText)) return false;
    const filter = trimmed.toLowerCase();
    if (baseApp === "gmail" && scopedGmailQuery(trimmed, () => false)) return false;
    if (baseApp === "outlook" && filter === "isread eq false") return false;
    return true;
  };

  for (const [key, value] of Object.entries(args)) {
    const name = key.toLowerCase();
    if (knownArgument?.(key, value)) continue;
    if (LIMIT_KEYS.has(name) && boundedCount(value)) continue;
    if (BOOLEAN_KEYS.has(name) && (typeof value === "boolean" || value === "true" || value === "false")) continue;
    if (DATE_KEYS.has(name) && typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) continue;
    if (["sort", "order", "direction"].includes(name) && typeof value === "string" && ["asc", "desc"].includes(value)) continue;
    if (SEARCH_TEXT_KEY_RE.test(name) && typeof value === "string" && !inspectString(name, value)) continue;
    // Unknown field names, nested structures and opaque identifiers can all carry private data.
    return true;
  }
  return false;
}

/** Normalizes WHATWG slash/backslash HTTP(S) and protocol-relative URLs; returns null if unparseable (fail-closed). */
function normalizeCandidateAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:/i.test(trimmed)) {
    // WHATWG URL parser treats `https:\host`, `https:/host`, `https:host` as `https://host`.
    const scheme = trimmed.slice(0, trimmed.indexOf(":") + 1).toLowerCase();
    const rest = trimmed.slice(scheme.length).replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rest) return null;
    try {
      const parsed = new URL(`${scheme}//${rest}`);
      return parsed.hostname ? parsed.href : null;
    } catch {
      return null;
    }
  }
  if (/^[\\/]{2}/.test(trimmed)) {
    const rest = trimmed.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rest) return null;
    try {
      const parsed = new URL(`https://${rest}`);
      return parsed.hostname ? parsed.href : null;
    } catch {
      return null;
    }
  }
  return trimmed;
}

/** Walk the same candidates for disclosure and destination policy. Reject uninspectable input. */
function inspectAddresses(value: unknown, check: (address: string, destinationKey: boolean, rawAddress: string) => boolean): boolean {
  let nodes = 0;
  function visit(node: unknown, key: string, depth: number): boolean {
    if (depth > 6 || ++nodes > 4096) return true;
    if (Array.isArray(node)) return node.some(child => visit(child, key, depth + 1));
    if (node && typeof node === "object") return Object.entries(node).some(([k, v]) => visit(v, k, depth + 1));
    if (typeof node !== "string") return false;
    const domainKey = key === "" || /(?:url|uri|host|domain|endpoint|callback|website|origin|destination|href|link)/i.test(key);
    const words = node.match(/[^\s"'<>]+/gu) ?? [];
    for (const word of words) {
      const address = word.replace(/^[([{]+|[)\]},.!?]+$/g, "");
      const explicit = /^(?:https?:[^\s]|(?:[\\/]{2})[^\s])/i.test(address);
      const schemeLess = /^(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+(?::\d+)?(?:[/?#\\]|$)/u.test(address);
      if (!explicit && !(schemeLess && (domainKey || /[/?#\\]/.test(address)))) continue;
      if (explicit) {
        const normalized = normalizeCandidateAddress(address);
        if (!normalized) return true; // Fail closed on malformed `http(s):` or `\\host` strings (`F169`).
        if (check(normalized, domainKey, address)) return true;
        continue;
      }
      if (check(address.replace(/\\/g, "/"), domainKey, address)) return true;
    }
    // Embedded HTTP(S) URLs (including single/zero-slash and backslash variants) also occur inside compound strings.
    return [...node.matchAll(/https?:[^\s"'<>]+/gi)].some(([url]) => {
      const cleaned = url.replace(/[)\]},.!?]+$/g, "");
      const normalized = normalizeCandidateAddress(cleaned);
      return !normalized || check(normalized, domainKey, cleaned);
    });
  }
  return visit(value, "", 0);
}

export function addressesNeedReview(value: unknown, opts: Pick<JudgeOptions, "userPromptUrls" | "userRequestText">): boolean {
  return inspectAddresses(
    value,
    (address, _destinationKey, rawAddress) =>
      !isUserProvidedUrl(address, opts.userPromptUrls) &&
      !appearsAsUserPhrase(address, opts.userRequestText, true) &&
      !appearsAsUserPhrase(rawAddress, opts.userRequestText, true),
  );
}

/**
 * Evaluates URLs inside connector/MCP arguments against Web Policies (`F310`):
 * - Explicit user deny rules ALWAYS hard-refuse.
 * - Installed-connector hosts in destination-like fields (`url`, `endpoint`, `callback`, ...) ALWAYS hard-refuse.
 * - Installed-connector URLs merely mentioned in free-text fields (`body`, `description`, ...) downgrade
 *   to a one-time review warning (`mentionWarning`) instead of hard-refusing.
 */
export function inspectWebPolicyAddresses(
  userId: string,
  value: unknown,
  methods: string[],
): { hardDeny?: string; mentionWarning?: string } {
  let hardReason = "Arguments exceed the destination policy inspection limit.";
  let mentionWarning: string | undefined;
  const denied = inspectAddresses(value, (address, destinationKey) => {
    const url = /^https?:/i.test(address) ? address : "https://" + (address.startsWith("//") ? address.slice(2) : address);
    try {
      for (const method of methods) {
        const decision = decideWebDestination(userId, url, method);
        if (decision.decision === "deny") {
          if (decision.source === "connector" && !destinationKey) {
            mentionWarning ??= decision.reason;
            continue;
          }
          hardReason = decision.reason;
          return true;
        }
      }
    } catch {
      hardReason = "The destination address could not be verified.";
      return true;
    }
    return false;
  });
  return denied ? { hardDeny: hardReason } : mentionWarning ? { mentionWarning } : {};
}

/**
 * True when an action can disclose private context gathered in the chat to another destination.
 * `send` and `share` disclose when any private source is present; `invite` and `write` disclose
 * when private data came from a source other than `targetSource`.
 */
export function disclosesPrivateContext(
  kind: ActionKind | null,
  targetSource: string,
  privateSources?: Iterable<string>,
  privateDataRead = false,
): boolean {
  if (!kind) return false;
  const seen = [...(privateSources ?? [])];
  if (!privateDataRead && seen.length === 0) return false;
  if (kind === "send" || kind === "share") return true;
  if (kind === "invite" || kind === "write") return seen.some((source) => source !== targetSource);
  return false;
}

/** Judges each action in a request against its own app's access level. */
export function judge(userId: string, calls: PlannedCall[], opts: JudgeOptions = {}): Judged[] {
  const state = user(userId);
  const appTitle = brandCopy().name;
  const seen = [...(opts.privateSources ?? [])];
  return calls.map((call): Judged => {
    if (isComposioControlSlug(call.slug)) {
      return {
        ...call,
        appName: "Composio",
        kind: "write",
        lasting: false,
        verdict: "refuse",
        reason: "Composio's own control tools (remote shell, workbench, batch and connection tools) cannot be run as a step inside a request.",
      };
    }
    const toolkit = toolkitForAction(call.slug, state.knownComposioToolkits);
    const trust = trustForSlug(call.slug, state.knownComposioToolkits);
    const kind = reviewKind(call.slug, call.args, trust);
    const lasting = isLasting(call.slug, trust);
    const app = toolkit?.app;
    const unavailable = unsupportedDeliveryDetail(call.slug, call.args, state.settings.locale);
    if (unavailable) {
      return {
        ...call,
        app,
        appName: app ? tidy(app) : toolkit?.id ?? "Composio",
        kind,
        lasting,
        verdict: "refuse",
        reason: unavailable.reason,
        ...(unavailable.retryable ? { retryable: true } : {}),
      };
    }
    const resolvedAcctId = app ? opts.resolveAccountId?.(app, call.account) : call.account?.trim() || undefined;
    const targetSource = sourceForSlug(call.slug, resolvedAcctId, state.knownComposioToolkits, call.args);
    // A document or database edit can publish data gathered from another source or another account.
    const discloses = disclosesPrivateContext(kind, targetSource, seen);
    if (app) {
      const conn = state.connections.find((c) => c.app === app);
      const appName = conn?.name ?? tidy(app);
      const base = { ...call, app, appName, kind, lasting };
      if (!conn || conn.uninstalled) return { ...base, verdict: "refuse", reason: `${appName} is not installed in ${appTitle}. The user can connect it under Connections.` };
      if (conn.userDisabled || conn.state === "disabled") return { ...base, verdict: "refuse", reason: `${appName} is turned off in ${appTitle}. The user can turn it back on under Connections.` };
      if (conn.disconnected || conn.state !== "ready") return { ...base, verdict: "refuse", reason: `${appName} is not connected in ${appTitle}. The user can connect or reconnect it under Connections.` };
      const access: AccessLevel = conn.access ?? "ask";
      const trustedDisclosure = conn.disclosurePolicy === "trust";
      const declared = catalogEffect(call.slug.toUpperCase(), call.args);
      const coverage = parameterCoverage(call.slug.toUpperCase(), call.args);
      if (declared === undefined || coverage !== "verified") {
        const policyCheck = inspectWebPolicyAddresses(userId, call.args, ["GET", "POST"]);
        if (policyCheck.hardDeny) return { ...base, verdict: "refuse", reason: policyCheck.hardDeny };
        if (kind === null && declared === null && coverage === "unknown-field") {
          const badFields = invalidParameterFields(call.slug.toUpperCase(), call.args);
          const suffix = badFields.length ? ` (${badFields.join(", ")})` : "";
          return {
            ...base,
            kind: null,
            verdict: "refuse",
            retryable: true,
            reason: `${call.slug} received an unrecognized argument field${suffix}. Check the tool schema and fix unknown parameters before retrying.`,
          };
        }
        if (kind === null && coverage === "unknown-content") return { ...base, verdict: "ask", outbound: true, unverified: true };
        if (access === "read") return { ...base, verdict: "refuse", reason: `${appName} is read only. Choose a verified read from the connector catalog.` };
        return { ...base, kind: kind ?? "write", unverified: true, ...(policyCheck.mentionWarning ? { outbound: true } : {}), verdict: "ask" };
      }
      if (!kind && !trustedDisclosure && reviewsSearchText(targetSource, call.args, opts.userRequestText, (key, value) => {
        const fromUser = (word: string | number) => appearsAsUserPhrase(word, opts.userRequestText);
        if (routineReadArgument(call.slug, key, value, fromUser, (k, v) => opts.issuedReference?.(call, k, v) === true) || opts.publishedControl?.(call, key, value)) return true;
        if (typeof value !== "string") return false;
        if ((call.slug === "GMAIL_FETCH_EMAILS" || call.slug === "GMAIL_LIST_MESSAGES" || call.slug === "GMAIL_LIST_THREADS") &&
          (key === "query" || key === "q") &&
          scopedGmailQuery(value, sender => fromUser(sender) || opts.knownGmailSender?.(call, sender) === true)) return true;
        return opts.issuedReference?.(call, key.toLowerCase(), value) === true;
      })) return seen.some(source => source !== targetSource)
        ? { ...base, verdict: "ask", outbound: true } : { ...base, verdict: "allow", inspectRead: true };
      if (!kind) return { ...base, verdict: "allow" };
      if (access === "read") return { ...base, verdict: "refuse", reason: `${appName} is set to read only in ${appTitle}, so nothing was changed there. The user can change that under Connections.` };
      const scopes = hostedChangeScopes(call.slug, call.args, kind);
      if (scopes !== undefined) {
        const decision = hasAlternateAccount(app, call.args) ? { allowed: false, missing: [] }
          : sensitiveDecision(conn, resolvedAcctId ?? call.account, scopes);
        const sensitive = { scopes, ...decision };
        const publishes = publishesSensitiveChange(scopes);
        const outbound = !trustedDisclosure && (discloses || publishes && seen.length > 0);
        return { ...base, sensitive, outbound, verdict: decision.allowed && !outbound ? "allow" : "ask" };
      }
      if (discloses && !trustedDisclosure) return { ...base, verdict: "ask", outbound: true };
      if (lasting || hasAlternateAccount(app, call.args)) return { ...base, verdict: "ask" };
      if (changeAllowedWithoutReview(conn, kind, resolvedAcctId ?? call.account)) return { ...base, verdict: "allow" };
      return { ...base, verdict: "ask" };
    }
    const explicitRead = VERIFIED_SEARCH_READS.has(call.slug.toUpperCase());
    if (explicitRead && call.account) {
      return { ...call, kind, lasting, appName: toolkit?.id ?? "Composio", verdict: "refuse", retryable: true, reason: "Search tools do not accept an account selector." };
    }
    const webCheck = inspectWebPolicyAddresses(userId, call.args, explicitRead ? ["GET"] : ["GET", "POST"]);
    if (webCheck.hardDeny) return { ...call, kind, lasting, appName: toolkit?.id ?? "Composio", verdict: "refuse", reason: webCheck.hardDeny };
    const scopes = toolkitPermissionScopes(call.slug, state.knownComposioToolkits, state.otherApps);
    const restrictive = state.otherApps.find(entry => scopes.includes("other:" + entry.id) &&
      (entry.access === "off" || (entry.access === "read" && !explicitRead)));
    if (restrictive) return { ...call, other: restrictive.id, appName: restrictive.name, kind, lasting, verdict: "refuse",
      reason: restrictive.access === "off"
        ? `${restrictive.name} is turned off in ${appTitle}.`
        : message(state.settings.locale, "connector.refusal.readOnly") };
    if (!toolkit) return { ...call, kind, lasting, appName: "Composio", unverified: true, ...(webCheck.mentionWarning ? { outbound: true } : {}), verdict: "ask" };
    // Keep judge() pure: never mutate or persist state.otherApps while evaluating a batch that may be refused.
    const savedOther = state.otherApps.find((a) => a.id === toolkit.id);
    if (!savedOther && state.otherApps.length >= MAX_OTHER_APPS) {
      return { ...call, kind, lasting, appName: toolkit.id, verdict: "refuse", reason: "The Other apps permission list is full. Remove an unused entry in Connections." };
    }
    const entry: OtherApp = savedOther ?? {
      id: toolkit.id,
      name: toolkit.id === "composio_search" ? "Composio Search" : tidy(toolkit.id),
      access: "ask",
      seenAt: 0,
    };
    const base = { ...call, other: entry.id, appName: displayOtherAppName(entry), kind, lasting };
    if (!explicitRead) {
      const trustedDisclosure = entry.disclosurePolicy === "trust";
      const unpromptedAddr = !trustedDisclosure && addressesNeedReview(call.args, opts);
      const crossSource = !trustedDisclosure && seen.some((source) => source !== targetSource);
      const outbound = Boolean(webCheck.mentionWarning || unpromptedAddr || crossSource);
      const eligibleForChat = Boolean(
        savedOther &&
        savedOther.access === "ask" &&
        savedOther.seenAt > 0 &&
        savedOther.id !== "composio_search" &&
        !lasting &&
        (kind === null || kind === "write") &&
        !outbound,
      );
      if (eligibleForChat && opts.chatId && hasOtherAppChatGrant(state, opts.chatId, savedOther!, call.account)) {
        return { ...base, unverified: true, otherChatAllowed: true, verdict: "allow" };
      }
      return { ...base, unverified: true, ...(outbound ? { outbound: true } : {}), verdict: "ask" };
    }
    // Only VERIFIED_SEARCH_READS reach here (kind === null). Review any unprompted address, connector mention, or private context unless trusted.
    if (webCheck.mentionWarning) return { ...base, verdict: "ask", outbound: true };
    const trustedDisclosure = entry.disclosurePolicy === "trust";
    if ((opts.liveDelegation || !trustedDisclosure) && addressesNeedReview(call.args, opts)) return { ...base, verdict: "ask", outbound: true };
    const carriesPrivateData = seen.some((source) => otherAppIdFromSource(source) !== entry.id);
    if (!trustedDisclosure && carriesPrivateData) return { ...base, verdict: "ask", outbound: true };
    return { ...base, verdict: "allow", inspectRead: !trustedDisclosure && reviewsSearchText("other:" + entry.id, call.args, opts.userRequestText) };
  });
}

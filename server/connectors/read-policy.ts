import { createHash } from "node:crypto";
import type { ReadReceipt } from "../../shared/dispatch-permissions.ts";
import { pluginChatGrant } from "./plugin-consent.ts";
import type { ChatReadPlugin, RememberOffer } from "../../shared/consent-registry.ts";
import { translator } from "../../shared/messages.ts";
import { formatBytes } from "../../shared/format.ts";
import { canWidenConnectionPolicy, commitConnectionPolicy, connectionIsOff } from "./connection-permissions.ts";
import { liveAccountReadGrants, sameAccountRead } from "../../shared/standing-grants.ts";
import { liveAttachmentStorage, sameStorage } from "../../shared/attachment-storage.ts";
import { scopedProviderAccount } from "./composio/operations.ts";
import { otherAppChatGrantKey, parseOtherAppChatGrant } from "./composio/chat-grant.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import { flushIfDirty, user } from "../store/db.ts";
import { commitPermission } from "../store/permission-commit.ts";
import type { AccountReadGrant, AppId, Chat, Connection, OtherApp } from "../../shared/types.ts";
import type { AccountRead, ApprovalRequest } from "../core/tools.ts";
import { showInvisible } from "./review-card.ts";

export interface ReadReview {
  outcome: "ask";
  request: Omit<ApprovalRequest, "kind"> & {
    kind: "read";
    readDuration: "chat" | "once";
  };
  grant?: never;
  chatGrant?: string;
  chatGrantRevision?: number;
  /** Private to the read planner. Only kind and app are sent to the UI. */
  accountConsent?: {
    offer: Extract<RememberOffer, { kind: "account-read-auto" | "attachment-storage" }>;
    grant: AccountReadGrant;
  };
}

export function saveAccountConsent(conn: Connection, consent: NonNullable<ReadReview["accountConsent"]>) {
  const { grant, offer } = consent;
  if (conn.app === offer.app && conn.state === "ready" && !connectionIsOff(conn) && canWidenConnectionPolicy(conn)) {
    if (offer.kind === "account-read-auto") {
      const [live] = liveAccountReadGrants(conn, [grant]);
      if (live && grantAccount(conn, grant.accountId, grant.connectedAt, grant.providerScope)) {
        const current = conn.accountReadGrants ?? [];
        if (!current.some(g => sameAccountRead(g, live))) commitConnectionPolicy(conn, { accountReadGrants: [...current, live] });
        return;
      }
    } else {
      const [live] = liveAttachmentStorage(conn, [{ ...grant, policy: "allow" }]);
      const current = conn.attachmentStorage ?? [];
      if (live && !current.some(g => g.accountId === live.accountId && g.connectedAt === live.connectedAt)) {
        commitConnectionPolicy(conn, { attachmentStorage: [...current, live] });
        return;
      }
    }
  }
  throw new Error("The account or read permission changed.");
}

/** The read planner's own test for a saved choice, bound to one live enrollment. */
export function accountConsentSaved(conn: Connection, { offer, grant }: NonNullable<ReadReview["accountConsent"]>): boolean {
  if (offer.kind === "attachment-storage") {
    const [live] = liveAttachmentStorage(conn, [{ ...grant, policy: "allow" }]);
    return !!live && !!conn.attachmentStorage?.some(g => sameStorage(g, live));
  }
  const [live] = liveAccountReadGrants(conn, [grant]);
  return !!live && !!conn.accountReadGrants?.some(g => sameAccountRead(g, live));
}

/** Match a broker receipt only against a unique, still-enrolled account. Display strings never authorize a read. */
export function applyReadReceipt(conn: Connection, receipt: Exclude<Extract<ReadReceipt, { fingerprint: string }>, { changes: unknown }>, allow: boolean) {
  if (conn.app !== receipt.app || conn.state !== "ready" || connectionIsOff(conn)) return false;
  const matches = conn.accounts?.flatMap(account => {
    const id = conn.connector === "direct" ? account.id : account.composioId;
    if (!id || account.status !== "active" || !account.connectedAt ||
        (receipt.connectedAt !== undefined && receipt.connectedAt !== account.connectedAt) ||
        createHash("sha256").update(JSON.stringify(id)).digest("hex") !== receipt.fingerprint) return [];
    return [{ accountId: id, connectedAt: account.connectedAt, ...(receipt.providerScope ? { providerScope: receipt.providerScope } : {}) }];
  });
  if (matches?.length !== 1) return false;
  const grant = matches[0]!;
  if ((conn.readPolicy ?? "allow") === "allow") {
    if (allow) return false;
    // Keep the other active accounts under their existing read access. New
    // accounts must never inherit a revoked default or a replacement's grant.
    const retained = (conn.accounts ?? []).flatMap(account => {
      const accountId = conn.connector === "direct" ? account.id : account.composioId;
      if (!accountId || accountId === grant.accountId || !account.connectedAt) return [];
      return [{ accountId, connectedAt: account.connectedAt, ...(scopedProviderAccount(conn.app) ? { providerScope: "me" } : {}) }];
    });
    commitConnectionPolicy(conn, { readPolicy: "chat", accountReadGrants: liveAccountReadGrants({ ...conn, readPolicy: "chat" }, retained) });
  } else if (allow) {
    saveAccountConsent(conn, { offer: { kind: "account-read-auto", app: conn.app }, grant });
  } else {
    const retained = (conn.accountReadGrants ?? []).filter(g => !sameAccountRead(g, grant));
    if (retained.length === (conn.accountReadGrants ?? []).length) return false;
    commitConnectionPolicy(conn, { accountReadGrants: retained });
  }
  return true;
}

/** Plan account reads for either opt-in policy. The planner checks for a live chat grant. */
export function changeNeedsReadReview(conn: Pick<Connection, "readPolicy"> | undefined): boolean {
  return conn?.readPolicy === "each" || conn?.readPolicy === "chat";
}

/** A single card covers all reads from one account in this call. Separate accounts get separate decisions. */
export function planAccountReads(reads: AccountRead[], connections: Connection[], chat: Chat, locale = "en") {
  const t = translator(locale);
  const groups = new Map<string, AccountRead[]>();
  const reviews: ReadReview[] = [];
  const bindings = [];
  for (const read of reads) {
    const conn = connections.find(c => c.app === read.app);
    if (!conn || connectionIsOff(conn) || conn.state !== "ready") throw new Error("The account connection changed. Check Connections before reading.");
    const key = accountGrantKey(read, conn);
    const storage = read.temporaryStorage ? conn.attachmentStorage?.find(rule =>
      rule.accountId === read.accountId && rule.connectedAt === read.connectedAt)?.policy ?? "ask" : undefined;
    if (read.temporaryStorage && (!read.files?.length || !grantAccount(conn, read.accountId, read.connectedAt, read.providerScope) || storage === "block"))
      throw new Error(t("connector.read.downloadBlocked"));
    bindings.push([key, chat.readGrantRevisions?.[key] ?? 0, read.operation, read.args, read.files, storage, conn.accountReadGrants]);
    if ((conn.readPolicy ?? "allow") === "allow" && storage !== "ask") continue;
    const group = groups.get(key);
    if (group) group.push(read);
    else groups.set(key, [read]);
  }
  for (const [key, group] of groups) {
    const first = group[0];
    if (!first) continue;
    const conn = connections.find(c => c.app === first.app)!;
    const account = grantAccount(conn, first.accountId, first.connectedAt, first.providerScope);
    const [grant] = account && canWidenConnectionPolicy(conn) ? liveAccountReadGrants(conn, [first]) : [];
    const saved = grant && accountConsentSaved(conn, { offer: { kind: "account-read-auto", app: conn.app }, grant });
    const chatGrant = conn.readPolicy === "chat" && account && !saved ? key : undefined;
    const held = chatGrant && chat.readGrants?.includes(chatGrant);
    const staged = group.some(read => read.temporaryStorage);
    const askStorage = staged && !conn.attachmentStorage?.some(g =>
      g.accountId === first.accountId && g.connectedAt === first.connectedAt && g.policy === "allow");
    const askRead = (conn.readPolicy ?? "allow") !== "allow" && !saved && !held;
    if (!askRead && !askStorage) continue;
    // An approval can persist only one permission. When both are missing, the
    // listed copies are one-time and the card offers the narrower read scope.
    const [storage] = askStorage && !askRead && canWidenConnectionPolicy(conn)
      ? liveAttachmentStorage(conn, [{ ...first, policy: "allow" }]) : [];
    const accountConsent: ReadReview["accountConsent"] = askRead && grant
      ? { offer: { kind: "account-read-auto", app: conn.app }, grant }
      : storage ? { offer: { kind: "attachment-storage", app: conn.app }, grant: storage } : undefined;
    const duration = chatGrant && !held ? "chat" : "once";
    const scope = chatGrant && !held
      ? t("connector.read.chatScope")
      : conn.readPolicy === "chat" && !held
        ? t("connector.read.scopeNotConfirmed")
        : t("connector.read.onceScope");
    const title = t(duration === "chat" ? "connector.read.allowChat" : "connector.read.allowOnce", { app: conn.name });
    const files = group.flatMap(read => read.files ?? []);
    const savesCopy = group.some(read => read.savesCopy);
    const fileTitle = t(savesCopy ? "connector.read.downloadFiles" : "connector.read.files", { count: files.length, app: conn.name });
    reviews.push({ outcome: "ask", accountConsent, chatGrant: held ? undefined : chatGrant, chatGrantRevision: chat.readGrantRevisions?.[key] ?? 0, request: {
      app: first.app, kind: "read", account: showInvisible(storage ? first.label : accountScopeLabel(first.label, first.providerScope)!), readDuration: duration, title: files.length ? fileTitle : title,
      ...(staged ? { temporaryStorage: true } : {}),
      ...(!accountConsent ? { noAlways: true, oneTimeReason: "unverified-scope" as const } : {}),
      fields: [
        ...files.map(file => ({ label: t("connector.read.file"), value: showInvisible(file.name) + (file.bytes === undefined ? "" : " · " + formatBytes(file.bytes)), source: "server" as const })),
        ...(staged ? [{ label: t("connector.read.temporaryCopy"), value: t(savesCopy ? "connector.read.stagedDownload" : "connector.read.staged") }] : []),
        ...(askRead ? [{ label: t("connector.read.permission"), value: scope }] : []),
        ...(askStorage && askRead ? [{ label: t("connector.read.storage"), value: t("connector.read.onceStorage") }] : []),
      ],
      ...jsonDetails(group.map(r => ({ operation: r.operation, arguments: r.args }))),
    } });
  }
  // Compared again immediately before dispatch, including grants already held at review time.
  return { reviews, binding: JSON.stringify(bindings) };
}

type AccountGrantIdentity = [AppId, string | null, number | null, number, Connection["readPolicy"], string?];

export function accountReadRevision(conn: Connection, id?: string | null) {
  const account = conn.accounts?.find(a => a.id === id || a.composioId === id);
  return (conn.readPolicyRevision ?? 0) + (account?.readRevision ?? 0);
}

function accountGrantKey(read: AccountRead, conn: Connection): string {
  const identity: AccountGrantIdentity = [read.app, read.accountId ?? null, read.connectedAt ?? null, accountReadRevision(conn, read.accountId), conn.readPolicy ?? "allow"];
  if (read.providerScope !== undefined) identity.push(read.providerScope);
  return JSON.stringify(identity);
}

/** Reusable consent and its Settings control must resolve exactly the same active identity. */
function grantAccount(conn: Connection, id: string | undefined | null, generation: number | undefined | null, scope?: string) {
  if (!id || conn.uninstalled || conn.disconnected || (scopedProviderAccount(conn.app) && !scope)) return;
  return conn.accounts?.find(a => a.status === "active" && (a.id === id || a.composioId === id) && (a.connectedAt ?? null) === (generation ?? null));
}

function parseChatGrant(key: string): AccountGrantIdentity | undefined {
  try {
    const value = JSON.parse(key);
    if (Array.isArray(value) && (value.length === 5 || (value.length === 6 && typeof value[5] === "string")) && value[4] === "chat" && typeof value[0] === "string" &&
        typeof value[1] === "string" && (value[2] === null || typeof value[2] === "number") && typeof value[3] === "number")
      return value as AccountGrantIdentity;
  } catch { /* Health and desktop grants use their own formats. */ }
}

export function accountScopeLabel(account: string | undefined, mailbox?: string): string | undefined {
  return mailbox && mailbox !== "me" ? [account, mailbox].filter(Boolean).join(" / ") : account;
}

export interface ChatConnectorReadGrant {
  chatId: string;
  chatTitle: string;
  app: AppId | ChatReadPlugin;
  appName: string;
  accountLabel?: string;
  grantKey: string;
}

/** Lists every live per-chat connector read grant (`readPolicy: "chat"`) across all chats. */
export function listChatReadGrants(userId: string): ChatConnectorReadGrant[] {
  const state = user(userId);
  const byApp = new Map(state.connections.map((c) => [c.app, c]));
  const out: ChatConnectorReadGrant[] = [];
  for (const chat of state.chats) {
    for (const grantKey of chat.readGrants ?? []) {
      const plugin = pluginChatGrant(userId, grantKey);
      if (plugin) {
        out.push({ chatId: chat.id, chatTitle: chat.title, ...plugin, grantKey });
        continue;
      }
      const identity = parseChatGrant(grantKey);
      if (!identity) continue;
      const [app, accountId, connectedAt, revision, , mailbox] = identity;
      const conn = byApp.get(app as AppId);
      if (!conn || conn.uninstalled || conn.disconnected || conn.state === "needs-setup") continue;
      if (accountReadRevision(conn, accountId) !== revision) continue;
      const acct = grantAccount(conn, accountId, connectedAt, mailbox);
      if (!acct) continue;
      out.push({
        chatId: chat.id,
        chatTitle: chat.title,
        app: conn.app,
        appName: conn.name,
        accountLabel: accountScopeLabel(acct.alias || acct.label || conn.account, mailbox),
        grantKey,
      });
    }
  }
  return out;
}

export function revokeChatReadGrant(userId: string, chatId: string, grantKey: string): boolean {
  const parsed = parseChatGrant(grantKey);
  const state = user(userId);
  const chat = state.chats.find((c) => c.id === chatId);
  const plugin = pluginChatGrant(userId, grantKey);
  if ((!parsed && !plugin) || !chat) return false;
  if (!chat.readGrants?.includes(grantKey)) {
    flushIfDirty();
    return Boolean(chat.readGrantRevisions?.[grantKey]);
  }
  const owner = plugin && state.pluginSettings[plugin.app];
  if (owner) invalidatePendingSends(owner);
  const nextRevs = { ...chat.readGrantRevisions, [grantKey]: (chat.readGrantRevisions?.[grantKey] ?? 0) + 1 };
  const nextGrants = chat.readGrants.filter((g) => g !== grantKey);
  commitPermission(chat, { readGrants: nextGrants, readGrantRevisions: nextRevs }, { readGrants: nextGrants, readGrantRevisions: nextRevs });
  return true;
}

export interface OtherAppChatGrant {
  chatId: string;
  chatTitle: string;
  appId: string;
  appName: string;
  accountLabel?: string;
  grantKey: string;
}

export { otherAppChatGrantKey, parseOtherAppChatGrant };

export function hasOtherAppChatGrant(
  state: { chats: readonly Pick<Chat, "id" | "readGrants">[] },
  chatId: string | undefined,
  other: Pick<OtherApp, "id" | "access" | "seenAt">,
  account?: string,
): boolean {
  if (!chatId) return false;
  const key = otherAppChatGrantKey(other, account);
  if (!key) return false;
  const chat = state.chats.find((c) => c.id === chatId);
  return Boolean(chat?.readGrants?.includes(key));
}

/** Save an offered chat grant only while its app and revocation revision are unchanged. */
export function saveOtherAppChatGrant(userId: string, otherId: string, grant: { chatId: string; key: string; revision: number }): boolean {
  const state = user(userId);
  const chat = state.chats.find(c => c.id === grant.chatId);
  if (!chat || (chat.readGrantRevisions?.[grant.key] ?? 0) !== grant.revision ||
      !state.otherApps.some(a => a.id === otherId && a.access === "ask" && a.seenAt > 0)) return false;
  const grants = chat.readGrants ?? [];
  if (!grants.includes(grant.key)) commitPermission(chat, { readGrants: [...grants, grant.key] });
  return true;
}

/** Lists every live per-chat grant for Composio Other apps across all chats. */
export function listOtherAppChatGrants(userId: string): OtherAppChatGrant[] {
  const state = user(userId);
  const byId = new Map(state.otherApps.map((a) => [a.id, a]));
  const out: OtherAppChatGrant[] = [];
  for (const chat of state.chats) {
    for (const grantKey of chat.readGrants ?? []) {
      const parsed = parseOtherAppChatGrant(grantKey);
      if (!parsed) continue;
      const app = byId.get(parsed.id);
      if (!app || app.access !== "ask" || app.seenAt !== parsed.seenAt) continue;
      out.push({
        chatId: chat.id,
        chatTitle: chat.title,
        appId: app.id,
        appName: app.name,
        ...(parsed.account ? { accountLabel: parsed.account } : {}),
        grantKey,
      });
    }
  }
  return out;
}

/** Revokes a single per-chat Other-app grant by key and bumps its per-chat revision. */
export function revokeOtherAppChatGrant(userId: string, chatId: string, grantKey: string): boolean {
  const parsed = parseOtherAppChatGrant(grantKey);
  const state = user(userId);
  const chat = state.chats.find((c) => c.id === chatId);
  if (!parsed || !chat) return false;
  const entry = state.otherApps.find((a) => a.id === parsed.id);
  if (!chat.readGrants?.includes(grantKey)) {
    flushIfDirty();
    return Boolean(chat.readGrantRevisions?.[grantKey]);
  }
  const nextRevs = { ...chat.readGrantRevisions, [grantKey]: (chat.readGrantRevisions?.[grantKey] ?? 0) + 1 };
  const nextGrants = chat.readGrants.filter((g) => g !== grantKey);
  if (entry) invalidatePendingSends(entry);
  commitPermission(chat, { readGrants: nextGrants, readGrantRevisions: nextRevs }, { readGrants: nextGrants, readGrantRevisions: nextRevs });
  return true;
}

/** Revokes all per-chat Other-app grants for one app (or every Other app if omitted). */
export function revokeOtherAppChatGrants(userId: string, otherId?: string): boolean {
  const state = user(userId);
  let changed = false;
  for (const chat of state.chats) {
    if (!chat.readGrants?.length) continue;
    const kept: string[] = [];
    const nextRevs = { ...chat.readGrantRevisions };
    let chatChanged = false;
    for (const key of chat.readGrants) {
      const parsed = parseOtherAppChatGrant(key);
      if (parsed && (otherId === undefined || parsed.id === otherId)) {
        nextRevs[key] = (nextRevs[key] ?? 0) + 1;
        chatChanged = true;
        changed = true;
      } else {
        kept.push(key);
      }
    }
    if (chatChanged) {
      commitPermission(chat, { readGrants: kept, readGrantRevisions: nextRevs }, { readGrants: kept, readGrantRevisions: nextRevs });
    }
  }
  if (changed) {
    for (const entry of state.otherApps) {
      if (otherId === undefined || entry.id === otherId) invalidatePendingSends(entry);
    }
  }
  return changed;
}

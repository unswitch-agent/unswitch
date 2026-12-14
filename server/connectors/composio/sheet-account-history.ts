import { createHash } from "node:crypto";
import { asRecord } from "../../../shared/record.ts";
import type { ChatMessage, ConnectedAccount, Connection } from "../../../shared/types.ts";
import type { Review } from "../../core/tools.ts";
import { save, user, type UserState } from "../../store/db.ts";
import type { PlannedCall } from "../access.ts";
import { parseJson } from "../review-card.ts";
import { activeAccounts, COMPOSIO_ACCOUNT_ID_RE, hasMixedAccountStatus } from "./account-routing.ts";
import { appForSlug, isBuiltInToolkitHandle } from "./toolkits.ts";

// A previous success can veto an implicit switch. It never authorizes a call.
// Scope both digests to this chat and workbook, without copying file IDs,
// account names, or provider subjects into the history.
const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const workbook = (call: PlannedCall) => typeof call.args.spreadsheet_id === "string" &&
  appForSlug(call.slug) === "google-sheets" ? call.args.spreadsheet_id.trim() : undefined;

function selector(value: unknown): value is string {
  return typeof value === "string" && (COMPOSIO_ACCOUNT_ID_RE.test(value) ||
    (isBuiltInToolkitHandle(value) && appForSlug(value) === "google-sheets"));
}

// Older chats can have an implicit account recorded only on the approved
// action adjacent to a completed tool. Ignore prose, labels and failed calls.
function previousSelector(messages: ChatMessage[], file: string): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant" || !message.parts) continue;
    for (let j = message.parts.length - 1; j >= 0; j--) {
      const part = message.parts[j];
      if (part?.type !== "activity" || part.tool !== "COMPOSIO_MULTI_EXECUTE_TOOL" || part.status !== "done") continue;
      const next = message.parts[j + 1];
      const approved = next?.type === "approval" && next.app === "google-sheets" && next.status === "approved" && next.details
        ? parseJson(next.details) : undefined;
      const tools = asRecord(part.trace?.args)?.tools;
      for (const rows of [approved, tools]) {
        if (!Array.isArray(rows)) continue;
        for (const raw of rows) {
          const row = asRecord(raw);
          const slug = row?.action ?? row?.tool_slug;
          const id = row?.accountId ?? row?.connected_account_id ?? row?.account;
          if (typeof slug === "string" && appForSlug(slug) === "google-sheets" && selector(id) &&
              asRecord(row?.with ?? row?.arguments)?.spreadsheet_id === file) return id;
        }
      }
    }
  }
}

export function sheetAccountRefusal(state: UserState, chatId: string, call: PlannedCall, conn: Connection): Review | undefined {
  const file = workbook(call);
  if (!file || call.account) return;
  const key = digest(chatId, file);
  const tag = state.chats.find(c => c.id === chatId)?.sheetAccounts?.[key];
  const previous = tag ? undefined : previousSelector(state.messages[chatId] ?? [], file);
  if (!tag && !previous) return;
  const matches = (a: ConnectedAccount) => {
    if (tag && a.providerIdentity && digest(key, "identity", a.providerIdentity) === tag) return true;
    return [a.composioId, ...(a.providerAliases ?? [])].some(id =>
      selector(id) && (tag ? digest(key, "selector", id) === tag : id === previous));
  };
  const active = activeAccounts(conn);
  const found = active.filter(matches);
  const id = found[0]?.composioId;
  if (found.length === 1 && selector(id)) {
    if (active.length === 1 && !hasMixedAccountStatus(conn)) return;
    return { outcome: "refuse", retryable: true,
      reason: `This workbook previously opened with Google Sheets account ${id}. Specify that account explicitly if it is still intended.` };
  }
  return { outcome: "refuse",
    reason: "The previous Google Sheets account for this workbook could not be verified. Refresh Connections and confirm the intended account with the user. Do not try another account automatically." };
}

// Snapshot the actual reviewed route before the network call. Only a matched
// provider acknowledgement can establish or replace the last successful route.
export function trackSheetAccounts(userId: string, chatId: string, calls: PlannedCall[]) {
  if (!calls.some(workbook)) return;
  const state = user(userId);
  const chat = state.chats.find(c => c.id === chatId);
  if (!chat) return;
  const accounts = activeAccounts(state.connections.find(c => c.app === "google-sheets"));
  const routes = calls.map(call => {
    const file = workbook(call);
    const id = call.account;
    if (!file || !selector(id)) return;
    const account = accounts.find(a => a.composioId === id);
    if (!account) return;
    const key = digest(chatId, file);
    const tag = account.providerIdentity ? digest(key, "identity", account.providerIdentity) : digest(key, "selector", id);
    return { key, tag };
  });
  return (steps: readonly { status: string }[]) => {
    if (!user(userId).chats.includes(chat)) return;
    const history = new Map(Object.entries(chat.sheetAccounts ?? {}));
    let changed = false;
    for (const [i, route] of routes.entries()) {
      if (!route || steps[i]?.status !== "confirmed" || history.get(route.key) === route.tag) continue;
      history.delete(route.key);
      history.set(route.key, route.tag);
      changed = true;
    }
    if (changed) {
      chat.sheetAccounts = Object.fromEntries([...history].slice(-128));
      save();
    }
  };
}

// The assistant looks in the mail that is kept on this computer before it asks a mail server. The answer only comes from here
// when it is the one the server would give: the folder was looked at a moment ago, and everything that could match is here.
import { user } from "../../store/db.ts";
import { type FoundRow, type KeptMail, keptMail, type KeptRow, type MailText } from "../../store/kept-mail.ts";
import { mailRef } from "../../../shared/page-changes.ts";
import { samePageAccount } from "../../../shared/pages.ts";
import type { ReadMailBatchEntry, ReadMailBodyResult } from "../../broker/direct-mail-transport.ts";
import type { searchMessages } from "./imap-operations.ts";
import type { DirectMailAppId } from "./mail-rules.ts";
import type { DirectAccountSecret } from "./store.ts";

type FoundMail = Awaited<ReturnType<typeof searchMessages>>[number];
/** A little longer than a folder waits for its next look while the app is open. */
const RECENT_MS = 6.5 * 60_000;
const KNOWN = new Set(["account", "folder", "query", "from", "subject", "unread_only", "since", "limit"]);

/** Only the accounts on the Inbox page have mail here. */
function keptOf(userId: string, app: DirectMailAppId, { id, connectedAt }: DirectAccountSecret): KeptMail | undefined {
  const state = user(userId), account = { app, accountId: id, connectedAt };
  return state.pages?.inbox?.some(source => samePageAccount(source, account)) ? keptMail(state, account) : undefined;
}
const nameOf = (folder: string) => folder.toUpperCase() === "INBOX" ? "INBOX" : folder;
const words = (value: unknown) => typeof value === "string" ? value.trim() : "";

function foundMail({ ref, messageId, parentId, at, date, from, to, subject, unread, starred }: FoundRow): FoundMail[] {
  const [, uid, uidValidity] = JSON.parse(ref) as [string, number, string], sent = Date.parse(date ?? "");
  return [{
    messageId, parentId, receivedAt: at, uid, uidValidity, date: new Date(Number.isNaN(sent) ? at : sent).toISOString().slice(0, 16).replace("T", " "),
    from: from || "(unknown sender)", to, subject: subject || "(no subject)", unread, flagged: starred,
  }];
}

/**
 * What a search finds here, with the moment its folder was last looked at. Nothing when the mail server may know more.
 * `offline`: the server can't be reached, so whatever is here is better than no answer, and how old it is has to be said.
 */
export async function searchKeptMail(userId: string, app: DirectMailAppId, account: DirectAccountSecret, args: Record<string, unknown>, offline = false): Promise<{ items: FoundMail[]; checkedAt: number } | undefined> {
  const kept = keptOf(userId, app, account);
  if (!kept || Object.entries(args).some(([name, value]) => value !== undefined && !KNOWN.has(name))) return;
  const folder = nameOf(words(args.folder) || "INBOX"), query = words(args.query), day = words(args.since);
  const since = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : undefined;
  const limit = Math.min(Math.max(Math.trunc(Number(args.limit)) || 20, 1), 50);
  const rows = await kept.find({ words: query, folder, from: words(args.from), subject: words(args.subject), unread: args.unread_only === true || String(args.unread_only).toLowerCase() === "true", since, limit });
  const covered = kept.folders.get(folder), items = () => rows.flatMap(foundMail).sort((a, b) => b.uid - a.uid);
  if (offline) {
    const checkedAt = covered?.checkedAt ?? (await kept.size()).checkedAt;
    return rows.length && checkedAt ? { items: items(), checkedAt } : undefined;
  }
  if (!covered || Date.now() - covered.checkedAt > RECENT_MS) return;
  const { since: from = -Infinity } = covered, last = rows.at(-1);
  // Older mail is only on the server. It doesn't matter when enough newer messages match, or when nothing older was asked for.
  if (from > (since ?? -Infinity) && !(rows.length >= limit && last && last.at >= from)) return;
  // The server also looks in what is not kept, such as the end of a very long message.
  if (!rows.length && query) return;
  return { items: items(), checkedAt: covered.checkedAt };
}

const bodyOf = ({ from, subject, date = "" }: KeptRow, { plain, html, to, cc = "", replyTo = "", messageId = "", files, pictures }: MailText, uidValidity: string): ReadMailBodyResult => ({
  from, replyTo, to, cc, subject, date, messageId, text: plain, html, uidValidity, ...(pictures?.length ? { pictures } : {}),
  attachments: files.flatMap(({ name, type = "application/octet-stream", size, part }) => part ? [{ part, filename: name || undefined, contentType: type, size }] : []),
});

/** Messages the assistant names by their number, when all of them are here. What a message says never changes under its number. */
export async function readKeptMail(userId: string, app: DirectMailAppId, account: DirectAccountSecret, folder: string, uids: readonly number[], uidValidity: unknown): Promise<Extract<ReadMailBatchEntry, { ok: true }>[] | undefined> {
  const kept = keptOf(userId, app, account);
  if (!kept || typeof uidValidity !== "string") return;
  const found: Extract<ReadMailBatchEntry, { ok: true }>[] = [];
  for (const uid of uids) {
    const held = await kept.text(mailRef({ folder: nameOf(folder), uid, uidValidity }));
    if (!held) return;
    found.push({ uid, ok: true, message: bodyOf(held.row, held.text, uidValidity) });
  }
  return found;
}

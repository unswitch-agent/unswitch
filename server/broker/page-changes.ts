// One change the person made on the Inbox or Calendar page. Their signed click is the permission, for that change only: the
// vault works out from the click which request to expect, lets that request through once, and forgets it after a minute.
// Anything that differs is reviewed like any other request. The same plan is what the app sends, so there is one source.
import { isDeepStrictEqual } from "node:util";
import type { EventChange, EventFields, MailChange, OutgoingMail } from "../../shared/page-changes.ts";
import { calendarEnd, isWholeDay, readEventChange, readMailChange, readMailRef, readOutgoingMail, readPictures } from "../../shared/page-changes.ts";
import { mailActions, type PageAccount } from "../../shared/pages.ts";
import { isRecord } from "../../shared/record.ts";
import { parseSafeRecipients } from "../../shared/mail-address.ts";
import { occurrences } from "../connectors/direct/calendar-occurrences.ts";
import { macCalendarEffect } from "../connectors/direct/mac-calendar-protocol.ts";

type Row = Record<string, unknown>;
export interface HostedCall { slug: string; args: Row; account: string }
export interface DirectRequest extends Row { app: string; accountId: string; connectedAt?: number }
export interface MailRequest extends DirectRequest { op: string; args: Row }

const isHosted = ({ app }: PageAccount) => app === "gmail" || app === "outlook" || app === "google-calendar";
const known = ({ app, accountId, connectedAt }: PageAccount): DirectRequest => ({ app, accountId, connectedAt });

/** Messages in the same folder go in one request, so ten of them need one sign-in and not ten. */
export function mailRequests({ account, do: action, refs, to }: MailChange): MailRequest[] {
  const groups = new Map<string, { folder: string; uidValidity: string; uids: number[] }>();
  for (const ref of refs) {
    const place = readMailRef(account.app, ref);
    if (!place || "id" in place) throw new Error("This message is no longer here.");
    const key = JSON.stringify([place.folder, place.uidValidity]);
    const group = groups.get(key) ?? { folder: place.folder, uidValidity: place.uidValidity, uids: [] };
    group.uids.push(place.uid);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ folder, uidValidity, uids }) => {
    const where = { folder, uids, uid_validity: uidValidity };
    return { ...known(account), ...(action === "trash" ? { op: "delete", args: where }
      : { op: "update", args: { ...where, action: action === "read" ? "mark_read" : action === "unread" ? "mark_unread" : action, ...(to === undefined ? {} : { destination_folder: to }) } }) };
  });
}

export function sendRequest(mail: OutgoingMail): MailRequest {
  const { account, to, cc, bcc, subject, text, answers, forwards } = mail;
  const original = forwards === undefined ? undefined : readMailRef(account.app, forwards);
  if (original && "id" in original) throw new Error("This message is no longer here.");
  return { ...known(account), op: "send", args: { to, ...(cc.trim() ? { cc } : {}), ...(bcc.trim() ? { bcc } : {}), subject, body: text,
    ...(answers ? { in_reply_to: answers } : {}), ...(original ? { forward: { folder: original.folder, uid: original.uid, uid_validity: original.uidValidity } } : {}) } };
}

/** Composio runs up to twenty operations at a time. */
const BATCH = 20;
const batches = (calls: HostedCall[]) => Array.from({ length: Math.ceil(calls.length / BATCH) }, (_, index) => calls.slice(index * BATCH, (index + 1) * BATCH));

export function hostedMailCalls({ account, do: action, refs, to }: MailChange): HostedCall[][] {
  const { app, accountId } = account;
  if (!mailActions(app).includes(action)) throw new Error("This account can't do that from here.");
  if (app === "outlook") {
    return batches(refs.map(ref => ({ slug: "OUTLOOK_UPDATE_EMAIL", account: accountId, args: { user_id: "me", message_id: ref, is_read: action === "read" } })));
  }
  if (action === "trash") return batches(refs.map(ref => ({ slug: "GMAIL_MOVE_TO_TRASH", account: accountId, args: { user_id: "me", message_id: ref } })));
  const labels = action === "read" ? { removeLabelIds: ["UNREAD"] } : action === "unread" ? { addLabelIds: ["UNREAD"] }
    : { ...(to === undefined ? {} : { addLabelIds: [to] }), removeLabelIds: ["INBOX"] };
  return [[{ slug: "GMAIL_BATCH_MODIFY_MESSAGES", account: accountId, args: { userId: "me", messageIds: refs, ...labels } }]];
}

const addresses = (value: string) => value.trim() ? parseSafeRecipients(value, "to", false).map(({ address }) => address) : [];

export function hostedSendCall({ account, to, cc, bcc, subject, text }: OutgoingMail): HostedCall {
  const [first, ...others] = addresses(to), copies = addresses(cc), blind = addresses(bcc);
  if (!first) throw new Error("Say who this goes to.");
  if (account.app === "gmail") return { slug: "GMAIL_SEND_EMAIL", account: account.accountId, args: { user_id: "me", recipient_email: first,
    ...(others.length ? { extra_recipients: others } : {}), ...(copies.length ? { cc: copies } : {}), ...(blind.length ? { bcc: blind } : {}),
    subject, body: text, is_html: false, include_signature: false } };
  // Outlook takes one main recipient. Everyone else still sees the same message, as a copy.
  return { slug: "OUTLOOK_SEND_EMAIL", account: account.accountId, args: { user_id: "me", to: first, ...(others.length || copies.length ? { cc_emails: [...others, ...copies] } : {}),
    ...(blind.length ? { bcc_emails: blind } : {}), subject, body: text, is_html: false, save_to_sent_items: true } };
}

const clean = ({ place, notes }: EventFields) => ({ ...(place?.trim() ? { location: place } : {}), ...(notes?.trim() ? { description: notes } : {}) });

export function hostedEventCall({ account, event }: Extract<EventChange, { do: "create" }>): HostedCall {
  const end = calendarEnd(event) ?? event.start;
  // This operation takes a time without an offset, next to the time zone it is in.
  const utc = (value: string) => new Date(value).toISOString().slice(0, 19);
  return { slug: "GOOGLECALENDAR_CREATE_EVENT", account: account.accountId, args: { calendar_id: "primary", summary: event.title,
    ...(isWholeDay(event.start) ? { start_date: event.start, end_date: end } : { start_datetime: utc(event.start), end_datetime: utc(end), timezone: "UTC" }),
    ...clean(event), exclude_organizer: true, create_meeting_room: false, send_updates: "none" } };
}

/** Everything about a Mac calendar change is known from the click. */
export function macRequestFor(change: EventChange): DirectRequest {
  const base = known(change.account);
  if (change.do === "create") {
    const { event } = change;
    return { ...base, mac: { op: "create", title: event.title, start: event.start, end: calendarEnd(event), ...clean(event) } };
  }
  const { ref } = change;
  if (!("key" in ref)) throw new Error("This event is no longer here.");
  const which = { key: ref.key, originalStart: ref.start, version: ref.version };
  if (change.do === "delete") return { ...base, mac: { op: "delete", ...which } };
  const { event } = change;
  const all: Row = { title: event.title, start: event.start, end: calendarEnd(event), location: event.place ?? "", description: event.notes ?? "" };
  const names = { title: "title", start: "start", end: "end", place: "location", notes: "description" } as const;
  return { ...base, mac: { op: "edit", ...which, changes: Object.fromEntries(change.only.map(name => [names[name], all[names[name]]])) } };
}

/** The event in a calendar file, as the page shows it. */
function sameEvent(ics: unknown, event: EventFields): boolean {
  if (typeof ics !== "string") return false;
  const start = Date.parse(event.start), span = 400 * 86_400_000;
  const found = occurrences(ics, new Date(start - span), new Date(start + span));
  const [first] = found;
  const at = (value?: string) => value && !isWholeDay(value) && value.endsWith("Z") ? Date.parse(value) : value;
  const plain = (value?: string) => (value ?? "").replace(/\s+/g, " ").trim();
  const same = (value: string | undefined, wanted: string | undefined) => plain(value) === plain(wanted);
  return found.length === 1 && !!first && same(first.title, event.title) && at(first.start) === at(event.start) && at(first.end) === at(calendarEnd(event)) &&
    same(first.place, event.place) && (event.notes === undefined || same(first.notes, event.notes));
}

/** A calendar server's file is written after the click, so the vault reads it and checks that it says what the person saw. */
function calDavMatch(change: EventChange) {
  return (effect: string, params: Row): boolean => {
    if (!isDeepStrictEqual(known(change.account), { app: params.app, accountId: params.accountId, connectedAt: params.connectedAt }) || params.op !== undefined || params.mac !== undefined) return false;
    const headers = Object.fromEntries(Object.entries(isRecord(params.headers) ? params.headers : {}).map(([key, value]) => [key.toLowerCase(), value]));
    if (change.do === "create") {
      const { calendar } = change;
      return effect === "write" && params.method === "PUT" && headers["if-none-match"] === "*" && typeof params.url === "string" && !!calendar &&
        new URL(".", params.url).href === new URL(calendar.endsWith("/") ? calendar : calendar + "/").href && sameEvent(params.body, change.event);
    }
    const { ref } = change;
    if (!("url" in ref) || params.url !== ref.url || headers["if-match"] !== ref.version) return false;
    return change.do === "delete" ? effect === "delete" && params.method === "DELETE" : effect === "write" && params.method === "PUT" && sameEvent(params.body, change.event);
  };
}

type Expected = { direct: (effect: string, params: Row) => boolean } | { hosted: HostedCall[] } | { picture: string };

/** Where the vault finds the folder itself, it compares it again when it moves the message. Here it only has to name one. */
function sameRequest(plan: DirectRequest) {
  return (_effect: string, params: Row) => {
    const { op, args, mac } = params;
    const { reviewedPlacement: _placement, ...rest } = isRecord(args) ? args : {};
    return isDeepStrictEqual(plan, { app: params.app, accountId: params.accountId, connectedAt: params.connectedAt,
      ...(op === undefined ? {} : { op, args: rest }), ...(mac === undefined ? {} : { mac }) });
  };
}

/** The requests one signed click stands for. Nothing when it isn't a change this page can make. */
function expected(pathname: string, body: unknown): Expected[] | undefined {
  if (pathname === "/api/pages/inbox/changes") {
    const change = readMailChange(body);
    return change && (isHosted(change.account) ? hostedMailCalls(change).map(hosted => ({ hosted })) : mailRequests(change).map(plan => ({ direct: sameRequest(plan) })));
  }
  if (pathname === "/api/pages/inbox/send") {
    const mail = readOutgoingMail(body);
    return mail && [isHosted(mail.account) ? { hosted: [hostedSendCall(mail)] } : { direct: sameRequest(sendRequest(mail)) }];
  }
  if (pathname === "/api/pages/calendar/changes") {
    const change = readEventChange(body);
    if (!change) return;
    if (change.account.app === "google-calendar") return change.do === "create" ? [{ hosted: [hostedEventCall(change)] }] : undefined;
    if (change.account.app !== "mac-calendar") return change.account.app === "outlook" ? undefined : [{ direct: calDavMatch(change) }];
    const plan = macRequestFor(change);
    macCalendarEffect(plan);
    return [{ direct: sameRequest(plan) }];
  }
  return pathname === "/api/pages/inbox/pictures" ? readPictures(body)?.map(picture => ({ picture })) : undefined;
}

export const isPageChange = (method: string, pathname: string) => method.toUpperCase() === "POST" && /^\/api\/pages\/(?:inbox\/(?:changes|send|pictures)|calendar\/changes)$/.test(pathname);

const LASTS = 60_000, MAX_WAITING = 256;

export class PageChanges {
  private waiting: { expires: number; live: () => boolean; expected: Expected }[] = [];

  clear() { this.waiting = []; }

  /** Called with a verified signature. The answer runs when the app accepts the request. */
  authorize(method: string, pathname: string, body: unknown, live: () => boolean): (() => void) | undefined {
    if (!isPageChange(method, pathname)) return;
    let plan: Expected[] | undefined;
    try { plan = expected(pathname, body); } catch { return; }
    if (!plan?.length) return;
    return () => {
      if (!live()) return;
      const now = Date.now();
      this.waiting = [...this.waiting.filter(item => item.expires > now), ...plan.map(item => ({ expires: now + LASTS, live, expected: item }))].slice(-MAX_WAITING);
    };
  }

  private take(match: (expected: Expected) => boolean): number | undefined {
    const now = Date.now();
    const index = this.waiting.findIndex(item => item.expires > now && item.live() && match(item.expected));
    return index < 0 ? undefined : this.waiting.splice(index, 1)[0]?.expires;
  }

  /** When this exact request was just asked for by a click, until when it may leave. It can't be used twice. */
  direct(effect: string, params: Row) { return this.take(item => "direct" in item && item.direct(effect, params)); }
  hosted(calls: readonly { slug: string; args: Row; account?: string }[]) {
    return this.take(item => "hosted" in item && isDeepStrictEqual(item.hosted, calls.map(({ slug, args, account }) => ({ slug, args, account }))));
  }
  picture(url: unknown) { return this.take(item => "picture" in item && item.picture === url); }
}

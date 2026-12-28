// One change the person made on the Inbox or Calendar page. Their signed click is the permission, for that change only: the
// vault works out from the click which request to expect, lets that request through once, and forgets it after a minute.
// Anything that differs is reviewed like any other request. The same plan is what the app sends, so there is one source.
import { isDeepStrictEqual } from "node:util";
import type { EventChange, EventFields, MailChange, OutgoingMail } from "../../shared/page-changes.ts";
import { calendarEnd, isWholeDay, readEventChange, readMailChange, readMailRef, readOutgoingMail, readPictures } from "../../shared/page-changes.ts";
import { mailActions, type PageAccount } from "../../shared/pages.ts";
import { isRecord } from "../../shared/record.ts";
import type { AttachmentPlan } from "../connectors/composio/file-stage.ts";
import { parseSafeRecipients } from "../../shared/mail-address.ts";
import { changedCalendar, sameEvent } from "../connectors/direct/calendar-change.ts";
import { occurrences } from "../connectors/direct/calendar-occurrences.ts";
import { beforeRepeating, ruleText, startRepeating } from "../connectors/direct/calendar-repeat.ts";
import { macCalendarEffect } from "../connectors/direct/mac-calendar-protocol.ts";
import { zonedClock, zonedInstant } from "../connectors/direct/zoned-time.ts";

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

/** Sends a message, or keeps the same message as a draft. */
export function sendRequest(mail: OutgoingMail, op: "send" | "draft" = "send"): MailRequest {
  const { account, to, cc, bcc, subject, text, html, files, answers, forwards } = mail;
  const original = forwards === undefined ? undefined : readMailRef(account.app, forwards);
  if (original && "id" in original) throw new Error("This message is no longer here.");
  return { ...known(account), op, args: { to, ...(cc.trim() ? { cc } : {}), ...(bcc.trim() ? { bcc } : {}), subject, body: text, ...(html === undefined ? {} : { html }),
    ...(files ? { attachments: files.map(({ name, type, bytes, sha256 }) => ({ filename: name, contentType: type, bytes, sha256 })) } : {}),
    ...(answers ? { in_reply_to: answers } : {}), ...(original ? { forward: { folder: original.folder, uid: original.uid, uid_validity: original.uidValidity } } : {}) } };
}

/** Composio runs up to twenty operations at a time. */
const BATCH = 20;
const batches = (calls: HostedCall[]) => Array.from({ length: Math.ceil(calls.length / BATCH) }, (_, index) => calls.slice(index * BATCH, (index + 1) * BATCH));

/** Gmail keeps these by itself. Of its own labels, only three are places a message can leave. */
const KEPT = new Set(["SENT", "DRAFT"]), LEFT = new Set(["INBOX", "SPAM", "TRASH"]);
const isOwnLabel = (label: string) => !/^[A-Z_]+$/.test(label);

export function hostedMailCalls({ account, do: action, refs, to, from = "INBOX" }: MailChange): HostedCall[][] {
  const { app, accountId } = account;
  if (!mailActions(app).includes(action)) throw new Error("This account can't do that from here.");
  if (app === "outlook") {
    return batches(refs.map(ref => ({ slug: "OUTLOOK_UPDATE_EMAIL", account: accountId, args: { user_id: "me", message_id: ref, is_read: action === "read" } })));
  }
  if (action === "trash") return batches(refs.map(ref => ({ slug: "GMAIL_MOVE_TO_TRASH", account: accountId, args: { user_id: "me", message_id: ref } })));
  const add = to === undefined || KEPT.has(to) ? [] : [to], leaves = action === "archive" ? "INBOX" : from;
  const remove = leaves !== to && (LEFT.has(leaves) || isOwnLabel(leaves)) ? [leaves] : [];
  const labels = action === "read" ? { removeLabelIds: ["UNREAD"] } : action === "unread" ? { addLabelIds: ["UNREAD"] }
    : { ...(add.length ? { addLabelIds: add } : {}), ...(remove.length ? { removeLabelIds: remove } : {}) };
  if (!Object.keys(labels).length) throw new Error("This account can't do that from here.");
  return [[{ slug: "GMAIL_BATCH_MODIFY_MESSAGES", account: accountId, args: { userId: "me", messageIds: refs, ...labels } }]];
}

const addresses = (value: string) => value.trim() ? parseSafeRecipients(value, "to", false).map(({ address }) => address) : [];

export function hostedSendCall({ account, to, cc, bcc, subject, text, html }: OutgoingMail): HostedCall {
  const content = html === undefined ? { body: text, is_html: false } : { body: html, is_html: true };
  const [first, ...others] = addresses(to), copies = addresses(cc), blind = addresses(bcc);
  if (!first) throw new Error("Say who this goes to.");
  if (account.app === "gmail") return { slug: "GMAIL_SEND_EMAIL", account: account.accountId, args: { user_id: "me", recipient_email: first,
    ...(others.length ? { extra_recipients: others } : {}), ...(copies.length ? { cc: copies } : {}), ...(blind.length ? { bcc: blind } : {}),
    subject, ...content, include_signature: false } };
  // Outlook takes one main recipient. Everyone else still sees the same message, as a copy.
  return { slug: "OUTLOOK_SEND_EMAIL", account: account.accountId, args: { user_id: "me", to: first, ...(others.length || copies.length ? { cc_emails: [...others, ...copies] } : {}),
    ...(blind.length ? { bcc_emails: blind } : {}), subject, ...content, save_to_sent_items: true } };
}

/** The same message with files. Composio takes those one after the other, before the message itself. */
export function hostedFilePlan(mail: OutgoingMail): Pick<AttachmentPlan, "app" | "accountId" | "fields" | "files"> {
  const { app, accountId } = mail.account;
  if (app !== "gmail" && app !== "outlook" || !mail.files) throw new Error("This account can't send files from here.");
  return { app, accountId, fields: hostedSendCall(mail).args, files: mail.files.map(({ name, type, bytes, sha256 }) => ({ name, mimetype: type, bytes, sha256 })) };
}

const clean = ({ place, notes }: EventFields) => ({ ...(place?.trim() ? { location: place } : {}), ...(notes?.trim() ? { description: notes } : {}) });

export function hostedEventCall({ account, event }: Extract<EventChange, { do: "create" }>): HostedCall {
  const end = calendarEnd(event) ?? event.start, { repeat } = event, zone = repeat?.zone ?? "UTC";
  // This operation takes a time without an offset, next to the time zone it is in.
  const clock = (value: string) => zonedClock(value, zone) ?? "";
  const { until } = repeat ?? {}, last = until && repeat?.zone ? zonedInstant(until + "T23:59:59", zone) : until;
  return { slug: "GOOGLECALENDAR_CREATE_EVENT", account: account.accountId, args: { calendar_id: "primary", summary: event.title,
    ...(isWholeDay(event.start) ? { start_date: event.start, end_date: end } : { start_datetime: clock(event.start), end_datetime: clock(end), timezone: zone }),
    ...(repeat ? { recurrence: ["RRULE:" + ruleText(repeat, isWholeDay(event.start) ? event.start : clock(event.start).slice(0, 10), last)] } : {}),
    ...clean(event), exclude_organizer: true, create_meeting_room: false, send_updates: "none" } };
}

/** Everything about a Mac calendar change is known from the click. */
export function macRequestFor(change: EventChange): DirectRequest {
  const base = known(change.account);
  if (change.do === "create") {
    const { event } = change;
    return { ...base, mac: { op: "create", title: event.title, start: event.start, end: calendarEnd(event), ...clean(event), ...(event.repeat ? { repeat: event.repeat } : {}) } };
  }
  const { ref } = change;
  if (!("key" in ref)) throw new Error("This event is no longer here.");
  const which = { key: ref.key, originalStart: ref.start, version: ref.version };
  // The Mac only changes a series, or tells guests, when the request says so in as many words.
  const reach = { ...(change.which ? { span: change.which } : {}), ...(change.guests ? { guests: change.guests.count } : {}) };
  if (change.do === "delete") return { ...base, mac: { op: "delete", ...which, ...reach } };
  const { event } = change;
  const all: Row = { title: event.title, start: event.start, end: calendarEnd(event), location: event.place ?? "", description: event.notes ?? "", repeat: event.repeat };
  const names = { title: "title", start: "start", end: "end", place: "location", notes: "description", repeat: "repeat" } as const;
  return { ...base, mac: { op: "edit", ...which, ...reach, changes: Object.fromEntries(change.only.map(name => [names[name], all[names[name]]])) } };
}

/** A new event's file holds that event and nothing else. How it repeats is worked out again from the same event without it. */
function onlyEvent(ics: unknown, { repeat, ...event }: EventFields): boolean {
  if (typeof ics !== "string") return false;
  if (repeat) {
    const once = beforeRepeating(ics);
    return onlyEvent(once, event) && startRepeating(once, event, repeat) === ics;
  }
  const start = Date.parse(event.start), span = 400 * 86_400_000;
  const [first, ...others] = occurrences(ics, new Date(start - span), new Date(start + span));
  return !!first && !others.length && !first.repeats && sameEvent(first, event);
}

/** When the file was written is the one thing the app adds by itself. */
const undated = (ics: string) => ics.replace(/^DTSTAMP:\d{8}T\d{6}Z(?=\r?$)/gm, "DTSTAMP");

/** A calendar server's file is written after the click. The vault saw the original too, so it knows what the new one must be. */
function calDavMatch(change: EventChange): Direct {
  const mine = (params: Row) => isDeepStrictEqual(known(change.account), { app: params.app, accountId: params.accountId, connectedAt: params.connectedAt }) && params.op === undefined && params.mac === undefined;
  const headers = (params: Row) => Object.fromEntries(Object.entries(isRecord(params.headers) ? params.headers : {}).map(([key, value]) => [key.toLowerCase(), value]));
  if (change.do === "create") {
    const { calendar, event } = change;
    return { direct: (effect, params) => mine(params) && effect === "write" && params.method === "PUT" && headers(params)["if-none-match"] === "*" && typeof params.url === "string" && !!calendar &&
      new URL(".", params.url).href === new URL(calendar.endsWith("/") ? calendar : calendar + "/").href && onlyEvent(params.body, event) };
  }
  const { ref } = change;
  const same = (params: Row) => mine(params) && "url" in ref && params.url === ref.url && headers(params)["if-match"] === ref.version;
  return {
    original: params => same(params) && params.method === "GET",
    direct: (effect, params, owner, before) => {
      if (!same(params) || before === undefined) return false;
      const after = changedCalendar(before, change, owner);
      return after === undefined ? effect === "delete" && params.method === "DELETE"
        : effect === (change.guests ? "invite" : "write") && params.method === "PUT" && typeof params.body === "string" && undated(params.body) === undated(after);
    },
  };
}

/** `original`: the read whose answer the change is worked out from. */
interface Direct { direct: (effect: string, params: Row, owner: string, before?: string) => boolean; original?: (params: Row) => boolean }
type Expected = Direct | { hosted: HostedCall[] } | { files: ReturnType<typeof hostedFilePlan> } | { picture: string };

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
    return mail && [!isHosted(mail.account) ? { direct: sameRequest(sendRequest(mail)) } : mail.files ? { files: hostedFilePlan(mail) } : { hosted: [hostedSendCall(mail)] }];
  }
  if (pathname === "/api/pages/inbox/drafts") {
    const mail = readOutgoingMail(body);
    return mail && !isHosted(mail.account) ? [{ direct: sameRequest(sendRequest(mail, "draft")) }] : undefined;
  }
  if (pathname === "/api/pages/calendar/changes") {
    const change = readEventChange(body);
    if (!change) return;
    if (change.account.app === "google-calendar") return change.do === "create" ? [{ hosted: [hostedEventCall(change)] }] : undefined;
    if (change.account.app !== "mac-calendar") return change.account.app === "outlook" ? undefined : [calDavMatch(change)];
    const plan = macRequestFor(change);
    macCalendarEffect(plan);
    return [{ direct: sameRequest(plan) }];
  }
  return pathname === "/api/pages/inbox/pictures" ? readPictures(body)?.map(picture => ({ picture })) : undefined;
}

export const isPageChange = (method: string, pathname: string) => method.toUpperCase() === "POST" && /^\/api\/pages\/(?:inbox\/(?:changes|send|drafts|pictures)|calendar\/changes)$/.test(pathname);

const LASTS = 60_000, MAX_WAITING = 256;

export class PageChanges {
  private waiting: { expires: number; live: () => boolean; expected: Expected; before?: string }[] = [];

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

  private take(match: (expected: Expected, before?: string) => boolean): number | undefined {
    const now = Date.now();
    const index = this.waiting.findIndex(item => item.expires > now && item.live() && match(item.expected, item.before));
    return index < 0 ? undefined : this.waiting.splice(index, 1)[0]?.expires;
  }

  /** When this exact request was just asked for by a click, until when it may leave. It can't be used twice. */
  direct(effect: string, params: Row, owner = "") {
    return this.take((item, before) => {
      // A file that doesn't fit the click is not the clicked change, and gets the ordinary review.
      try { return "direct" in item && item.direct(effect, params, owner, before); } catch { return false; }
    });
  }
  /** What the account just answered to a read. A change that was clicked keeps the file it is about. */
  seen(params: Row, answer: unknown) {
    if (!isRecord(answer) || answer.ok !== true || answer.status !== 200 || typeof answer.body !== "string") return;
    const now = Date.now();
    for (const item of this.waiting) if (item.expires > now && "original" in item.expected && item.expected.original?.(params)) item.before = answer.body;
  }
  hosted(calls: readonly { slug: string; args: Row; account?: string }[]) {
    return this.take(item => "hosted" in item && isDeepStrictEqual(item.hosted, calls.map(({ slug, args, account }) => ({ slug, args, account }))));
  }
  /** How Composio names the account and when it was connected say nothing about the message, so those two are left out. */
  files(plan: unknown) {
    if (!isRecord(plan)) return;
    const { selector: _selector, connectedAt: _connectedAt, ...rest } = plan;
    return this.take(item => "files" in item && isDeepStrictEqual(item.files, rest));
  }
  picture(url: unknown) { return this.take(item => "picture" in item && item.picture === url); }
}

import type { Connection, ProviderObservation } from "../../../shared/types.ts";
import type { PlannedCall } from "../access.ts";
import { record } from "./batch-result.ts";
import { hasAlternateAccount, isCatalogRead } from "./operations.ts";
import { appForSlug } from "./toolkits.ts";

type Row = Record<string, unknown>;
const googleEvents = new Set(["GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_EVENTS_GET", "GOOGLECALENDAR_FIND_EVENT"]);
const outlookEvents = new Set(["OUTLOOK_LIST_EVENTS", "OUTLOOK_SEARCH_EVENTS", "OUTLOOK_GET_USER_CALENDAR_EVENT"]);
const gmailReads = new Set(["GMAIL_LIST_MESSAGES", "GMAIL_FETCH_EMAILS", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
  "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "GMAIL_LIST_THREADS"]);
const outlookReads = new Set(["OUTLOOK_LIST_MAIL_FOLDER_MESSAGES", "OUTLOOK_LIST_MESSAGES", "OUTLOOK_OUTLOOK_LIST_MESSAGES",
  "OUTLOOK_GET_MESSAGE", "OUTLOOK_SEARCH_MESSAGES"]);

function identifier(value: unknown): value is string {
  return typeof value === "string" && !!value && value.length <= 512 && !/[\s\p{C}]/u.test(value);
}

function instant(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function eventStart(row: Row) {
  const start = record(row.start);
  if (!start || row.status === "cancelled" || row.isCancelled || row.recurringEventId || row.originalStartTime ||
      row.recurrence || row.seriesMasterId || (row.type && row.type !== "singleInstance")) return;
  if (typeof start.date === "string" && /^\d{4}-\d\d-\d\d$/.test(start.date) && Number.isFinite(Date.parse(start.date))) return start.date;
  const value = start.dateTime;
  if (typeof value !== "string") return;
  const ms = instant(value) ?? (start.timeZone === "UTC" ? instant(value + "Z") : undefined);
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

// Only use structured provider records from a matched, confirmed batch step.
// Never infer a reply from the subject, displayed preview, or message body.
export function hostedObservations(connections: readonly Connection[], call: PlannedCall, data: Row): ProviderObservation[] {
  const app = appForSlug(call.slug);
  if (!app || !call.account || !isCatalogRead(call.slug) || hasAlternateAccount(app,call.args)) return [];
  const conn = connections.find(c => c.app === app && c.state === "ready");
  const active = conn?.accounts?.filter(a => a.status === "active" && a.composioId === call.account);
  const account = active?.length === 1 ? active[0] : undefined;
  if (!account || !account.connectedAt) return [];
  const binding = {app, accountId:account.id, connectedAt:account.connectedAt};
  const out: ProviderObservation[] = [];
  const allCalendars = call.slug === "GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS";
  const google = allCalendars || googleEvents.has(call.slug);
  const calendar = google || outlookEvents.has(call.slug);
  const gmail = gmailReads.has(call.slug);
  if (!calendar && !gmail && !outlookReads.has(call.slug)) return [];
  const calendarId = call.args.calendar_id ?? call.args.calendarId ?? call.args.calendarid ?? "primary";
  const folder = call.slug === "OUTLOOK_LIST_MAIL_FOLDER_MESSAGES" ? call.args.mail_folder_id
    : ["OUTLOOK_LIST_MESSAGES","OUTLOOK_OUTLOOK_LIST_MESSAGES"].includes(call.slug) ? call.args.folder : undefined;
  const inbox = typeof folder === "string" && folder.toLowerCase() === "inbox";
  const labels = call.args.label_ids;
  const rows = calendar ? data.items ?? data.events ?? data.value ?? data.results ?? [data.event ?? data]
    : data.value ?? data.messages ?? data.results ?? data.threads ?? [data.message ?? data];
  if (!Array.isArray(rows)) return [];

  function visit(raw: unknown, parentThread?: string, sourceCalendar = calendarId) {
    const item = record(raw);
    const row = record(item?.resource) ?? item;
    if (!row || out.length >= 1000) return;
    if (calendar) {
      const start = eventStart(row);
      if (!start || !identifier(row.id) || !identifier(sourceCalendar)) return;
      // Google event IDs are scoped to a single calendar.
      const target = google && sourceCalendar !== "primary" ? sourceCalendar + "::" + row.id : row.id;
      if (identifier(target)) out.push({...binding,kind:"calendar-event-moved",target,start});
      return;
    }
    if (gmail && call.slug === "GMAIL_LIST_THREADS" && !parentThread && Array.isArray(row.messages)) {
      const thread = row.threadId ?? row.id;
      if (identifier(thread)) for (const message of row.messages.slice(0,500)) visit(message,thread);
      return;
    }
    if (row.isDraft || row.isSent) return;
    if (gmail) {
      const flags = row.labelIds ?? row.label_ids;
      if (Array.isArray(flags) ? !flags.includes("INBOX") || flags.some(f => ["SENT","DRAFT","TRASH","SPAM"].includes(f))
        : !Array.isArray(labels) || !labels.includes("INBOX")) return;
    } else if (!inbox && row.parentFolderId !== "inbox") return;
    const target = gmail ? row.threadId ?? row.thread_id ?? parentThread ?? data.threadId : row.conversationId;
    const messageId = row.messageId ?? row.message_id ?? row.id;
    const stamp = row.internalDate ?? row.internal_date;
    const receivedAt = gmail ? (/^\d{13}$/.test(String(stamp)) ? Number(stamp) : instant(row.messageTimestamp))
      : instant(row.receivedDateTime);
    if (identifier(target) && identifier(messageId) && receivedAt && (!parentThread || parentThread === target)) {
      out.push({...binding,kind:"mail-thread-reply",target,messageId,receivedAt});
    }
  }
  if (allCalendars) {
    const calendars = data.calendars;
    const groups = Array.isArray(calendars) ? calendars.slice(0,100).map(raw => {
      const group = record(raw);
      return [group?.id ?? group?.calendarId ?? group?.calendar_id, group] as const;
    }) : Object.entries(record(calendars) ?? {}).slice(0,100);
    for (const [key,raw] of groups) {
      const group = record(raw);
      const events = group?.items ?? group?.events;
      if (!identifier(key) || !Array.isArray(events) || group?.error) continue;
      for (const event of events.slice(0,1000)) visit(event,undefined,group?.primary === true ? "primary" : key);
    }
    if (!groups.length) for (const row of rows.slice(0,1000)) {
      const key = record(row)?.calendarId ?? record(row)?.calendar_id;
      if (identifier(key)) visit(row,undefined,key);
    }
  } else {
    for (const row of rows.slice(0,1000)) visit(row);
  }
  return out;
}

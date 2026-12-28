import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { getBrokerClient } from "../../broker/client.ts";
import type { DirectAuthorization } from "../../broker/direct-effect.ts";
import type { ToolContext, ToolSpec } from "../../core/tools.ts";
import { wrapUntrusted } from "../../security/untrusted-text.ts";
import { isRecord } from "../../../shared/record.ts";
import { user } from "../../store/db.ts";
import { sourceForAccount } from "../access.ts";
import { buildEventCard } from "../event-card.ts";
import {
  directAccountReads, directChangeReads, directSources, resolveDirectAccounts, reviewDirectAction,
  secretDisplayLabel, touchDirectUsed, type DirectAccountSecret,
} from "./store.ts";
import { macCalendarEffect, macChange, macCreate, macDetails, macEvents, macRequest, type MacEvent, type MacRequest } from "./mac-calendar-protocol.ts";

const app = "mac-calendar";
const name = "Mac Calendar";
const rpc = "direct.macCalendarOp";
const prefix = "mac_calendar_";
type Args = Record<string, unknown>;
type Change = "create" | "edit" | "delete";
type Listed = { event: MacEvent; account: string; connectedAt: number; chatId: string };
const listed = new Map<string, Listed>();
const mismatch = () => new Error("The Mac calendar or event differs from the reviewed selection. List events again.");

export function clearMacCalendarCaches() { listed.clear(); }

function accounts(ref: unknown, single = false) {
  return resolveDirectAccounts(app, name, ref, { requireSingle: single });
}

function remember(account: DirectAccountSecret, chatId: string, event: MacEvent) {
  if (!event.editable) return;
  if (listed.size >= 5000) listed.delete(listed.keys().next().value!);
  const id = randomUUID();
  listed.set(id, { event, account: account.id, connectedAt: account.connectedAt, chatId });
  return id;
}

function listRequest(account: DirectAccountSecret, args: Args) {
  const now = new Date();
  const start = typeof args.start === "string" && args.start ? new Date(args.start) :
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const end = typeof args.end === "string" && args.end ? new Date(args.end) : new Date(start.getTime() + 14 * 86400000);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) throw new Error("Choose valid calendar dates.");
  return macRequest(account, { op: "list", start: start.toISOString(), end: end.toISOString() });
}

function selection(op: Change, args: Args, ctx: ToolContext) {
  const account = accounts(args.account, true)[0];
  if (!account?.macCalendar) throw mismatch();
  const label = secretDisplayLabel(account);
  if (op === "create") {
    const request = macCreate(account, args);
    return { account, label, request, event: undefined, target: JSON.stringify([account.id, account.connectedAt, label]) };
  }
  const item = typeof args.event_id === "string" && listed.get(args.event_id);
  if (!item || item.chatId !== ctx.chatId || item.account !== account.id || item.connectedAt !== account.connectedAt) {
    throw new Error("List events in this Mac calendar and choose an editable event_id in this chat.");
  }
  const { event } = item;
  const { account: _account, event_id: _id, ...changes } = args;
  if (Object.keys(changes).some(key => !["title", "start", "end", "location", "description"].includes(key)) ||
      (op === "delete" && Object.keys(changes).length)) throw mismatch();
  const request = macChange(account, event, op === "edit" ? changes : undefined);
  return { account, label, event, request, target: JSON.stringify([account.id, account.connectedAt, label, event.key, event.version]) };
}

function reviewed(op: Change, args: Args, ctx: ToolContext) {
  const selected = selection(op, args, ctx);
  if (selected.target !== ctx.reviewedTarget) throw mismatch();
  return selected;
}

/** Authorize exactly one native request for each reviewed account. Calendar discovery
 * lists enrolled metadata, so that tool never receives an EventKit capability. */
export function macCalendarAuthorization(tool: string, args: Args, ctx: ToolContext): DirectAuthorization {
  const plan: MacRequest[] = [];
  if (tool === prefix + "list_events") {
    for (const account of accounts(args.account)) plan.push(listRequest(account, args));
  } else if (tool !== prefix + "list_calendars") {
    const op = (["create", "edit", "delete"] as const).find(value => tool === prefix + value + "_event");
    if (!op) throw mismatch();
    plan.push(reviewed(op, args, ctx).request);
  }
  return (method, params) => {
    if (method !== rpc || !isDeepStrictEqual(plan[0], params)) throw mismatch();
    plan.shift();
    return macCalendarEffect(params);
  };
}

async function execute(request: MacRequest) {
  const result = await getBrokerClient().call<{ ok: boolean; body: string; repeats?: true }>(rpc, request);
  if (result?.ok !== true || typeof result.body !== "string") throw new Error("The Mac did not confirm this calendar operation.");
  return result;
}

/** One calendar for the Calendar page: the single request it needs, and a check that allows no other. */
export function macCalendarRange(account: DirectAccountSecret, from: Date, to: Date) {
  const { authorize, read } = macOnce(listRequest(account, { start: from.toISOString(), end: to.toISOString() }));
  return { authorize, read: async () => { const { body, repeats } = await read(); return { events: macEvents(JSON.parse(body)), repeats }; } };
}

/** The rest of one event, for the person who has it open. The vault answers this to the Calendar page alone. */
export function macCalendarDetails(account: DirectAccountSecret, { key, version, start }: { key: string; version: string; start: string }) {
  const { authorize, read } = macOnce(macRequest(account, { op: "details", key, version, originalStart: start }));
  return { authorize, read: async () => macDetails(JSON.parse((await read()).body)) };
}

/** One request to the Mac's calendar, and a check that allows no other. */
export function macOnce(request: MacRequest) {
  let used = false;
  const authorize: DirectAuthorization = (method, params) => {
    if (used || method !== rpc || !isDeepStrictEqual(request, params)) throw mismatch();
    used = true;
    return macCalendarEffect(params);
  };
  return { authorize, read: () => execute(request) };
}

const selector = opt(str({ description: "Connected Mac calendar label, alias or ID. Specify one for changes when multiple calendars are connected." }));

function listing(events: boolean): ToolSpec {
  const action = events ? "List Mac calendar events" : "List connected Mac calendars";
  return {
    name: prefix + (events ? "list_events" : "list_calendars"), label: action, app, live: true,
    description: events ? "List events in connected Mac calendars, including recurring instances. Only personal events with an event_id can be changed."
      : "List calendars connected through Apple Calendar on the Mac, including their labels and account IDs.",
    parameters: events ? obj({ account: selector,
      start: opt(str({ description: "Start date or ISO time. Defaults to today at midnight UTC." })),
      end: opt(str({ description: "Exclusive end. Defaults to 14 days after start, up to 366 days." })),
    }) : obj({ account: selector }),
    sources: args => directSources(app, args.account, "all"),
    accountReads: args => directAccountReads(app, action, args, "all"),
    running: () => action,
    review: (_args, ctx) => reviewDirectAction(ctx.userId, app, null),
    run: async (args, ctx) => {
      const evidence: { source: string; text: string }[] = [];
      const citationKeys: string[] = [];
      const observations: import("../../../shared/types/triggers.ts").ProviderObservation[] = [];
      for (const account of accounts(args.account)) {
        const lines = [secretDisplayLabel(account) + " (account " + account.id + ")"];
        if (events) {
          const rows = macEvents(JSON.parse((await execute(listRequest(account, args))).body));
          if (!rows.length) lines.push("No events in this range.");
          for (const row of rows) {
            const id = remember(account, ctx.chatId, row);
            if (row.watchID) observations.push({
              kind: "calendar-event-moved", app, accountId: account.id, connectedAt: account.connectedAt,
              target: row.watchID, start: row.start,
            });
            citationKeys.push(JSON.stringify([app, account.id, row.key, row.start]));
            lines.push("- " + row.summary + " | " + row.start + " → " + row.end +
              (row.location ? " | " + row.location : "") + (row.watchID ? " | watch_id: " + row.watchID : "") + (id ? " | event_id: " + id : " | view only"));
          }
        }
        evidence.push({ source: sourceForAccount(app, account.id), text: lines.join("\n") });
      }
      touchDirectUsed(ctx.userId, app);
      return {
        text: wrapUntrusted(app, evidence.map(item => item.text).join("\n\n"), name),
        summary: events ? "Listed Mac calendar events" : "Listed connected Mac calendars",
        ...(events ? { citationKeys, observations } : {}), ...(evidence.length > 1 ? { accountEvidence: evidence } : {}),
      };
    },
  };
}

function change(op: Change): ToolSpec {
  const create = op === "create", remove = op === "delete";
  const tool = prefix + op + "_event";
  const action = create ? "Create Mac calendar event" : remove ? "Delete Mac calendar event" : "Edit Mac calendar event";
  const event = { account: selector, event_id: str({ description: "Editable event_id returned by mac_calendar_list_events in this chat." }) };
  const details = { location: opt(str()), description: opt(str()) };
  const date = () => str({ description: "ISO date and time with UTC offset, or YYYY-MM-DD for all-day. End is exclusive." });
  return {
    name: tool, label: action, app, live: true,
    description: action + ". Personal events only. No invitations, meetings or recurring series. " +
      (create ? "Creates the event on this Mac. Apple Calendar handles synchronization." : "List events first to obtain the event_id."),
    parameters: create ? obj({ account: selector, title: str(), start: date(), end: date(), all_day: opt(bool()), ...details })
      : remove ? obj(event) : obj({ ...event, title: opt(str()), start: opt(date()), end: opt(date()), ...details }),
    sources: args => directSources(app, args.account, "single"),
    accountReads: (args, ctx) => directChangeReads(ctx.userId, app, tool, args),
    ...(create ? {} : { disclosurePayload: (args: Args, ctx: ToolContext) => {
      const { account: _account, event_id, ...changes } = args;
      // The random id of a listed event stays here, and its digits can look like a private number. Any other text is checked.
      try { selection(op, args, ctx); return changes; } catch { return { event_id, ...changes }; }
    } }),
    targetIdentity: (args, ctx) => selection(op, args, ctx).target,
    running: () => action,
    review: (args, ctx) => {
      try {
        const { account, label, event: original, request: { mac } } = reviewed(op, args, ctx);
        const kind = remove ? "delete" : "write";
        const { account: _account, event_id: _id, ...changes } = args;
        // The card says what the Mac is sent, with its times already read.
        const sent = isRecord(mac.changes) ? mac.changes : mac;
        const text = (key: string) => typeof sent[key] === "string" ? sent[key] : undefined;
        const [start, end] = [text("start"), text("end")], more = { place: text("location"), notes: text("description") };
        return reviewDirectAction(ctx.userId, app, kind, () => buildEventCard({
          app, kind, targetName: name, account: label,
          action: create ? "connector.calendar.create" : remove ? "connector.calendar.delete" : "connector.calendar.edit",
          event: original ? { title: original.summary, times: original, place: original.location } : { title: text("title") ?? "", times: { start: start ?? "", end }, ...more },
          // The Mac keeps the end when only the start changes.
          ...(op === "edit" && original ? { changes: { title: text("title"), ...more, ...(start || end ? { times: { start: start ?? original.start, end: end ?? original.end } } : {}) } } : {}),
          details: original ? { event: original.summary, when: original.start, end: original.end, location: original.location,
            ...(remove ? {} : { changes }), key: original.key, version: original.version } : changes,
        }, user(ctx.userId).settings.locale), {
          ...ctx, accountId: account.id, sendsContent: !remove,
          sensitive: [{ effect: create ? "calendarPublish" : remove ? "calendarDelete" : "calendarUpdate",
            target: original ? original.key : account.id }],
        });
      } catch (err) {
        return { outcome: "refuse", reason: err instanceof Error ? err.message : "Check the Mac calendar selection." };
      }
    },
    run: async (args, ctx) => {
      const { label, request, event: original } = reviewed(op, args, ctx);
      await execute(request);
      if (original) listed.delete(args.event_id);
      touchDirectUsed(ctx.userId, app);
      const verb = create ? "Created" : remove ? "Deleted" : "Updated";
      const title = original?.summary ?? String(args.title);
      return { text: wrapUntrusted(app, verb + " " + title + " in " + label + " on this Mac. Apple Calendar handles sync.", name),
        summary: verb + " Mac calendar event" };
    },
  };
}

export function buildMacCalendarTools(): ToolSpec[] {
  return [listing(false), listing(true), change("create"), change("edit"), change("delete")];
}

export function readyMacCalendarTools(userId: string): ToolSpec[] {
  return user(userId).connections.find(c => c.app === app)?.state === "ready" ? buildMacCalendarTools() : [];
}

// Strictly read-only, data-minimizing narrowing tools for ClawCall inbound live lookups.
// Zero bypasses:
// - Calendar availability invokes existing direct/Composio calendar read tools so ReadScopes,
//   Connections revocations, and TransactionReview apply verbatim, then strips 100% of titles,
//   descriptions, locations, links, and attendees to return ONLY merged busy intervals.
// - Note lookup reads ONLY exact allowlisted relative .md paths inside <DATA_DIR>/notes via
//   existing OS-sandboxed notesFileRequest (never Obsidian vaults or shared host folders).

import { obj, opt, str } from "@earendil-works/pi-schema";
import type { ClawCallInboundCalendarAccount, ClawCallInboundSettings } from "../../shared/clawcall.ts";
import { asRecord } from "../../shared/record.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import { getBrokerClient, withProviderDispatch } from "../../server/broker/client.ts";
import { sourceForAccount } from "../../server/connectors/access.ts";
import { directAuthorization } from "../../server/connectors/direct/authorization.ts";
import { buildCalDavCalendarTools, buildICloudCalendarTools } from "../../server/connectors/direct/caldav.ts";
import { buildMacCalendarTools } from "../../server/connectors/direct/mac-calendar.ts";
import { reviewPluginRead } from "../../server/connectors/plugin-consent.ts";
import { defaultNotesRoot, normalizeRelativePath, resolveLexicalNotePath } from "../../server/notes/store.ts";
import { notesFileRequest, sandboxAllowsFiles } from "../../server/files/sandbox/index.ts";
import { wrapUntrusted } from "../../server/security/untrusted-text.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { user } from "../../server/store/db.ts";
import { verifyConnection } from "./settings.ts";

interface BusyInterval {
  startMs: number;
  endMs: number;
}

const TIME_RANGE_LINE_RE = /(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?)\s*(?:→|->|–)\s*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?)/g;

function parseIsoOrDate(raw: string, isEnd = false): number | null {
  const clean = raw.trim().replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    const ms = Date.parse(clean + "T00:00:00Z");
    if (!Number.isFinite(ms)) return null;
    return isEnd ? ms + 86_400_000 : ms;
  }
  const ms = Date.parse(clean);
  return Number.isFinite(ms) ? ms : null;
}

function mergeBusyIntervals(intervals: BusyInterval[], clampStart: number, clampEnd: number): { start: string; end: string }[] {
  const valid = intervals
    .map((iv) => ({
      startMs: Math.max(clampStart, iv.startMs),
      endMs: Math.min(clampEnd, iv.endMs),
    }))
    .filter((iv) => iv.endMs > iv.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  const merged: BusyInterval[] = [];
  for (const iv of valid) {
    const last = merged.at(-1);
    if (last && iv.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, iv.endMs);
    } else {
      merged.push({ ...iv });
    }
  }
  return merged.map((iv) => ({
    start: new Date(iv.startMs).toISOString(),
    end: new Date(iv.endMs).toISOString(),
  }));
}

function extractBusyFromText(text: string): BusyInterval[] {
  const out: BusyInterval[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/\bfree\b|\btransparent\b/i.test(line)) continue;
    TIME_RANGE_LINE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TIME_RANGE_LINE_RE.exec(line)) !== null) {
      const s = parseIsoOrDate(m[1]!, false);
      const e = parseIsoOrDate(m[2]!, true);
      if (s !== null && e !== null && e > s) out.push({ startMs: s, endMs: e });
    }
  }
  return out;
}

function extractBusyFromComposioEvents(raw: unknown): BusyInterval[] {
  const root = asRecord(raw);
  const results = Array.isArray(root?.results) ? root.results : Array.isArray(asRecord(root?.data)?.results) ? (asRecord(root?.data)!.results as unknown[]) : [];
  const out: BusyInterval[] = [];
  for (const entry of results) {
    const resp = asRecord(asRecord(entry)?.response);
    const data = asRecord(resp?.data);
    const items = Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.value)
        ? data.value
        : Array.isArray(data?.events)
          ? data.events
          : [];
    for (const evRaw of items) {
      const ev = asRecord(evRaw);
      if (!ev) continue;
      if (ev.transparency === "transparent" || ev.showAs === "free" || ev.status === "cancelled" || ev.isCancelled === true) continue;
      const startObj = asRecord(ev.start);
      const endObj = asRecord(ev.end);
      const startRaw = typeof startObj?.dateTime === "string" ? startObj.dateTime : typeof startObj?.date === "string" ? startObj.date : "";
      const endRaw = typeof endObj?.dateTime === "string" ? endObj.dateTime : typeof endObj?.date === "string" ? endObj.date : "";
      const s = startRaw ? parseIsoOrDate(startRaw, false) : null;
      const e = endRaw ? parseIsoOrDate(endRaw, true) : null;
      if (s !== null && e !== null && e > s) out.push({ startMs: s, endMs: e });
    }
  }
  return out;
}

function isCalendarAccountLive(userId: string, acct: ClawCallInboundCalendarAccount): boolean {
  const conn = user(userId).connections.find((c) => c.app === acct.app && c.state === "ready");
  if (!conn) return false;
  return Boolean(
    conn.accounts?.some(
      (a) =>
        a.status === "active" &&
        (a.composioId === acct.accountId || a.id === acct.accountId) &&
        (acct.connectedAt === undefined || a.connectedAt === acct.connectedAt),
    ),
  );
}

function buildDirectListTool(app: ClawCallInboundCalendarAccount["app"]): ToolSpec | undefined {
  if (app === "mac-calendar") return buildMacCalendarTools().find((t) => t.name === "mac_calendar_list_events");
  if (app === "icloud-calendar") return buildICloudCalendarTools().find((t) => t.name === "icloud_calendar_list_events");
  if (app === "caldav-calendar") return buildCalDavCalendarTools().find((t) => t.name === "caldav_calendar_list_events");
  return undefined;
}

function buildCalendarAvailabilityTool(
  userId: string,
  settings: ClawCallInboundSettings,
): ToolSpec {
  const accounts = settings.calendarAvailability.accounts;
  const horizonDays = settings.calendarAvailability.horizonDays;
  return {
    name: "clawcall_inbound_calendar_availability",
    label: "Check busy/free calendar availability",
    description: "Check busy/free time windows only on approved calendars. Returns start and end times with no event titles, descriptions, locations, or attendees.",
    app: "clawcall",
    pluginId: "clawcall",
    scheduledConnector: "clawcall",
    live: true,
    readsPrivateData: true,
    readsUntrustedExternal: true,
    parameters: obj({
      start: str({ description: "Start ISO date/time." }),
      end: str({ description: "End ISO date/time." }),
      time_zone: opt(str({ description: "Optional IANA time zone." })),
    }),
    sources: () => accounts.map((a) => sourceForAccount(a.app, a.accountId)),
    accountReads: (raw) => {
      const args = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      return accounts.map((a) => ({
        app: a.app,
        label: a.accountId,
        operation: "List calendar busy/free availability",
        accountId: a.accountId,
        ...(a.connectedAt !== undefined ? { connectedAt: a.connectedAt } : {}),
        args: { start: args.start, end: args.end },
      }));
    },
    running: () => "Checking busy/free availability",
    targetIdentity: async () => {
      const enrollment = await verifyConnection();
      if (!enrollment) throw new Error("Connect ClawCall first.");
      return enrollment;
    },
    review: (_raw, ctx) => {
      const live = accounts.filter((a) => isCalendarAccountLive(userId, a));
      if (!live.length) {
        return { outcome: "refuse", reason: "No approved calendar accounts are currently connected." };
      }
      return reviewPluginRead(ctx, "clawcall", {
        title: "Allow ClawCall busy/free calendar lookup?",
        account: live.map((a) => a.accountId).join(", "),
        fields: [{ label: "Action", value: "Check busy/free calendar availability", source: "server" }],
        ...jsonDetails({ accounts: live.map((a) => a.app), horizonDays }),
      });
    },
    run: async (raw, ctx, signal) => {
      const args = raw as { start: string; end: string };
      const now = Date.now();
      const minStart = now - 86_400_000;
      const maxEnd = now + horizonDays * 86_400_000;
      const reqStart = Date.parse(args.start);
      const reqEnd = Date.parse(args.end);
      if (!Number.isFinite(reqStart) || !Number.isFinite(reqEnd) || reqEnd <= reqStart) {
        throw new Error("Provide valid ISO start and end times.");
      }
      const startMs = Math.max(minStart, reqStart);
      const endMs = Math.min(maxEnd, reqEnd);
      if (endMs <= startMs) {
        return {
          text: JSON.stringify({ busy: [], horizonDays, note: "Requested range is outside the approved lookahead window." }),
          summary: "Checked busy/free availability",
        };
      }
      const startIso = new Date(startMs).toISOString();
      const endIso = new Date(endMs).toISOString();
      const intervals: BusyInterval[] = [];

      for (const acct of accounts) {
        if (!isCalendarAccountLive(userId, acct)) continue;
        if (acct.app === "google-calendar" || acct.app === "outlook") {
          const toolSlug = acct.app === "google-calendar" ? "GOOGLECALENDAR_EVENTS_LIST" : "OUTLOOK_LIST_EVENTS";
          const callArgs = acct.app === "google-calendar"
            ? { timeMin: startIso, timeMax: endIso, singleEvents: true, maxResults: 100 }
            : { filter: `start/dateTime lt '${endIso}' and end/dateTime gt '${startIso}'`, select: ["start", "end", "showAs", "isCancelled"], top: 100 };
          const res = await getBrokerClient().call<unknown>(
            "composio.callTool",
            {
              name: "COMPOSIO_MULTI_EXECUTE_TOOL",
              args: {
                tools: [{ tool_slug: toolSlug, connected_account_id: acct.accountId, arguments: callArgs }],
              },
            },
            { signal },
          );
          intervals.push(...extractBusyFromComposioEvents(res));
        } else {
          const listTool = buildDirectListTool(acct.app);
          if (!listTool) continue;
          const listArgs = { account: acct.accountId, start: startIso, end: endIso };
          const auth = directAuthorization(listTool, listArgs, ctx, false, "read");
          const result = await withProviderDispatch(
            () => { if (!isCalendarAccountLive(userId, acct)) throw new Error("Calendar disconnected."); },
            signal,
            () => listTool.run(listArgs, ctx, signal),
            auth,
          );
          intervals.push(...extractBusyFromText(result.text));
        }
      }

      const busy = mergeBusyIntervals(intervals, startMs, endMs);
      return {
        text: JSON.stringify({
          windowStart: startIso,
          windowEnd: endIso,
          horizonDays,
          busy,
          note: "Busy/free intervals only; titles, locations, descriptions, and attendees are omitted.",
        }),
        summary: "Checked busy/free availability",
      };
    },
  };
}

function buildReadNoteTool(settings: ClawCallInboundSettings): ToolSpec {
  const allowed = new Set(settings.notes.allowedPaths);
  const maxBytes = settings.notes.maxBytesPerNote;
  return {
    name: "clawcall_inbound_read_note",
    label: "Read approved built-in note",
    description: `Read one approved built-in Markdown note. Allowed paths: ${[...allowed].join(", ")}.`,
    app: "clawcall",
    pluginId: "clawcall",
    scheduledConnector: "clawcall",
    live: true,
    readsPrivateData: true,
    readsUntrustedExternal: true,
    parameters: obj({
      path: str({ description: "Exact allowed relative .md path inside built-in Notes." }),
    }),
    sources: () => ["notes"],
    running: () => "Reading approved note",
    targetIdentity: async () => {
      const enrollment = await verifyConnection();
      if (!enrollment) throw new Error("Connect ClawCall first.");
      return enrollment;
    },
    review: (raw, ctx) => {
      const input = (raw as { path?: unknown }).path;
      if (typeof input !== "string") return { outcome: "refuse", reason: "Provide an approved note path." };
      let clean: string;
      try {
        clean = normalizeRelativePath(input, { requireMarkdown: true });
        if (!allowed.has(clean)) {
          return { outcome: "refuse", reason: "That note is not shared for inbound call lookups." };
        }
      } catch {
        return { outcome: "refuse", reason: "That note is not shared for inbound call lookups." };
      }
      return reviewPluginRead(ctx, "clawcall", {
        title: "Allow ClawCall built-in note lookup?",
        account: clean,
        fields: [{ label: "Note", value: clean, source: "argument" }],
        ...jsonDetails({ path: clean }),
      });
    },
    run: async (raw) => {
      if (!sandboxAllowsFiles()) {
        throw new Error("Local file sandboxing is unavailable, so built-in note lookups are disabled.");
      }
      const input = String((raw as { path: string }).path);
      const root = defaultNotesRoot();
      const { rel, full } = resolveLexicalNotePath(root, input, { requireMarkdown: true });
      if (!allowed.has(rel)) {
        throw new Error("That note is not shared for inbound call lookups.");
      }
      const res = await notesFileRequest<{ content: string }>(root, "read", { path: full, maxBytes });
      const content = typeof res?.content === "string" ? res.content.slice(0, maxBytes) : "";
      return {
        text: wrapUntrusted("notes", content, `Built-in Note: ${rel}`),
        summary: `Read approved note ${rel}`,
      };
    },
  };
}

/**
 * Returns the strictly narrowed read-only lookup tools enabled for an inbound ClawCall call.
 * Always returns `[]` unless `settings.mode === "live-lookups"` and the source is explicitly opted in.
 */
export function clawcallInboundToolsFor(
  userId: string,
  settings: ClawCallInboundSettings,
): ToolSpec[] {
  if (settings.mode !== "live-lookups") return [];
  const tools: ToolSpec[] = [];
  if (settings.calendarAvailability.enabled && settings.calendarAvailability.accounts.length > 0) {
    tools.push(buildCalendarAvailabilityTool(userId, settings));
  }
  if (settings.notes.enabled && settings.notes.allowedPaths.length > 0) {
    tools.push(buildReadNoteTool(settings));
  }
  return tools;
}

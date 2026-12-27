// Strictly read-only, data-minimizing narrowing tools for Telebee inbound live lookups.
// Zero bypasses:
// - Calendar availability uses the Calendar page's own reads, so ReadScopes, Connections
//   revocations, and TransactionReview apply verbatim, and returns ONLY merged busy intervals.
// - Note lookup reads ONLY exact allowlisted relative .md paths inside <DATA_DIR>/notes via
//   existing OS-sandboxed notesFileRequest (never Obsidian vaults or shared host folders).

import { obj, opt, str } from "@earendil-works/pi-schema";
import type { TelebeeInboundCalendarAccount, TelebeeInboundSettings } from "../../shared/telebee.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import { withProviderDispatch } from "../../server/broker/client.ts";
import { sourceForAccount } from "../../server/connectors/access.ts";
import { calDavRange } from "../../server/connectors/direct/caldav-page.ts";
import type { Occurrence } from "../../server/connectors/direct/calendar-occurrences.ts";
import { macCalendarRange } from "../../server/connectors/direct/mac-calendar.ts";
import { listDirectSecrets } from "../../server/connectors/direct/store.ts";
import { reviewPluginRead } from "../../server/connectors/plugin-consent.ts";
import { defaultNotesRoot, normalizeRelativePath, resolveLexicalNotePath } from "../../server/notes/store.ts";
import { notesFileRequest, sandboxAllowsFiles } from "../../server/files/sandbox/index.ts";
import { hostedReader } from "../../server/pages/hosted.ts";
import { hostedBusy } from "../../server/pages/hosted-calendar.ts";
import { wrapUntrusted } from "../../server/security/untrusted-text.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { user } from "../../server/store/db.ts";
import { verifyConnection } from "./settings.ts";

interface BusyInterval {
  startMs: number;
  endMs: number;
}

/** A day starts at midnight here. A time without a zone is a time here too. */
const instant = (value: string) => Date.parse(value.length === 10 ? value + "T00:00:00" : value);

function busyInterval({ start, end }: Pick<Occurrence, "start" | "end">): BusyInterval {
  const startMs = instant(start);
  const nextDay = new Date(startMs);
  nextDay.setDate(nextDay.getDate() + 1);
  const endMs = end ? instant(end) : start.length === 10 ? nextDay.getTime() : startMs;
  // Leaving it out would make the time look free.
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) throw new Error("The calendar gave a time that could not be read.");
  return { startMs, endMs };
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

function isCalendarAccountLive(userId: string, acct: TelebeeInboundCalendarAccount): boolean {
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

/** When one approved calendar is busy. It fails when it cannot be read completely, so a caller is never told that a busy time is free. */
async function busyTimes(userId: string, acct: TelebeeInboundCalendarAccount, from: Date, to: Date, signal?: AbortSignal): Promise<BusyInterval[]> {
  const check = () => { if (!isCalendarAccountLive(userId, acct)) throw new Error("Calendar disconnected."); };
  check();
  const { app, accountId } = acct;
  if (app === "google-calendar" || app === "outlook") {
    return (await withProviderDispatch(check, signal, () => hostedBusy(app, hostedReader(userId, accountId, signal), from, to))).map(busyInterval);
  }
  const secret = listDirectSecrets(app).find((item) => item.id === accountId && (acct.connectedAt === undefined || item.connectedAt === acct.connectedAt));
  if (!secret) throw new Error("Calendar disconnected.");
  if (app === "mac-calendar") {
    const { authorize, read } = macCalendarRange(secret, from, to);
    return (await withProviderDispatch(check, signal, read, authorize)).events.map(busyInterval);
  }
  const { authorize, read } = calDavRange(app, secret, from, to);
  return (await withProviderDispatch(check, signal, read, authorize)).rows.map(busyInterval);
}

function buildCalendarAvailabilityTool(
  userId: string,
  settings: TelebeeInboundSettings,
): ToolSpec {
  const accounts = settings.calendarAvailability.accounts;
  const horizonDays = settings.calendarAvailability.horizonDays;
  return {
    name: "telebee_inbound_calendar_availability",
    label: "Check busy/free calendar availability",
    description: "Check busy/free time windows only on approved calendars. Returns start and end times with no event titles, descriptions, locations, or attendees.",
    app: "telebee",
    pluginId: "telebee",
    scheduledConnector: "telebee",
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
      if (!enrollment) throw new Error("Connect Telebee first.");
      return enrollment;
    },
    review: (_raw, ctx) => {
      const live = accounts.filter((a) => isCalendarAccountLive(userId, a));
      if (!live.length) {
        return { outcome: "refuse", reason: "No approved calendar accounts are currently connected." };
      }
      return reviewPluginRead(ctx, "telebee", {
        title: "Allow Telebee busy/free calendar lookup?",
        account: live.map((a) => a.accountId).join(", "),
        fields: [{ label: "Action", value: "Check busy/free calendar availability", source: "server" }],
        ...jsonDetails({ accounts: live.map((a) => a.app), horizonDays }),
      });
    },
    run: async (raw, _ctx, signal) => {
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
        try {
          intervals.push(...await busyTimes(userId, acct, new Date(startMs), new Date(endMs), signal));
        } catch (cause) {
          throw new Error("An approved calendar could not be checked. Say that availability cannot be confirmed right now.", { cause });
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

function buildReadNoteTool(settings: TelebeeInboundSettings): ToolSpec {
  const allowed = new Set(settings.notes.allowedPaths);
  const maxBytes = settings.notes.maxBytesPerNote;
  return {
    name: "telebee_inbound_read_note",
    label: "Read approved built-in note",
    description: `Read one approved built-in Markdown note. Allowed paths: ${[...allowed].join(", ")}.`,
    app: "telebee",
    pluginId: "telebee",
    scheduledConnector: "telebee",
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
      if (!enrollment) throw new Error("Connect Telebee first.");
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
      return reviewPluginRead(ctx, "telebee", {
        title: "Allow Telebee built-in note lookup?",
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
      const { text } = await notesFileRequest<{ text: string }>(root, "read", { path: full, maxBytes });
      return {
        text: wrapUntrusted("notes", text, `Built-in Note: ${rel}`),
        summary: `Read approved note ${rel}`,
      };
    },
  };
}

/**
 * Returns the strictly narrowed read-only lookup tools enabled for an inbound Telebee call.
 * Always returns `[]` unless `settings.mode === "live-lookups"` and the source is explicitly opted in.
 */
export function telebeeInboundToolsFor(
  userId: string,
  settings: TelebeeInboundSettings,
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

import { translator } from "../../shared/messages.ts";
import type { TodayItem, TodayReport, TodayRun, TodaySource } from "../../shared/types.ts";
import { newId, type UserState } from "../store/db.ts";
import { localDay, withinHours } from "./clock.ts";
import type { TodayData } from "./store.ts";

export type VerifiedReport = TodayReport & { sources: TodaySource[] };

export function normalizeTopicText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function isTaskKind(kind: TodayItem["kind"]): boolean {
  return kind === "decision" || kind === "follow-up";
}

function sortedSourceIds(sources: TodaySource[]): string {
  return JSON.stringify(sources.map(s => s.id).sort());
}

function mergeSources(existing: TodaySource[], incoming: TodaySource[]): TodaySource[] {
  const seen = new Set(incoming.map(s => s.id));
  const merged = [...incoming];
  for (const source of existing) {
    if (merged.length >= 12) break;
    if (!seen.has(source.id)) {
      seen.add(source.id);
      merged.push(source);
    }
  }
  return merged;
}

/** A briefing can cover multiple topics per day. Only the same evidence identifies a repeat. */
function key(i: TodayItem) {
  const records = i.sources.map(s => s.id).sort();
  return JSON.stringify([i.projectId, i.goalId, i.kind,
    i.kind === "brief" ? localDay(i.createdAt) : null, records.length ? records : i.title]);
}

function findMatchingItem(data: TodayData, item: TodayItem): TodayItem | undefined {
  const identity = key(item);
  const exact = data.items.find(i => key(i) === identity);
  if (exact) return exact;

  const normTitle = normalizeTopicText(item.title);
  if (item.kind === "meeting" && item.dueAt && normTitle.length >= 4) {
    return data.items.find(old =>
      old.projectId === item.projectId &&
      old.goalId === item.goalId &&
      old.kind === "meeting" &&
      old.dueAt === item.dueAt &&
      normalizeTopicText(old.title) === normTitle,
    );
  }

  if (!isTaskKind(item.kind)) return undefined;
  const itemSourceIds = new Set(item.sources.map(s => s.id));
  const itemHasMultiTopicOnly = item.sources.some(s => s.label === "Notes" || s.label === "Memory");
  const itemSorted = sortedSourceIds(item.sources);

  return data.items.find(old => {
    if (old.projectId !== item.projectId || old.goalId !== item.goalId || !isTaskKind(old.kind)) return false;
    if (normTitle.length >= 4 && normalizeTopicText(old.title) === normTitle) return true;
    if (item.sources.length > 0 && old.sources.some(s => Boolean(s.gmail) && itemSourceIds.has(s.id))) return true;
    if (
      item.sources.length > 0 &&
      !itemHasMultiTopicOnly &&
      old.sources.every(s => s.label !== "Notes" && s.label !== "Memory") &&
      sortedSourceIds(old.sources) === itemSorted
    ) {
      return true;
    }
    return false;
  });
}

function insert(data: TodayData, item: TodayItem) {
  const old = findMatchingItem(data, item);
  if (old) {
    if (item.kind === "brief") {
      // Replace all reported fields as a unit, including a removed draft. Retain the reader's choices.
      const { title, detail, draft, dueAt, sources, chatId, updatedAt } = item;
      Object.assign(old, { title, detail, draft, dueAt, sources, chatId, updatedAt });
      return false;
    }
    if (item.kind === "attention") {
      const changed = old.dueAt !== item.dueAt || old.detail !== item.detail || old.status === "done";
      if (!changed) {
        Object.assign(old, { chatId: item.chatId, detail: item.detail, sources: item.sources, updatedAt: item.updatedAt });
        return false;
      }
      data.items.splice(data.items.indexOf(old), 1);
      item.id = old.id;
      data.items.unshift(item);
      return true;
    }
    if (old.dueAt !== item.dueAt) {
      data.items.splice(data.items.indexOf(old), 1);
      item.id = old.id;
      data.items.unshift(item);
      return true;
    }
    if (old.status !== "open") {
      return false;
    }
    Object.assign(old, {
      title: item.title,
      detail: item.detail,
      draft: item.draft,
      chatId: item.chatId,
      sources: mergeSources(old.sources, item.sources),
      updatedAt: item.updatedAt,
    });
    return false;
  }
  data.items.unshift(item);
  return true;
}

export function addAttention(state: UserState, run: TodayRun, detail: string, now: number) {
  if (!state.today) return false;
  return insert(state.today, {
    id: newId("item"), projectId: run.projectId, goalId: run.goalId, chatId: run.chatId,
    kind: "attention", title: translator(state.settings.locale)("today.attention"), detail,
    sources: [], createdAt: now, updatedAt: now, status: "open", read: false,
  });
}

export function acceptReport(data: TodayData, run: TodayRun, report: VerifiedReport, now: number) {
  const sources = new Map(report.sources.filter(s => s.chatId === run.chatId).map(s => [s.id, s]));
  let notify = false;
  // New cards are prepended. Keep the first priority at the top of its section.
  for (const row of report.items.toReversed()) {
    if (!row.sourceIds.length || row.sourceIds.some(id => !sources.has(id))) continue;
    if (row.kind === "meeting" && (!row.dueAt || row.dueAt <= now)) continue;
    const item: TodayItem = {
      id: newId("item"), projectId: run.projectId, goalId: run.goalId, chatId: run.chatId,
      kind: row.kind, title: row.title, detail: row.detail, draft: row.draft, dueAt: row.dueAt,
      sources: row.sourceIds.flatMap(id => sources.get(id) ?? []),
      createdAt: now, updatedAt: now, status: "open", read: false,
    };
    if (insert(data, item) && item.kind !== "meeting") notify = true;
  }
  return notify;
}

/** Local timers continue between scans. Never alert for stale events after sleep. */
export function refreshReminders(data: TodayData, now: number) {
  let changed = false;
  for (const item of data.items) {
    if (item.status !== "open") continue;
    if (item.kind === "meeting" && item.dueAt && item.dueAt <= now) {
      item.status = "done";
      item.read = true;
      changed = true;
      continue;
    }
    if (!withinHours(data.settings, now) || (item.snoozedUntil ?? 0) > now) continue;
    const due = item.dueAt && item.dueAt > now && !item.remindedAt && data.settings.reminderMinutes &&
      item.dueAt <= now + data.settings.reminderMinutes * 60_000;
    if (due || item.snoozedUntil) {
      if (due) item.remindedAt = now;
      delete item.snoozedUntil;
      item.read = false;
      item.updatedAt = now;
      changed = true;
      if (data.settings.notifications) data.notificationId = newId("notice");
    }
  }
  return changed;
}

/** Returns whether a goal expired, whose definition has to go too. */
export function trimHistory(data: TodayData, now: number): boolean {
  // A rolling window also bounds the amount of private context held by the feed.
  const cutoff = now - 30 * 86_400_000;
  data.items = data.items.filter(item => item.updatedAt >= cutoff || (item.snoozedUntil ?? 0) > now ||
    (item.status === "open" && (item.dueAt ?? 0) > now)).slice(0, 500);
  const expired = new Set(data.goals.filter(goal =>
    ["completed", "cancelled"].includes(goal.status) && goal.updatedAt < cutoff).map(g => g.id));
  for (const id of expired) delete data.assignments[id];
  data.goals = data.goals.filter(goal => !expired.has(goal.id));
  const retained = new Set([...data.items.map(i => i.chatId), ...data.goals.map(g => g.lastChatId)]);
  data.runs = data.runs.filter((run, index) => index < 100 || run.status === "running" || retained.has(run.chatId));
  return expired.size > 0;
}

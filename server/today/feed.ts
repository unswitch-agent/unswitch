import { translator } from "../../shared/messages.ts";
import type { TodayItem, TodayReport, TodayRun, TodaySource } from "../../shared/types.ts";
import { newId, type UserState } from "../store/db.ts";
import { localDay, withinHours } from "./clock.ts";
import type { TodayData } from "./store.ts";

export type VerifiedReport = TodayReport & { sources: TodaySource[] };

/** Rewording a summary of the same evidence must not resurrect a dismissed item. */
function key(i: TodayItem) {
  const records = i.sources.map(s => s.id).sort();
  return JSON.stringify([i.projectId, i.goalId, i.kind,
    i.kind === "brief" ? localDay(i.createdAt) :
      i.kind === "attention" ? i.title : records.length ? records : i.title]);
}

function insert(data: TodayData, item: TodayItem) {
  const identity = key(item);
  const old = data.items.find(i => key(i) === identity);
  if (old) {
    const changed = old.dueAt !== item.dueAt || (item.kind === "attention" && (old.detail !== item.detail || old.status === "done"));
    if (!changed) {
      if (item.kind === "attention" || item.kind === "brief") {
        Object.assign(old, { chatId: item.chatId, detail: item.detail, sources: item.sources, updatedAt: item.updatedAt });
      }
      return false;
    }
    data.items.splice(data.items.indexOf(old), 1);
    item.id = old.id;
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
  for (const row of report.items) {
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

export function trimHistory(data: TodayData, now: number) {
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
}

import type { TodaySettings } from "../../shared/types.ts";

export function localDay(at: number): string {
  const d = new Date(at);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].join("-");
}

function minutes(time: string) {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

function atMinute(day: Date, time: string | number) {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, typeof time === "number" ? time : minutes(time)).getTime();
}

export function briefSlot(settings: TodaySettings, now: number) {
  const delta = now - atMinute(new Date(now), settings.briefTime);
  return delta >= 0 && delta < 60_000;
}

export function withinHours(settings: TodaySettings, now: number): boolean {
  const day = new Date(now);
  return settings.days.includes(day.getDay()) && now >= atMinute(day, settings.startTime) && now < atMinute(day, settings.endTime);
}

/** Enumerate wall clock slots each day. A repeated fall-back hour never creates a duplicate slot. */
export function nextCheck(settings: TodaySettings, after: number): number | undefined {
  if (!settings.enabled || settings.paused || !(settings.intervalMinutes >= 15)) return;
  const today = new Date(after);
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset);
    if (!settings.days.includes(day.getDay())) continue;
    const brief = atMinute(day, settings.briefTime);
    const end = minutes(settings.endTime);
    const start = minutes(settings.startTime);
    let candidate = brief > after ? brief : Infinity;
    for (let minute = start; minute < end; minute += settings.intervalMinutes) {
      const slot = atMinute(day, minute);
      if (slot > after && slot < candidate && withinHours(settings, slot)) candidate = slot;
    }
    if (Number.isFinite(candidate)) return candidate;
  }
  return;
}

export function briefDue(settings: TodaySettings, lastBriefAt: number | undefined, now: number): boolean {
  const day = new Date(now);
  return settings.days.includes(day.getDay()) && now >= atMinute(day, settings.briefTime)
    && (!lastBriefAt || localDay(lastBriefAt) !== localDay(now));
}

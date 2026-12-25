import type { ScheduleSpec } from "@shared/types";
import { type MessageKey, useLocale, useT } from "@/lib/i18n";

export const DAY_KEYS: MessageKey[] = [
  "schedules.day.0",
  "schedules.day.1",
  "schedules.day.2",
  "schedules.day.3",
  "schedules.day.4",
  "schedules.day.5",
  "schedules.day.6",
];

export function formatNextRun(ms: number | null, locale: string): string | null {
  if (!ms) return null;
  try {
    return new Date(ms).toLocaleString(locale, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return new Date(ms).toLocaleString();
  }
}

/** When a scheduled task runs, in one line. */
export function useScheduleSummary(): (spec: ScheduleSpec) => string {
  const t = useT();
  const locale = useLocale();
  return (spec: ScheduleSpec): string => {
    switch (spec.kind) {
      case "daily":
        return t("schedules.summary.daily", { time: spec.time ?? "08:00" });
      case "weekdays":
        return t("schedules.summary.weekdays", { time: spec.time ?? "08:00" });
      case "weekly": {
        const days = (spec.daysOfWeek ?? [1]).map((d) => t(DAY_KEYS[d] ?? "schedules.day.1")).join(", ");
        return t("schedules.summary.weekly", { days, time: spec.time ?? "08:00" });
      }
      case "monthly":
        return t("schedules.summary.monthly", { day: spec.dayOfMonth ?? 1, time: spec.time ?? "08:00" });
      case "interval": {
        const mins = spec.intervalMinutes ?? 60;
        if (mins % 60 === 0) {
          const hrs = mins / 60;
          return hrs === 1 ? t("schedules.summary.hourly") : t("schedules.summary.everyHours", { count: hrs });
        }
        return t("schedules.summary.everyMinutes", { count: mins });
      }
      case "once":
        return t("schedules.summary.once", { when: formatNextRun(spec.runAt ?? null, locale) ?? "—" });
      case "cron":
        return t("schedules.summary.cron", { expr: spec.cron ?? "" });
    }
  };
}

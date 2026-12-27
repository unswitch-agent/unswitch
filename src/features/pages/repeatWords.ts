// How an event repeats, in words.
import { at } from "@unswitch/cards/tiles";
import { type SeenRepeat, WEEKDAYS, type Weekday, WORKDAYS } from "@shared/repeat";
import type { PageKey } from "@/locales/pages/en";
import { useLocale } from "@/lib/i18n";
import { usePageT } from "./usePageT";

const NTH: Partial<Record<number, PageKey>> = { [-1]: "event.repeat.nth.last", 1: "event.repeat.nth.1", 2: "event.repeat.nth.2", 3: "event.repeat.nth.3", 4: "event.repeat.nth.4", 5: "event.repeat.nth.5" };
/** The 5th of January 2026 was a Monday. */
export const weekdayName = (locale: string, day: Weekday, weekday: "long" | "short") => new Intl.DateTimeFormat(locale, { weekday }).format(new Date(2026, 0, 5 + WEEKDAYS.indexOf(day)));

/** `day`: one that the rule is on, when that isn't the day its series began. */
export function useRepeatWords(): (rule: SeenRepeat, day?: string) => string {
  const t = usePageT(), locale = useLocale();
  return ({ every, by = 1, on = [], nth, until, times, more, since }, day = since) => {
    if (!every) return t("event.repeat.unknown");
    const base = t(`event.repeat.${every}`, { count: by });
    if (more) return t("event.repeat.more", { rule: base });
    const date = (value: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", ...options }).format(at(value));
    const names = on.map(name => weekdayName(locale, name, "long")), which = nth && NTH[nth];
    const when = every === "week" ? new Intl.ListFormat(locale).format(names) : every === "month" && which ? t("event.repeat.nth", { which: t(which), day: names[0] ?? "" })
      : !day || every === "day" ? "" : every === "month" ? t("event.repeat.date", { day: Number(day.slice(8)) }) : date(day, {});
    const rule = every === "week" && by === 1 && String(on) === String(WORKDAYS) ? t("event.repeat.weekdays") : when ? t("event.repeat.on", { rule: base, when }) : base;
    if (until) return t("event.repeat.until", { rule, date: date(until, Number(until.slice(0, 4)) === new Date().getFullYear() ? {} : { year: "numeric" }) });
    return times ? t("event.repeat.times", { rule, count: times }) : rule;
  };
}

// How an event repeats, as a choice in its form.
import { useState } from "react";
import { firstOf, MAX_BY, MAX_TIMES, placeIn, REPEAT_EVERY, type Repeat, sameRepeat, WEEKDAYS, weekdayOf, WORKDAYS } from "@shared/repeat";
import type { ScreenRepeat } from "@shared/screen";
import { cn, Field, Select, TextInput } from "@/design/ui";
import { useLocale } from "@/lib/i18n";
import { useRepeatWords, weekdayName } from "./repeatWords";
import { usePageT } from "./usePageT";

const SIMPLE = ["day", "weekday", "week", "month", "year"] as const satisfies readonly ScreenRepeat[];
const later = (day: string, days: number) => new Date(Date.parse(day + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10);

/** The rule for one of the plain choices, for an event on this day. */
export const simpleRule = (choice: ScreenRepeat, day: string): Repeat | null => choice === "never" ? null
  : choice === "weekday" ? { every: "week", by: 1, on: WORKDAYS } : { every: choice, by: 1, ...(choice === "week" ? { on: [weekdayOf(day)] } : {}) };

/** The event's own day, or the next one that the rule has. */
export function dayFor(repeat: Repeat | null | undefined, day: string): string {
  const days = repeat?.on;
  return days ? Array.from({ length: 7 }, (_, ahead) => later(day, ahead)).find(next => days.includes(weekdayOf(next))) ?? day : day;
}

/** The rule for its event on this day. A rule for one weekday goes along when the event moves, and any other gets the day too. */
export function ruleOn(repeat: Repeat | null | undefined, day: string): Repeat | null | undefined {
  const name = weekdayOf(day);
  if (!repeat?.on || repeat.on.includes(name)) return repeat;
  return { ...repeat, on: repeat.on.length === 1 ? [name] : WEEKDAYS.filter(other => other === name || repeat.on?.includes(other)) };
}

/** Where a series begins after the event on `was` went to `day`. An earlier weekday also takes the first one with it. */
export function beginning(repeat: Repeat, day: string, was: string, since = was): string {
  const first = firstOf(repeat, day, since), earlier = Date.parse(day) - Date.parse(was);
  return first === since || earlier >= 0 ? first : firstOf(repeat, day, later(since, earlier / 86_400_000));
}

const leastTimes = (repeat: Repeat, day: string, first: string) => Math.max(2, placeIn(repeat, day, first));
/** What has to be corrected before a rule can be saved for an event on this day. */
export function wrongIn(repeat: Repeat, day: string, first: string): "by" | "until" | "times" | undefined {
  const { by, until, times } = repeat;
  if (!Number.isInteger(by) || by < 1 || by > MAX_BY) return "by";
  if (until !== undefined && (until.length !== 10 || until < day)) return "until";
  return times !== undefined && !(Number.isInteger(times) && times >= leastTimes(repeat, day, first) && times <= MAX_TIMES) ? "times" : undefined;
}

/** `day`: the event's own. `first`: where its series begins. */
export function RepeatField({ id, value, day, first, disabled, onChange }: { id: string; value: Repeat | null; day: string; first: string; disabled?: boolean; onChange: (value: Repeat | null) => void }) {
  const t = usePageT(), locale = useLocale(), words = useRepeatWords();
  const plain = value && { ...value, until: undefined, times: undefined };
  const simple = SIMPLE.find(choice => sameRepeat(simpleRule(choice, day), plain));
  const [custom, setCustom] = useState(!!value && !simple);
  const choice = !value ? "never" : custom || !simple ? "custom" : simple;
  const wrong = value ? wrongIn(value, day, first) : undefined, number = (count: number) => Number.isFinite(count) ? count : "";
  const range = (from: number, to: number) => t("event.repeat.range", { from, to });
  const choose = (next: string) => {
    setCustom(next === "custom");
    const { until, times } = value ?? {}, ends = { ...(until === undefined ? {} : { until }), ...(times === undefined ? {} : { times }) };
    const rule = next === "custom" ? value ?? simpleRule("week", day) : simpleRule(SIMPLE.find(name => name === next) ?? "never", day);
    onChange(rule && { ...rule, ...ends });
  };
  const stop = (how: string) => {
    if (!value) return;
    const { until: _until, times: _times, ...rule } = value;
    onChange({ ...rule, ...(how === "on" ? { until: later(day, { day: 30, week: 90, month: 365, year: 1826 }[value.every]) } : how === "after" ? { times: Math.max(10, leastTimes(value, day, first)) } : {}) });
  };
  const every = (next: string) => { const { on: _on, ...rule } = value ?? { by: 1 }, name = REPEAT_EVERY.find(one => one === next) ?? "week"; onChange({ ...rule, every: name, ...(name === "week" ? { on: [weekdayOf(day)] } : {}) }); };
  const skips = value?.every === "month" && day.slice(8) > "28" ? t("event.repeat.skipsMonths") : value?.every === "year" && day.endsWith("02-29") ? t("event.repeat.skipsYears") : undefined;
  return <>
    <Field label={t("event.repeat")} hint={skips} htmlFor={id}><Select id={id} value={choice} disabled={disabled} onChange={choose}>
      <option value="never">{t("event.repeat.never")}</option>
      {SIMPLE.map(name => { const rule = simpleRule(name, day); return rule && <option key={name} value={name}>{words(rule, day)}</option>; })}
      <option value="custom">{t("event.repeat.custom")}</option>
    </Select></Field>
    {value && choice === "custom" && <Field label={t("event.repeat.every")} error={wrong === "by" && range(1, MAX_BY)} htmlFor={`${id}-by`}>
      <div className="grid grid-cols-[6rem_1fr] gap-2">
        <TextInput id={`${id}-by`} type="number" inputMode="numeric" min={1} max={MAX_BY} disabled={disabled} value={number(value.by)} onChange={input => onChange({ ...value, by: input.target.valueAsNumber })} />
        <Select aria-label={t("event.repeat.unit")} value={value.every} disabled={disabled} onChange={every}>{REPEAT_EVERY.map(name => <option key={name} value={name}>{t(`event.repeat.unit.${name}`, { count: value.by || 1 })}</option>)}</Select>
      </div>
    </Field>}
    {value?.on && choice === "custom" && <div role="group" aria-label={t("event.repeat.days")} className="grid grid-cols-7 gap-1">
      {WEEKDAYS.map(name => {
        const { on = [] } = value, chosen = on.includes(name);
        return <button key={name} type="button" aria-pressed={chosen} aria-label={weekdayName(locale, name, "long")} disabled={disabled || chosen && on.length === 1}
          className={cn("h-11 min-w-0 truncate rounded-lg text-sm font-medium", chosen ? "bg-accent text-accent-ink" : "bg-sunken text-ink-2 hover:bg-hover")}
          onClick={() => onChange({ ...value, on: WEEKDAYS.filter(other => other === name ? !chosen : on.includes(other)) })}>{weekdayName(locale, name, "short").replace(/\.$/, "")}</button>;
      })}
    </div>}
    {value && <div className="grid gap-4 sm:grid-cols-2">
      <Field label={t("event.repeat.stops")} htmlFor={`${id}-stops`}><Select id={`${id}-stops`} value={value.until !== undefined ? "on" : value.times !== undefined ? "after" : "never"} disabled={disabled} onChange={stop}>
        <option value="never">{t("event.repeat.never")}</option>
        <option value="on">{t("event.repeat.stops.on")}</option>
        <option value="after">{t("event.repeat.stops.after")}</option>
      </Select></Field>
      {value.until !== undefined && <Field label={t("event.repeat.last")} error={wrong === "until" && t("event.repeat.early")} htmlFor={`${id}-until`}>
        <TextInput id={`${id}-until`} type="date" min={day} disabled={disabled} value={value.until} onChange={input => onChange({ ...value, until: input.target.value })} />
      </Field>}
      {value.times !== undefined && <Field label={t("event.repeat.count")} error={wrong === "times" && range(leastTimes(value, day, first), MAX_TIMES)} htmlFor={`${id}-times`}>
        <TextInput id={`${id}-times`} type="number" inputMode="numeric" min={2} max={MAX_TIMES} disabled={disabled} value={number(value.times)} onChange={input => onChange({ ...value, times: input.target.valueAsNumber })} />
      </Field>}
    </div>}
  </>;
}

// Takes the calendar to a day someone named, and works out the time an event gets. The card keeps the open day to itself, so
// this presses the same buttons a person would, all of it before the page is drawn again.
import { addDays, at, dayKey, isDay, weekStart } from "@unswitch/cards/tiles";
import type { NewTime } from "@unswitch/cards/tiles/react";
import { flushSync } from "react-dom";
import type { PageEvent } from "@shared/pages";
import type { ScreenView } from "@shared/screen";

const FARTHEST_MONTHS = 120;
const monthsTo = (to: Date, from: Date) => (to.getFullYear() - from.getFullYear()) * 12 + to.getMonth() - from.getMonth();

/** False when that day is too far away, or the card has no such buttons. */
export function showDay(root: HTMLElement | null, day: string, view: ScreenView, onView: (view: string) => void): boolean {
  const to = at(day), months = monthsTo(to, new Date());
  if (!root || Math.abs(months) > FARTHEST_MONTHS) return false;
  const press = (button: Element | null | undefined) => { if (button instanceof HTMLElement) flushSync(() => button.click()); return !!button; };
  flushSync(() => onView("month"));
  let found = press(root.querySelector(".uc-steps .uc-choice"));
  for (let left = Math.abs(months); found && left; left--) found = press([...root.querySelectorAll(".uc-steps .uc-step")].at(months < 0 ? 0 : -1));
  const first = weekStart(new Date(to.getFullYear(), to.getMonth(), 1));
  found &&= press(root.querySelectorAll(".uc-month > button").item(Math.round((addDays(to, 0).getTime() - first.getTime()) / 86_400_000)));
  flushSync(() => onView(view));
  return found;
}

/** The time an event gets when it starts at `start`. It keeps its length, and a day without a time keeps its hour. */
export function newTimeOf(event: PageEvent, start: string, end?: string): NewTime {
  const was = at(event.start);
  if (isDay(event.start)) {
    const first = at(start.slice(0, 10)), days = event.end ? Math.round((at(event.end).getTime() - was.getTime()) / 86_400_000) : 0;
    return { start: dayKey(first), ...(end ? { end: end.slice(0, 10) } : event.end ? { end: dayKey(addDays(first, days)) } : {}) };
  }
  const day = at(start.slice(0, 10)), next = isDay(start) ? new Date(day.getFullYear(), day.getMonth(), day.getDate(), was.getHours(), was.getMinutes()) : new Date(start);
  const until = end && !isDay(end) ? new Date(end) : event.end ? new Date(next.getTime() + at(event.end).getTime() - was.getTime()) : undefined;
  return { start: next.toISOString(), ...(until ? { end: until.toISOString() } : {}) };
}

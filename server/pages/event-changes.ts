// What the person does with events on the Calendar page: add, change and delete. The vault lets each of these through once,
// because the person's click named it. See server/broker/page-changes.ts.
import type { EventChange } from "../../shared/page-changes.ts";
import { calendarEnd, isWholeDay } from "../../shared/page-changes.ts";
import type { CalendarPage } from "../../shared/pages.ts";
import { hostedEventCall, macRequestFor } from "../broker/page-changes.ts";
import { calDavCan, calDavCreate, calDavEvent } from "../connectors/direct/caldav-page.ts";
import { type CalendarEdit, editCalendarResource, soleEventId } from "../connectors/direct/calendar-edit.ts";
import { macOnce } from "../connectors/direct/mac-calendar.ts";
import { macRequest } from "../connectors/direct/mac-calendar-protocol.ts";
import type { DirectAccountSecret } from "../connectors/direct/store.ts";
import { calendarSecret, refreshCalendar } from "./calendar.ts";
import { hostedChange } from "./hosted.ts";
import { PageError } from "./page-error.ts";
import { type Change, changeAt } from "./refresh.ts";
import { calendarShelf } from "./shown-accounts.ts";

const moment = (value: string) => isWholeDay(value) ? value : new Date(value).toISOString().slice(0, 19) + "Z";

/** Start and end always go together, so moving one never moves the other behind the person's back. */
function edits({ event, only }: Extract<EventChange, { do: "edit" }>): CalendarEdit {
  const end = calendarEnd(event), times = only.includes("start") || only.includes("end");
  return {
    ...(only.includes("title") ? { title: event.title.trim() } : {}), ...(only.includes("place") ? { location: event.place ?? "" } : {}),
    ...(only.includes("notes") ? { description: event.notes ?? "" } : {}), ...(times ? { start: moment(event.start), ...(end ? { end: moment(end) } : {}) } : {}),
  };
}

async function calDav(secret: DirectAccountSecret, change: EventChange, { look, send }: Change) {
  if (!calDavCan(secret).includes(change.do)) throw new PageError(403, "This calendar can't do that from here.");
  if (change.do === "create") {
    const { event, calendar } = change, end = calendarEnd(event);
    if (!calendar || !end) throw new PageError(400, "Choose a calendar and an end.");
    const { authorize, read } = calDavCreate(secret, calendar, { title: event.title, start: event.start, end, all_day: isWholeDay(event.start), location: event.place, description: event.notes });
    return void await send(read, authorize);
  }
  const { ref } = change;
  if (!("url" in ref)) throw new PageError(404, "This event is no longer here.");
  const steps = calDavEvent(secret, ref.url, ref.version);
  if (change.do === "delete") {
    const { authorize, read } = steps.remove();
    return void await send(read, authorize);
  }
  const before = await look(steps.read.read, steps.read.authorize);
  const { authorize, read } = steps.write(editCalendarResource(before, soleEventId(before), undefined, edits(change)));
  await send(read, authorize);
}

export async function changeEvent(userId: string, change: EventChange): Promise<CalendarPage> {
  const { account } = change;
  await changeAt(calendarShelf, userId, account, async steps => {
    if (account.app === "google-calendar" && change.do === "create") return hostedSend(userId, change, steps);
    if (account.app === "google-calendar" || account.app === "outlook") throw new PageError(403, "This calendar can't do that from here.");
    const { app, secret } = calendarSecret(account);
    if (app !== "mac-calendar") return calDav(secret, change, steps);
    const { authorize, read } = macOnce(macRequest(secret, macRequestFor(change).mac as Record<string, unknown>));
    await steps.send(read, authorize);
  });
  return refreshCalendar(userId, { force: true, only: account });
}

const hostedSend = (userId: string, change: Extract<EventChange, { do: "create" }>, { signal, send }: Change) =>
  send(() => hostedChange(userId, change.account.accountId, [hostedEventCall(change)], signal));

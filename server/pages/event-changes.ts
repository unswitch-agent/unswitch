// What the person does with events on the Calendar page: add, change and delete. The vault lets each of these through once,
// because the person's click named it. See server/broker/page-changes.ts.
import type { EventChange } from "../../shared/page-changes.ts";
import { calendarEnd, isWholeDay } from "../../shared/page-changes.ts";
import type { CalendarPage } from "../../shared/pages.ts";
import { hostedEventCall, macRequestFor } from "../broker/page-changes.ts";
import { calDavCan, calDavCreate, calDavEvent } from "../connectors/direct/caldav-page.ts";
import { changedCalendar } from "../connectors/direct/calendar-change.ts";
import { macOnce } from "../connectors/direct/mac-calendar.ts";
import { macRequest } from "../connectors/direct/mac-calendar-protocol.ts";
import type { DirectAccountSecret } from "../connectors/direct/store.ts";
import { calendarSecret, refreshCalendar } from "./calendar.ts";
import { hostedChange } from "./hosted.ts";
import { PageError } from "./page-error.ts";
import { type Change, changeAt } from "./refresh.ts";
import { calendarShelf } from "./shown-accounts.ts";

async function calDav(secret: DirectAccountSecret, change: EventChange, { look, send }: Change) {
  if (!calDavCan(secret).includes(change.do === "delete" && change.which === "one" ? "edit" : change.do)) throw new PageError(403, "This calendar can't do that from here.");
  if (change.do === "create") {
    const { event, calendar } = change, end = calendarEnd(event);
    if (!calendar || !end) throw new PageError(400, "Choose a calendar and an end.");
    const { authorize, read } = calDavCreate(secret, calendar, { title: event.title, start: event.start, end, all_day: isWholeDay(event.start), location: event.place, description: event.notes });
    return void await send(read, authorize);
  }
  const { ref } = change;
  if (!("url" in ref)) throw new PageError(404, "This event is no longer here.");
  const steps = calDavEvent(secret, ref.url, ref.version);
  // The vault sees this too, and works out the same change from it.
  const after = changedCalendar(await look(steps.read.read, steps.read.authorize), change, secret.email ?? "");
  // Leaving one event out of a series is a new version of the file, which every calendar takes.
  const { authorize, read } = after === undefined ? steps.remove() : steps.write(after);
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

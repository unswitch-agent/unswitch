// The Calendar page: every calendar in one, with its events to open, change and add to.
import type { TileContentMap } from "@unswitch/cards/tiles";
import { type NewTime, TileView } from "@unswitch/cards/tiles/react";
import { CalendarPlus } from "lucide-react";
import { useCallback, useState } from "react";
import type { PageEvent } from "@shared/pages";
import { Button } from "@/design/ui";
import { useApp } from "@/lib/store";
import { EventDialog, type FirstEvent, NewEvent, placesIn, useWhen, writable } from "./EventDialog";
import type { SetFocus } from "./focus";
import { moveEvent } from "./moveEvent";
import { usePageAccounts } from "./pageAccounts";
import { usePageT } from "./usePageT";

const nextHour = () => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1); };

export function CalendarTile({ content, view, onView, onFocus }: { content: TileContentMap["calendar"]; view?: string; onView: (view: string) => void; onFocus: SetFocus }) {
  const t = usePageT(), when = useWhen();
  const accounts = usePageAccounts("calendar").filter(item => item.source);
  const sources = useApp(s => s.pages.calendar.sources);
  const [open, setOpen] = useState<{ id: string; to?: NewTime } | FirstEvent>();
  const onRange = useCallback((from: Date, to: Date) => onFocus({ from: from.getTime(), to: to.getTime() }), [onFocus]);
  const places = placesIn(accounts, sources);
  const close = () => setOpen(undefined);
  const events: readonly PageEvent[] = content.events;
  const event = open && "id" in open ? events.find(item => item.id === open.id) : undefined;
  const homeOf = (id?: string) => {
    const source = id === undefined ? undefined : sources.find(item => item.events.some(event => event.id === id));
    return { source, item: source && accounts.find(({ known }) => known.app === source.app && known.accountId === source.accountId) };
  };
  const { source, item } = homeOf(event?.id);
  /** The account of an event that can be changed from here. */
  const changed = ({ id }: { id: string }) => { const home = homeOf(id); return events.some(event => event.id === id && event.ref) && home.item && writable(home.item) && home.source?.can?.includes("edit") ? home.item.known : undefined; };
  return <>
    <TileView content={content} view={view} onView={onView} onRange={onRange} onPick={picked => onFocus({ picked })} onOpen={id => setOpen({ id })}
      onCreate={places.length ? (start, end) => setOpen({ start, end }) : undefined}
      movable={event => !!changed(event)}
      onMove={({ id }, to) => { const account = changed({ id }), event = events.find(item => item.id === id); if (!account || !event) return;
        // Which ones it is for, and who may hear of it, is for the person to see first.
        if (event.repeats || event.guests) setOpen({ id, to }); else moveEvent(event, account, to, t, when); }}
      tools={places.length > 0 && <Button className="max-sm:px-3" icon={<CalendarPlus className="size-4" aria-hidden />} onClick={() => setOpen({ start: nextHour() })}>{t("event.new")}</Button>}
      eventActions={({ id }) => <Button size="sm" onClick={() => setOpen({ id })}>{t("event.open")}</Button>} />
    {places.length > 0 && view !== "month" && <p className="mt-3 text-sm text-ink-3 pointer-coarse:hidden">{t("event.hint")}</p>}
    {event && open && "id" in open && <EventDialog key={event.id} event={event} to={open.to} item={item} can={source?.can} onClose={close} />}
    {open && "start" in open && <NewEvent places={places} first={open} onClose={close} />}
  </>;
}

// The Calendar page: every calendar in one, with its events to open, change and add to.
import type { TileContentMap } from "@unswitch/cards/tiles";
import { TileView } from "@unswitch/cards/tiles/react";
import { CalendarPlus } from "lucide-react";
import { useCallback, useState } from "react";
import type { PageEvent } from "@shared/pages";
import { Button } from "@/design/ui";
import { useApp } from "@/lib/store";
import { EventDialog, NewEvent, placesIn } from "./EventDialog";
import type { SetFocus } from "./focus";
import { usePageAccounts } from "./pageAccounts";
import { usePageT } from "./usePageT";

const nextHour = () => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1); };

export function CalendarTile({ content, view, onView, onFocus }: { content: TileContentMap["calendar"]; view?: string; onView: (view: string) => void; onFocus: SetFocus }) {
  const t = usePageT();
  const accounts = usePageAccounts("calendar").filter(item => item.source);
  const sources = useApp(s => s.pages.calendar.sources);
  const [open, setOpen] = useState<{ id: string } | { start: Date }>();
  const onRange = useCallback((from: Date, to: Date) => onFocus({ from: from.getTime(), to: to.getTime() }), [onFocus]);
  const places = placesIn(accounts, sources);
  const close = () => setOpen(undefined);
  const events: readonly PageEvent[] = content.events;
  const event = open && "id" in open ? events.find(item => item.id === open.id) : undefined;
  const source = event && sources.find(item => item.events.some(({ id }) => id === event.id));
  const item = source && accounts.find(({ known }) => known.app === source.app && known.accountId === source.accountId);
  return <>
    <TileView content={content} view={view} onView={onView} onRange={onRange} onPick={picked => onFocus({ picked })} onOpen={id => setOpen({ id })}
      onCreate={places.length ? start => setOpen({ start }) : undefined}
      tools={places.length > 0 && <Button icon={<CalendarPlus className="size-4" aria-hidden />} onClick={() => setOpen({ start: nextHour() })}>{t("event.new")}</Button>}
      eventActions={({ id }) => <Button size="sm" onClick={() => setOpen({ id })}>{t("event.open")}</Button>} />
    {places.length > 0 && view !== "month" && <p className="mt-3 text-sm text-ink-3 pointer-coarse:hidden">{t("event.hint")}</p>}
    {event && <EventDialog key={event.id} event={event} item={item} can={source?.can} onClose={close} />}
    {open && "start" in open && <NewEvent places={places} start={open.start} onClose={close} />}
  </>;
}

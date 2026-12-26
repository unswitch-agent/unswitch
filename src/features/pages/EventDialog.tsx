// The details of one event, or a new one. What can be changed is a form, and anything else says why it can't be.
import { at, endOf } from "@unswitch/cards/tiles";
import type { NewTime } from "@unswitch/cards/tiles/react";
import { CalendarDays, ExternalLink, MapPin, Trash2 } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { linkedMail } from "@shared/mail-link";
import { EVENT_FIELDS, type EventChange, type EventField, type EventFields, isWholeDay, MAX_NOTES, type Reach } from "@shared/page-changes";
import { type CalendarSource, type EventRef, type Guests, type PageAccount, type PageEvent, samePageAccount, type Which } from "@shared/pages";
import { Button, buttonClass, Checkbox, Field, Modal, Notice, Segmented, Select, TextArea, TextInput } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";
import { safeExternalUrl } from "@/lib/safeUrl";
import { useApp } from "@/lib/store";
import { setPage, type ShownAccount } from "./pageAccounts";
import { changeProblem, pageApi } from "./pageApi";
import { deleteEvents } from "./heldEvents";
import { latestRef } from "./moveEvent";
import { OpenMail } from "./OpenMail";
import { usePageT } from "./usePageT";

export interface Place { account: PageAccount; name: string; calendar?: string }
const LAST_PLACE = "unswitch-new-event-in";
const two = (value: number) => String(value).padStart(2, "0");
const dayOf = (date: Date) => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
/** What a date field shows: the day, or the day and time where the person is. */
const local = (value: string, whole: boolean) => { const date = at(value); return whole ? dayOf(date) : `${dayOf(date)}T${two(date.getHours())}:${two(date.getMinutes())}`; };

interface Form { title: string; whole: boolean; start: string; end: string; place: string; notes: string }
const formOf = (event: PageEvent): Form => {
  const whole = isWholeDay(event.start);
  return { title: event.untitled ? "" : event.title, whole, start: local(event.start, whole), end: event.end ? local(event.end, whole) : whole ? event.start : "", place: event.place ?? "", notes: event.notes ?? "" };
};
/** What a new event starts with. `found`: the words in an email that its time comes from. */
export interface FirstEvent { start: Date; end?: Date; whole?: boolean; title?: string; place?: string; notes?: string; found?: string }
const newForm = ({ start, whole = false, end = whole ? start : new Date(start.getTime() + 3_600_000), title = "", place = "", notes = "" }: FirstEvent): Form =>
  ({ title, whole, start: local(start.toISOString(), whole), end: local(end.toISOString(), whole), place, notes });
const moment = (value: string, whole: boolean) => whole ? value.slice(0, 10) : new Date(value).toISOString();
const ends = ({ start, end, whole }: Form) => !end || (whole ? end.slice(0, 10) >= start.slice(0, 10) : end > start);

/** Moving the start takes the end along, so an event keeps its length. */
function moved(form: Form, start: string): Form {
  const was = new Date(form.start).getTime(), now = new Date(start).getTime(), end = new Date(form.end).getTime();
  if (![was, now, end].every(Number.isFinite)) return { ...form, start };
  return { ...form, start, end: local(new Date(form.whole ? at(form.end).getTime() + at(start).getTime() - at(form.start).getTime() : end + now - was).toISOString(), form.whole) };
}

/** When it is, in words. */
export function useWhen() {
  const t = usePageT(), locale = useLocale();
  return (event: PageEvent) => {
    const start = at(event.start), whole = isWholeDay(event.start), end = whole ? at(event.end ?? event.start) : endOf(event);
    const days = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" });
    return whole ? `${days.formatRange(start, end)} · ${t("event.wholeDay")}` : new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit" }).formatRange(start, end);
  };
}

function Details({ event, why, onClose }: { event: PageEvent; why: string; onClose: () => void }) {
  const app = useT(), t = usePageT(), when = useWhen();
  const link = safeExternalUrl(event.link), mail = linkedMail(event.notes);
  const line = (icon: ReactNode, words: string) => <p className="flex items-start gap-3 text-ink-2 [overflow-wrap:anywhere]"><span className="mt-1 shrink-0 text-ink-3" aria-hidden>{icon}</span><bdi>{words}</bdi></p>;
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={event.title} footer={<>
      {link && <a href={link} target="_blank" rel="noopener noreferrer" className={buttonClass({ className: "mr-auto" })}><ExternalLink className="size-4" aria-hidden />{t("event.openThere")}</a>}
      <Button variant="primary" onClick={onClose}>{app("common.done")}</Button>
    </>}>
      <div className="grid gap-3">
        {line(<CalendarDays className="size-4" />, [when(event), event.tag].filter(Boolean).join(" · "))}
        {event.place && line(<MapPin className="size-4" />, event.place)}
        {event.notes && <p className="whitespace-pre-line text-ink [overflow-wrap:anywhere]">{event.notes}</p>}
        {mail && <OpenMail messageId={mail} onOpen={onClose} />}
        <Notice className="mt-2">{why}</Notice>
      </div>
    </Modal>
  );
}

/** Two events of one series. */
const together = (a: EventRef, b: EventRef) => "url" in a ? "url" in b && a.url === b.url : "series" in b && a.series !== undefined && a.series === b.series;

/** Who may hear about a change, before it is made. */
function Told({ guests }: { guests: Guests }) {
  const t = usePageT(), locale = useLocale();
  return <Notice><span className="block max-h-32 overflow-y-auto [overflow-wrap:anywhere]">{guests.who ? t("event.told", { who: new Intl.ListFormat(locale).format(guests.who) }) : t("event.toldCount", { count: guests.count })}</span></Notice>;
}

function EventForm({ event, to, places: offered, first, can = [], onClose }: { event?: PageEvent; to?: NewTime; places: readonly Place[]; first?: FirstEvent; can?: CalendarSource["can"]; onClose: () => void }) {
  const app = useT(), t = usePageT(), field = useId();
  // The choice stays as it was, so an account that comes or goes meanwhile never moves the event to another one.
  const [places] = useState(offered);
  // As it was when it was opened, so that only what the person changed is sent.
  const [before] = useState(() => event ? formOf(event) : newForm(first ?? { start: new Date() }));
  const [form, setForm] = useState(() => event && to ? { ...before, start: local(to.start, before.whole), end: to.end ? local(to.end, before.whole) : before.end } : before);
  const [chosen, setChosen] = useState<Which>("one");
  const [where, setWhere] = useState(() => { const last = localStorage.getItem(LAST_PLACE); return Math.max(0, places.findIndex(place => (place.calendar ?? place.account.accountId) === last)); });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const place = places[where];
  // The Mac's calendar never tells this app about notes, so it can't show the ones an event already has.
  const notes = !event || place?.account.app !== "mac-calendar";
  const change = (part: Partial<Form>) => { setForm({ ...form, ...part }); setProblem(undefined); };
  const only = EVENT_FIELDS.filter((name: EventField) => form[name] !== before[name]);
  // The rule of a series says which days it is on, so another day can only be for one of them.
  const otherDay = form.whole ? only.includes("start") || only.includes("end") : form.start.slice(0, 10) !== before.start.slice(0, 10);
  const which = !event?.repeats ? undefined : event.repeats === "alone" || otherDay ? "one" : chosen;
  const reach: Reach = { ...(which ? { which } : {}), ...(event?.guests ? { guests: event.guests } : {}) };
  const canDelete = can.includes("delete") || which === "one" && can.includes("edit");

  const carryOut = async (work: EventChange, done: string) => {
    setBusy(true);
    try {
      setPage("calendar", await pageApi.changeEvent(work));
      useApp.getState().toast(done, "ok");
      onClose();
    } catch (err) {
      setProblem(changeProblem(err, t));
      setBusy(false);
    }
  };
  const save = () => {
    if (!place) return;
    const { title, whole } = form;
    if (!ends(form)) return setProblem(t("event.endFirst"));
    // What the person left alone goes back exactly as it came, so the vault can compare it with the event.
    const value = (name: "start" | "end") => event && !only.includes(name) ? event[name] : form[name] ? moment(form[name], whole) : undefined;
    const end = value("end");
    const fields: EventFields = {
      title: event && !only.includes("title") ? (event.untitled ? "" : event.title) : title.trim(), start: value("start") ?? "", ...(end ? { end } : {}),
      ...(form.place || only.includes("place") ? { place: form.place.trim() } : {}), ...(form.notes || only.includes("notes") ? { notes: form.notes } : {}),
    };
    if (event?.ref) return void carryOut({ account: place.account, do: "edit", ref: latestRef(event.ref), event: fields, only, ...reach }, t(which === "all" ? "event.savedAll" : "event.saved"));
    localStorage.setItem(LAST_PLACE, place.calendar ?? place.account.accountId);
    void carryOut({ account: place.account, do: "create", ...(place.calendar ? { calendar: place.calendar } : {}), event: fields }, t("event.added"));
  };
  const remove = () => {
    if (!event?.ref || !place) return;
    const ref = latestRef(event.ref);
    const series = which === "all" ? useApp.getState().pages.calendar.sources.find(source => samePageAccount(source, place.account))?.events.filter(other => other.ref && together(ref, other.ref)) : undefined;
    deleteEvents(series?.map(({ id }) => id) ?? [event.id], { account: place.account, do: "delete", ref, ...reach }, t);
    onClose();
  };
  const mail = event && linkedMail(event.notes);
  const complete = !!form.start && (event ? only.length > 0 && !(only.includes("title") && !form.title.trim()) : !!form.title.trim() && !!form.end);
  const type = form.whole ? "date" : "datetime-local";

  return (
    <Modal open onOpenChange={open => { if (!open && !busy) onClose(); }} title={t(event ? "event.details" : "event.new")} footer={<>
      {canDelete && <Button variant="ghost" className="mr-auto" disabled={busy} icon={<Trash2 className="size-4" aria-hidden />} onClick={remove}>{which ? t(which === "all" ? "event.deleteAll" : "event.deleteOne") : app("common.delete")}</Button>}
      <Button disabled={busy} onClick={onClose}>{app("common.cancel")}</Button>
      <Button variant="primary" loading={busy} disabled={!complete} onClick={save}>{event ? app("common.save") : t("event.add")}</Button>
    </>}>
      <form className="grid gap-4" onSubmit={submit => { submit.preventDefault(); if (complete && !busy) save(); }}>
        {problem && <Notice tone="warn"><span role="alert">{problem}</span></Notice>}
        {event?.repeats === "alone" && <Notice>{t("event.alone")}</Notice>}
        {event?.repeats === "series" && <div className="grid gap-2">
          <Segmented label={t("event.which")} value={which ?? "one"} onChange={value => { setChosen(value); setProblem(undefined); }} disabled={busy || otherDay} options={[{ value: "one", label: t("event.which.one") }, { value: "all", label: t("event.which.all") }]} />
          <p className="ui-hint text-ink-3">{t(otherDay ? "event.which.day" : "event.which.hint")}</p>
        </div>}
        {event?.guests && <Told guests={event.guests} />}
        {first?.found && <Notice>{t("event.found", { words: first.found })}</Notice>}
        <Field label={t("event.title")} htmlFor={`${field}-title`}><TextInput id={`${field}-title`} value={form.title} maxLength={500} placeholder={event?.untitled ? t("event.untitled") : undefined} autoFocus={!event} onChange={input => change({ title: input.target.value })} /></Field>
        {/* An event that is there keeps its kind: a day can't lose its hours by a slip. */}
        {!event && <Checkbox checked={form.whole} onChange={whole => change({ whole, start: whole ? form.start.slice(0, 10) : `${form.start.slice(0, 10)}T09:00`, end: whole ? (form.end || form.start).slice(0, 10) : `${form.start.slice(0, 10)}T10:00` })}>{t("event.wholeDay")}</Checkbox>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("event.start")} htmlFor={`${field}-start`}><TextInput key={type} id={`${field}-start`} type={type} required value={form.start} onChange={input => { if (input.target.value) { setForm(moved(form, input.target.value)); setProblem(undefined); } }} /></Field>
          <Field label={t("event.end")} htmlFor={`${field}-end`}><TextInput key={type} id={`${field}-end`} type={type} min={form.start} value={form.end} onChange={input => change({ end: input.target.value })} /></Field>
        </div>
        <Field label={t("event.place")} htmlFor={`${field}-place`}><TextInput id={`${field}-place`} value={form.place} maxLength={500} onChange={input => change({ place: input.target.value })} /></Field>
        {notes && <Field label={t("event.notes")} htmlFor={`${field}-notes`}><TextArea id={`${field}-notes`} value={form.notes} maxLength={MAX_NOTES} onChange={input => change({ notes: input.target.value })} /></Field>}
        {!event && places.length > 1 && <Field label={t("event.calendar")} htmlFor={`${field}-where`}><Select id={`${field}-where`} value={String(where)} onChange={value => setWhere(Number(value))}>{places.map((item, index) => <option key={index} value={index}>{item.name}</option>)}</Select></Field>}
        {mail && <OpenMail messageId={mail} disabled={busy || only.length > 0} onOpen={onClose} />}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

export const writable = ({ conn, source }: ShownAccount) => conn.state === "ready" && conn.access !== "read" && source?.problem === undefined;
/** Where a new event can go. */
export function placesIn(accounts: readonly ShownAccount[], sources: readonly CalendarSource[]): Place[] {
  return accounts.filter(writable).flatMap((item): Place[] => {
    const source = sources.find(one => one.accountId === item.known.accountId && one.app === item.known.app);
    if (!source?.can?.includes("create")) return [];
    return source.calendars?.length ? source.calendars.map(({ url, name }) => ({ account: item.known, name: name === item.name ? name : `${name} (${item.name})`, calendar: url })) : [{ account: item.known, name: item.name }];
  });
}

export function NewEvent({ places, first, onClose }: { places: readonly Place[]; first: FirstEvent; onClose: () => void }) {
  return <EventForm places={places} first={first} onClose={onClose} />;
}
/** `to`: the new time it was dragged to. */
export function EventDialog({ event, to, item, can = [], onClose }: { event: PageEvent; to?: NewTime; item?: ShownAccount; can?: CalendarSource["can"]; onClose: () => void }) {
  const t = usePageT();
  if (item && event.ref && writable(item) && can.includes("edit")) return <EventForm event={event} to={to} places={[{ account: item.known, name: item.name }]} can={can} onClose={onClose} />;
  const why = !item ? t("event.filled") : item.conn.access === "read" ? t("change.readOnly", { app: item.conn.name }) : t(`event.fixed.${event.fixed ?? "calendar"}`);
  return <Details event={event} why={why} onClose={onClose} />;
}

// The details of one event, or a new one. What can be changed is a form, and anything else says why it can't be.
import { at, endOf } from "@unswitch/cards/tiles";
import { CalendarDays, ExternalLink, MapPin, Trash2 } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { EVENT_FIELDS, type EventChange, type EventField, type EventFields, isWholeDay, MAX_NOTES } from "@shared/page-changes";
import type { CalendarSource, PageAccount, PageEvent } from "@shared/pages";
import { Button, buttonClass, Checkbox, Field, Modal, Notice, Select, TextArea, TextInput } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";
import { safeExternalUrl } from "@/lib/safeUrl";
import { useApp } from "@/lib/store";
import { setPage, type ShownAccount } from "./pageAccounts";
import { changeProblem, pageApi } from "./pageApi";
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
const newForm = (start: Date): Form => ({ title: "", whole: false, start: local(start.toISOString(), false), end: local(new Date(start.getTime() + 3_600_000).toISOString(), false), place: "", notes: "" });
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
  const link = safeExternalUrl(event.link);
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
        <Notice className="mt-2">{why}</Notice>
      </div>
    </Modal>
  );
}

function EventForm({ event, places, start, canDelete, onClose }: { event?: PageEvent; places: readonly Place[]; start?: Date; canDelete?: boolean; onClose: () => void }) {
  const app = useT(), t = usePageT(), field = useId();
  // As it was when it was opened, so that only what the person changed is sent.
  const [before] = useState(() => event ? formOf(event) : newForm(start ?? new Date()));
  const [form, setForm] = useState(before);
  const [where, setWhere] = useState(() => { const last = localStorage.getItem(LAST_PLACE); return Math.max(0, places.findIndex(place => (place.calendar ?? place.account.accountId) === last)); });
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const place = places[where];
  // The Mac's calendar never tells this app about notes, so it can't show the ones an event already has.
  const notes = !event || place?.account.app !== "mac-calendar";
  const change = (part: Partial<Form>) => { setForm({ ...form, ...part }); setProblem(undefined); };
  const only = EVENT_FIELDS.filter((name: EventField) => form[name] !== before[name]);

  const carryOut = async (work: EventChange, done: string) => {
    setBusy(true);
    try {
      setPage("calendar", await pageApi.changeEvent(work));
      useApp.getState().toast(done, "ok");
      onClose();
    } catch (err) {
      setProblem(changeProblem(err, t));
      setAsking(false);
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
    if (event?.ref) return void carryOut({ account: place.account, do: "edit", ref: event.ref, event: fields, only }, t("event.saved"));
    localStorage.setItem(LAST_PLACE, place.calendar ?? place.account.accountId);
    void carryOut({ account: place.account, do: "create", ...(place.calendar ? { calendar: place.calendar } : {}), event: fields }, t("event.added"));
  };
  const remove = () => { if (event?.ref && place) void carryOut({ account: place.account, do: "delete", ref: event.ref }, t("event.deleted")); };
  const complete = !!form.start && (event ? only.length > 0 && !(only.includes("title") && !form.title.trim()) : !!form.title.trim() && !!form.end);
  const type = form.whole ? "date" : "datetime-local";

  return (
    <Modal open onOpenChange={open => { if (!open && !busy) onClose(); }} title={t(event ? "event.details" : "event.new")} footer={asking ? <>
      <p role="alert" className="mr-auto basis-full text-sm text-ink">{t("event.deleteAsk", { title: event?.title ?? "" })}</p>
      <Button disabled={busy} onClick={() => setAsking(false)}>{app("common.cancel")}</Button>
      <Button variant="danger" loading={busy} autoFocus onClick={remove}>{t("event.delete")}</Button>
    </> : <>
      {canDelete && <Button variant="ghost" className="mr-auto" disabled={busy} icon={<Trash2 className="size-4" aria-hidden />} onClick={() => setAsking(true)}>{app("common.delete")}</Button>}
      <Button disabled={busy} onClick={onClose}>{app("common.cancel")}</Button>
      <Button variant="primary" loading={busy} disabled={!complete} onClick={save}>{event ? app("common.save") : t("event.add")}</Button>
    </>}>
      <form className="grid gap-4" onSubmit={submit => { submit.preventDefault(); if (complete && !busy) save(); }}>
        {problem && <Notice tone="warn"><span role="alert">{problem}</span></Notice>}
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
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

const writable = ({ conn, source }: ShownAccount) => conn.state === "ready" && conn.access !== "read" && source?.problem === undefined;
/** Where a new event can go. */
export function placesIn(accounts: readonly ShownAccount[], sources: readonly CalendarSource[]): Place[] {
  return accounts.filter(writable).flatMap((item): Place[] => {
    const source = sources.find(one => one.accountId === item.known.accountId && one.app === item.known.app);
    if (!source?.can?.includes("create")) return [];
    return source.calendars?.length ? source.calendars.map(({ url, name }) => ({ account: item.known, name: name === item.name ? name : `${name} (${item.name})`, calendar: url })) : [{ account: item.known, name: item.name }];
  });
}

export function NewEvent({ places, start, onClose }: { places: readonly Place[]; start: Date; onClose: () => void }) {
  return <EventForm places={places} start={start} onClose={onClose} />;
}
export function EventDialog({ event, item, can = [], onClose }: { event: PageEvent; item?: ShownAccount; can?: CalendarSource["can"]; onClose: () => void }) {
  const t = usePageT();
  if (item && event.ref && writable(item) && can.includes("edit")) return <EventForm event={event} places={[{ account: item.known, name: item.name }]} canDelete={can.includes("delete")} onClose={onClose} />;
  const why = !item ? t("event.filled") : item.conn.access === "read" ? t("change.readOnly", { app: item.conn.name }) : t(`event.fixed.${event.fixed ?? "calendar"}`);
  return <Details event={event} why={why} onClose={onClose} />;
}

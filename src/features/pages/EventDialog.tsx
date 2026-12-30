// The details of one event, or a new one. What can be changed is a form, and anything else says why it can't be.
import { at, endOf } from "@unswitch/cards/tiles";
import type { NewTime } from "@unswitch/cards/tiles/react";
import { CalendarDays, ExternalLink, MapPin, Repeat as Repeats, Trash2 } from "lucide-react";
import { type ReactNode, useId, useMemo, useRef, useState } from "react";
import { linkedMail } from "@shared/mail-link";
import { EVENT_FIELDS, type EventField, type EventFields, isWholeDay, MAX_NOTES, MAX_OPEN_NOTES, type Reach } from "@shared/page-changes";
import { type CalendarPage, type CalendarSource, type EventRef, type Guests, type PageAccount, type PageEvent, samePageAccount, type Which } from "@shared/pages";
import { type Repeat, sameRepeat, settable } from "@shared/repeat";
import type { ScreenRepeat } from "@shared/screen";
import { Button, buttonClass, Checkbox, Field, Modal, Notice, Segmented, Select, TextArea, TextInput } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";
import { safeExternalUrl } from "@/lib/safeUrl";
import { askPerson, dropQuestion, useFormQuestion } from "@/features/screen/confirm";
import { type Outcome, useScreenPart } from "@/lib/screenParts";
import { sameSession, useApp } from "@/lib/store";
import { setPage, type ShownAccount } from "./pageAccounts";
import { changeProblem, pageApi } from "./pageApi";
import { newTimeOf } from "./calendarVoice";
import { EventLinks, EventRest } from "./EventRest";
import { deleteEvents } from "./heldEvents";
import { latestRef, sendChange } from "./moveEvent";
import { OpenMail } from "./OpenMail";
import { beginning, dayFor, RepeatField, ruleOn, simpleRule, wrongIn } from "./RepeatField";
import { useRepeatWords } from "./repeatWords";
import { useEventRest } from "./useEventRest";
import { SkillsHere } from "./SkillsHere";
import { usePageT } from "./usePageT";

/** `repeats`: a new event there can repeat. */
export interface Place { account: PageAccount; name: string; calendar?: string; repeats?: boolean }
const LAST_PLACE = "unswitch-new-event-in";
const two = (value: number) => String(value).padStart(2, "0");
const dayOf = (date: Date) => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
/** What a date field shows: the day, or the day and time where the person is. */
const local = (value: string, whole: boolean) => { const date = at(value); return whole ? dayOf(date) : `${dayOf(date)}T${two(date.getHours())}:${two(date.getMinutes())}`; };

/** `repeat`: null for never. Nothing while it isn't known, or when the page can't set a rule like it. */
interface Form { title: string; whole: boolean; start: string; end: string; place: string; notes: string; repeat?: Repeat | null }
const formOf = (event: PageEvent): Form => {
  const whole = isWholeDay(event.start);
  return { title: event.untitled ? "" : event.title, whole, start: local(event.start, whole), end: event.end ? local(event.end, whole) : whole ? event.start : "", place: event.place ?? "", notes: event.notes ?? "", ...(event.repeats ? {} : { repeat: null }) };
};
/** What a new event starts with. `found`: the words in an email that its time comes from. */
export interface FirstEvent { start: Date; end?: Date; whole?: boolean; title?: string; place?: string; notes?: string; found?: string; repeat?: ScreenRepeat }
const newForm = ({ start, whole = false, end = whole ? start : new Date(start.getTime() + 3_600_000), title = "", place = "", notes = "", repeat = "never" }: FirstEvent): Form => {
  const form = { title, whole, start: local(start.toISOString(), whole), end: local(end.toISOString(), whole), place, notes };
  return { ...form, ...repeating(form, simpleRule(repeat, form.start.slice(0, 10))) };
};
const moment = (value: string, whole: boolean) => whole ? value.slice(0, 10) : new Date(value).toISOString();
const ends = ({ start, end, whole }: Form) => !end || (whole ? end.slice(0, 10) >= start.slice(0, 10) : end > start);

/** Moving the start takes the end along, so an event keeps its length. */
function moved(form: Form, start: string): Pick<Form, "start"> & Partial<Form> {
  const was = new Date(form.start).getTime(), now = new Date(start).getTime(), end = new Date(form.end).getTime();
  if (![was, now, end].every(Number.isFinite)) return { start };
  return { start, end: local(new Date(form.whole ? at(form.end).getTime() + at(start).getTime() - at(form.start).getTime() : end + now - was).toISOString(), form.whole) };
}

/** The event starts on a day that its rule has. */
const repeating = (form: Form, repeat: Repeat | null) => {
  const was = form.start.slice(0, 10), day = dayFor(repeat, was);
  return { ...(day === was ? {} : moved(form, day + form.start.slice(10))), repeat };
};

/** When it is, in words. */
export function useWhen() {
  const t = usePageT(), locale = useLocale();
  return (event: PageEvent) => {
    const start = at(event.start), whole = isWholeDay(event.start), end = whole ? at(event.end ?? event.start) : endOf(event);
    const days = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" });
    return whole ? `${days.formatRange(start, end)} · ${t("event.wholeDay")}` : new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit" }).formatRange(start, end);
  };
}

function Details({ event, account, why, onClose }: { event: PageEvent; account?: PageAccount; why: string; onClose: () => void }) {
  const app = useT(), t = usePageT(), when = useWhen(), rule = useRepeatWords(), rest = useEventRest(event, account), { details } = rest;
  const notes = details?.notes ?? event.notes;
  const link = safeExternalUrl(event.link), mail = linkedMail(notes);
  const line = (icon: ReactNode, words: string) => <p className="flex items-start gap-3 text-ink-2 [overflow-wrap:anywhere]"><span className="mt-1 shrink-0 text-ink-3" aria-hidden>{icon}</span><bdi>{words}</bdi></p>;
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={event.title} footer={<>
      <span className="mr-auto flex flex-wrap gap-2">
        {link && <a href={link} target="_blank" rel="noopener noreferrer" className={buttonClass()}><ExternalLink className="size-4" aria-hidden />{t("event.openThere")}</a>}
        <SkillsHere items={[event]} onLeave={onClose} />
      </span>
      <Button variant="primary" onClick={onClose}>{app("common.done")}</Button>
    </>}>
      <div className="grid gap-3">
        {line(<CalendarDays className="size-4" />, [when(event), event.tag].filter(Boolean).join(" · "))}
        {details?.repeat && line(<Repeats className="size-4" />, rule(details.repeat, details.repeat.day))}
        {event.place && line(<MapPin className="size-4" />, event.place)}
        <EventLinks rest={rest} />
        {notes && <p className="whitespace-pre-line text-ink [overflow-wrap:anywhere]">{notes}</p>}
        {details?.cut && <p className="ui-hint text-ink-3">{t("event.notes.cut")}</p>}
        <EventRest rest={rest} />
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

function EventForm({ event, to, ask: asksAtOnce, places: offered, first, can = [], onClose }: { event?: PageEvent; to?: NewTime; ask?: true; places: readonly Place[]; first?: FirstEvent; can?: CalendarSource["can"]; onClose: () => void }) {
  const app = useT(), t = usePageT(), field = useId();
  // The choice stays as it was, so an account that comes or goes meanwhile never moves the event to another one.
  const [places] = useState(offered);
  // As it was when it was opened, so that only what the person changed is sent.
  const [opened] = useState(() => event ? formOf(event) : newForm(first ?? { start: new Date() }));
  const [edits, setEdits] = useState<Partial<Form>>(() => event && to ? { start: local(to.start, opened.whole), ...(to.end ? { end: local(to.end, opened.whole) } : {}) } : {});
  const [chosen, setChosen] = useState<Which>("one");
  const [where, setWhere] = useState(() => { const last = localStorage.getItem(LAST_PLACE); return Math.max(0, places.findIndex(place => (place.calendar ?? place.account.accountId) === last)); });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const place = places[where], mac = place?.account.app === "mac-calendar";
  const rest = useEventRest(event, place?.account), { details } = rest;
  const canRepeat = event ? can.includes("repeat") : place?.repeats;
  const before = useMemo((): Form => {
    const wasDay = opened.start.slice(0, 10), rule = event?.repeats === "series" && canRepeat && details?.repeat?.day === wasDay ? settable(details.repeat) : undefined;
    // The Mac's calendar only tells the notes of an event that is open.
    return { ...opened, ...(event && mac && details?.notes ? { notes: details.notes } : {}), ...(rule ? { repeat: rule } : {}) };
  }, [opened, event, mac, canRepeat, details]);
  const form = useMemo((): Form => ({ ...before, ...edits }), [before, edits]);
  const notes = !event || !mac || !!details && !details.outdated, fullNotes = !details?.cut;
  const isOther = (now: Form) => now.start.slice(0, 10) !== before.start.slice(0, 10) || now.whole && now.end !== before.end;
  // The rule of a series says which days it is on, so without it another day can only be for one of them.
  const otherDay = isOther(form), which = !event?.repeats ? undefined : event.repeats === "alone" || otherDay && !before.repeat ? "one" : chosen;
  // A question that is open was about what the form said before.
  const newest = useRef(edits);
  const change = (part: Partial<Form>) => {
    newest.current = { ...newest.current, ...part };
    // The rule can still arrive. Until then it was only this one that moved, and it stays that way.
    if (!before.repeat && isOther({ ...before, ...newest.current })) setChosen("one");
    setEdits(newest.current); setProblem(undefined); dropQuestion();
  };
  const day = form.start.slice(0, 10), rule = canRepeat && which !== "one" ? ruleOn(form.repeat, day) : undefined;
  const begins = rule && which === "all" ? beginning(rule, day, before.start.slice(0, 10), details?.repeat?.since) : day;
  const newRule = rule !== undefined && (!sameRepeat(rule, before.repeat) || which === "all" && otherDay), wrongRule = !!rule && (newRule || !event) && !!wrongIn(rule, day, begins);
  const only = EVENT_FIELDS.filter((name: EventField) => name === "repeat" ? newRule : name === "notes" ? notes && fullNotes && form.notes !== before.notes : form[name] !== before[name]);
  const reach: Reach = { ...(which ? { which } : {}), ...(event?.guests ? { guests: event.guests } : {}) };
  const canDelete = can.includes("delete") || which === "one" && can.includes("edit");

  const carryOut = async (work: (here: () => boolean) => Promise<CalendarPage>, done: string) => {
    setBusy(true);
    const here = sameSession();
    try {
      const page = await work(here);
      if (!here()) return;
      setPage("calendar", page);
      useApp.getState().toast(done, "ok");
      onClose();
      return done;
    } catch (err) {
      const why = changeProblem(err, t);
      setProblem(why);
      setBusy(false);
      return why;
    }
  };
  const save = async () => {
    if (!place) return;
    const { title, whole } = form;
    if (!ends(form)) { setProblem(t("event.endFirst")); return; }
    // What the person left alone goes back exactly as it came, so the vault can compare it with the event.
    const value = (name: "start" | "end") => event && !only.includes(name) ? event[name] : form[name] ? moment(form[name], whole) : undefined;
    const end = value("end");
    const fields: EventFields = {
      title: event && !only.includes("title") ? (event.untitled ? "" : event.title) : title.trim(), start: value("start") ?? "", ...(end ? { end } : {}),
      ...(form.place || only.includes("place") ? { place: form.place.trim() } : {}), ...(form.notes && fullNotes || only.includes("notes") ? { notes: form.notes } : {}),
      ...(event ? newRule : rule) ? { repeat: rule && { ...rule, ...(whole ? {} : { zone: Intl.DateTimeFormat().resolvedOptions().timeZone }), ...(which === "all" ? { first: begins } : {}) } } : {},
    };
    if (event?.ref) {
      const known = latestRef(event.ref, event, place.account), edit = (ref: EventRef) => pageApi.changeEvent({ account: place.account, do: "edit", ref, event: fields, only, ...reach });
      // The page can't tell whether someone else changed the notes or the rule, so these never go over another version.
      return carryOut(async here => only.includes("notes") || only.includes("repeat") ? edit(known) : (await sendChange(event, place.account, known, here, edit)).page, t(which === "all" ? "event.savedAll" : "event.saved"));
    }
    localStorage.setItem(LAST_PLACE, place.calendar ?? place.account.accountId);
    return carryOut(() => pageApi.changeEvent({ account: place.account, do: "create", ...(place.calendar ? { calendar: place.calendar } : {}), event: fields }), t("event.added"));
  };
  const remove = () => {
    if (!event?.ref || !place) return;
    const ref = latestRef(event.ref, event, place.account);
    const series = which === "all" ? useApp.getState().pages.calendar.sources.find(source => samePageAccount(source, place.account))?.events.filter(other => other.ref && together(ref, other.ref)) : undefined;
    deleteEvents(series?.map(({ id }) => id) ?? [event.id], { account: place.account, do: "delete", ref, ...reach }, t);
    onClose();
  };
  const mail = event && linkedMail(before.notes);
  const complete = !!form.start && !wrongRule && (event ? only.length > 0 && !(only.includes("title") && !form.title.trim()) : !!form.title.trim() && !!form.end);
  const type = form.whole ? "date" : "datetime-local", maxNotes = event && mac ? MAX_OPEN_NOTES : MAX_NOTES;

  const when = useWhen(), repeatWords = useRepeatWords(), box = useRef<HTMLFormElement>(null);
  const time = ({ start, end, whole }: Form) => when({ id: "", title: "", start: moment(start, whole), ...(end ? { end: moment(end, whole) } : {}) });
  /** Asks for a spoken Yes, and shows all of it. */
  const ask = (kind: "write" | "delete"): Outcome => {
    if (busy || !place) return "failed";
    // What was just changed has to be on screen before anyone says Yes to it.
    if (newest.current !== edits) return "not_here";
    if (kind === "write" && !complete) return "missing";
    if (kind === "write" && !ends(form)) { setProblem(t("event.endFirst")); return "missing"; }
    const { guests } = event ?? {}, reaches = which === "all" ? "event.which.all" : "event.which.one";
    return askPerson({
      kind, app: place.account.app, account: place.name, title: form.title.trim() || t("event.untitled"),
      fields: [
        ...(event && kind === "write" && only.some(name => name === "start" || name === "end") ? [{ label: t("event.now"), value: time(before) }, { label: t("event.newTime"), value: time(form) }] : [{ label: t("event.when"), value: time(form) }]),
        ...((event ? newRule : rule) && kind === "write" ? [{ label: t("event.repeat"), value: rule ? repeatWords(rule, day) : t("event.repeat.never") }] : []),
        { label: t("event.place"), value: form.place.trim() },
        ...(which ? [{ label: t("event.which"), value: t(reaches) }] : []),
        ...(guests ? [{ label: t("event.guests"), value: guests.who ? guests.who.join(", ") : String(guests.count) }] : []),
      ],
      ...(form.notes && kind === "write" && (!event || !mac || only.includes("notes")) ? { body: form.notes } : {}),
      run: () => { if (kind === "write") return save(); remove(); return Promise.resolve(t(which === "all" ? "event.deletedAll" : "event.deleted")); },
    });
  };
  const { askNext } = useFormQuestion(() => ask("write"), asksAtOnce);
  useScreenPart({
    root: () => box.current,
    acts: { save: () => ask("write"), ...(canDelete ? { delete: () => ask("delete"), trash: () => ask("delete") } : {}) },
    write: (draft, { title, start, end, place: where, text, repeat }) => {
      if (draft !== "event") return "not_here";
      if (repeat && rule === undefined) return "not_allowed";
      // An event that is there keeps its kind: a day can't lose its hours by a slip.
      if (event && start && isWholeDay(start) !== form.whole) return "not_allowed";
      const whole = start ? isWholeDay(start) : form.whole, fresh = start && whole !== form.whole ? newForm({ start: at(start), whole }) : undefined;
      const time = !start ? {} : fresh ? { whole, start: fresh.start, end: fresh.end } : moved(form, start.slice(0, 16)), next = { ...form, ...time, ...(end && isWholeDay(end) === whole ? { end: end.slice(0, whole ? 10 : 16) } : {}) };
      change({ ...(start ? { whole, start: next.start } : {}), ...(start || end ? { end: next.end } : {}), ...(repeat ? repeating(next, simpleRule(repeat, next.start.slice(0, 10))) : {}), ...(title ? { title } : {}), ...(where ? { place: where } : {}), ...(text && notes && fullNotes ? { notes: text.slice(0, maxNotes) } : {}) });
      return "done";
    },
    move: (what, start, end) => {
      if (what || !event) return "not_here";
      const to = newTimeOf(event, start, end);
      change({ start: local(to.start, form.whole), ...(to.end ? { end: local(to.end, form.whole) } : {}) });
      askNext();
      return "asked";
    },
  });

  return (
    <Modal open onOpenChange={open => { if (!open && !busy) onClose(); }} title={t(event ? "event.details" : "event.new")} footer={<>
      <span className="mr-auto flex flex-wrap gap-2">
        {canDelete && <Button variant="ghost" disabled={busy} icon={<Trash2 className="size-4" aria-hidden />} onClick={remove}>{which ? t(which === "all" ? "event.deleteAll" : "event.deleteOne") : app("common.delete")}</Button>}
        {event && <SkillsHere items={[event]} disabled={busy || only.length > 0} onLeave={onClose} />}
      </span>
      <Button disabled={busy} onClick={onClose}>{app("common.cancel")}</Button>
      <Button variant="primary" loading={busy} disabled={!complete} onClick={() => void save()}>{event ? app("common.save") : t("event.add")}</Button>
    </>}>
      <form ref={box} className="grid gap-4" onSubmit={submit => { submit.preventDefault(); if (complete && !busy) void save(); }}>
        {problem && <Notice tone="warn"><span role="alert">{problem}</span></Notice>}
        {event?.repeats === "alone" && <Notice>{t("event.alone")}</Notice>}
        {event?.repeats === "series" && <div className="grid gap-2">
          <Segmented label={t("event.which")} value={which ?? "one"} onChange={value => { setChosen(value); setProblem(undefined); }} disabled={busy || otherDay && !before.repeat} options={[{ value: "one", label: t("event.which.one") }, { value: "all", label: t("event.which.all") }]} />
          <p className="ui-hint text-ink-3">{t(otherDay && !before.repeat ? "event.which.day" : "event.which.hint")}</p>
        </div>}
        {event?.guests && <Told guests={event.guests} />}
        {first?.found && <Notice>{t("event.found", { words: first.found })}</Notice>}
        <Field label={t("event.title")} htmlFor={`${field}-title`}><TextInput id={`${field}-title`} value={form.title} maxLength={500} placeholder={event?.untitled ? t("event.untitled") : undefined} autoFocus={!event} onChange={input => change({ title: input.target.value })} /></Field>
        {/* An event that is there keeps its kind: a day can't lose its hours by a slip. */}
        {!event && <Checkbox checked={form.whole} onChange={whole => change({ whole, start: whole ? form.start.slice(0, 10) : `${form.start.slice(0, 10)}T09:00`, end: whole ? (form.end || form.start).slice(0, 10) : `${form.start.slice(0, 10)}T10:00` })}>{t("event.wholeDay")}</Checkbox>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("event.start")} htmlFor={`${field}-start`}><TextInput key={type} id={`${field}-start`} type={type} required value={form.start} onChange={input => { if (input.target.value) change(moved(form, input.target.value)); }} /></Field>
          <Field label={t("event.end")} htmlFor={`${field}-end`}><TextInput key={type} id={`${field}-end`} type={type} min={form.start} value={form.end} onChange={input => change({ end: input.target.value })} /></Field>
        </div>
        {rule !== undefined ? <RepeatField id={`${field}-repeat`} value={rule} day={day} first={begins} disabled={busy} onChange={next => change(repeating(form, next))} />
          : details?.repeat && <div><p className="text-sm font-medium text-ink">{t("event.repeat")}</p><p className="mt-1 text-ink-2">{repeatWords(details.repeat, details.repeat.day)}</p>
            {event?.repeats === "series" && canRepeat && <p className="mt-1 ui-hint text-ink-3">{t(before.repeat ? "event.repeat.all" : "event.repeat.elsewhere")}</p>}</div>}
        {which === "all" && newRule && <Notice tone={rule ? "neutral" : "warn"}>{t(rule ? "event.repeat.changed" : "event.repeat.stop")}</Notice>}
        <Field label={t("event.place")} htmlFor={`${field}-place`}><TextInput id={`${field}-place`} value={form.place} maxLength={500} onChange={input => change({ place: input.target.value })} /></Field>
        {notes && <Field label={t("event.notes")} hint={!fullNotes && t("event.notes.cut")} htmlFor={`${field}-notes`}><TextArea id={`${field}-notes`} value={form.notes} maxLength={maxNotes} readOnly={!fullNotes} className={before.notes.length > 200 ? "min-h-48" : undefined} onChange={input => change({ notes: input.target.value })} /></Field>}
        {!event && places.length > 1 && <Field label={t("event.calendar")} htmlFor={`${field}-where`}><Select id={`${field}-where`} value={String(where)} onChange={value => setWhere(Number(value))}>{places.map((item, index) => <option key={index} value={index}>{item.name}</option>)}</Select></Field>}
        <EventLinks rest={rest} />
        <EventRest rest={rest} />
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
    const repeats = source.can.includes("repeat");
    return source.calendars?.length ? source.calendars.map(({ url, name }) => ({ account: item.known, name: name === item.name ? name : `${name} (${item.name})`, calendar: url, repeats })) : [{ account: item.known, name: item.name, repeats }];
  });
}

export function NewEvent({ places, first, onClose }: { places: readonly Place[]; first: FirstEvent; onClose: () => void }) {
  return <EventForm places={places} first={first} onClose={onClose} />;
}
/** `to`: the new time it was dragged to. */
export function EventDialog({ event, to, ask, item, can = [], onClose }: { event: PageEvent; to?: NewTime; /** Asks at once whether to save the new time. */ ask?: true; item?: ShownAccount; can?: CalendarSource["can"]; onClose: () => void }) {
  const t = usePageT();
  if (item && event.ref && writable(item) && can.includes("edit")) return <EventForm event={event} to={to} ask={ask} places={[{ account: item.known, name: item.name }]} can={can} onClose={onClose} />;
  const why = !item ? t("event.filled") : item.conn.access === "read" ? t("change.readOnly", { app: item.conn.name }) : t(`event.fixed.${event.fixed ?? "calendar"}`);
  return <Details event={event} account={item?.known} why={why} onClose={onClose} />;
}

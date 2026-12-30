// An email becomes a task or an event. Both keep a link back to it. The app reads the subject and any date in the text by
// itself, and the person changes what they like before anything is saved.
import { at } from "@unswitch/cards/tiles";
import { CalendarPlus, ListPlus } from "lucide-react";
import { useId, useState } from "react";
import { mailLink } from "@shared/mail-link";
import type { OpenMessage, PageMessage } from "@shared/pages";
import { Button, Field, IconButton, Modal, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { NewEvent, placesIn } from "./EventDialog";
import { changeTasks } from "./livePages";
import { usePageAccounts } from "./pageAccounts";
import { pageApi } from "./pageApi";
import { timeInMail } from "./timeInMail";
import { usePageT } from "./usePageT";

/** The subject without what mail programs put before it. */
const about = (subject: string) => subject.replace(/^(?:\s*(?:re|res|fwd?|enc|aw|wg|tr|réf|rif|i|r|rv|отг|препр)\s*(?:\[\d+\])?:)+\s*/i, "").slice(0, 300).trim() || subject.slice(0, 300);
const CALL = /^https:\/\/(?:[\w-]+\.)*(?:zoom\.us\/j\/|meet\.google\.com\/[a-z]|teams\.(?:microsoft|live)\.com\/(?:l\/meetup-join|meet)\/|[\w-]+\.webex\.com\/)/i;
const callIn = ({ text, links }: OpenMessage) => [...links.map(({ href }) => href), ...text.match(/https:\/\/[^\s<>"')\]]+/g) ?? []].find(href => href.length <= 500 && CALL.test(href));
const nextHour = () => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1); };

function NewTask({ title: first, mail, onClose }: { title: string; mail?: string; onClose: () => void }) {
  const app = useT(), t = usePageT(), field = useId();
  const [title, setTitle] = useState(first);
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const words = title.trim();
  const add = async () => {
    setBusy(true);
    const page = await changeTasks(() => pageApi.addTask({ title: words, ...(due ? { due } : {}), ...(mail ? { mail } : {}) }));
    setBusy(false);
    if (!page) return;
    const { task } = page;
    useApp.getState().toast(t("task.added"), "ok", task && { run: () => void changeTasks(() => pageApi.deleteTask(task)) });
    onClose();
  };
  return (
    <Modal open onOpenChange={open => { if (!open && !busy) onClose(); }} title={t("mail.makeTask")} description={mail && t("task.fromMail")} footer={<>
      <Button disabled={busy} onClick={onClose}>{app("common.cancel")}</Button>
      <Button variant="primary" loading={busy} disabled={!words} onClick={() => void add()}>{t("task.add")}</Button>
    </>}>
      <form className="grid gap-4" onSubmit={event => { event.preventDefault(); if (words && !busy) void add(); }}>
        <Field label={t("task.title")} htmlFor={`${field}-title`}><TextInput id={`${field}-title`} value={title} maxLength={300} autoFocus onChange={event => setTitle(event.target.value)} /></Field>
        <Field label={t("task.due")} htmlFor={`${field}-due`}><TextInput id={`${field}-due`} type="date" value={due} onChange={event => setDue(event.target.value)} /></Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

/** What an open message can become. `opened` is missing while its text is on its way. */
export function MakeFrom({ message, opened }: { message: PageMessage; opened?: OpenMessage | null }) {
  const t = usePageT();
  const [making, setMaking] = useState<"task" | "event">();
  const places = placesIn(usePageAccounts("calendar").filter(item => item.source), useApp(s => s.pages.calendar.sources));
  const close = () => setMaking(undefined);
  const title = about(message.subject), mail = opened?.messageId;
  const event = () => {
    if (!opened) return;
    const now = new Date(), time = timeInMail(message.subject, opened.text, message.at ? at(message.at) : now, now);
    const who = message.address && message.address !== message.from ? `${message.from} <${message.address}>` : message.from;
    return { title, whole: time?.whole, start: time?.start ?? nextHour(), end: time?.end, place: callIn(opened), notes: [t("write.fromLine", { value: who }), ...(mail ? [mailLink(mail)] : [])].join("\n"), found: time?.words };
  };
  const first = making === "event" ? event() : undefined;
  return <>
    <IconButton size="lg" label={t("mail.makeTask")} disabled={!opened} onClick={() => setMaking("task")}><ListPlus className="size-5" /></IconButton>
    {places.length > 0 && <IconButton size="lg" label={t("mail.makeEvent")} disabled={!opened} onClick={() => setMaking("event")}><CalendarPlus className="size-5" /></IconButton>}
    {making === "task" && <NewTask title={title} mail={mail} onClose={close} />}
    {first && <NewEvent places={places} first={first} onClose={close} />}
  </>;
}

import { TileDayField } from "@unswitch/cards/tiles/react";
import { ChevronDown, NotebookText } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { Link } from "react-router";
import { Button, buttonClass, Menu, MenuItem, MenuLabel, MenuSeparator, Notice, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { pageApi } from "./pageApi";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { changeTasks, notInNote } from "./livePages";
import { usePageT } from "./usePageT";

const nameOf = (path: string) => path.replace(/\.md$/i, "");

/** True when the person's own tasks live in a note this app can write to. */
export const useOwnTasks = () => useApp(s => !!s.tasksPage && !s.tasksPage.unavailable);

/** A new task, with a day when it has one. It needs the words of the tiles around it. `onAdd` answers false when it was not saved. */
export function AddTask({ onAdd, children }: { onAdd: (title: string, due?: string) => Promise<boolean>; children?: ReactNode }) {
  const t = useT(), words = usePageT();
  const [text, setText] = useState("");
  const [due, setDue] = useState<string>();
  const [busy, setBusy] = useState(false);
  const add = async (event: FormEvent) => {
    event.preventDefault();
    const title = text.trim();
    if (!title || busy) return;
    setBusy(true);
    if (await onAdd(title, due)) { setText(""); setDue(undefined); }
    setBusy(false);
  };
  return (
    <form onSubmit={event => void add(event)} className="mb-5 flex max-w-2xl flex-wrap gap-2">
      <TextInput value={text} onChange={event => setText(event.target.value)} maxLength={300} aria-label={t("tile.addTask")} placeholder={t("tile.addTask")} className="min-w-0 flex-1 basis-56" />
      <TileDayField name={text.trim() || words("task.new")} due={due} disabled={busy} onChoose={next => setDue(next ?? undefined)} />
      <Button type="submit" className="h-11" loading={busy} disabled={!text.trim()}>{t("common.add")}</Button>
      {children}
    </form>
  );
}

/** Which note the tasks are in, beside the page's title. It opens the note, or puts the tasks in another one. */
export function TasksNote() {
  const t = usePageT();
  const page = useApp(s => s.tasksPage);
  if (!page || page.unavailable) return null;
  const { note, notes } = page;
  return (
    <Menu contentClassName="w-72" trigger={
      <button type="button" className="-ml-1 inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-sm px-1 text-left hover:text-ink">
        <NotebookText className="size-4 shrink-0" aria-hidden /><bdi className="min-w-0 truncate">{note ? t("tasks.keptIn", { note: nameOf(note.path) }) : t("tasks.newNote")}</bdi><ChevronDown className="size-4 shrink-0" aria-hidden />
      </button>
    }>
      {note && <><MenuItem icon={<NotebookText className="size-4 shrink-0" aria-hidden />} onSelect={() => useApp.getState().openNoteDrawer(note.path)}>{t("tasks.openNote")}</MenuItem><MenuSeparator /></>}
      <MenuLabel>{t("tasks.keepIn")}</MenuLabel>
      {!note && <MenuItem checked>{t("tasks.newNote")}</MenuItem>}
      {notes.map(path => <MenuItem key={path} checked={path === note?.path} onSelect={() => { if (path !== note?.path) void changeTasks(() => api.chooseTasksNote(path)); }}><bdi className="[overflow-wrap:anywhere]">{nameOf(path)}</bdi></MenuItem>)}
    </Menu>
  );
}

/** What stands between the person and their own tasks on this page. */
export function TasksNotice() {
  const t = usePageT();
  const page = useApp(s => s.tasksPage);
  const waiting = useApp(s => { const content = s.tiles.find(tile => tile.id === "tile_tasks")?.content; return content?.type === "tasks" ? notInNote(content.items, s.tasksPage?.items ?? []).length : 0; });
  const [busy, setBusy] = useState(false);
  const move = async () => {
    setBusy(true);
    await changeTasks(pageApi.moveTasks);
    setBusy(false);
  };
  if (page?.unavailable) return (
    <Notice tone="warn" className="mb-5 max-w-2xl flex-wrap" action={<Link to="/notes" className={buttonClass({ size: "sm" })}>{t("tasks.openNotes")}</Link>}>{t("tasks.unavailable")}</Notice>
  );
  if (!page) return null;
  return <>
    {waiting > 0 && <Notice className="mb-5 max-w-2xl flex-wrap" action={<Button size="sm" loading={busy} onClick={() => void move()}>{t("tasks.move")}</Button>}>{t("tasks.waiting", { count: waiting })}</Notice>}
    {!!page.loose && <Notice className="mb-5 max-w-2xl">{t("tasks.loose", { count: page.loose })}</Notice>}
  </>;
}

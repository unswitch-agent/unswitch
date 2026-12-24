import { NotebookText } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { Link } from "react-router";
import { Button, buttonClass, Notice, Select, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { changeTasks } from "./livePages";
import { usePageT } from "./usePageT";

/** True when the person's own tasks live in a note this app can write to. */
export const useOwnTasks = () => useApp(s => !!s.tasksPage && s.tasksPage.provider !== "notion" && !s.tasksPage.unavailable);

/** A new task goes to the note, where Notes, Obsidian and the assistant see it too. */
export function AddOwnTask() {
  const t = useT();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const add = async (event: FormEvent) => {
    event.preventDefault();
    const title = text.trim();
    if (!title || busy) return;
    setBusy(true);
    if (await changeTasks(() => api.addPageTask(title))) setText("");
    setBusy(false);
  };
  return (
    <form onSubmit={event => void add(event)} className="mb-3 flex max-w-2xl flex-wrap gap-2">
      <TextInput value={text} onChange={event => setText(event.target.value)} maxLength={300} aria-label={t("tile.addTask")} placeholder={t("tile.addTask")} className="min-w-0 flex-1 basis-56" />
      <Button type="submit" className="h-11" loading={busy} disabled={!text.trim()}>{t("common.add")}</Button>
    </form>
  );
}

/** Which note the tasks are in. */
export function TasksNote() {
  const t = usePageT();
  const field = useId();
  const page = useApp(s => s.tasksPage);
  if (!page || page.provider === "notion") return null;
  if (page.unavailable) return (
    <Notice tone="warn" className="mb-5 max-w-2xl flex-wrap" action={<Link to="/notes" className={buttonClass({ size: "sm" })}>{t("tasks.openNotes")}</Link>}>{t("tasks.unavailable")}</Notice>
  );
  const { note, notes } = page;
  return (
    <div className="mb-5 flex max-w-2xl flex-wrap items-center gap-x-3 gap-y-2 text-sm text-ink-2">
      <label htmlFor={field}>{t("tasks.keptIn")}</label>
      <Select id={field} className="min-w-0 max-w-full flex-1 basis-44" value={note?.path ?? ""} onChange={path => { if (path) void changeTasks(() => api.chooseTasksNote(path)); }}>
        {!note && <option value="">{t("tasks.newNote")}</option>}
        {notes.map(path => <option key={path} value={path}>{path.replace(/\.md$/i, "")}</option>)}
      </Select>
      {note && <Button variant="ghost" className="min-h-11" icon={<NotebookText className="size-4" aria-hidden />} onClick={() => useApp.getState().openNoteDrawer(note.path)}>{t("tasks.openNote")}</Button>}
    </div>
  );
}

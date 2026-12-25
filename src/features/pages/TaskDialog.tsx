// The details of one task: its words, its day and how far it is. It changes in the person's note, or on the page itself
// while it waits there to be moved to the note.
import { TASK_STATUSES, type TaskItem, type TaskStatus } from "@unswitch/cards/tiles";
import { Trash2 } from "lucide-react";
import { useId, useRef, useState } from "react";
import type { PageTask } from "@shared/pages";
import type { SavedTile } from "@shared/tiles";
import { Button, Field, Modal, Segmented, TextInput } from "@/design/ui";
import { changeTile } from "@/features/tiles/savedTiles";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { changeTasks } from "./livePages";
import { OpenMail } from "./OpenMail";
import { pageApi } from "./pageApi";
import { usePageT } from "./usePageT";

export function TaskDialog({ task, tile, onClose, onChanged }: { task: PageTask; tile: SavedTile; onClose: () => void; onChanged: (id: string | undefined) => void }) {
  const app = useT(), t = usePageT(), field = useId();
  const own = useApp(s => !!s.tasksPage?.items.some(item => item.id === task.id));
  const [title, setTitle] = useState(task.title);
  const [due, setDue] = useState(task.due?.slice(0, 10) ?? "");
  const [status, setStatus] = useState<TaskStatus>(task.status);
  const [busy, setBusy] = useState(false);
  const words = title.trim(), retitled = words !== task.title, moved = due !== (task.due?.slice(0, 10) ?? "");
  const run = async (work: () => Promise<boolean>, done: string, back?: () => void) => {
    setBusy(true);
    const worked = await work();
    setBusy(false);
    if (!worked) return;
    useApp.getState().toast(done, "ok", back && { run: back });
    onClose();
  };
  const onTile = (next: (items: TaskItem[]) => TaskItem[]) => async () => {
    if (tile.content.type !== "tasks") return false;
    const { items } = tile.content;
    return !!await changeTile(() => api.updateTile(tile.id, { content: { type: "tasks", items: next(items) }, revision: tile.revision }));
  };
  const save = () => run(own ? async () => {
    let id = task.id;
    if (retitled || moved) {
      const worked = await changeTasks(async () => { const page = await pageApi.editTask(id, { ...(retitled ? { title: words } : {}), ...(moved ? { due: due || null } : {}) }); id = page.changed; return page; });
      if (!worked) return false;
    }
    const worked = status === task.status || !!await changeTasks(() => api.setPageTask(id, status));
    onChanged(id);
    return worked;
  } : onTile(items => items.map(({ due: was, ...item }) => item.id === task.id ? { ...item, title: words, status, ...(due ? { due: moved ? due : was } : {}) } : { ...item, ...(was ? { due: was } : {}) })), t("task.saved"));
  const removed = useRef<object>(undefined);
  /** The tile may have changed since, so the task goes back into the one that is there now. */
  const putBack = () => {
    const gone = removed.current;
    if (gone) return void changeTasks(() => pageApi.putTaskBack(gone));
    const now = useApp.getState().tiles.find(item => item.id === tile.id);
    if (now?.content.type !== "tasks" || tile.content.type !== "tasks") return;
    const { items } = now.content, at = tile.content.items.findIndex(item => item.id === task.id);
    if (!items.some(item => item.id === task.id)) void changeTile(() => api.updateTile(now.id, { content: { type: "tasks", items: items.toSpliced(at, 0, task) }, revision: now.revision }));
  };
  const remove = () => run(async () => {
    const page = own && await changeTasks(() => pageApi.deleteTask(task.id));
    if (page) removed.current = page.removed;
    const worked = own ? !!page : await onTile(items => items.filter(item => item.id !== task.id))();
    if (worked) onChanged(undefined);
    return worked;
  }, t("task.deleted"), putBack);
  const changed = retitled || moved || status !== task.status;
  return (
    <Modal open onOpenChange={open => { if (!open && !busy) onClose(); }} title={t("task.details")} footer={<>
      <Button variant="ghost" className="mr-auto" disabled={busy} icon={<Trash2 className="size-4" aria-hidden />} onClick={() => void remove()}>{app("common.delete")}</Button>
      <Button disabled={busy} onClick={onClose}>{app("common.cancel")}</Button>
      <Button variant="primary" loading={busy} disabled={!changed || !words} onClick={() => void save()}>{app("common.save")}</Button>
    </>}>
      <form className="grid gap-4" onSubmit={event => { event.preventDefault(); if (changed && words && !busy) void save(); }}>
        <Field label={t("task.title")} htmlFor={`${field}-title`}><TextInput id={`${field}-title`} value={title} maxLength={300} onChange={event => setTitle(event.target.value)} /></Field>
        <Field label={t("task.due")} htmlFor={`${field}-due`}><TextInput id={`${field}-due`} type="date" value={due} onChange={event => setDue(event.target.value)} /></Field>
        <div className="space-y-1.5"><p className="text-sm font-medium text-ink">{t("task.status")}</p><Segmented label={t("task.status")} value={status} onChange={setStatus} options={TASK_STATUSES.map(value => ({ value, label: app(`tile.words.${value}`) }))} /></div>
        {task.mail && <OpenMail messageId={task.mail} disabled={busy || changed} onOpen={onClose} />}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

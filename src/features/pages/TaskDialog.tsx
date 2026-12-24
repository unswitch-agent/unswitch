// The details of one task: its words, its day and how far it is. The person's own tasks change in their note, and the
// others on the tile where the assistant put them.
import { TASK_STATUSES, type TaskItem, type TaskStatus } from "@unswitch/cards/tiles";
import { Trash2 } from "lucide-react";
import { useId, useState } from "react";
import type { SavedTile } from "@shared/tiles";
import { Button, Field, Modal, Segmented, TextInput } from "@/design/ui";
import { changeTile } from "@/features/tiles/savedTiles";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { changeTasks } from "./livePages";
import { pageApi } from "./pageApi";
import { usePageT } from "./usePageT";

export function TaskDialog({ task, tile, onClose, onChanged }: { task: TaskItem; tile: SavedTile; onClose: () => void; onChanged: (id: string | undefined) => void }) {
  const app = useT(), t = usePageT(), field = useId();
  const own = useApp(s => !!s.tasksPage?.items.some(item => item.id === task.id));
  const [title, setTitle] = useState(task.title);
  const [due, setDue] = useState(task.due?.slice(0, 10) ?? "");
  const [status, setStatus] = useState<TaskStatus>(task.status);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const words = title.trim(), retitled = words !== task.title, moved = due !== (task.due?.slice(0, 10) ?? "");
  const run = async (work: () => Promise<boolean>, done: string) => {
    setBusy(true);
    const worked = await work();
    setBusy(false);
    if (!worked) return;
    useApp.getState().toast(done, "ok");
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
    const worked = status === task.status || await changeTasks(() => api.setPageTask(id, status));
    onChanged(id);
    return worked;
  } : onTile(items => items.map(({ due: was, ...item }) => item.id === task.id ? { ...item, title: words, status, ...(due ? { due: moved ? due : was } : {}) } : { ...item, ...(was ? { due: was } : {}) })), t("task.saved"));
  const remove = () => run(async () => {
    const worked = await (own ? changeTasks(() => pageApi.deleteTask(task.id)) : onTile(items => items.filter(item => item.id !== task.id))());
    if (worked) onChanged(undefined);
    return worked;
  }, t("task.deleted"));
  const changed = retitled || moved || status !== task.status;
  return (
    <Modal open onOpenChange={open => { if (!open && !busy) onClose(); }} title={t("task.details")} footer={asking ? <>
      <p role="alert" className="mr-auto basis-full text-sm text-ink">{t("task.deleteAsk", { title: task.title })}</p>
      <Button disabled={busy} onClick={() => setAsking(false)}>{app("common.cancel")}</Button>
      <Button variant="danger" loading={busy} autoFocus onClick={() => void remove()}>{t("task.delete")}</Button>
    </> : <>
      <Button variant="ghost" className="mr-auto" disabled={busy} icon={<Trash2 className="size-4" aria-hidden />} onClick={() => setAsking(true)}>{app("common.delete")}</Button>
      <Button disabled={busy} onClick={onClose}>{app("common.cancel")}</Button>
      <Button variant="primary" loading={busy} disabled={!changed || !words} onClick={() => void save()}>{app("common.save")}</Button>
    </>}>
      <form className="grid gap-4" onSubmit={event => { event.preventDefault(); if (changed && words && !busy) void save(); }}>
        <Field label={t("task.title")} htmlFor={`${field}-title`}><TextInput id={`${field}-title`} value={title} maxLength={300} onChange={event => setTitle(event.target.value)} /></Field>
        <Field label={t("task.due")} htmlFor={`${field}-due`}><TextInput id={`${field}-due`} type="date" value={due} onChange={event => setDue(event.target.value)} /></Field>
        <div className="space-y-1.5"><p className="text-sm font-medium text-ink">{t("task.status")}</p><Segmented label={t("task.status")} value={status} onChange={setStatus} options={TASK_STATUSES.map(value => ({ value, label: app(`tile.words.${value}`) }))} /></div>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

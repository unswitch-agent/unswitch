import { Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { Link, useNavigate } from "react-router";
import { type AppView, MAX_APP_ABOUT } from "./types";
import { MAX_TILE_TITLE, refreshOf, type SavedTile, scheduleForTile } from "@shared/tiles";
import { Button, Field, Modal, SettingRow, Switch, TextArea, TextInput } from "@/design/ui";
import { RefreshFields } from "@/features/tiles/RefreshFields";
import { changeTile } from "@/features/tiles/savedTiles";
import { api } from "@/lib/api";
import { relativeTime } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { appsApi } from "./api";
import { useAppWords } from "./words";

/** An app's name, what it should do, and its earlier versions. */
export function AppDetails({ tile, view, onView, onPause, onClose }: { tile: SavedTile; view: AppView; onView: (view: AppView | undefined) => void; onPause: (paused: boolean) => Promise<void>; onClose: () => void }) {
  const t = useT(), words = useAppWords(), locale = useLocale();
  const navigate = useNavigate();
  const field = useId();
  const [title, setTitle] = useState(tile.title);
  const [about, setAbout] = useState(view.about);
  const task = useApp(s => scheduleForTile(tile.id, s.schedules));
  const [times] = useState(() => refreshOf(task));
  const [refresh, setRefresh] = useState(times);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const named = title.trim(), wanted = about.trim();

  const work = async (step: () => Promise<unknown>) => { setBusy(true); const done = await step(); setBusy(false); return done; };
  const save = () => work(async () => {
    if (named !== tile.title && !await changeTile(() => api.updateTile(tile.id, { title: named }))) return;
    if (refresh !== "custom" && JSON.stringify(refresh) !== JSON.stringify(times)) {
      const next = await attempt(() => appsApi.schedule(tile.id, refresh));
      if (!next) return;
      onView(next);
    }
    onClose();
  });
  const rebuild = () => work(async () => {
    const chat = await useApp.getState().send(null, words("rebuildRequest", { name: tile.title, text: wanted }), { about: { tile: tile.id, label: tile.title } });
    if (chat) navigate(`/chat/${chat}`);
  });
  const back = (at: number) => work(async () => onView(await attempt(() => appsApi.back(tile.id, at))));
  const remove = () => work(async () => { if (await attempt(() => api.deleteTile(tile.id))) navigate("/apps", { replace: true }); });

  if (removing) return (
    <Modal open onOpenChange={open => { if (!open) setRemoving(false); }} title={words("removeTitle", { name: tile.title })} description={words("removeBody")} size="sm" footer={<>
      <Button variant="ghost" onClick={() => setRemoving(false)}>{t("common.cancel")}</Button>
      <Button variant="danger" loading={busy} onClick={() => void remove()}>{words("remove")}</Button>
    </>} />
  );
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={tile.title} footer={<>
      <Button variant="ghost" className="mr-auto" icon={<Trash2 className="size-4" aria-hidden />} onClick={() => setRemoving(true)}>{words("remove")}</Button>
      <Button variant="primary" disabled={busy || !named} onClick={() => void save()}>{t("common.save")}</Button>
    </>}>
      <div className="space-y-5">
        <Field label={t("tile.name")} htmlFor={`${field}-name`}><TextInput id={`${field}-name`} value={title} maxLength={MAX_TILE_TITLE} onChange={event => setTitle(event.target.value)} /></Field>
        <RefreshFields id={`${field}-repeat`} type="list" value={refresh} custom={times === "custom"} onChange={setRefresh}
          hint={<>{words("repeats")} {task && <Link to="/schedules" className="text-accent hover:underline">{t("tile.openSchedule")}</Link>}</>} />
        <Field label={words("about")} htmlFor={`${field}-about`}><TextArea id={`${field}-about`} value={about} rows={4} maxLength={MAX_APP_ABOUT} onChange={event => setAbout(event.target.value)} /></Field>
        <Button disabled={busy || !wanted || wanted === view.about} onClick={() => void rebuild()}>{words("rebuild")}</Button>
        <div className="bg-surface"><SettingRow title={words("pause")}><Switch label={words("pause")} checked={view.paused === true} disabled={busy} onChange={paused => void work(() => onPause(paused))} /></SettingRow></div>
        <section>
          <h3 className="mb-2 ui-label text-ink">{words("versions")}</h3>
          <ul className="divide-y divide-line bg-surface">
            {view.versions.map(({ at, words: said }, index) => (
              <li key={at} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <span className="min-w-0 flex-1 basis-40 [overflow-wrap:anywhere]"><span className="block text-ink">{said}</span><span className="ui-hint text-ink-3">{relativeTime(at, locale)}</span></span>
                {index ? <Button size="sm" disabled={busy} onClick={() => void back(at)}>{words("back")}</Button> : <span className="ui-hint text-ink-3">{words("inUse")}</span>}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </Modal>
  );
}

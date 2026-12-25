import { Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { Link, useNavigate } from "react-router";
import { MAX_TILE_INSTRUCTIONS, MAX_TILE_TITLE, refreshOf, type SavedTile, scheduleForTile } from "@shared/tiles";
import { Button, Field, Modal, Select, TextArea, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { RefreshFields, refreshFor } from "./RefreshFields";
import { changeTile, MADE_TYPES, useTileName } from "./savedTiles";

/** What a tile shows, how it looks and stays up to date, and where it came from. The app fills Calendar, Inbox and Tasks, so they have none of this. */
export function TileDetails({ tile, onClose }: { tile: SavedTile; onClose: () => void }) {
  const t = useT();
  const field = useId();
  const navigate = useNavigate();
  const nameOf = useTileName();
  const schedule = useApp(s => scheduleForTile(tile.id, s.schedules));
  const chat = useApp(s => s.chats.find(item => item.id === tile.chatId));
  const [title, setTitle] = useState(tile.title);
  const { proposed } = tile;
  const [instructions, setInstructions] = useState(tile.instructions ?? proposed?.instructions ?? "");
  const [look, setLook] = useState(tile.look);
  const [now] = useState(() => refreshOf(schedule));
  const type = look ?? tile.content.type;
  const [chosen, setRefresh] = useState(now);
  const refresh = refreshFor(type, chosen);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const written = instructions.trim();

  // A type nothing was looked up for yet takes another update, and so does a schedule. Both follow the description.
  const refill = look !== tile.look && look !== undefined && look !== tile.content.type;
  const needed = refill || refresh !== "custom" && refresh.every !== "manual";

  const save = async () => {
    if (needed && !written) {
      setMissing(true);
      document.getElementById(`${field}-shows`)?.focus();
      return;
    }
    setBusy(true);
    const steps = [
      ...(title.trim() && title.trim() !== tile.title ? [() => changeTile(() => api.updateTile(tile.id, { title }))] : []),
      ...(look !== tile.look ? [() => changeTile(() => api.updateTile(tile.id, { look: look ?? null }))] : []),
      ...(proposed || written !== (tile.instructions ?? "") ? [() => changeTile(() => api.updateTile(tile.id, { instructions: written }))] : []),
      ...(refresh !== "custom" && JSON.stringify(refresh) !== JSON.stringify(now) ? [() => attempt(() => api.scheduleTile(tile.id, refresh))] : []),
      ...(refill ? [() => changeTile(() => api.refreshTile(tile.id))] : []),
    ];
    for (const step of steps) if (!await step()) { setBusy(false); return; }
    setBusy(false);
    onClose();
  };
  const remove = async () => {
    setBusy(true);
    const done = await attempt(() => api.deleteTile(tile.id));
    setBusy(false);
    if (!done) return;
    onClose();
    navigate("/start", { replace: true });
  };

  if (removing) return (
    <Modal open onOpenChange={open => { if (!open) setRemoving(false); }} title={t("tile.removeTitle", { name: nameOf(tile) })} description={t(schedule?.enabled ? "tile.removeScheduled" : "tile.removeBody")} size="sm"
      footer={<>
        <Button variant="ghost" onClick={() => setRemoving(false)}>{t("common.cancel")}</Button>
        <Button variant="danger" loading={busy} onClick={() => void remove()}>{t("tile.remove")}</Button>
      </>} />
  );
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={nameOf(tile)}
      footer={<>
        <Button variant="ghost" className="mr-auto" icon={<Trash2 className="size-4" aria-hidden />} onClick={() => setRemoving(true)}>{t("tile.remove")}</Button>
        <Button variant="primary" loading={busy} disabled={busy} onClick={() => void save()}>{t("common.save")}</Button>
      </>}>
      <div className="space-y-5">
        <Field label={t("tile.name")} htmlFor={`${field}-name`}><TextInput id={`${field}-name`} value={title} maxLength={MAX_TILE_TITLE} onChange={event => setTitle(event.target.value)} /></Field>
        <Field label={t("tile.shows")} hint={t(proposed ? "tile.proposed" : "tile.showsHint")} error={missing && !written && t("tile.showsNeeded")} htmlFor={`${field}-shows`}>
          <TextArea id={`${field}-shows`} value={instructions} maxLength={MAX_TILE_INSTRUCTIONS} rows={5} aria-describedby={`${field}-shows-desc`} aria-invalid={missing && !written} onChange={event => setInstructions(event.target.value)} />
        </Field>
        {!tile.artifactId && (
          <Field label={t("tile.new.type")} hint={refill && t("tile.lookHint")} htmlFor={`${field}-look`}>
            <Select id={`${field}-look`} value={look ?? ""} onChange={value => setLook(MADE_TYPES.find(name => name === value))}>
              <option value="">{t("tile.look.any")}</option>
              {MADE_TYPES.map(name => <option key={name} value={name}>{t(`tile.type.${name}`)}</option>)}
            </Select>
          </Field>
        )}
        <RefreshFields id={`${field}-repeat`} type={type} value={refresh} custom={now === "custom"} onChange={setRefresh}
          hint={schedule ? <Link to="/schedules" className="text-accent hover:underline">{t("tile.openSchedule")}</Link> : t("tile.repeatHint")} />
        {chat && <p className="text-sm text-ink-2">{t("tile.from")} <Link to={`/chat/${chat.id}`} className="text-accent hover:underline [overflow-wrap:anywhere]">{chat.title}</Link></p>}
      </div>
    </Modal>
  );
}

import { Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { Link, useNavigate } from "react-router";
import { isBuiltInTile, type SavedTile, scheduleForTile } from "@shared/tiles";
import type { ScheduleSpec } from "@shared/types";
import { Button, Field, Modal, Select, TextArea, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { changeTile, useTileName } from "./savedTiles";

export const REPEATS = {
  hourly: { kind: "interval", intervalMinutes: 60 },
  morning: { kind: "daily", time: "07:00" },
  weekdays: { kind: "weekdays", time: "07:00" },
  weekly: { kind: "weekly", time: "07:00", daysOfWeek: [1] },
} as const satisfies Record<string, { kind: ScheduleSpec["kind"]; time?: string; intervalMinutes?: number; daysOfWeek?: number[] }>;
export type Repeat = keyof typeof REPEATS;
export const isRepeat = (value: string): value is Repeat => Object.hasOwn(REPEATS, value);

export const repeatSpec = (repeat: Repeat): ScheduleSpec => ({ ...REPEATS[repeat], ...("daysOfWeek" in REPEATS[repeat] ? { daysOfWeek: [1] } : {}) } as ScheduleSpec);

const repeatOf = (schedule: ScheduleSpec): Repeat | "custom" => (Object.keys(REPEATS) as Repeat[]).find(name =>
  Object.entries(REPEATS[name]).every(([key, value]) => JSON.stringify(schedule[key as keyof ScheduleSpec]) === JSON.stringify(value))) ?? "custom";

export function RepeatSelect({ id, value, onChange, custom, disabled }: { id: string; value: string; onChange: (value: string) => void; custom?: boolean; disabled?: boolean }) {
  const t = useT();
  return (
    <Select id={id} value={value} onChange={onChange} disabled={disabled}>
      <option value="off">{t("tile.repeat.off")}</option>
      {(Object.keys(REPEATS) as Repeat[]).map(name => <option key={name} value={name}>{t(`tile.repeat.${name}`)}</option>)}
      {custom && <option value="custom">{t("tile.repeat.custom")}</option>}
    </Select>
  );
}

/** What a tile shows, how it stays up to date, and where it came from. */
export function TileDetails({ tile, onClose }: { tile: SavedTile; onClose: () => void }) {
  const t = useT();
  const field = useId();
  const navigate = useNavigate();
  const nameOf = useTileName();
  const schedule = useApp(s => scheduleForTile(tile.id, s.schedules));
  const chat = useApp(s => s.chats.find(item => item.id === tile.chatId));
  const builtIn = isBuiltInTile(tile.id);
  const [title, setTitle] = useState(tile.title);
  const [instructions, setInstructions] = useState(tile.instructions ?? "");
  const now = schedule?.enabled ? repeatOf(schedule.schedule) : "off";
  const [repeat, setRepeat] = useState<string>(now);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const written = instructions.trim();

  const save = async () => {
    setBusy(true);
    const steps = [
      ...(!builtIn && title.trim() && title.trim() !== tile.title ? [() => changeTile(() => api.updateTile(tile.id, { title }))] : []),
      ...(written !== (tile.instructions ?? "") ? [() => changeTile(() => api.updateTile(tile.id, { instructions: written }))] : []),
      ...(repeat !== now && repeat !== "custom" ? [() => attempt(() => api.scheduleTile(tile.id, isRepeat(repeat) && written ? repeatSpec(repeat) : null))] : []),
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
    if (!builtIn) navigate("/start", { replace: true });
  };

  if (removing) return (
    <Modal open onOpenChange={open => { if (!open) setRemoving(false); }} title={t(builtIn ? "tile.clearTitle" : "tile.removeTitle", { name: nameOf(tile) })} description={t(schedule?.enabled ? "tile.removeScheduled" : "tile.removeBody")} size="sm"
      footer={<>
        <Button variant="ghost" onClick={() => setRemoving(false)}>{t("common.cancel")}</Button>
        <Button variant="danger" loading={busy} onClick={() => void remove()}>{t(builtIn ? "tile.clear" : "tile.remove")}</Button>
      </>} />
  );
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={nameOf(tile)}
      footer={<>
        <Button variant="ghost" className="mr-auto" icon={<Trash2 className="size-4" aria-hidden />} onClick={() => setRemoving(true)}>{t(builtIn ? "tile.clear" : "tile.remove")}</Button>
        <Button variant="primary" loading={busy} disabled={busy} onClick={() => void save()}>{t("common.save")}</Button>
      </>}>
      <div className="space-y-5">
        {!builtIn && <Field label={t("tile.name")} htmlFor={`${field}-name`}><TextInput id={`${field}-name`} value={title} maxLength={80} onChange={event => setTitle(event.target.value)} /></Field>}
        <Field label={t("tile.shows")} hint={t("tile.showsHint")} htmlFor={`${field}-shows`}>
          <TextArea id={`${field}-shows`} value={instructions} maxLength={4_000} rows={5} onChange={event => setInstructions(event.target.value)} />
        </Field>
        <Field label={t("tile.repeat")} hint={written ? schedule && <Link to="/schedules" className="text-accent hover:underline">{t("tile.openSchedule")}</Link> : t("tile.repeatNeeds")} htmlFor={`${field}-repeat`}>
          <RepeatSelect id={`${field}-repeat`} value={written ? repeat : "off"} onChange={setRepeat} custom={now === "custom"} disabled={!written} />
        </Field>
        {chat && <p className="text-sm text-ink-2">{t("tile.from")} <Link to={`/chat/${chat.id}`} className="text-accent hover:underline [overflow-wrap:anywhere]">{chat.title}</Link></p>}
      </div>
    </Modal>
  );
}

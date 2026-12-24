import "../tiles/tiles.css";
import { TILE_CATALOG, TILE_EXAMPLE_NOW, TILE_TYPES } from "@unswitch/cards/tiles";
import { TileFace } from "@unswitch/cards/tiles/react";
import { Plus, Sparkles } from "lucide-react";
import { useId, useState } from "react";
import { useNavigate } from "react-router";
import type { StartTileName } from "@shared/start-layout";
import { isTileId } from "@shared/tiles";
import { isLive, usePlaces } from "@/app/places";
import { Button, Field, Modal, TextArea } from "@/design/ui";
import { AppTiles } from "@/features/tiles/TileWords";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

/** A file or recording becomes a tile from the chat it was made in, so it isn't something to ask for here. */
const ASKED_FOR = TILE_TYPES.filter(type => type !== "file" && type !== "audio");

type NewType = (typeof ASKED_FOR)[number];

/** What the new tile shows, and how. Every kind is shown with an example, so there is nothing to imagine. */
function NewTile({ type, what, onType, onWhat }: { type: NewType | null; what: string; onType: (type: NewType | null) => void; onWhat: (what: string) => void }) {
  const t = useT();
  const field = useId();
  return (
    <section className="mb-7">
      <Field label={t("tile.new.what")} hint={t("tile.new.whatHint")} htmlFor={field}>
        <TextArea id={field} value={what} rows={2} maxLength={2_000} className="min-h-20" placeholder={type ? t(`tile.new.example.${type}`) : t("tile.new.placeholder")} onChange={event => onWhat(event.target.value)} />
      </Field>
      <AppTiles now={new Date(TILE_EXAMPLE_NOW).getTime()}>
        <ul className="tile-types" aria-label={t("tile.new.type")}>
          {ASKED_FOR.map(name => {
            const { example, tone } = TILE_CATALOG[name];
            return (
              <li key={name}>
                <button type="button" aria-pressed={type === name} onClick={() => onType(type === name ? null : name)}>
                  <span className="uc-tile" data-size="medium" data-tone={tone} aria-hidden inert><TileFace content={example} size="medium" /></span>
                  <strong>{t(`tile.type.${name}`)}</strong>
                </button>
              </li>
            );
          })}
        </ul>
      </AppTiles>
    </section>
  );
}

export function AddTile({ missing, onAdd, onClose }: { missing: readonly StartTileName[]; onAdd: (name: StartTileName) => void; onClose: () => void }) {
  const t = useT();
  const placeOf = usePlaces();
  const navigate = useNavigate();
  const [type, setType] = useState<NewType | null>(null);
  const [what, setWhat] = useState("");
  const [busy, setBusy] = useState(false);
  /** Starts a chat, where the assistant finds the information, saves the tile and writes down how to update it. */
  const make = async () => {
    setBusy(true);
    const request = t("tile.new.ask", { what: what.trim() });
    const id = await useApp.getState().send(null, type ? `${request}\n\n${t("tile.new.askType", { type: t(`tile.type.${type}`), id: type })}` : request);
    setBusy(false);
    if (!id) return;
    onClose();
    navigate(`/chat/${id}`);
  };
  const groups = [
    { title: t("start.kinds.saved"), names: missing.filter(isTileId) },
    { title: t("start.kinds.live"), names: missing.filter(name => !isTileId(name) && isLive(name)) },
    { title: t("start.kinds.shortcut"), names: missing.filter(name => !isLive(name)) },
  ];
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={t("start.add")} size="lg"
      footer={<Button variant="primary" icon={<Sparkles className="size-4" aria-hidden />} loading={busy} disabled={busy || !what.trim()} onClick={() => void make()}>{t("tile.new.make")}</Button>}>
      <NewTile type={type} what={what} onType={setType} onWhat={setWhat} />
      {groups.map(({ title, names }) => names.length > 0 && (
        <section key={title} className="mb-5 last:mb-0">
          <h3 className="mb-1 text-sm font-medium text-ink-2">{title}</h3>
          <ul className="grid gap-x-4 sm:grid-cols-2">
            {names.map(name => {
              const place = placeOf(name);
              if (!place) return null;
              const Icon = place.icon;
              return (
                <li key={name}>
                  <button type="button" onClick={() => onAdd(name)} className="flex min-h-11 w-full items-center gap-3 rounded-lg px-2 text-left text-[0.9375rem] text-ink hover:bg-hover">
                    <Icon className="size-4.5 shrink-0 text-ink-3" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{place.name}</span>
                    <Plus className="size-4 shrink-0 text-accent" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </Modal>
  );
}

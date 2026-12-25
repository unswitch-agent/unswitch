import "../tiles/tiles.css";
import { TILE_CATALOG, TILE_EXAMPLE_NOW } from "@unswitch/cards/tiles";
import { TileFace } from "@unswitch/cards/tiles/react";
import { Plus, Sparkles } from "lucide-react";
import { useId, useState } from "react";
import { useNavigate } from "react-router";
import type { StartTileName } from "@shared/start-layout";
import { isTileId, MAX_TILE_INSTRUCTIONS } from "@shared/tiles";
import { isLive, usePlaces } from "@/app/places";
import { Button, Field, Modal, TextArea } from "@/design/ui";
import { type Refresh, RefreshFields, refreshFor } from "@/features/tiles/RefreshFields";
import { changeTile, MADE_TYPES, type MadeType, tilePath } from "@/features/tiles/savedTiles";
import { AppTiles } from "@/features/tiles/TileWords";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";

/** What the new tile shows, how often it is updated and how it looks. Every kind is shown with an example, so there is nothing to imagine. */
function NewTile({ type, what, refresh, onType, onWhat, onRefresh }: {
  type: MadeType | null; what: string; refresh: Refresh; onType: (type: MadeType | null) => void; onWhat: (what: string) => void; onRefresh: (refresh: Refresh) => void;
}) {
  const t = useT();
  const field = useId();
  return (
    <section className="mb-7">
      <Field label={t("tile.new.what")} hint={t("tile.new.whatHint")} htmlFor={field}>
        <TextArea id={field} value={what} rows={2} maxLength={MAX_TILE_INSTRUCTIONS} className="min-h-20" placeholder={type ? t(`tile.new.example.${type}`) : t("tile.new.placeholder")} onChange={event => onWhat(event.target.value)} />
      </Field>
      <div className="my-5"><RefreshFields id={`${field}-repeat`} type={type ?? "list"} value={refresh} hint={t("tile.repeatHint")} onChange={onRefresh} /></div>
      <h3 id={`${field}-looks`} className="text-sm font-medium text-ink">{t("tile.new.type")}</h3>
      <AppTiles now={new Date(TILE_EXAMPLE_NOW).getTime()}>
        <ul className="tile-types" aria-labelledby={`${field}-looks`}>
          {MADE_TYPES.map(name => {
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
  const [type, setType] = useState<MadeType | null>(null);
  const [what, setWhat] = useState("");
  const [chosen, setRefresh] = useState<Refresh>();
  const refresh = refreshFor(type ?? "list", chosen);
  const [busy, setBusy] = useState(false);
  /** The tile is made at once, with the person's words. The chat that opens is where the assistant fills it. */
  const make = async () => {
    setBusy(true);
    const tile = refresh === "custom" ? undefined : await changeTile(() => api.createTile({ ask: what.trim(), refresh, ...(type ? { look: type } : {}) }));
    setBusy(false);
    if (!tile) return;
    onClose();
    navigate(tile.updateChatId ? `/chat/${tile.updateChatId}` : tilePath(tile.id));
  };
  const groups = [
    { title: t("start.kinds.saved"), names: missing.filter(isTileId) },
    { title: t("start.kinds.live"), names: missing.filter(name => !isTileId(name) && isLive(name)) },
    { title: t("start.kinds.shortcut"), names: missing.filter(name => !isLive(name)) },
  ];
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={t("start.add")} size="lg"
      footer={<Button variant="primary" icon={<Sparkles className="size-4" aria-hidden />} loading={busy} disabled={busy || !what.trim()} onClick={() => void make()}>{t("tile.new.make")}</Button>}>
      <NewTile type={type} what={what} refresh={refresh} onType={setType} onWhat={setWhat} onRefresh={setRefresh} />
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

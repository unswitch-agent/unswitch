import { TILE_SIZES, type TileSize } from "@unswitch/cards/tiles";
import { ArrowLeft, ArrowRight, Trash2 } from "lucide-react";
import { Popover } from "radix-ui";
import type { RefObject } from "react";
import { type StartTile, type StartTileName, TILE_MOTIONS, type TileMotion } from "@shared/start-layout";
import type { Found } from "@/app/places";
import { Button, Segmented } from "@/design/ui";
import { useT } from "@/lib/i18n";

interface TileActions {
  tile: StartTile;
  place: Found;
  /** What it does now, chosen for this tile or in Settings. */
  motion: TileMotion;
  /** Gets the keyboard when this tile is removed. */
  focusAfterRemove: string;
  onResize: (size: TileSize) => void;
  onMotion: (motion: TileMotion) => void;
  onEarlier?: () => void;
  onLater?: () => void;
  onRemove: () => void;
}

/** What can be done to a tile, beside it. */
function TileOptions({ tile: { size }, place: { name: label }, motion, onCloseAutoFocus, onResize, onMotion, onEarlier, onLater, onRemove }: Omit<TileActions, "focusAfterRemove"> & { onCloseAutoFocus: (event: Event) => void }) {
  const t = useT();
  return (
    <Popover.Portal>
      <Popover.Content sideOffset={8} collisionPadding={12} aria-label={label} onCloseAutoFocus={onCloseAutoFocus}
        className="float-plate z-[45] max-h-[max(9rem,var(--radix-popover-content-available-height))] w-88 max-w-[calc(100vw-1.5rem)] animate-pop overflow-y-auto overscroll-contain space-y-3 rounded-3xl border border-line bg-raised p-3.5 shadow-overlay outline-none">
        <p className="ui-heading text-ink">{label}</p>
        <Segmented<TileSize> label={t("start.size")} value={size} onChange={onResize} className="[&>button]:min-h-11"
          options={TILE_SIZES.map(value => ({ value, label: t(`start.size.${value}`) }))} />
        <div className="space-y-1.5">
          <Segmented<TileMotion> label={t("start.motion")} value={motion} onChange={onMotion} className="[&>button]:min-h-11"
            options={TILE_MOTIONS.map(value => ({ value, label: t(`start.motion.${value}`) }))} />
          <p className="ui-hint text-ink-3">{t(`start.motion.${motion}Hint`)}</p>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Button className="h-auto! min-h-11 whitespace-normal! aria-disabled:opacity-45" aria-disabled={!onEarlier} onClick={onEarlier} icon={<ArrowLeft className="size-4" aria-hidden />}>{t("start.earlier")}</Button>
          <Button className="h-auto! min-h-11 whitespace-normal! aria-disabled:opacity-45" aria-disabled={!onLater} onClick={onLater} icon={<ArrowRight className="size-4" aria-hidden />}>{t("start.later")}</Button>
        </div>
        <Button variant="ghost" block className="min-h-11" onClick={onRemove} icon={<Trash2 className="size-4" aria-hidden />}>{t("start.remove")}</Button>
      </Popover.Content>
    </Popover.Portal>
  );
}

const linkOf = (name: StartTileName) => document.querySelector<HTMLElement>(`.start-tile[data-tile="${name}"] a.uc-open`);

/** The options of a tile that is not being edited, from a right click or a long press. */
export function OpenOptions({ anchor, focusAfterRemove, onClose, ...actions }: TileActions & { focusAfterRemove: StartTileName; anchor: RefObject<HTMLElement | null>; onClose: () => void }) {
  return (
    <Popover.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Popover.Anchor virtualRef={anchor as RefObject<HTMLElement>} />
      <TileOptions {...actions} onCloseAutoFocus={event => { event.preventDefault(); (linkOf(actions.tile.name) ?? linkOf(focusAfterRemove))?.focus({ preventScroll: true }); }} />
    </Popover.Root>
  );
}

/** The whole tile opens its options, so the smallest one is as easy to press as the largest. */
export function EditTile({ focusAfterRemove, ...actions }: TileActions) {
  const t = useT();
  const { tile: { name, size }, place: { name: label, icon: Icon } } = actions;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" id={`start-tile-${name}`} className="start-edit" aria-label={t("start.editTile", { name: label, size: t(`start.size.${size}`) })}>
          <Icon className="size-6 shrink-0" aria-hidden />
          <span><strong>{label}</strong><span>{t(`start.size.${size}`)}</span></span>
        </button>
      </Popover.Trigger>
      <TileOptions {...actions} onCloseAutoFocus={event => {
        // Focus goes back to the tile. If that was removed, pass it to the next one instead of losing it.
        if (document.getElementById(`start-tile-${name}`)) return;
        event.preventDefault();
        document.getElementById(focusAfterRemove)?.focus();
      }} />
    </Popover.Root>
  );
}

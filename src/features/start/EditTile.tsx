import type { TileSize } from "@unswitch/cards/tiles";
import { ArrowLeft, ArrowRight, Trash2 } from "lucide-react";
import { Popover } from "radix-ui";
import { sizesOf, type StartTile } from "@shared/start-layout";
import { type Found, isLive } from "@/app/places";
import { Button, Segmented } from "@/design/ui";
import { useT } from "@/lib/i18n";

/** The whole tile opens its options, so the smallest one is as easy to press as the largest. */
export function EditTile({ tile: { name, size }, place: { name: label, icon: Icon }, focusAfterRemove, onResize, onEarlier, onLater, onRemove }: {
  tile: StartTile;
  place: Found;
  focusAfterRemove: string;
  onResize: (size: TileSize) => void;
  onEarlier?: () => void;
  onLater?: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const kind = t(isLive(name) ? "start.kind.live" : "start.kind.shortcut");
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" id={`start-tile-${name}`} className="start-edit" aria-label={t("start.editTile", { name: label, kind, size: t(`start.size.${size}`) })}>
          <Icon className="size-6 shrink-0" aria-hidden />
          <span><strong>{label}</strong><span>{kind}</span></span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content sideOffset={8} collisionPadding={12} aria-label={label}
          onCloseAutoFocus={event => {
            // Focus goes back to the tile. If that was removed, pass it to the next one instead of losing it.
            if (document.getElementById(`start-tile-${name}`)) return;
            event.preventDefault();
            document.getElementById(focusAfterRemove)?.focus();
          }}
          className="z-[45] w-88 max-w-[calc(100vw-1.5rem)] animate-pop space-y-3 rounded-3xl border border-line bg-raised p-3.5 shadow-overlay outline-none">
          <p className="ui-heading text-ink">{label}</p>
          <Segmented<TileSize> label={t("start.size")} value={size} onChange={onResize} className="[&>button]:min-h-11"
            options={sizesOf(name).map(value => ({ value, label: t(`start.size.${value}`) }))} />
          <div className="grid grid-cols-2 gap-2">
            <Button className="h-auto! min-h-11 whitespace-normal! aria-disabled:opacity-45" aria-disabled={!onEarlier} onClick={onEarlier} icon={<ArrowLeft className="size-4" aria-hidden />}>{t("start.earlier")}</Button>
            <Button className="h-auto! min-h-11 whitespace-normal! aria-disabled:opacity-45" aria-disabled={!onLater} onClick={onLater} icon={<ArrowRight className="size-4" aria-hidden />}>{t("start.later")}</Button>
          </div>
          <Button variant="ghost" block className="min-h-11" onClick={onRemove} icon={<Trash2 className="size-4" aria-hidden />}>{t("start.remove")}</Button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

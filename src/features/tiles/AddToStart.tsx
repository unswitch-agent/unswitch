import { TILE_CATALOG } from "@unswitch/cards/tiles";
import { LayoutGrid } from "lucide-react";
import { readStart, STARTER_LAYOUT, writeStart } from "@shared/start-layout";
import type { SavedTile } from "@shared/tiles";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { HeadButton } from "./HeadButton";

/** Puts a tile on Start without leaving its page. */
export function AddToStart({ tile }: { tile: SavedTile }) {
  const t = useT();
  const start = useApp(s => s.settings.start !== false);
  const file = useApp(s => s.settings.startLayout);
  const layout = file ? readStart(file) : STARTER_LAYOUT;
  if (!start || !layout || layout.tiles.some(item => item.name === tile.id)) return null;
  const add = () => useApp.getState().patchSettings({ startLayout: writeStart({ ...layout, tiles: [...layout.tiles, { name: tile.id, size: TILE_CATALOG[tile.content.type].startsAt }] }) });
  return <HeadButton icon={<LayoutGrid className="size-4" aria-hidden />} onClick={() => void add()}>{t("tile.addToStart")}</HeadButton>;
}

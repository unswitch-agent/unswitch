import { type TileContent, TILE_SIZES, type TileSize, type TileTone } from "@unswitch/cards/tiles";
import { TileFace } from "@unswitch/cards/tiles/react";
import { RadioGroup } from "radix-ui";
import { useT } from "@/lib/i18n";
import { AppTiles } from "./TileWords";

/** The same tile at each size, as it would look on Start. Choosing one picks that size. */
export function SizePreviews({ content, tone, name, now, size, onSize }: { content: TileContent; tone: TileTone; name: string; now: number; size: TileSize; onSize: (size: TileSize) => void }) {
  const t = useT();
  return (
    <AppTiles now={now}>
      <RadioGroup.Root value={size} onValueChange={value => { const next = TILE_SIZES.find(item => item === value); if (next) onSize(next); }} aria-label={t("start.size")} className="tile-sizes">
        {TILE_SIZES.map(value => (
          <RadioGroup.Item key={value} value={value} aria-label={t(`start.size.${value}`)} className="tile-size" data-size={value}>
            <span className="tile-size-name">{t(`start.size.${value}`)}</span>
            <span className="uc-tile" data-size={value} data-tone={tone} aria-hidden inert><TileFace content={content} size={value} name={name} /></span>
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
    </AppTiles>
  );
}

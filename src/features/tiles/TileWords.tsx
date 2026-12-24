import { DEFAULT_TILE_STRINGS, type TileStrings } from "@unswitch/cards/tiles";
import { TileHost } from "@unswitch/cards/tiles/react";
import { type ReactNode, useMemo } from "react";
import { useLocale, useT } from "@/lib/i18n";

const NAMES = Object.keys(DEFAULT_TILE_STRINGS) as (keyof TileStrings)[];
// The package puts its own values where a name is in braces, so they are passed through as they are.
const AS_WRITTEN = { count: "{count}", done: "{done}", total: "{total}", name: "{name}" };

/** The app's language and clock for every tile inside. */
export function AppTiles({ now, children }: { now: number; children: ReactNode }) {
  const t = useT();
  const locale = useLocale();
  const strings = useMemo(() => {
    const words: TileStrings = { ...DEFAULT_TILE_STRINGS };
    for (const name of NAMES) words[name] = t(`tile.words.${name}`, AS_WRITTEN);
    return words;
  }, [t]);
  return <TileHost locale={locale} now={now} strings={strings}>{children}</TileHost>;
}

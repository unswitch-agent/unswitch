import type { TileSize } from "@unswitch/cards/tiles";
import { TileFace, TileName, TileSides } from "@unswitch/cards/tiles/react";
import { Link } from "react-router";
import { type AppTileName, isAppTile, type StartTile } from "@shared/start-layout";
import type { SavedTile } from "@shared/tiles";
import type { Found } from "@/app/places";
import { useShownContent, useTileProgress } from "@/features/tiles/savedTiles";
import { TileAudio } from "@/features/tiles/TileAudio";
import { useT } from "@/lib/i18n";
import type { OwnTile } from "./useOwnTiles";

/** One of the app's own tiles. */
function Own({ name, place, size, tile, only }: { name: AppTileName; place: Found; size: TileSize; tile: OwnTile | null; only?: 0 }) {
  const t = useT();
  const icon = <place.icon className="uc-icon" />;
  return (
    <>
      <Link to={place.to} className="uc-open" draggable={false} aria-label={[place.name, tile?.words].filter(Boolean).join(", ")} />
      {!tile ? <div className="uc-face"><div className="start-loading"><span className="sr-only">{t("common.loading")}</span></div><TileName icon={icon} name={place.name} /></div>
        : "content" in tile ? <TileFace content={tile.content} size={size} name={place.name} icon={icon} source={tile.source} only={only} />
        : <TileSides type={name} size={size} name={place.name} icon={icon} source={tile.source} count={tile.count} sides={only === undefined ? tile.sides : [tile.sides[0]]} />}
    </>
  );
}

function Saved({ place, size, tile, only }: { place: Found; size: TileSize; tile: SavedTile; only?: 0 }) {
  const t = useT();
  const shown = useShownContent();
  const { state } = useTileProgress(tile);
  const content = shown(tile, size);
  // The same icon as in the menu and the tabs. A file has one for its own kind.
  const icon = content.type === "file" ? undefined : <place.icon className="uc-icon" />;
  const status = state === "idle" ? undefined : t(`tile.${state}`), source = state === "failed" ? t("tile.notUpdated") : status;
  return (
    <>
      <Link to={place.to} className="uc-open" draggable={false} aria-label={[place.name, status].filter(Boolean).join(", ")} />
      {content.type === "audio" && tile.artifactId
        ? <TileAudio artifactId={tile.artifactId}>{player => <TileFace content={content} size={size} name={place.name} icon={icon} source={source} player={player} only={only} />}</TileAudio>
        : <TileFace content={content} size={size} name={place.name} icon={icon} source={source} only={only} />}
    </>
  );
}

/** One tile on Start. All of them open the page they come from. One that stays still has only its front, so nothing can turn it, not even new mail. */
export function StartTileFace({ tile: { name, size }, place, content, still }: { tile: StartTile; place: Found; content: (name: AppTileName, size: TileSize) => OwnTile | null; still: boolean }) {
  const only = still ? 0 : undefined;
  if (place.saved) return <Saved place={place} size={size} tile={place.saved} only={only} />;
  return isAppTile(name) ? <Own name={name} place={place} size={size} tile={content(name, size)} only={only} /> : null;
}

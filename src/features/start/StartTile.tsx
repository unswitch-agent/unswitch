import type { TileSize } from "@unswitch/cards/tiles";
import { TileFace, TileSides } from "@unswitch/cards/tiles/react";
import { Link } from "react-router";
import { type AppTileName, isAppTile, type StartTile } from "@shared/start-layout";
import type { SavedTile } from "@shared/tiles";
import type { Found } from "@/app/places";
import { useShownContent, useTileProgress } from "@/features/tiles/savedTiles";
import { TileAudio } from "@/features/tiles/TileAudio";
import { useT } from "@/lib/i18n";
import type { OwnTile } from "./useOwnTiles";

/** One of the app's own tiles. */
function Own({ name, place, size, tile }: { name: AppTileName; place: Found; size: TileSize; tile: OwnTile | null }) {
  const t = useT();
  return (
    <>
      <Link to={place.to} className="uc-open" draggable={false} aria-label={[place.name, tile?.words].filter(Boolean).join(", ")} />
      {!tile ? <div className="uc-face"><div className="start-loading"><span className="sr-only">{t("common.loading")}</span></div><p className="uc-name"><span>{place.name}</span></p></div>
        : "content" in tile ? <TileFace content={tile.content} size={size} name={place.name} source={tile.source} />
        : <TileSides type={name} size={size} name={place.name} source={tile.source} count={tile.count} sides={tile.sides} />}
    </>
  );
}

function Saved({ place, size, tile }: { place: Found; size: TileSize; tile: SavedTile }) {
  const t = useT();
  const shown = useShownContent();
  const { state } = useTileProgress(tile);
  const content = shown(tile, size);
  const status = state === "idle" ? undefined : t(`tile.${state}`), source = state === "failed" ? t("tile.notUpdated") : status;
  return (
    <>
      <Link to={place.to} className="uc-open" draggable={false} aria-label={[place.name, status].filter(Boolean).join(", ")} />
      {content.type === "audio" && tile.artifactId
        ? <TileAudio artifactId={tile.artifactId}>{player => <TileFace content={content} size={size} name={place.name} source={source} player={player} />}</TileAudio>
        : <TileFace content={content} size={size} name={place.name} source={source} />}
    </>
  );
}

/** One tile on Start. All of them open the page they come from. */
export function StartTileFace({ tile: { name, size }, place, content }: { tile: StartTile; place: Found; content: (name: AppTileName, size: TileSize) => OwnTile | null }) {
  if (place.saved) return <Saved place={place} size={size} tile={place.saved} />;
  return isAppTile(name) ? <Own name={name} place={place} size={size} tile={content(name, size)} /> : null;
}

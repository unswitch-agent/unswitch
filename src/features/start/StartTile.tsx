import type { TileSize } from "@unswitch/cards/tiles";
import { TileFace } from "@unswitch/cards/tiles/react";
import { Link } from "react-router";
import { type AppTileName, isAppTile, type StartTile } from "@shared/start-layout";
import type { SavedTile } from "@shared/tiles";
import { type Found, isLive } from "@/app/places";
import { useShownContent, useTileProgress } from "@/features/tiles/savedTiles";
import { TileAudio } from "@/features/tiles/TileAudio";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import type { AppTile } from "./useAppTiles";

/** The numbers the menu already shows, in words. */
function useCount(name: AppTileName): { count: number; words: string } | null {
  const t = useT();
  const unread = useApp(s => s.today?.unread ?? 0);
  const projects = useApp(s => s.projects.length);
  const schedules = useApp(s => s.schedules.filter(task => task.enabled).length);
  const suggestions = useApp(s => s.memorySuggestions.length);
  const attention = useApp(s => s.connections.filter(connection => connection.state === "needs-attention").length);
  switch (name) {
    case "today": return { count: unread, words: t("today.unread", { count: unread }) };
    case "projects": return { count: projects, words: t("nav.allProjectsCount", { count: projects }) };
    case "schedules": return { count: schedules, words: t("nav.statusPopover.scheduledCount", { count: schedules }) };
    case "memory": return { count: suggestions, words: t("start.suggested", { count: suggestions }) };
    case "connections": return { count: attention, words: t("nav.connectionsToFix", { count: attention }) };
    default: return null;
  }
}

function Shortcut({ name, place: { name: label, icon: Icon, to } }: { name: AppTileName; place: Found }) {
  const found = useCount(name);
  const count = found?.count ? found : null;
  return (
    <>
      <Link to={to} className="uc-open" draggable={false} aria-label={[label, count?.words].filter(Boolean).join(", ")} />
      <div className="uc-face" aria-hidden>
        <p className="uc-top"><Icon className="uc-icon" />{count && <span className="uc-count">{count.count}</span>}</p>
        <p className="uc-name"><span>{label}</span></p>
      </div>
    </>
  );
}

function Live({ place, size, tile }: { place: Found; size: TileSize; tile: AppTile | null }) {
  const t = useT();
  return (
    <>
      <Link to={place.to} className="uc-open" draggable={false} aria-label={place.name} />
      {tile ? <TileFace content={tile.content} size={size} name={place.name} source={tile.source} />
        : <div className="uc-face"><div className="start-loading"><span className="sr-only">{t("common.loading")}</span></div><p className="uc-name"><span>{place.name}</span></p></div>}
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
export function StartTileFace({ tile: { name, size }, place, content }: { tile: StartTile; place: Found; content: (name: AppTileName) => AppTile | null }) {
  if (place.saved) return <Saved place={place} size={size} tile={place.saved} />;
  if (!isAppTile(name)) return null;
  return isLive(name) && size !== "small" ? <Live place={place} size={size} tile={content(name)} /> : <Shortcut name={name} place={place} />;
}

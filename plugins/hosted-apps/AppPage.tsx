import "@/features/tiles/tiles.css";
import { Hammer, LayoutGrid, Pause, Play, SlidersHorizontal } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import type { SavedTile } from "@shared/tiles";
import { Button, EmptyState, IconButton, Notice, Page, Spinner } from "@/design/ui";
import { NewChatComposer } from "@/features/chat/NewChatComposer";
import { AddToStart } from "@/features/tiles/AddToStart";
import { AppTiles } from "@/features/tiles/TileWords";
import { useMinute } from "@/features/tiles/useMinute";
import { attempt, useApp } from "@/lib/store";
import { AppDetails } from "./AppDetails";
import { AppParts } from "./AppParts";
import { appsApi } from "./api";
import { useAppView } from "./useApps";
import { useAppWords } from "./words";

/** An app's page, with a box to ask for changes. */
export function AppPage({ tile }: { tile: SavedTile }) {
  const words = useAppWords();
  const navigate = useNavigate();
  const now = useMinute();
  const { id, title } = tile;
  const { view, show, gone, busy, press } = useAppView(tile);
  const [details, setDetails] = useState(false);
  const fix = async () => {
    const chat = await useApp.getState().send(null, words("fixRequest", { name: title }), { about: { tile: id, label: title } });
    if (chat) navigate(`/chat/${chat}`);
  };
  const pause = async (paused: boolean) => show(await attempt(() => appsApi.pause(id, paused)));

  return (
    <Page title={title} named wide brief description={view?.about} actions={<>
      <AddToStart tile={tile} />
      {view && <IconButton label={words("options")} onClick={() => setDetails(true)}><SlidersHorizontal className="size-5" /></IconButton>}
    </>} foot={<NewChatComposer about={{ tile: id, label: title }} placeholder={words("change")} />}>
      {gone && !view ? <EmptyState icon={<LayoutGrid className="size-5" aria-hidden />} title={words("none")} /> : !view ? <Spinner /> : (
        <div className="max-w-3xl">
          {view.error && <Notice tone="bad" className="mb-5 flex-wrap" title={words("error")} action={<Button size="sm" icon={<Hammer className="size-4" aria-hidden />} onClick={() => void fix()}>{words("fix")}</Button>}>{view.error}</Notice>}
          {view.paused && <Notice className="mb-5 flex-wrap" icon={<Pause className="size-4" aria-hidden />} title={words("paused")} action={<Button size="sm" icon={<Play className="size-4" aria-hidden />} onClick={() => void pause(false)}>{words("resume")}</Button>}>{words("pausedBody")}</Notice>}
          <AppTiles now={now}><AppParts parts={view.screen} press={(action, input) => void press(action, input)} busy={!!view.paused} /></AppTiles>
          <p role="status" className="mt-4 flex min-h-6 items-center gap-2 text-sm text-ink-3">{busy && !view.paused && <><Spinner className="size-4" />{words("starting")}</>}</p>
        </div>
      )}
      {details && view && <AppDetails tile={tile} view={view} onView={show} onPause={pause} onClose={() => setDetails(false)} />}
    </Page>
  );
}

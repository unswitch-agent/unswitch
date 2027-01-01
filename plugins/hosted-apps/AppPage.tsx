import "@/features/tiles/tiles.css";
import { Clock, Hammer, LayoutGrid, Pause, Play, RefreshCw, SlidersHorizontal } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { type SavedTile, scheduleForTile } from "@shared/tiles";
import { Button, buttonClass, EmptyState, IconButton, Notice, Page, Spinner } from "@/design/ui";
import { NewChatComposer } from "@/features/chat/NewChatComposer";
import { useScheduleSummary } from "@/features/schedules/scheduleSummary";
import { AddToStart } from "@/features/tiles/AddToStart";
import { HeadButton } from "@/features/tiles/HeadButton";
import { useTileProgress } from "@/features/tiles/savedTiles";
import { AppTiles } from "@/features/tiles/TileWords";
import { useMinute } from "@/features/tiles/useMinute";
import { relativeTimeMidSentence } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { AppDetails } from "./AppDetails";
import { AppParts } from "./AppParts";
import { appsApi } from "./api";
import { useAppView } from "./useApps";
import type { AppView } from "./types";
import { useAppWords } from "./words";

/** When the app last got data, what is missing, when it refreshes by itself, and the conversation where the person is asked. */
function Refreshed({ tile, view: { refresh, paused }, onOptions }: { tile: SavedTile; view: AppView; onOptions: () => void }) {
  const t = useT(), words = useAppWords(), locale = useLocale(), progress = useTileProgress(tile), summary = useScheduleSummary();
  const task = useApp(s => scheduleForTile(tile.id, s.schedules));
  const last = refresh?.chatId ?? tile.updateChatId, kept = useApp(s => s.chats.some(chat => chat.id === last));
  const { at, missing = [], off = [] } = refresh ?? {};
  if (progress.state === "waiting") return (
    <Notice className="mb-5 flex-wrap" title={t("tile.waiting")} action={<Link to={`/chat/${progress.chatId}`} className={buttonClass({ size: "sm" })}>{words("answer")}</Link>}>{words("asks")}</Notice>
  );
  if (!refresh && !task?.enabled) return null;
  return (
    <>
      {task?.enabled && off.length > 0 && (
        <Notice className="mb-5 flex-wrap" title={words("off", { names: off.join(", ") })} action={<Link to="/connections" className={buttonClass({ size: "sm" })}>{words("turnOn")}</Link>}>{words("offBody")}</Notice>
      )}
      <p role="status" className="mb-4 flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-3">
        {progress.state !== "idle"
          ? <Link to={`/chat/${progress.chatId}`} className="inline-flex min-h-6 items-center gap-2 text-accent hover:underline">{progress.state === "updating" && <Spinner className="size-4" />}{t(`tile.${progress.state}`)}</Link>
          : <>
            {at && <span>{t("tile.updated", { when: relativeTimeMidSentence(at, locale) })}</span>}
            {missing.length > 0 && <span className="text-ink">{words("missing", { names: missing.join(", ") })}</span>}
            {missing.length > 0 && kept && <Link to={`/chat/${last}`} className="underline hover:text-ink">{words("why")}</Link>}
          </>}
        {!paused && (refresh || task?.enabled) && (
          <button type="button" className="inline-flex min-h-6 items-center gap-1.5 text-left text-accent hover:underline" onClick={onOptions}>
            <Clock className="size-4 shrink-0" aria-hidden />{task?.enabled ? summary(task.schedule) : words("opens")}
          </button>
        )}
      </p>
    </>
  );
}

/** An app's page, with a box to ask for changes. */
export function AppPage({ tile }: { tile: SavedTile }) {
  const t = useT(), words = useAppWords();
  const navigate = useNavigate();
  const progress = useTileProgress(tile);
  // A scheduled run that stopped or failed doesn't keep the person from updating by hand.
  const asking = useApp(s => !!s.chats.find(chat => chat.id === tile.updateChatId)?.waiting);
  const now = useMinute();
  const { id, title } = tile;
  const { view, show, gone, busy, press, refresh } = useAppView(tile);
  const [details, setDetails] = useState(false);
  const fix = async () => {
    const chat = await useApp.getState().send(null, words("fixRequest", { name: title }), { about: { tile: id, label: title } });
    if (chat) navigate(`/chat/${chat}`);
  };
  const pause = async (paused: boolean) => show(await attempt(() => appsApi.pause(id, paused)));

  return (
    <Page title={title} named wide brief description={view?.about} actions={<>
      {view?.refresh && <HeadButton icon={<RefreshCw className="size-4" aria-hidden />} loading={progress.state === "updating"} disabled={busy || !!view.paused || asking || progress.state === "updating"} onClick={() => void refresh()}>{t("tile.updateNow")}</HeadButton>}
      <AddToStart tile={tile} />
      {view && <IconButton label={words("options")} onClick={() => setDetails(true)}><SlidersHorizontal className="size-5" /></IconButton>}
    </>} foot={<NewChatComposer about={{ tile: id, label: title }} placeholder={words("change")} />}>
      {gone && !view ? <EmptyState icon={<LayoutGrid className="size-5" aria-hidden />} title={words("none")} /> : !view ? <Spinner /> : (
        <div className="max-w-3xl">
          {view.error && <Notice tone="bad" className="mb-5 flex-wrap" title={words("error")} action={<Button size="sm" icon={<Hammer className="size-4" aria-hidden />} onClick={() => void fix()}>{words("fix")}</Button>}>{view.error}</Notice>}
          {view.paused && <Notice className="mb-5 flex-wrap" icon={<Pause className="size-4" aria-hidden />} title={words("paused")} action={<Button size="sm" icon={<Play className="size-4" aria-hidden />} onClick={() => void pause(false)}>{words("resume")}</Button>}>{words("pausedBody")}</Notice>}
          <Refreshed tile={tile} view={view} onOptions={() => setDetails(true)} />
          <AppTiles now={now}><AppParts parts={view.screen} press={(action, input) => void press(action, input)} busy={!!view.paused} /></AppTiles>
          <p role="status" className="mt-4 flex min-h-6 items-center gap-2 text-sm text-ink-3">{busy && !view.paused && <><Spinner className="size-4" />{words("starting")}</>}</p>
        </div>
      )}
      {details && view && <AppDetails tile={tile} view={view} onView={show} onPause={pause} onClose={() => setDetails(false)} />}
    </Page>
  );
}

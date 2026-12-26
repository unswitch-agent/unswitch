// How the voice session moves this window between pages, and what can be opened from any of them.
import { useMemo, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import { SCREEN_PAGES, type ScreenPage } from "@shared/screen";
import { PLACES } from "@/app/places";
import { tilePath, useTileName } from "@/features/tiles/savedTiles";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import type { Hands } from "./run";

const TILES = { calendar: "tile_calendar", tasks: "tile_tasks", inbox: "tile_inbox" } as const;
const isTile = (page: ScreenPage): page is keyof typeof TILES => Object.hasOwn(TILES, page);

function pathOf(page: ScreenPage): string | undefined {
  const { settings, voiceFor } = useApp.getState();
  if (isTile(page)) return tilePath(TILES[page]);
  if (page === "canvas" && settings.canvas !== true || page === "start" && settings.start === false) return undefined;
  // The chat is the one that is being spoken in, once it has a first message.
  if (page === "chat") return voiceFor && voiceFor !== "new" && !voiceFor.startsWith("new:") ? `/chat/${voiceFor}` : "/";
  return PLACES[page].to;
}
/** The page an address belongs to. One project is part of Projects, and every conversation is a chat. */
export function pageAt(pathname: string): ScreenPage | undefined {
  const [, first = ""] = pathname.split("/");
  return !first || first === "chat" ? "chat" : SCREEN_PAGES.find(page => page === first);
}

export function useHands(): Hands {
  const t = useT(), navigate = useNavigate(), { pathname } = useLocation(), nameOf = useTileName();
  const latest = useRef({ t, navigate, pathname, nameOf });
  latest.current = { t, navigate, pathname, nameOf };
  return useMemo(() => {
    const go = (to: string) => void latest.current.navigate(to);
    return {
      here: () => latest.current.pathname, go, pathOf, pageAt,
      back: () => { const state: unknown = window.history.state; if (typeof state === "object" && state && "idx" in state && Number(state.idx) > 0) void latest.current.navigate(-1); else go(pathOf("start") ?? "/"); },
      everywhere: () => {
        const { tiles, chats, projects } = useApp.getState(), { t, nameOf } = latest.current;
        return [
          ...SCREEN_PAGES.flatMap(page => { const to = pathOf(page); return to && !isTile(page) ? [{ words: [t(PLACES[page].label)], open: () => go(to) }] : []; }),
          ...tiles.map(tile => ({ words: [nameOf(tile)], open: () => go(tilePath(tile.id)) })),
          ...projects.map(({ id, name }) => ({ words: [name], open: () => go(`/projects/${id}`) })),
          ...chats.filter(chat => !chat.todayRunId).map(({ id, title }) => ({ words: [title], open: () => go(`/chat/${id}`) })),
        ];
      },
      get undoTitle() { return latest.current.t("common.undo"); },
    };
  }, []);
}

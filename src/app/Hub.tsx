import { Plus } from "lucide-react";
import { type ComponentType, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { type Location, Navigate, Route, Routes, useLocation, useNavigate } from "react-router";
import type { AppTabName, StartTab } from "@shared/start-layout";
import { BUILT_IN_TILES, isBuiltInTile, isTileId } from "@shared/tiles";
import { ErrorBoundary, lazyImport } from "@/design/ErrorBoundary";
import { Pivot, type PivotTab } from "@/design/Pivot";
import { IconButton, Spinner } from "@/design/ui";
import type { Room } from "@/features/scene/Room";
import { SceneContext, useSceneTheme } from "@/features/scene/sceneContext";
import { StartPage } from "@/features/start/StartPage";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { tilePath } from "@/features/tiles/savedTiles";
import { useMinute } from "@/features/tiles/useMinute";
import { usePlaces, useStartLayout } from "./places";
import { useWaiting } from "./waiting";

const PAGES: Record<AppTabName, ComponentType> = {
  start: StartPage,
  today: lazyImport(() => import("@/features/today/TodayPage"), m => m.TodayPage),
  projects: lazyImport(() => import("@/features/projects/ProjectsPage"), m => m.ProjectsPage),
  files: lazyImport(() => import("@/features/files/FilesPage"), m => m.FilesPage),
  notes: lazyImport(() => import("@/features/notes/NotesPage"), m => m.NotesPage),
  schedules: lazyImport(() => import("@/features/schedules/SchedulesPage"), m => m.SchedulesPage),
  memory: lazyImport(() => import("@/features/memory/MemoryPage"), m => m.MemoryPage),
  canvas: lazyImport(() => import("@/features/canvas/CanvasPage"), m => m.CanvasPage),
  connections: lazyImport(() => import("@/features/connections/ConnectionsPage"), m => m.ConnectionsPage),
  skills: lazyImport(() => import("@/features/skills/SkillsPage"), m => m.SkillsPage),
};
const TilePage = lazyImport(() => import("@/features/tiles/TilePage"), m => m.TilePage);
const TabsDialog = lazyImport(() => import("@/features/start/TabsDialog"), m => m.TabsDialog);
const Scene = lazyImport(() => import("@/features/scene/Scene"), m => m.Scene);
/** Pages that only read what the app already has, or one small request. */
const LIGHT: readonly StartTab[] = ["start", "today", "projects"];

const isPage = (name: string): name is AppTabName => Object.hasOwn(PAGES, name);

/** The page an address is for. */
function pageAt(pathname: string): StartTab | undefined {
  const [first = "", second, ...rest] = pathname.replace(/\/+$/, "").split("/").slice(1);
  if (first === "tile" && second && !rest.length) return isTileId(second) ? second : undefined;
  if (second !== undefined) return undefined;
  if (isPage(first)) return first;
  return (Object.keys(BUILT_IN_TILES) as StartTab[]).find(id => isBuiltInTile(id) && tilePath(id) === `/${first}`);
}

/** The time and the day, across from the names. A phone already shows them. */
function Now() {
  const locale = useLocale();
  const now = useMinute();
  return <p className="pivot-now"><strong>{new Date(now).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })}</strong>{new Date(now).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" })}</p>;
}

function HubPage({ name, location }: { name: StartTab; location: Location | string }) {
  const Page = isTileId(name) ? null : PAGES[name];
  return (
    <ErrorBoundary variant="view" resetKey={name}>
      <Suspense fallback={<div className="grid h-full place-items-center"><Spinner /></div>}>
        {/* A page beside the open one reads its own address, so what is in the open page's address never reaches it. */}
        <Routes location={location}><Route path="*" element={Page ? <Page /> : isTileId(name) && <TilePage key={name} id={name} />} /></Routes>
      </Suspense>
    </ErrorBoundary>
  );
}

/** A page that a tile on Start opened over it. The address is the page's own, so it can be reloaded and shared. */
const overStart = (state: unknown) => typeof state === "object" && state !== null && "over" in state && state.over === "start";

/** Pages that can be tabs. One the person has across the top opens among the others, and any other opens by itself. */
export function Hub() {
  const t = useT();
  const navigate = useNavigate();
  const location = useLocation();
  const on = useApp(s => s.settings.start !== false);
  const placeOf = usePlaces();
  const { layout, broken } = useStartLayout();
  const { count } = useWaiting();
  const [editing, setEditing] = useState(false);
  const theme = useSceneTheme();
  const room = useRef<Room | null>(null);
  const setRoom = useCallback((made: Room | null) => { room.current = made; }, []);
  const [above, setAbove] = useState<HTMLDivElement | null>(null);
  // An open page keeps its place when it changes the rest of its address, such as a filter.
  const [over, setOver] = useState<string | null>(null);
  const stays = overStart(location.state) || over === location.pathname ? location.pathname : null;
  if (stays !== over) setOver(stays);
  const tabNames = layout.tabs.join();
  const scene = useMemo(() => theme && {
    room,
    opensAs: (pathname: string) => { const page = pageAt(pathname); return !page ? "page" as const : tabNames.split(",").includes(page) ? "tab" as const : "back" as const; },
  }, [theme, tabNames]);
  const here = pageAt(location.pathname);
  if (!here || (here === "start" && !on)) return <Navigate to={on ? "/start" : "/"} replace />;
  const tabs = layout.tabs.flatMap((name): PivotTab[] => {
    const place = placeOf(name);
    return place ? [{
      id: name, label: place.name, to: place.to, named: !!place.saved && !isBuiltInTile(name),
      ready: LIGHT.includes(name) || isTileId(name),
      ...(name === "start" && count ? { badge: { count, label: t("nav.waitingCount", { count }) } } : {}),
      page: () => <HubPage name={name} location={name === here ? location : place.to} />,
    }] : [];
  });
  const isTab = tabs.some(tab => tab.id === here), open = theme && on && !isTab && stays !== null;
  if (!on || !isTab && !open) return <HubPage key={here} name={here} location={location} />;
  const close = () => void (overStart(location.state) ? navigate(-1) : navigate("/start", { replace: true }));
  const stage = theme ? {
    covered: !!open, above: setAbove,
    behind: <ErrorBoundary compact resetKey={theme}><Suspense fallback={<div className="pivot-shapes" />}>
      <Scene theme={theme} onRoom={setRoom} above={above} open={open ? { path: location.pathname, label: placeOf(here)?.name ?? "", page: <HubPage name={here} location={location} />, onClose: close } : null} />
    </Suspense></ErrorBoundary>,
  } : undefined;
  return (
    <SceneContext value={scene}>
      <Pivot label={t("tabs.label")} tabs={tabs} current={open ? "start" : here} stage={stage} onSettle={tab => void navigate(tab.to, { replace: true })}
        actions={<><Now />{!broken && <IconButton label={t("tabs.edit")} onClick={() => setEditing(true)}><Plus className="size-5" /></IconButton>}</>} />
      {editing && <Suspense fallback={null}><TabsDialog onClose={() => setEditing(false)} /></Suspense>}
    </SceneContext>
  );
}

import "./tiles.css";
import { TILE_CATALOG, type TileContent } from "@unswitch/cards/tiles";
import { TileView } from "@unswitch/cards/tiles/react";
import { Check, LayoutGrid, RefreshCw, SlidersHorizontal, Sparkles } from "lucide-react";
import { type FormEvent, Suspense, useCallback, useState } from "react";
import { Link, useNavigate } from "react-router";
import type { AccountPage, PageSource } from "@shared/pages";
import { readStart, STARTER_LAYOUT, writeStart } from "@shared/start-layout";
import { isBuiltInTile, isEmptyTile, type SavedTile, type TileId } from "@shared/tiles";
import { ErrorBoundary, lazyImport } from "@/design/ErrorBoundary";
import { Button, EmptyState, IconButton, Page, Spinner, TextInput } from "@/design/ui";
import { DeferredMarkdown } from "@/features/chat/DeferredMarkdown";
import { NewChatComposer } from "@/features/chat/NewChatComposer";
import { CalendarTile } from "@/features/pages/CalendarTile";
import { aboutPage, NOTHING, type PageFocus, type SetFocus } from "@/features/pages/focus";
import { InboxTile } from "@/features/pages/InboxTile";
import { tickInNote, useLiveTile, usePageCurrent, useTasksCurrent } from "@/features/pages/livePages";
import { AddAccountButton, PageStart, PageTop, useUpdatePage } from "@/features/pages/PageSources";
import { TaskDialog } from "@/features/pages/TaskDialog";
import { AddOwnTask, TasksNote, useOwnTasks } from "@/features/pages/TasksNote";
import { usePageT } from "@/features/pages/usePageT";
import { api } from "@/lib/api";
import { relativeTimeMidSentence } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { changeTile, setStatus, TYPE_ICONS, useTileName, useTileProgress } from "./savedTiles";
import { TileDetails } from "./TileDetails";
import { AppTiles } from "./TileWords";
import { useMinute } from "./useMinute";

const ArtifactBody = lazyImport(() => import("@/features/chat/ArtifactPanel"), m => m.ArtifactBody);
/** Results with a richer view of their own than any tile, for as long as the file exists. */
const RICH = new Set<string>(["visual", "document", "spreadsheet", "presentation", "file"]);

/** Calendar and Inbox show the person's own accounts, so they never need a request to the assistant to have something on them. */
const accountPageOf = (id: TileId): AccountPage | undefined => id === "tile_calendar" ? "calendar" : id === "tile_inbox" ? "inbox" : undefined;

function Empty({ tile }: { tile: SavedTile }) {
  const t = useT();
  const navigate = useNavigate();
  const { type } = tile.content;
  const Icon = TYPE_ICONS[type];
  const ask = async (text: string) => {
    const id = await useApp.getState().send(null, text);
    if (id) navigate(`/chat/${id}`);
  };
  return (
    <EmptyState icon={<Icon className="size-5" aria-hidden />} title={t("tile.empty")} action={tile.id === "tile_tasks" &&
      <Button className="h-auto! min-h-11 py-2 text-left whitespace-normal!" icon={<Sparkles className="size-4 shrink-0" aria-hidden />}
        onClick={() => void ask(t("tile.fill.tasks.ask", { id: tile.id }))}>{t("tile.fill.tasks")}</Button>
    }>{t(type === "tasks" ? "tile.emptyTasks" : "tile.emptyOther")}</EmptyState>
  );
}

/** One line to add a row. The assistant sees it the next time it reads the tile. */
function QuickAdd({ tile }: { tile: SavedTile & { content: Extract<TileContent, { type: "tasks" | "list" }> } }) {
  const t = useT();
  const [text, setText] = useState("");
  const { content, id, revision } = tile;
  const finished = content.type === "tasks" ? content.items.filter(item => item.status === "done").length : 0;
  const save = (next: TileContent) => changeTile(() => api.updateTile(id, { content: next, revision }));
  const add = async (event: FormEvent) => {
    event.preventDefault();
    const title = text.trim();
    if (!title) return;
    const row = `mine-${crypto.randomUUID()}`;
    const next: TileContent = content.type === "tasks"
      ? { type: "tasks", items: [{ id: row, title, status: "todo" }, ...content.items] }
      : { type: "list", items: [{ id: row, title, ...(content.items.some(item => item.done !== undefined) ? { done: false } : {}) }, ...content.items] };
    if (await save(next)) setText("");
  };
  return (
    <form onSubmit={event => void add(event)} className="mb-5 flex max-w-2xl flex-wrap gap-2">
      <TextInput value={text} onChange={event => setText(event.target.value)} maxLength={300} aria-label={t(content.type === "tasks" ? "tile.addTask" : "tile.addRow")} placeholder={t(content.type === "tasks" ? "tile.addTask" : "tile.addRow")} className="min-w-0 flex-1 basis-56" />
      <Button type="submit" className="h-11" disabled={!text.trim()}>{t("common.add")}</Button>
      {content.type === "tasks" && finished > 0 && (
        <Button variant="ghost" className="h-11" icon={<Check className="size-4" aria-hidden />} onClick={() => void save({ type: "tasks", items: content.items.filter(item => item.status !== "done") })}>{t("tile.clearDone")}</Button>
      )}
    </form>
  );
}

function Shown({ tile, content, now, focus, onFocus }: { tile: SavedTile; content: TileContent; now: number; focus: PageFocus; onFocus: SetFocus }) {
  const [task, setTask] = useState<string>();
  const file = useApp(s => s.artifacts.find(item => item.id === tile.artifactId));
  const [view, setView] = useTileView(tile.id);
  if (file && (RICH.has(file.kind) || file.kind === "audio")) return (
    <ErrorBoundary compact resetKey={file.id}>
      <Suspense fallback={<Spinner />}><div className="tile-file" data-kind={file.kind}><ArtifactBody artifact={file} /></div></Suspense>
    </ErrorBoundary>
  );
  if (content.type === "note") return <article className="max-w-3xl bg-surface p-5 sm:p-7">{content.title && <h2 className="ui-heading mb-3">{content.title}</h2>}<DeferredMarkdown text={content.text} className="prose-chat" /></article>;
  return (
    <AppTiles now={now}>
      {tile.id === "tile_inbox" && content.type === "inbox" ? <InboxTile content={content} focus={focus} onFocus={onFocus} />
        : tile.id === "tile_calendar" && content.type === "calendar" ? <CalendarTile content={content} view={view} onView={setView} onFocus={onFocus} />
          : <TileView content={content} view={view} onView={setView} onStatus={(id, status) => { if (!(tile.id === "tile_tasks" && tickInNote(id, status))) void setStatus(tile, id, status); }}
            onPick={picked => onFocus({ picked })} onOpen={content.type === "tasks" ? setTask : undefined} />}
      {content.type === "tasks" && content.items.filter(item => item.id === task).map(item => (
        <TaskDialog key={item.id} task={item} tile={tile} onClose={() => setTask(undefined)} onChanged={id => { if (focus.picked === item.id) onFocus({ picked: id }); }} />
      ))}
    </AppTiles>
  );
}

/** List, board or days: the last one chosen, on this device. */
function useTileView(id: TileId): [string | undefined, (view: string) => void] {
  const key = `unswitch-tile-view:${id}`;
  const [view, setView] = useState(() => localStorage.getItem(key) ?? undefined);
  return [view, next => { localStorage.setItem(key, next); setView(next); }];
}

function Status({ tile }: { tile: SavedTile }) {
  const t = useT();
  const locale = useLocale();
  const progress = useTileProgress(tile);
  const page = accountPageOf(tile.id);
  const sources: readonly PageSource[] | undefined = useApp(s => page && s.pages[page].sources);
  if (progress.state === "idle") {
    const filled = tile.updatedAt && !isEmptyTile(tile.content) ? t(tile.updatedBy === "assistant" ? "tile.filled" : "tile.updated", { when: relativeTimeMidSentence(tile.updatedAt, locale) }) : null;
    if (!page || !sources?.length) return filled;
    // The oldest look counts: everything on the page is at least that recent.
    const looked = sources.flatMap(source => source.checkedAt ?? []);
    const read = looked.length ? t("pages.checked", { when: relativeTimeMidSentence(Math.min(...looked), locale) }) : null;
    return [t(`pages.${page}.count`, { count: sources.length }), read, filled].filter(Boolean).join(" · ");
  }
  return <Link to={`/chat/${progress.chatId}`} className="inline-flex min-h-6 items-center gap-2 text-accent hover:underline">{progress.state === "updating" && <Spinner className="size-4" />}{t(`tile.${progress.state}`)}</Link>;
}

/** Puts a tile on Start without leaving its page. */
function AddToStart({ tile }: { tile: SavedTile }) {
  const t = useT();
  const start = useApp(s => s.settings.start !== false);
  const file = useApp(s => s.settings.startLayout);
  const layout = file ? readStart(file) : STARTER_LAYOUT;
  if (!start || !layout || layout.tiles.some(item => item.name === tile.id)) return null;
  const add = () => useApp.getState().patchSettings({ startLayout: writeStart({ ...layout, tiles: [...layout.tiles, { name: tile.id, size: TILE_CATALOG[tile.content.type].startsAt }] }) });
  return <Button icon={<LayoutGrid className="size-4" aria-hidden />} onClick={() => void add()}>{t("tile.addToStart")}</Button>;
}

/** A tile with a page to itself. Calendar, Tasks and Inbox are this page too. Each one starts with nothing chosen. */
export const TilePage = ({ id }: { id: TileId }) => <OneTile key={id} id={id} />;

function OneTile({ id }: { id: TileId }) {
  const t = useT(), words = usePageT(), locale = useLocale();
  const [focus, setFocus] = useState(NOTHING);
  const onFocus = useCallback((part: Partial<PageFocus>) => setFocus(was => ({ ...was, ...part })), []);
  const now = useMinute();
  const nameOf = useTileName();
  const tile = useApp(s => s.tiles.find(item => item.id === id));
  const [details, setDetails] = useState(false);
  const [asking, setAsking] = useState(false);
  const progress = useTileProgress(tile);
  const page = accountPageOf(id), tasks = id === "tile_tasks";
  const live = useLiveTile();
  const accounts = useApp(s => !!page && s.pages[page].sources.length > 0);
  const own = useOwnTasks();
  const reading = useUpdatePage(page);
  usePageCurrent(page ?? "calendar", !!page, false);
  useTasksCurrent(tasks);
  if (!tile) return <Page title={t("tile.gone")}><EmptyState icon={<LayoutGrid className="size-5" aria-hidden />} title={t("tile.gone")}>{t("tile.goneBody")}</EmptyState></Page>;
  const { content } = tile;
  const shown = live(tile).content;
  const empty = isEmptyTile(shown) && !accounts;
  const name = nameOf(tile);
  const about = aboutPage(tile, shown, name, focus, words, t, locale);
  const busy = asking || reading.busy || progress.state === "updating";
  const update = async () => {
    if (accounts) await reading.update();
    if (!tile.instructions || progress.state === "waiting") return;
    setAsking(true);
    await changeTile(() => api.refreshTile(id));
    setAsking(false);
  };
  return (
    <Page title={name} wide named={!isBuiltInTile(id)} description={<Status tile={tile} />}
      actions={<>
        <AddToStart tile={tile} />
        {page && !empty && <AddAccountButton page={page} />}
        {(tile.instructions || accounts) && <Button icon={<RefreshCw className="size-4" aria-hidden />} loading={busy} disabled={busy || !accounts && progress.state === "waiting"} onClick={() => void update()}>{t("tile.updateNow")}</Button>}
        <IconButton label={t("tile.options")} onClick={() => setDetails(true)}><SlidersHorizontal className="size-5" /></IconButton>
      </>}
      foot={<NewChatComposer about={about} placeholder={words("about.ask")} />}>
      {tasks && own ? <AddOwnTask /> : (content.type === "tasks" || content.type === "list") && !tile.artifactId && <QuickAdd tile={{ ...tile, content }} />}
      {tasks && <TasksNote />}
      {page && !empty && <PageTop page={page} />}
      {!empty ? <Shown tile={tile} content={shown} now={now} focus={focus} onFocus={onFocus} /> : page ? <PageStart page={page} /> : <Empty tile={tile} />}
      {details && <TileDetails tile={tile} onClose={() => setDetails(false)} />}
    </Page>
  );
}

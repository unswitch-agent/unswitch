import "./tiles.css";
import { tasksInOrder, type TaskStatus, TILE_CATALOG, type TileContent } from "@unswitch/cards/tiles";
import { TileView } from "@unswitch/cards/tiles/react";
import { Check, Clock, LayoutGrid, ListChecks, RefreshCw, SlidersHorizontal, Sparkles } from "lucide-react";
import { type FormEvent, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { readStart, STARTER_LAYOUT, writeStart } from "@shared/start-layout";
import { accountPageOf, isBuiltInTile, isEmptyTile, type SavedTile, scheduleForTile, type TileId, typeOfTile } from "@shared/tiles";
import { ErrorBoundary, lazyImport } from "@/design/ErrorBoundary";
import { Button, EmptyState, IconButton, Notice, Page, Spinner, TextInput } from "@/design/ui";
import { DeferredMarkdown } from "@/features/chat/DeferredMarkdown";
import { NewChatComposer } from "@/features/chat/NewChatComposer";
import { CalendarTile } from "@/features/pages/CalendarTile";
import { aboutPage, NOTHING, type PageFocus, type SetFocus } from "@/features/pages/focus";
import { InboxTile } from "@/features/pages/InboxTile";
import { placeOf, tickInNote, useLiveTile, useTasksCurrent } from "@/features/pages/livePages";
import { AddCalendarButton, PageAccounts, PageStart, PageTop } from "@/features/pages/PageSources";
import { type PageAsk, PageAskContext, SkillsHere } from "@/features/pages/SkillsHere";
import { TaskDialog } from "@/features/pages/TaskDialog";
import { TaskPicker } from "@/features/pages/TaskPicker";
import { useTaskDays } from "@/features/pages/taskDays";
import { AddTask, TasksNote, TasksNotice, useOwnTasks } from "@/features/pages/TasksNote";
import { usePageT } from "@/features/pages/usePageT";
import { useScheduleSummary } from "@/features/schedules/scheduleSummary";
import { api } from "@/lib/api";
import { relativeTimeMidSentence } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { useScreenPart } from "@/lib/screenParts";
import { useApp } from "@/lib/store";
import { useMedia } from "@/lib/useMedia";
import { HeadButton } from "./HeadButton";
import { changeTile, setStatus, TYPE_ICONS, useTileName, useTileProgress } from "./savedTiles";
import { TileDetails } from "./TileDetails";
import { AppTiles } from "./TileWords";
import { useMinute } from "./useMinute";

const ArtifactBody = lazyImport(() => import("@/features/chat/ArtifactPanel"), m => m.ArtifactBody);
/** Results with a richer view of their own than any tile, for as long as the file exists. */
const RICH = new Set<string>(["visual", "document", "spreadsheet", "presentation", "file"]);

function Empty({ tile }: { tile: SavedTile }) {
  const t = useT();
  const navigate = useNavigate();
  const Icon = TYPE_ICONS[typeOfTile(tile)];
  const ask = async (text: string) => {
    const id = await useApp.getState().send(null, text);
    if (id) navigate(`/chat/${id}`);
  };
  return (
    <EmptyState icon={<Icon className="size-5" aria-hidden />} title={t("tile.empty")} action={tile.id === "tile_tasks" &&
      <Button className="h-auto! min-h-11 py-2 text-left whitespace-normal!" icon={<Sparkles className="size-4 shrink-0" aria-hidden />}
        onClick={() => void ask(t("tile.fill.tasks.ask"))}>{t("tile.fill.tasks")}</Button>
    }><span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{tile.instructions ?? t(tile.id === "tile_tasks" ? "tile.emptyTasks" : "tile.emptyOther")}</span></EmptyState>
  );
}

/** A new task goes to the person's note, or stays on the tile. */
function QuickTask({ tile, own, now }: { tile: SavedTile; own: boolean; now: number }) {
  const t = useT();
  const { onAdd } = useTaskDays(tile);
  const items = !own && tile.content.type === "tasks" ? tile.content.items : [];
  const clear = () => void changeTile(() => api.updateTile(tile.id, { content: { type: "tasks", items: items.filter(item => item.status !== "done") }, revision: tile.revision }));
  return (
    <AppTiles now={now}><AddTask onAdd={onAdd}>
      {items.some(item => item.status === "done") && <Button variant="ghost" className="h-11" icon={<Check className="size-4" aria-hidden />} onClick={clear}>{t("tile.clearDone")}</Button>}
    </AddTask></AppTiles>
  );
}

/** One line to add a row. The assistant sees it the next time it reads the tile. */
function QuickAdd({ tile }: { tile: SavedTile & { content: Extract<TileContent, { type: "list" }> } }) {
  const t = useT();
  const [text, setText] = useState("");
  const { content, id, revision } = tile;
  const add = async (event: FormEvent) => {
    event.preventDefault();
    const title = text.trim();
    if (!title) return;
    const row = `mine-${crypto.randomUUID()}`;
    const next: TileContent = { type: "list", items: [{ id: row, title, ...(content.items.some(item => item.done !== undefined) ? { done: false } : {}) }, ...content.items] };
    if (await changeTile(() => api.updateTile(id, { content: next, revision }))) setText("");
  };
  return (
    <form onSubmit={event => void add(event)} className="mb-5 flex max-w-2xl flex-wrap gap-2">
      <TextInput value={text} onChange={event => setText(event.target.value)} maxLength={300} aria-label={t("tile.addRow")} placeholder={t("tile.addRow")} className="min-w-0 flex-1 basis-56" />
      <Button type="submit" className="h-11" disabled={!text.trim()}>{t("common.add")}</Button>
    </form>
  );
}

/** Ticks a task, and offers to take that back: a finished task may leave the view it was ticked in. */
function useTick(tile: SavedTile, content: TileContent) {
  const t = usePageT();
  const onTile = (id: string, status: TaskStatus) => setStatus(useApp.getState().tiles.find(item => item.id === tile.id) ?? tile, id, status);
  return async (id: string, status: TaskStatus) => {
    const task = content.type === "tasks" ? content.items.find(item => item.id === id) : undefined;
    const place = tile.id === "tile_tasks" ? placeOf(id) : undefined, now = place && await tickInNote(place, status);
    if (!(place ? now : await onTile(id, status)) || !task || status !== "done") return;
    useApp.getState().toast(t("task.ticked", { title: task.title }), "ok", { run: () => void (now ? tickInNote(now, task.status) : onTile(id, task.status)) });
  };
}

function Shown({ tile, content, now, focus, onFocus }: { tile: SavedTile; content: TileContent; now: number; focus: PageFocus; onFocus: SetFocus }) {
  const tick = useTick(tile, content);
  const days = useTaskDays(tile);
  const [task, setTask] = useState<string>();
  const [choosing, setChoosing] = useState(false);
  const words = usePageT();
  const file = useApp(s => s.artifacts.find(item => item.id === tile.artifactId));
  const [view, setView] = useTileView(tile.id);
  const mark = useRef<HTMLSpanElement>(null);
  useScreenPart({ root: () => mark.current, ...(content.type === "tasks" ? { items: () => tasksInOrder(content.items).map(item => ({ words: [item.title], open: () => { if (choosing) onFocus({ chosen: [...new Set([...focus.chosen, item.id])] }); else setTask(item.id); } })) } : {}) });
  const repicked = (was: string) => (id: string | undefined) => { if (focus.picked === was) onFocus({ picked: id }); };
  const onDue = (id: string, due: string | null) => {
    const task = content.type === "tasks" ? content.items.find(item => item.id === id) : undefined;
    if (task) void days.onDue(task, due).then(next => { if (next && next !== id) repicked(id)(next); });
  };
  if (file && (RICH.has(file.kind) || file.kind === "audio")) return (
    <ErrorBoundary compact resetKey={file.id}>
      <Suspense fallback={<Spinner />}><div className="tile-file" data-kind={file.kind}><ArtifactBody artifact={file} /></div></Suspense>
    </ErrorBoundary>
  );
  const choose = (on: boolean) => { setChoosing(on); onFocus({ picked: undefined, chosen: [] }); };
  const select = content.type === "tasks" && content.items.length > 1 && <Button icon={<ListChecks className="size-4" aria-hidden />} onClick={() => choose(true)}>{words("task.select")}</Button>;
  if (content.type === "note") return <article className="max-w-3xl bg-surface p-5 sm:p-7">{content.title && <h2 className="ui-heading mb-3">{content.title}</h2>}<DeferredMarkdown text={content.text} className="prose-chat" /></article>;
  return (
    <AppTiles now={now}>
      <span ref={mark} hidden />
      {tile.id === "tile_inbox" && content.type === "inbox" ? <InboxTile content={content} view={view} onView={setView} focus={focus} onFocus={onFocus} />
        : tile.id === "tile_calendar" && content.type === "calendar" ? <CalendarTile content={content} view={view} onView={setView} onFocus={onFocus} />
        : choosing && content.type === "tasks" ? <TaskPicker items={content.items} chosen={focus.chosen} onChosen={chosen => onFocus({ chosen })} onClose={() => choose(false)} />
          : <TileView content={content} view={view} onView={setView} tools={select} messageActions={message => <SkillsHere items={[{ id: message.id, title: message.subject }]} />} eventActions={event => <SkillsHere small items={[event]} />} onStatus={(id, status) => void tick(id, status)}
            onPick={picked => onFocus({ picked })} onOpen={content.type === "tasks" ? setTask : undefined}
            onDue={onDue} onAdd={tile.artifactId ? undefined : days.onAdd} />}
      {content.type === "tasks" && content.items.filter(item => item.id === task).map(item => (
        <TaskDialog key={item.id} task={item} tile={tile} onClose={() => setTask(undefined)} onChanged={repicked(item.id)} />
      ))}
    </AppTiles>
  );
}

/** List, board or days: the last one chosen, on this device. A phone has its own choice, and starts with what suits it. */
function useTileView(id: TileId): [string | undefined, (view: string) => void] {
  const phone = useMedia("(width < 48rem)");
  const key = `unswitch-tile-view:${id}${phone ? ":phone" : ""}`;
  const [chosen, setChosen] = useState<Record<string, string>>({});
  return [chosen[key] ?? localStorage.getItem(key) ?? undefined, next => { localStorage.setItem(key, next); setChosen(all => ({ ...all, [key]: next })); }];
}

function Status({ tile }: { tile: SavedTile }) {
  const t = useT();
  const locale = useLocale();
  const progress = useTileProgress(tile);
  if (progress.state === "idle") return tile.updatedAt && !isEmptyTile(tile.content) ? t(tile.updatedBy === "assistant" ? "tile.filled" : "tile.updated", { when: relativeTimeMidSentence(tile.updatedAt, locale) }) : null;
  return <Link to={`/chat/${progress.chatId}`} className="inline-flex min-h-6 items-center gap-2 text-accent hover:underline">{progress.state === "updating" && <Spinner className="size-4" />}{t(`tile.${progress.state}`)}</Link>;
}

/** When it was filled and what happens next, which opens the tile's settings. */
function Upkeep({ tile, onOpen }: { tile: SavedTile; onOpen: () => void }) {
  const t = useT();
  const summary = useScheduleSummary();
  const task = useApp(s => scheduleForTile(tile.id, s.schedules));
  return (
    <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <Status tile={tile} />
      <button type="button" className="inline-flex min-h-6 items-center gap-1.5 text-left text-accent hover:underline" onClick={onOpen}>
        <Clock className="size-4 shrink-0" aria-hidden />{task?.enabled ? summary(task.schedule) : t(tile.instructions ? "tile.byHand" : "tile.setRefresh")}
      </button>
    </span>
  );
}

/** Puts a tile on Start without leaving its page. */
function AddToStart({ tile }: { tile: SavedTile }) {
  const t = useT();
  const start = useApp(s => s.settings.start !== false);
  const file = useApp(s => s.settings.startLayout);
  const layout = file ? readStart(file) : STARTER_LAYOUT;
  if (!start || !layout || layout.tiles.some(item => item.name === tile.id)) return null;
  const add = () => useApp.getState().patchSettings({ startLayout: writeStart({ ...layout, tiles: [...layout.tiles, { name: tile.id, size: TILE_CATALOG[tile.content.type].startsAt }] }) });
  return <HeadButton icon={<LayoutGrid className="size-4" aria-hidden />} onClick={() => void add()}>{t("tile.addToStart")}</HeadButton>;
}

/** A tile with a page to itself. Calendar, Tasks and Inbox are this page too. Each one starts with nothing chosen. */
export const TilePage = ({ id }: { id: TileId }) => <OneTile key={id} id={id} />;

function OneTile({ id }: { id: TileId }) {
  const t = useT(), words = usePageT(), locale = useLocale();
  const [focus, setFocus] = useState(NOTHING);
  const [asked, setAsked] = useState(0);
  const onFocus = useCallback((part: Partial<PageFocus>) => setFocus(was => ({ ...was, ...part })), []);
  const asks = useMemo((): PageAsk => ({ tile: id, ask: part => {
    onFocus(part);
    setAsked(was => was + 1);
    // A window that closes gives the cursor back to where it was opened from, so this comes after it.
    setTimeout(() => document.getElementById(`composer-${id}`)?.focus(), 80);
  } }), [id, onFocus]);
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
  useTasksCurrent(tasks);
  if (!tile) return <Page title={t("tile.gone")}><EmptyState icon={<LayoutGrid className="size-5" aria-hidden />} title={t("tile.gone")}>{t("tile.goneBody")}</EmptyState></Page>;
  const { content } = tile;
  const shown = live(tile).content;
  const empty = isEmptyTile(shown) && !accounts;
  const name = nameOf(tile);
  const about = aboutPage(tile, shown, name, focus, words, t, locale);
  const busy = asking || progress.state === "updating";
  const update = async () => {
    if (!tile.instructions || progress.state === "waiting") return;
    setAsking(true);
    await changeTile(() => api.refreshTile(id));
    setAsking(false);
  };
  return (
    <Page title={name} wide named={!isBuiltInTile(id)} brief description={page === "inbox" ? undefined : page ? <PageAccounts page={page} /> : tasks ? <TasksNote /> : <Upkeep tile={tile} onOpen={() => setDetails(true)} />}
      actions={<>
        <AddToStart tile={tile} />
        {page === "calendar" && !empty && <AddCalendarButton />}
        {!page && tile.instructions && <HeadButton icon={<RefreshCw className="size-4" aria-hidden />} loading={busy} disabled={busy || progress.state === "waiting"} onClick={() => void update()}>{t("tile.updateNow")}</HeadButton>}
        {!isBuiltInTile(id) && <IconButton label={t("tile.options")} onClick={() => setDetails(true)}><SlidersHorizontal className="size-5" /></IconButton>}
      </>}
      foot={<NewChatComposer about={about} asked={asked} placeholder={words("about.ask")} />}>
      {tile.proposed && !tile.instructions && (
        <Notice className="mb-5 max-w-3xl flex-wrap" title={t("tile.check")} action={<Button size="sm" onClick={() => setDetails(true)}>{t("tile.check.open")}</Button>}>{t("tile.check.body")}</Notice>
      )}
      {(tasks && own || content.type === "tasks" && !tile.artifactId) && <QuickTask tile={tile} own={tasks && own} now={now} />}
      {content.type === "list" && !tile.artifactId && <QuickAdd tile={{ ...tile, content }} />}
      {tasks && <TasksNotice />}
      {page && !empty && <PageTop page={page} />}
      {!empty ? <PageAskContext value={asks}><Shown tile={tile} content={shown} now={now} focus={focus} onFocus={onFocus} /></PageAskContext> : page ? <PageStart page={page} /> : <Empty tile={tile} />}
      {details && <TileDetails tile={tile} onClose={() => setDetails(false)} />}
    </Page>
  );
}

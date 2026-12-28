import "./start.css";
import { TILE_CATALOG, type TileSize } from "@unswitch/cards/tiles";
import { useFlip, useLiveTiles } from "@unswitch/cards/tiles/react";
import { ArrowRight, Check, LayoutGrid, Pencil, Plus, RotateCcw } from "lucide-react";
import { type CSSProperties, type MouseEvent, Suspense, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { classifyTodayInbox } from "@shared/today-inbox";
import type { TodayView } from "@shared/types";
import { isAppTile, START_TILES, startsAt, type StartTile, type StartTileName, type TileMotion } from "@shared/start-layout";
import { openTile, pressedTile } from "@/app/openTile";
import { PLACES, usePlaces, useStartLayout } from "@/app/places";
import { useWaiting } from "@/app/waiting";
import { lazyImport } from "@/design/ErrorBoundary";
import { Button, EmptyState, Modal, Notice, Page } from "@/design/ui";
import { NewChatComposer } from "@/features/chat/NewChatComposer";
import { useScene } from "@/features/scene/sceneContext";
import { matching } from "@/features/screen/match";
import { canTakeBack } from "@/features/screen/run";
import { useTasksCurrent } from "@/features/pages/livePages";
import { toneOf } from "@/features/tiles/savedTiles";
import { AppTiles } from "@/features/tiles/TileWords";
import { jobTitle } from "@/features/today/jobText";
import { useLocale, useT } from "@/lib/i18n";
import { useScreenPart } from "@/lib/screenParts";
import { useApp } from "@/lib/store";
import { EditTile, OpenOptions } from "./EditTile";
import { StartTileFace } from "./StartTile";
import { useCarry } from "./useCarry";
import { useOwnTiles } from "./useOwnTiles";
import { useStartToday } from "./useStartToday";

const AddTile = lazyImport(() => import("./AddTile"), m => m.AddTile);
const WAITING_SHOWN = 3;

/** One tile with a short list. The app draws it and it is never listed in the Start file, so no layout can hide a decision. Each one opens where it was asked. */
function Waiting({ view, now }: { view?: TodayView; now: number }) {
  const t = useT();
  const { chats, tasks, today, count } = useWaiting();
  const [all, setAll] = useState(false);
  if (!count) return null;
  const inbox = view && classifyTodayInbox(view, now).needsYou;
  const decisions = inbox ? [
    ...inbox.jobs.map(entry => ({ id: entry.occurrence.runId, title: jobTitle(entry, t) })),
    ...inbox.items, ...inbox.goals.map(({ id, objective: title }) => ({ id, title })),
  ].slice(0, today) : [];
  const rows = [
    ...chats.map(chat => ({ key: chat.id, to: `/chat/${chat.id}`, title: chat.title, detail: t(chat.waiting === "connection" ? "start.needsConnection" : "parts.approval.needsOk") })),
    ...tasks.map(task => ({ key: task.id, to: "/schedules", title: task.name, detail: t("schedules.status.needsApproval") })),
    ...decisions.map(({ id, title }) => ({ key: id, to: "/today", title, detail: t("nav.today") })),
    ...(today > decisions.length ? [{ key: "today", to: "/today", title: t("start.todayWaiting", { count: today - decisions.length }), detail: t("nav.today") }] : []),
  ];
  const more = rows.length > WAITING_SHOWN;
  return (
    <section aria-labelledby="start-waiting" className="start-waiting">
      <div className="uc-tile" data-tone="hot">
        <header>
          <h2 id="start-waiting">{t("nav.waitingForYou")}</h2>
          {more && <button type="button" aria-expanded={all} onClick={() => setAll(!all)}>{all ? t("chat.activity.showLess") : t("start.showAll", { count: rows.length })}</button>}
        </header>
        <ul>
          {(all ? rows : rows.slice(0, WAITING_SHOWN)).map(({ key, to, title, detail }) => (
            <li key={key}>
              <Link to={to}>
                <span><strong><bdi>{title}</bdi></strong><span>{detail}</span></span>
                <ArrowRight className="size-4 shrink-0" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export function StartPage() {
  const t = useT();
  const navigate = useNavigate();
  const locale = useLocale();
  const saved = useApp(s => s.tiles);
  const placeOf = usePlaces();
  const { layout, broken, save: store } = useStartLayout();
  const before = useApp(s => s.settings.startUndo);
  const turns = useApp(s => s.settings.tilesTurn !== false);
  const { view, problem, reload, now } = useStartToday();
  const [editing, setEditing] = useState(false);
  const [dialog, setDialog] = useState<"add" | "reset" | null>(null);
  const [said, setSaid] = useState("");
  const [options, setOptions] = useState<StartTileName | null>(null);
  const wall = useRef<HTMLUListElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const scene = useScene();
  useTasksCurrent(layout.tiles.some(tile => tile.name === "tile_tasks"));

  const { tiles } = layout;
  const contentOf = useOwnTiles(tiles, view, problem, now);
  // A tile for something that is turned off keeps its place in the file and comes back with it.
  const shown = tiles.flatMap(tile => { const place = placeOf(tile.name); return place ? [{ tile, place }] : []; });
  const label = (name: StartTileName) => placeOf(name)?.name ?? "";
  const placed = useFlip(wall, tiles.map(({ name, size }) => `${name} ${size}`).join());
  const usual: TileMotion = turns ? "live" : "static", motionOf = (tile: StartTile) => tile.motion ?? usual;
  useLiveTiles(wall, { lean: !editing && !scene, turn: !editing && !options && shown.some(({ tile }) => motionOf(tile) === "live") });

  const save = (next: readonly StartTile[], message: string) => {
    void store({ ...layout, tiles: next });
    setSaid(message);
  };
  const resize = (name: StartTileName, size: StartTile["size"]) => save(tiles.map(tile => tile.name === name ? { ...tile, size } : tile), "");
  /** Choosing what Settings says already lets the tile follow Settings again. */
  const setMotion = (name: StartTileName, wanted: TileMotion) =>
    save(tiles.map(tile => { const { motion: _motion, ...rest } = tile; return tile.name !== name ? tile : wanted === usual ? rest : { ...rest, motion: wanted }; }), "");
  /** Saves the order of the tiles on the wall after one of them moved. One that is turned off stays beside the tile it was next to. */
  const reorder = (order: readonly StartTile[], name: StartTileName) => {
    const at = order.findIndex(tile => tile.name === name), was = shown.findIndex(item => item.tile.name === name);
    const tile = order[at], beside = order[at < was ? at + 1 : at - 1], others = tiles.filter(item => item.name !== name);
    if (!tile || !beside) return;
    const to = others.findIndex(item => item.name === beside.name) + (at < was ? 0 : 1);
    save(others.toSpliced(to, 0, tile), t("start.moved", { name: label(name), position: at + 1, total: order.length }));
  };
  /** Puts a tile where another one is. */
  const move = (name: StartTileName, by: 1 | -1) => {
    const order = shown.map(item => item.tile), from = order.findIndex(tile => tile.name === name), tile = order[from];
    if (tile && order[from + by]) reorder(order.toSpliced(from, 1).toSpliced(from + by, 0, tile), name);
  };
  const remove = (name: StartTileName) => save(tiles.filter(tile => tile.name !== name), t("start.removed", { name: label(name) }));
  /** The size its type is made for. */
  const firstSize = (name: StartTileName): TileSize => {
    const type = saved.find(tile => tile.id === name)?.content.type;
    return type ? TILE_CATALOG[type].startsAt : isAppTile(name) ? startsAt(name) : "medium";
  };
  const add = (name: StartTileName) => save([...tiles, { name, size: firstSize(name) }], t("start.added", { name: label(name) }));
  const showOptions = (name: StartTileName | null) => { scene?.room.current?.spot(name && anchor.current); setOptions(name); };
  useCarry(shown.length ? scene ? "held" : "free" : "", {
    wall, slot, tiles: shown.map(item => item.tile), room: scene?.room, placed, onMove: reorder,
    onOptions: (tile, name) => { if (editing) tile.querySelector("button")?.click(); else { anchor.current = tile; showOptions(name); } },
  });
  /** In the lit themes a tab slides in, and any other page opens on the back of its tile. */
  const open = (event: MouseEvent) => {
    const pressed = pressedTile(event), room = scene?.room.current, as = pressed && scene?.opensAs(pressed.to.pathname);
    if (!pressed || !room || !as || as === "page") { openTile(event, to => void navigate(to)); return; }
    event.preventDefault();
    if (as === "back") room.take(pressed.tile);
    void navigate(pressed.to, as === "back" ? { state: { over: "start" } } : undefined);
  };
  const root = useRef<HTMLDivElement>(null);
  const named = (name: StartTileName) => ({ name, words: [label(name)], open: () => {
    const link = wall.current?.querySelector<HTMLElement>(`[data-tile="${CSS.escape(name)}"] a.uc-open`), to = placeOf(name)?.to;
    if (link) link.click(); else if (to) void navigate(to);
  } });
  useScreenPart({
    root: () => root.current,
    items: () => shown.map(({ tile }) => named(tile.name)),
    tile: (what, { size, place, beside }) => {
      if (broken) return "not_allowed";
      const order = shown.map(item => item.tile);
      const [there] = matching(what, order.map(tile => named(tile.name))), [new_] = there ? [] : matching(what, missing.map(named));
      const name = (there ?? new_)?.name, [next] = beside ? matching(beside, order.filter(tile => tile.name !== name).map(tile => named(tile.name))) : [];
      if (!name || beside && !next) return "not_found";
      canTakeBack(() => void store(layout));
      if (place === "off") { if (there) remove(name); return there ? "done" : "not_found"; }
      const was = order.findIndex(tile => tile.name === name), tile = { ...order[was], name, size: size ?? order[was]?.size ?? firstSize(name) };
      const others = order.filter(item => item.name !== name), beside_ = others.findIndex(item => item.name === next?.name), stays = was < 0 ? others.length : was;
      const at = place === "first" ? 0 : place === "last" ? others.length : place === "before" ? beside_ : place === "after" ? beside_ + 1
        : place === "earlier" ? Math.max(0, stays - 1) : place === "later" ? Math.min(others.length, stays + 1) : stays;
      // One that is turned off keeps its place beside the tile before it.
      const wanted = others.toSpliced(at, 0, tile), hidden = tiles.filter(item => item.name !== name && !order.some(({ name }) => name === item.name));
      for (const off of hidden) wanted.splice(wanted.findIndex(item => item.name === tiles[tiles.indexOf(off) - 1]?.name) + 1, 0, off);
      save(wanted, t(there ? "start.moved" : "start.added", { name: label(name), position: at + 1, total: others.length + 1 }));
      return "done";
    },
  });
  const missing = [...saved.map(tile => tile.id), ...START_TILES].filter(name => placeOf(name) && !tiles.some(tile => tile.name === name));

  const addButton = <Button id="start-add" className="min-h-11" icon={<Plus className="size-4" aria-hidden />} onClick={() => setDialog("add")}>{t("start.add")}</Button>;
  return (
    <Page title={t("nav.start")} wide held={!!scene} description={<span className="page-date">{new Date(now).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" })}</span>}
      actions={!broken && (shown.length > 0 || editing) && (
        <Button variant="ghost" className="min-h-11" aria-pressed={editing} icon={editing ? <Check className="size-4" aria-hidden /> : <Pencil className="size-4" aria-hidden />}
          onClick={() => setEditing(!editing)}>{t(editing ? "common.done" : "start.edit")}</Button>
      )}
      foot={<div className="start-foot">
        {editing ? (
          <div className="flex flex-wrap items-center justify-center gap-2">
            {addButton}
            <Button variant="ghost" className="min-h-11" icon={<RotateCcw className="size-4" aria-hidden />} onClick={() => setDialog("reset")}>{t("start.reset")}</Button>
          </div>
        ) : <NewChatComposer placeholder={t("start.ask")} />}
      </div>}>
      <div className="start uc-wall-box" ref={root}>
        {problem && <Notice tone="bad" className="mb-4" action={<Button size="sm" onClick={() => void reload()}>{t("common.tryAgain")}</Button>}>{t("today.loadError")}</Notice>}
        {broken && <Notice tone="warn" className="mb-4" action={<Button size="sm" onClick={() => setDialog("reset")}>{t("start.reset")}</Button>}>{t("start.broken")}</Notice>}
        {before && !broken && !editing && <Notice className="mb-4 flex-wrap" action={<span className="flex gap-2">
          <Button size="sm" onClick={() => void useApp.getState().patchSettings({ startLayout: before.layout })}>{t("common.undo")}</Button>
          <Button size="sm" onClick={() => void useApp.getState().patchSettings({ startUndo: null })}>{t("start.keep")}</Button>
        </span>}>{t("start.arranged")}</Notice>}
        <Waiting view={view} now={now} />
        {shown.length ? (
          <AppTiles now={now}>
            <ul className="uc-wall" ref={wall} onClickCapture={open} aria-label={t("start.tiles")} data-editing={editing || undefined}>
              {shown.map(({ tile, place }, index) => {
                const { name, size } = tile;
                const neighbor = shown[index + 1] ?? shown[index - 1];
                const look = {
                  className: editing || scene ? "uc-tile start-tile" : "uc-tile uc-tile-live start-tile", "data-size": size, "data-tile": name, "data-flip": name,
                  "data-tone": place.saved ? toneOf(place.saved) : isAppTile(name) ? PLACES[name].tone : "paper",
                  // Tiles further to the right travel further when a tab moves, up to a point.
                  "data-depth": (0.12 + (index % 5) * 0.055).toFixed(3),
                  style: { "--i": index } as CSSProperties,
                };
                const actions = {
                  tile, place, motion: motionOf(tile), onResize: (next: TileSize) => resize(name, next), onMotion: (next: TileMotion) => setMotion(name, next), onRemove: () => remove(name),
                  onEarlier: index > 0 ? () => move(name, -1) : undefined, onLater: index < shown.length - 1 ? () => move(name, 1) : undefined,
                };
                return (
                  <li key={name} {...look}>
                    {editing ? <EditTile {...actions} focusAfterRemove={neighbor ? `start-tile-${neighbor.tile.name}` : "start-add"} /> : <StartTileFace tile={tile} place={place} content={contentOf} still={motionOf(tile) === "static"} />}
                    {options === name && !editing && <OpenOptions {...actions} anchor={anchor} focusAfterRemove={neighbor?.tile.name ?? name} onClose={() => showOptions(null)} />}
                  </li>
                );
              })}
            </ul>
            <div className="start-slot" ref={slot} aria-hidden hidden />
          </AppTiles>
        ) : <EmptyState icon={<LayoutGrid className="size-5" aria-hidden />} title={t("start.empty")} action={!editing && addButton}>{t("start.emptyBody")}</EmptyState>}
      </div>
      <p className="sr-only" role="status">{said}</p>
      {dialog === "add" && <Suspense fallback={null}><AddTile missing={missing} onAdd={add} onClose={() => setDialog(null)} /></Suspense>}
      <Modal open={dialog === "reset"} onOpenChange={open => setDialog(open ? "reset" : null)} title={t("start.resetTitle")} description={t("start.resetBody")} size="sm"
        footer={<>
          <Button variant="ghost" onClick={() => setDialog(null)}>{t("common.cancel")}</Button>
          <Button variant="primary" onClick={() => { void useApp.getState().patchSettings({ startLayout: null }); setDialog(null); setEditing(false); }}>{t("start.reset")}</Button>
        </>} />
    </Page>
  );
}

// What the app's own tiles show, on the front and on the back, at every size. Each one answers from what the app already has.
import type { CalendarEvent, TaskItem, TileContent, TileSize } from "@unswitch/cards/tiles";
import { SmallBack, SmallFront, TileCovers, TileFigure, TileIcons, TileNames, TileQuiet, TileRows, type TileRow, type TileSide, TileSpot } from "@unswitch/cards/tiles/react";
import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { fileKind, readableMarkdown } from "@shared/cards";
import type { AppTileName, StartTile } from "@shared/start-layout";
import { classifyTodayInbox, todayItemState } from "@shared/today-inbox";
import { startThemeOf, themeChoiceFor, themeColorOf, type TodayView } from "@shared/types";
import { PLACES } from "@/app/places";
import { AppIcon } from "@/design/icons";
import { useLiveTile } from "@/features/pages/livePages";
import { ProjectMark } from "@/features/projects/shared";
import { jobState, jobTitle } from "@/features/today/jobText";
import { relativeTime, relativeTimeMidSentence, sortChats } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { findModel, useApp } from "@/lib/store";
import { useDocks, useRecentNotes } from "./useNotesAndDocks";

/** `words` is what a screen reader hears after the name, where the front has only a number. */
export type OwnTile = { source?: string; words?: string } & ({ content: TileContent } | { sides: TileSide[]; count?: string });

type Room = Exclude<TileSize, "small">;
/** How many rows fit. */
const ROWS = { medium: 3, wide: 4, large: 7 } as const satisfies Record<Room, number>;
const newest = <T extends { updatedAt: number }>(items: readonly T[]) => [...items].sort((a, b) => b.updatedAt - a.updatedAt);
const dayOf = (now: number) => { const day = new Date(now); return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`; };

/** Beside a figure there is no room for a second line. */
const titleOnly = ({ detail: _detail, ...row }: TileRow): TileRow => row;

/** Null while a tile still loads. */
export function useOwnTiles(tiles: readonly StartTile[], view: TodayView | undefined, problem: boolean, now: number): (name: AppTileName, size: TileSize) => OwnTile | null {
  const t = useT();
  const locale = useLocale();
  const { schedules, saved, chats, projects, memories, memorySuggestions, artifacts, connections, plugins, settings, providers, providerCatalogs, runtime, unread } = useApp(useShallow(s => ({
    schedules: s.schedules, saved: s.tiles, chats: s.chats, projects: s.projects, memories: s.memories, memorySuggestions: s.memorySuggestions, artifacts: s.artifacts, connections: s.connections,
    plugins: s.plugins, settings: s.settings, providers: s.providers, providerCatalogs: s.providerCatalogs, runtime: s.runtime, unread: s.today?.unread ?? 0,
  })));
  const live = useLiveTile();
  const has = (name: AppTileName) => tiles.some(tile => tile.name === name);
  const notes = useRecentNotes(has("notes")), docks = useDocks(has("canvas") && settings.canvas === true);

  const when = (at: number) => new Date(at).toLocaleString(locale, new Date(at).toDateString() === new Date(now).toDateString()
    ? { hour: "numeric", minute: "2-digit" }
    : { weekday: "short", hour: "numeric", minute: "2-digit" });
  /** A medium tile has no column for a time or a number, so they go below the title. */
  const row = (size: Room, { detail, value, ...rest }: TileRow): TileRow => size === "medium" ? { ...rest, detail: value ?? detail } : { ...rest, detail, value };
  const rows = (id: string, size: Room, all: readonly TileRow[], note?: string): TileSide => ({ id, ...(note === undefined ? {} : { note }), body: <TileRows rows={all.slice(0, ROWS[size]).map(item => row(size, item))} /> });
  /** One number, what it counts, and the first of them in small type. */
  const counted = (text: string, label: string, names: readonly string[]) => <><TileFigure text={text} label={label} /><TileNames names={names} /></>;
  const split = (left: ReactNode, right: ReactNode) => <div className="uc-split">{left}{right}</div>;
  const quiet = (name: AppTileName, size: TileSize, title: string, text?: string): OwnTile => {
    const { icon: Icon } = PLACES[name];
    return { sides: size === "small" ? [{ id: "front", body: <SmallFront icon={<Icon className="uc-icon" />} /> }] : [{ id: "none", body: <TileQuiet icon={<Icon className="uc-icon" />} title={title} text={text} /> }] };
  };
  /** An icon and at most one number, with a few words on each back. Something to repair has a sign of its own, because the number then counts that. */
  const small = (name: AppTileName, count: number | undefined, backs: readonly (string | { figure: string; words: string })[], words?: string, broken?: boolean): OwnTile => {
    const Icon = broken ? TriangleAlert : PLACES[name].icon;
    return {
      ...(words ? { words } : {}),
      sides: [
        { id: "front", body: <SmallFront icon={<Icon className="uc-icon" />} count={count ? String(count) : undefined} /> },
        ...backs.slice(0, 3).map((back, index) => ({ id: `back-${index}`, body: typeof back === "string" ? <SmallBack words={back} /> : <SmallBack {...back} /> })),
      ],
    };
  };
  /** The parts most tiles share: rows on the front, the rest of them on the back. */
  const listed = (name: AppTileName, size: Room, all: readonly TileRow[], more: readonly TileSide[] = []): OwnTile => ({
    ...(all.length > ROWS[size] ? { count: String(all.length) } : {}),
    sides: [rows(name, size, all), ...more, ...(all.length > ROWS[size] && more.length < 2 ? [rows("more", size, all.slice(ROWS[size]))] : [])],
  });

  /** What the person has today, from their own Calendar and Tasks tiles. */
  const day = (): { events?: CalendarEvent[]; tasks?: TaskItem[] } => {
    const [calendar, tasks] = ["tile_calendar", "tile_tasks"].map(id => saved.find(tile => tile.id === id)).map(tile => tile && live(tile).content);
    return {
      ...(calendar?.type === "calendar" ? { events: calendar.events } : {}),
      ...(tasks?.type === "tasks" ? { tasks: tasks.items.filter(item => item.status !== "done" && item.due && item.due <= dayOf(now)) } : {}),
    };
  };

  const own: Record<AppTileName, (size: TileSize) => OwnTile | null> = {
    chat(size) {
      const recent = sortChats(chats.filter(chat => !chat.todayRunId && !chat.temporary));
      if (size === "small") return small("chat", undefined, recent.slice(0, 2).map(chat => chat.title));
      const start: TileRow = { id: "new", title: t("nav.newChat"), strong: true, href: "/", lead: <PLACES.chat.icon className="uc-icon" aria-hidden /> };
      const [latest] = recent;
      if (!latest) return quiet("chat", size, t("start.chatsNone"), t("start.chatsNoneBody"));
      const said = recent.map((chat): TileRow => ({
        id: chat.id, title: chat.title, href: `/chat/${chat.id}`, value: chat.running ? t("today.working") : relativeTime(chat.updatedAt, locale),
        detail: readableMarkdown(chat.preview).text.split("\n")[0] || projects.find(project => project.id === chat.projectId)?.name,
      }));
      const last = readableMarkdown(latest.preview).text;
      return {
        sides: [
          rows("chat", size, [start, ...said]),
          ...(last ? [{ id: latest.id, note: relativeTime(latest.updatedAt, locale), body: <TileSpot title={latest.title} text={last} large={size === "large"} href={`/chat/${latest.id}`} /> }] : []),
          ...(size !== "large" && said.length > ROWS[size] - 1 ? [rows("more", size, said.slice(ROWS[size] - 1))] : []),
        ],
      };
    },

    today(size) {
      if (!view) return size === "small" ? small("today", unread, [], t("today.unread", { count: unread })) : problem ? quiet("today", size, t("start.unread")) : null;
      if (!view.settings.enabled) return quiet("today", size, t("today.enable"), t("today.emptyWork"));
      const { needsYou, working, waiting, ready } = classifyTodayInbox(view, now);
      const goal = ({ id, objective, status }: TodayView["goals"][number]): TileRow => ({ id, title: objective, detail: t(`today.goal.${status}`) });
      const job = (entry: Parameters<typeof jobTitle>[0]): TileRow => ({ id: entry.occurrence.runId, title: jobTitle(entry, t), detail: jobState(entry, t) });
      const item = ({ id, title, detail, dueAt }: TodayView["items"][number]): TileRow => ({ id, title, ...(detail ? { detail } : {}), ...(dueAt ? { value: when(dueAt) } : {}) });
      const asks = [...needsYou.jobs.map(job), ...needsYou.items.map(item), ...needsYou.goals.map(goal)].map(entry => ({ ...entry, strong: true }));
      const others = [...ready.items.map(item), ...ready.jobs.map(job), ...working.jobs.map(job), ...working.goals.map(goal), ...waiting.jobs.map(job), ...waiting.goals.map(goal)];
      if (size === "small") return small("today", unread, [...asks, ...others].map(({ title }) => title), t("today.unread", { count: unread }));
      const figure = <TileFigure text={String(asks.length)} label={t("start.needYou", { count: asks.length })} />;
      if (!asks.length && !others.length) return quiet("today", size, t("start.nothingWaiting"), t("start.nothingWaitingBody"));
      if (!asks.length) return listed("today", size, others);
      if (size === "medium") return { sides: [{ id: "count", body: counted(String(asks.length), t("start.needYou", { count: asks.length }), asks.map(({ title }) => title)) }, rows("asks", size, asks, t("today.goal.needs-input")), ...(others.length ? [rows("others", size, others, t("today.working"))] : [])] };
      if (size === "wide") return { sides: [{ id: "count", body: split(figure, <TileRows rows={asks.slice(0, ROWS.wide).map(titleOnly)} />) }, ...(others.length ? [rows("others", size, others)] : [])] };
      return listed("today", size, [...asks, ...others]);
    },

    brief(size) {
      if (!view) return problem ? quiet("brief", size, t("start.unread")) : null;
      if (!view.settings.enabled) return quiet("brief", size, t("today.enable"), t("start.briefOff"));
      const [brief] = view.items.filter(item => item.kind === "brief" && todayItemState(item, now) === "active").sort((a, b) => b.createdAt - a.createdAt);
      if (!brief) return quiet("brief", size, t("start.briefNone"), t(view.summary.paused ? "start.briefPaused" : "start.briefNoneBody"));
      return { content: { type: "today", headline: brief.title, text: brief.detail, ...day() }, source: t("start.writtenAt", { when: when(brief.createdAt) }) };
    },

    goals(size) {
      if (!view) return problem ? quiet("goals", size, t("start.unread")) : null;
      if (!view.settings.enabled) return quiet("goals", size, t("today.enable"), t("today.emptyWork"));
      const { needsYou, working, waiting } = classifyTodayInbox(view, now);
      const goals = [...needsYou.goals, ...working.goals, ...waiting.goals];
      if (!goals.length) return quiet("goals", size, t("start.goalsNone"), t("today.emptyWork"));
      return { content: { type: "progress", items: goals.map(goal => {
        const steps = goal.steps.length;
        return {
          id: goal.id, title: goal.objective,
          detail: steps ? `${t(`today.goal.${goal.status}`)} · ${t("start.steps", { done: goal.completedSteps, total: steps })}` : t(`today.goal.${goal.status}`),
          ...(steps ? { progress: Math.min(1, goal.completedSteps / steps) } : {}),
        };
      }) } };
    },

    jobs(size) {
      if (!view) return problem ? quiet("jobs", size, t("start.unread")) : null;
      // Jobs also run without Today, so this tile never asks for it.
      const { needsYou, working, waiting, ready } = classifyTodayInbox(view, now);
      const running = [...needsYou.jobs, ...working.jobs, ...waiting.jobs], jobs = [...running, ...ready.jobs];
      if (size === "small") return small("jobs", running.length, jobs.map(entry => jobTitle(entry, t)));
      if (!jobs.length) return quiet("jobs", size, t("start.jobsNone"), t("start.jobsNoneBody"));
      return listed("jobs", size, jobs.map(entry => ({ id: entry.occurrence.runId, title: jobTitle(entry, t), detail: jobState(entry, t) })), ready.jobs.slice(0, 1).map(entry => ({
        id: "result", note: t("today.ready"), body: <TileSpot title={jobTitle(entry, t)} text={entry.occurrence.summary} large={size === "large"} />,
      })));
    },

    schedules(size) {
      const next = schedules.flatMap(task => task.enabled && task.nextRunAt ? [{ task, at: task.nextRunAt }] : []).sort((a, b) => a.at - b.at);
      const [first] = next;
      if (size === "small") return small("schedules", next.length, first ? [{ figure: when(first.at), words: first.task.name }] : [], t("nav.statusPopover.scheduledCount", { count: next.length }));
      if (!first) return quiet("schedules", size, t("schedules.emptyTitle"), t("start.schedulesNone"));
      const all = next.map(({ task, at }): TileRow => ({ id: task.id, title: task.name, value: when(at), ...(task.lastRunAt ? { detail: t("start.lastRan", { when: relativeTimeMidSentence(task.lastRunAt, locale) }) } : {}) }));
      const soonest = <TileFigure text={when(first.at)}><p className="uc-lead"><bdi>{first.task.name}</bdi></p></TileFigure>;
      if (size === "medium") return { sides: [{ id: "next", body: soonest }, ...(all.length > 1 ? [rows("then", size, all.slice(1))] : [])] };
      if (size === "wide") return { sides: [{ id: "next", body: all.length > 1 ? split(soonest, <TileRows rows={all.slice(1, 5).map(titleOnly)} />) : soonest }, rows("all", size, all)] };
      return listed("schedules", size, all);
    },

    projects(size) {
      const all = newest(projects);
      if (size === "small") return small("projects", all.length, all.map(project => project.name), t("nav.allProjectsCount", { count: all.length }));
      if (!all.length) return quiet("projects", size, t("projects.emptyTitle"), t("start.projectsNone"));
      const chatsIn = (id: string) => sortChats(chats.filter(chat => chat.projectId === id));
      const holds = (id: string) => {
        const talks = chatsIn(id).length, files = artifacts.filter(file => file.projectId === id).length;
        return [...(talks || !files ? [t("projects.chatCount", { count: talks })] : []), ...(files ? [t("projects.artifactCount", { count: files })] : [])].join(" · ");
      };
      const line = ({ id, name, description, tint, updatedAt: at }: (typeof all)[number]): TileRow => ({ id, title: name, detail: chatsIn(id).length || !description ? holds(id) : description, href: `/projects/${id}`, lead: <ProjectMark tint={tint} size="sm" />, ...(size === "medium" ? {} : { value: relativeTime(at, locale) }) });
      return listed("projects", size, all.map(line), all.slice(0, 2).map(({ id, name, description }) => {
        const talks = chatsIn(id).slice(0, size === "large" ? 4 : 2).map((chat): TileRow => ({ id: chat.id, title: chat.title, href: `/chat/${chat.id}`, ...(size === "medium" ? {} : { value: relativeTime(chat.updatedAt, locale) }) }));
        const about = <TileSpot title={name} line={holds(id)} {...(talks.length && size !== "large" ? {} : { text: description })} large={size === "large"} href={`/projects/${id}`} />;
        return { id: `one-${id}`, body: size === "wide" && talks.length ? split(about, <TileRows rows={talks} />) : <>{about}{talks.length > 0 && <TileRows rows={talks} />}</> };
      }));
    },

    memory(size) {
      const known = newest(memories.filter(memory => !memory.outdated)), waiting = memorySuggestions.length;
      if (size === "small") return small("memory", known.length, [...memorySuggestions, ...known].map(({ text }) => text), waiting ? t("start.suggested", { count: waiting }) : `${known.length.toLocaleString(locale)} ${t("start.remembered", { count: known.length })}`);
      if (!settings.memoryEnabled) return quiet("memory", size, t("memory.offTitle"));
      if (!known.length && !waiting) return quiet("memory", size, t("memory.emptyTitle"), t("start.memoryNone"));
      const review = waiting ? [{ id: "review", note: t("start.suggested", { count: waiting }), body: <TileSpot title={memorySuggestions[0]?.text ?? ""} large={size === "large"} /> }] : [];
      const facts = known.map((memory): TileRow => ({ id: memory.id, title: memory.text, detail: relativeTime(memory.updatedAt, locale) }));
      const figure = <TileFigure text={known.length.toLocaleString(locale)} label={t("start.remembered", { count: known.length })} />;
      const one = known.slice(0, 2).map(memory => ({ id: memory.id, note: relativeTime(memory.updatedAt, locale), body: <TileSpot title={memory.text} /> }));
      if (size === "medium") return { sides: [{ id: "count", body: <>{figure}<p className="uc-text">{known[0]?.text}</p></> }, ...review, ...one] };
      if (size === "wide") return { sides: [{ id: "count", body: split(figure, <TileRows rows={facts.slice(0, ROWS.wide).map(titleOnly)} />) }, ...review, ...one] };
      return listed("memory", size, facts, review);
    },

    files(size) {
      const all = [...artifacts].sort((a, b) => b.createdAt - a.createdAt);
      if (size === "small") return small("files", all.length, all.map(file => file.title));
      if (!all.length) return quiet("files", size, t("files.empty"), t("files.emptyHint"));
      const shown = size === "medium" ? 1 : size === "wide" ? 3 : 4;
      const covers = all.slice(0, shown * 3).map(file => ({ id: file.id, kind: fileKind(file), title: file.title, line: relativeTime(file.createdAt, locale) }));
      const page = (index: number): TileSide => ({ id: `page-${index}`, body: <TileCovers covers={covers.slice(index * shown, (index + 1) * shown)} columns={size === "large" ? 2 : shown} /> });
      return { ...(all.length > shown ? { count: String(all.length) } : {}), sides: Array.from({ length: Math.ceil(covers.length / shown) }, (_, index) => page(index)) };
    },

    notes(size) {
      const all = notes?.notes ?? [], [latest] = all;
      if (size === "small") return small("notes", all.length, all.map(({ name }) => name));
      if (notes === undefined) return null;
      if (!notes || notes.away) return quiet("notes", size, t("start.notesAway"));
      if (!latest) return quiet("notes", size, t("start.notesNone"), t("start.notesNoneBody"));
      const at = (time: number) => time ? relativeTime(time, locale) : undefined, to = (path: string) => `/notes?path=${encodeURIComponent(path)}`;
      const others = all.slice(1).map(({ path, name, at: changed }): TileRow => ({ id: path, title: name, value: at(changed), href: to(path) }));
      const spot = <TileSpot title={latest.name} line={at(latest.at)} text={notes.text} large={size === "large"} href={to(latest.path)} />;
      if (size === "large") return { sides: [{ id: "latest", body: <>{spot}{others.length > 0 && <TileRows rows={others.slice(0, 4)} />}</> }, ...(others.length > 4 ? [rows("more", size, others.slice(4))] : [])] };
      return { sides: [{ id: "latest", body: spot }, ...(others.length ? [rows("others", size, others)] : [])] };
    },

    canvas(size) {
      const all = docks ?? [];
      if (size === "small") return small("canvas", all.length, all.map(({ name }) => name));
      if (docks === undefined) return null;
      if (!docks) return quiet("canvas", size, t("start.unread"));
      if (!all.length) return quiet("canvas", size, t("canvas.emptyTitle"), t("start.canvasNone"));
      return listed("canvas", size, all.map(({ id, name, projectId, updatedAt }) => ({ id, title: name, value: relativeTime(updatedAt, locale), detail: projects.find(project => project.id === projectId)?.name, href: `/canvas/${id}` })));
    },

    connections(size) {
      const broken = connections.filter(({ state }) => state === "needs-attention"), working = connections.filter(({ state }) => state === "ready").sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
      const all = [...broken, ...working], words = broken.length ? t("nav.connectionsToFix", { count: broken.length }) : undefined;
      if (size === "small") return small("connections", broken.length || working.length, all.map(({ name }) => name), words ?? `${working.length} ${t("start.connected", { count: working.length })}`, broken.length > 0);
      if (!all.length) return quiet("connections", size, t("start.connectionsNone"), t("start.connectionsNoneBody"));
      const line = ({ app, name, state, attention, accounts, lastUsedAt }: (typeof all)[number]): TileRow => ({
        id: app, title: name, lead: <AppIcon app={app} size="sm" />,
        ...(state === "needs-attention" ? { late: true, detail: attention ?? t("start.needsConnection") } : { detail: accounts?.length ? t("connections.accountCount", { count: accounts.length }) : undefined, ...(lastUsedAt && size !== "medium" ? { value: relativeTime(lastUsedAt, locale) } : {}) }),
      });
      if (size === "large") return { ...listed("connections", size, all.map(line)), ...(words ? { words } : {}) };
      const figure = <TileFigure text={String(working.length)} label={t("start.connected", { count: working.length })} />, icons = <TileIcons icons={all.map(({ app }) => ({ id: app, icon: <AppIcon app={app} size="sm" /> }))} />;
      const front = { id: "count", body: size === "wide" ? split(figure, icons) : <>{figure}{icons}</> };
      // Something to repair is on the front, because the back is only there for a moment.
      return broken.length ? { words, sides: [{ id: "broken", note: words, body: <TileRows rows={broken.slice(0, ROWS[size]).map(line)} /> }, front] } : { sides: [front, rows("used", size, working.map(line))] };
    },

    skills(size) {
      const ready = plugins.filter(({ state }) => state !== "available");
      if (size === "small") return small("skills", ready.length, ready.map(({ name }) => name), `${ready.length} ${t("start.skillsReady", { count: ready.length })}`);
      if (!ready.length) return quiet("skills", size, t("start.skillsNone"), t("start.skillsNoneBody"));
      const asks = ready.flatMap(({ id, examples }) => examples?.[0] ? [{ id, example: examples[0] }] : []);
      // Another few each day, so the tile keeps teaching.
      const from = asks.length ? Math.floor(now / 86_400_000) * 3 % asks.length : 0;
      const tips = [...asks.slice(from), ...asks.slice(0, from)].slice(0, 3).map(({ id, example }) => ({ id: `ask-${id}`, note: t("start.youCanAsk"), body: <TileSpot title={example} large={size === "large"} /> }));
      const figure = <TileFigure text={String(ready.length)} label={t("start.skillsReady", { count: ready.length })} />;
      const lines = ready.map(({ id, name, description }): TileRow => ({ id, title: name, detail: description }));
      if (size === "medium") return { sides: [{ id: "count", body: counted(String(ready.length), t("start.skillsReady", { count: ready.length }), lines.map(({ title }) => title)) }, ...tips] };
      if (size === "wide") return { sides: [{ id: "count", body: split(figure, <TileRows rows={lines.slice(0, ROWS.wide).map(titleOnly)} />) }, ...tips] };
      return { ...(ready.length > ROWS.large ? { count: String(ready.length) } : {}), sides: [rows("skills", size, lines), ...tips] };
    },

    settings(size) {
      const model = findModel(providers, settings.defaultModel, providerCatalogs)?.name;
      if (size === "small") return small("settings", undefined, model ? [model] : []);
      const theme = startThemeOf(settings.startTheme), light = themeChoiceFor(theme, settings.theme);
      const look = theme === "daylight" || theme === "after-dark" ? `settings.appearance.look.${theme}` as const : light === "dark" ? "settings.appearance.themeDark" : light === "light" ? "settings.appearance.themeLight" : "settings.appearance.themeSystem";
      const lines: TileRow[] = [
        { id: "model", title: t("settings.nav.model"), value: model ?? t("settings.model.notConnected"), href: "/settings" },
        { id: "look", title: t("settings.nav.appearance"), value: `${t(`settings.appearance.color.${themeColorOf(settings.themeColor)}`)}, ${t(look)}`, href: "/settings?section=appearance" },
        { id: "memory", title: t("nav.memory"), value: t(settings.memoryEnabled ? "common.on" : "common.off"), href: "/memory" },
        { id: "language", title: t("settings.appearance.language"), value: new Intl.DisplayNames([locale], { type: "language" }).of(locale) ?? locale, href: "/settings?section=appearance" },
        ...(runtime ? [{ id: "version", title: "Unswitch", value: runtime.version, href: "/settings?section=help" }] : []),
      ];
      return listed("settings", size, lines);
    },
  };
  return (name, size) => own[name](size);
}

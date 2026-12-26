// What the app's own tiles show, on the front and on the back, at every size. Each one answers from what the app already has.
// A large number is always something that needs the person. How much there is of something is in small type beside the name.
import type { CalendarEvent, TileContent, TileSize } from "@unswitch/cards/tiles";
import { SmallBack, SmallFront, TileBoxes, TileCounted, TileCovers, type TileFaces, TileFigure, TileIcons, TileQuiet, TileRows, type TileRow, type TileSide, TileSpot } from "@unswitch/cards/tiles/react";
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
export type OwnTile = { source?: string; words?: string } & ({ content: TileContent } | { sides: TileFaces; count?: string });

type Room = Exclude<TileSize, "small">;
/** How many rows fit. */
const ROWS = { medium: 3, wide: 4, large: 7 } as const satisfies Record<Room, number>;
const newest = <T extends { updatedAt: number }>(items: readonly T[]) => [...items].sort((a, b) => b.updatedAt - a.updatedAt);
/** How many boxes a wide tile has side by side, and a large one in two columns. */
const BOXES = { wide: 3, large: 6 } as const;

/** Beside a figure there is no room for a second line. */
const titleOnly = ({ detail: _detail, ...row }: TileRow): TileRow => row;

/** Null while a tile still loads. */
export function useOwnTiles(tiles: readonly StartTile[], view: TodayView | undefined, problem: boolean, now: number): (name: AppTileName, size: TileSize) => OwnTile | null {
  const t = useT();
  const locale = useLocale();
  const { schedules, saved, chats, projects, memories, memorySuggestions, artifacts, connections, plugins, settings, providers, providerCatalogs, runtime, asking } = useApp(useShallow(s => ({
    schedules: s.schedules, saved: s.tiles, chats: s.chats, projects: s.projects, memories: s.memories, memorySuggestions: s.memorySuggestions, artifacts: s.artifacts, connections: s.connections,
    plugins: s.plugins, settings: s.settings, providers: s.providers, providerCatalogs: s.providerCatalogs, runtime: s.runtime, asking: (s.today?.needsYou ?? 0) + (s.jobs?.needsYou ?? 0),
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
  /** How many need the person, and the first of them. */
  const counted = (size: Room, count: number, label: string, all: readonly TileRow[]) => <TileCounted size={size} count={count} label={label} names={all.map(({ title }) => title)} rows={all.slice(0, ROWS[size]).map(size === "wide" ? titleOnly : item => row(size, item))} />;
  const split = (left: ReactNode, right: ReactNode) => <div className="uc-split">{left}{right}</div>;
  const quiet = (name: AppTileName, size: TileSize, title: string, text?: string): OwnTile => {
    const { icon: Icon } = PLACES[name];
    return { sides: size === "small" ? [{ id: "front", body: <SmallFront icon={<Icon className="uc-icon" />} /> }] : [{ id: "none", body: <TileQuiet icon={<Icon className="uc-icon" />} title={title} text={text} /> }] };
  };
  /** An icon and, when something needs the person, how many. A few words are on the back. Something to repair has a sign of its own. */
  const small = (name: AppTileName, { needs, back, words, broken }: { needs?: number; back?: string | { figure: string; words: string }; words?: string; broken?: boolean }): OwnTile => {
    const Icon = broken ? TriangleAlert : PLACES[name].icon;
    return {
      ...(words ? { words } : {}),
      sides: [
        { id: "front", body: <SmallFront icon={<Icon className="uc-icon" />} count={needs ? String(needs) : undefined} /> },
        back ? { id: "back", body: typeof back === "string" ? <SmallBack words={back} /> : <SmallBack {...back} /> } : undefined,
      ],
    };
  };
  /** The parts most tiles share: rows on the front, and more about them or the rest of them on the back. */
  const listed = (name: AppTileName, size: Room, all: readonly TileRow[], back?: TileSide): OwnTile => ({
    ...(all.length > ROWS[size] ? { count: String(all.length) } : {}),
    sides: [rows(name, size, all), back ?? (all.length > ROWS[size] ? rows("more", size, all.slice(ROWS[size])) : undefined)],
  });
  /** The same with a box for each, where there is room for boxes. */
  const boxed = (name: AppTileName, size: Room, all: readonly TileRow[], back?: TileSide): OwnTile => {
    if (size === "medium") return listed(name, size, all, back);
    const most = BOXES[size], page = (id: string, some: readonly TileRow[]): TileSide => ({ id, body: <TileBoxes columns={size === "wide" ? Math.max(2, Math.min(most, all.length)) : 2} lines={size === "large" ? 2 : 1} boxes={some.map(({ id, lead, title, detail, value, href }) => ({ id, lead, title, line: detail ?? value, href }))} /> });
    return { ...(all.length > most ? { count: String(all.length) } : {}), sides: [page(name, all.slice(0, most)), back ?? (all.length > most ? page("more", all.slice(most, most * 2)) : undefined)] };
  };

  /** The day in the person's calendar, for the line on a large brief. */
  const events = (): CalendarEvent[] | undefined => {
    const calendar = saved.find(tile => tile.id === "tile_calendar"), content = calendar && live(calendar).content;
    return content?.type === "calendar" ? content.events : undefined;
  };

  const own: Record<AppTileName, (size: TileSize) => OwnTile | null> = {
    chat(size) {
      const recent = sortChats(chats.filter(chat => !chat.todayRunId && !chat.temporary));
      if (size === "small") return small("chat", { back: recent[0]?.title });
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
          last ? { id: latest.id, note: relativeTime(latest.updatedAt, locale), body: <TileSpot title={latest.title} text={last} large={size === "large"} href={`/chat/${latest.id}`} /> } : undefined,
        ],
      };
    },

    today(size) {
      const words = (count: number) => count ? `${count.toLocaleString(locale)} ${t("start.needYou", { count })}` : undefined;
      if (!view) return size === "small" ? small("today", { needs: asking, words: words(asking) }) : problem ? quiet("today", size, t("start.unread")) : null;
      if (!view.settings.enabled) return quiet("today", size, t("today.enable"), t("today.emptyWork"));
      const { needsYou, working, waiting, ready } = classifyTodayInbox(view, now);
      const goal = ({ id, objective, status }: TodayView["goals"][number]): TileRow => ({ id, title: objective, detail: t(`today.goal.${status}`) });
      const job = (entry: Parameters<typeof jobTitle>[0]): TileRow => ({ id: entry.occurrence.runId, title: jobTitle(entry, t), detail: jobState(entry, t) });
      const item = ({ id, title, detail, dueAt }: TodayView["items"][number]): TileRow => ({ id, title, ...(detail ? { detail } : {}), ...(dueAt ? { value: when(dueAt) } : {}) });
      const asks = [...needsYou.jobs.map(job), ...needsYou.items.map(item), ...needsYou.goals.map(goal)].map(entry => ({ ...entry, strong: true }));
      const others = [...ready.items.map(item), ...ready.jobs.map(job), ...working.jobs.map(job), ...working.goals.map(goal), ...waiting.jobs.map(job), ...waiting.goals.map(goal)];
      if (size === "small") return small("today", { needs: asks.length, back: (asks[0] ?? others[0])?.title, words: words(asks.length) });
      if (!asks.length && !others.length) return quiet("today", size, t("start.nothingWaiting"), t("start.nothingWaitingBody"));
      if (!asks.length) return listed("today", size, others);
      return { sides: [
        { id: "count", body: counted(size, asks.length, t("start.needYou", { count: asks.length }), asks) },
        // What else is going on. When that is nothing, what the ones on the front are about.
        others.length ? rows("others", size, others) : rows("asks", size, asks, t("today.goal.needs-input")),
      ] };
    },

    brief(size) {
      if (!view) return problem ? quiet("brief", size, t("start.unread")) : null;
      if (!view.settings.enabled) return quiet("brief", size, t("today.enable"), t("start.briefOff"));
      const [brief] = view.items.filter(item => item.kind === "brief" && todayItemState(item, now) === "active").sort((a, b) => b.createdAt - a.createdAt);
      if (!brief) return quiet("brief", size, t("start.briefNone"), t(view.summary.paused ? "start.briefPaused" : "start.briefNoneBody"));
      return { content: { type: "today", headline: brief.title, text: brief.detail, ...(size === "large" ? { events: events() } : {}) }, source: t("start.writtenAt", { when: when(brief.createdAt) }) };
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
      if (size === "small") return small("jobs", { needs: needsYou.jobs.length, back: jobs[0] && jobTitle(jobs[0], t) });
      if (!jobs.length) return quiet("jobs", size, t("start.jobsNone"), t("start.jobsNoneBody"));
      const [done] = ready.jobs;
      return listed("jobs", size, jobs.map(entry => ({ id: entry.occurrence.runId, title: jobTitle(entry, t), detail: jobState(entry, t) })),
        done && { id: "result", note: t("today.ready"), body: <TileSpot title={jobTitle(done, t)} text={done.occurrence.summary} large={size === "large"} /> });
    },

    schedules(size) {
      const next = schedules.flatMap(task => task.enabled && task.nextRunAt ? [{ task, at: task.nextRunAt }] : []).sort((a, b) => a.at - b.at);
      const [first] = next;
      if (size === "small") return small("schedules", { ...(first ? { back: { figure: when(first.at), words: first.task.name } } : {}), words: t("nav.statusPopover.scheduledCount", { count: next.length }) });
      if (!first) return quiet("schedules", size, t("schedules.emptyTitle"), t("start.schedulesNone"));
      const all = next.map(({ task, at }): TileRow => ({ id: task.id, title: task.name, value: when(at), ...(task.lastRunAt ? { detail: t("start.lastRan", { when: relativeTimeMidSentence(task.lastRunAt, locale) }) } : {}) }));
      const soonest = <TileFigure text={when(first.at)}><p className="uc-lead"><bdi>{first.task.name}</bdi></p></TileFigure>;
      if (size === "medium") return { sides: [{ id: "next", body: soonest }, all.length > 1 ? rows("then", size, all.slice(1)) : undefined] };
      if (size === "wide") return { sides: [{ id: "next", body: all.length > 1 ? split(soonest, <TileRows rows={all.slice(1, 5).map(titleOnly)} />) : soonest }, rows("all", size, all)] };
      return listed("schedules", size, all);
    },

    projects(size) {
      const all = newest(projects);
      if (size === "small") return small("projects", { back: all[0]?.name, words: t("nav.allProjectsCount", { count: all.length }) });
      if (!all.length) return quiet("projects", size, t("projects.emptyTitle"), t("start.projectsNone"));
      const chatsIn = (id: string) => sortChats(chats.filter(chat => chat.projectId === id));
      const holds = (id: string) => {
        const talks = chatsIn(id).length, files = artifacts.filter(file => file.projectId === id).length;
        return [...(talks || !files ? [t("projects.chatCount", { count: talks })] : []), ...(files ? [t("projects.artifactCount", { count: files })] : [])].join(" · ");
      };
      const line = ({ id, name, description, tint, updatedAt: at }: (typeof all)[number]): TileRow => ({ id, title: name, detail: chatsIn(id).length || !description ? holds(id) : description, href: `/projects/${id}`, lead: <ProjectMark tint={tint} size="sm" />, ...(size === "medium" ? {} : { value: relativeTime(at, locale) }) });
      // The project that changed last, with its newest chats.
      const back = all.slice(0, 1).map(({ id, name, description }): TileSide => {
        const talks = chatsIn(id).slice(0, size === "large" ? 4 : 2).map((chat): TileRow => ({ id: chat.id, title: chat.title, href: `/chat/${chat.id}`, ...(size === "medium" ? {} : { value: relativeTime(chat.updatedAt, locale) }) }));
        const about = <TileSpot title={name} line={holds(id)} {...(talks.length && size !== "large" ? {} : { text: description })} large={size === "large"} href={`/projects/${id}`} />;
        return { id: `one-${id}`, body: size === "wide" && talks.length ? split(about, <TileRows rows={talks} />) : <>{about}{talks.length > 0 && <TileRows rows={talks} />}</> };
      })[0];
      return boxed("projects", size, all.map(line), back);
    },

    memory(size) {
      const known = newest(memories.filter(memory => !memory.outdated)), asks = memorySuggestions.length, [latest] = known;
      const words = asks ? t("start.suggested", { count: asks }) : `${known.length.toLocaleString(locale)} ${t("start.remembered", { count: known.length })}`;
      if (size === "small") return small("memory", { needs: asks, back: (memorySuggestions[0] ?? latest)?.text, words });
      if (!settings.memoryEnabled) return quiet("memory", size, t("memory.offTitle"));
      const facts = known.map((memory): TileRow => ({ id: memory.id, title: memory.text, value: relativeTime(memory.updatedAt, locale) }));
      if (asks) return { words, sides: [
        { id: "review", body: counted(size, asks, t("start.toReview"), memorySuggestions.map(({ id, text }) => ({ id, title: text }))) },
        { id: "first", note: words, body: <TileSpot title={memorySuggestions[0]?.text ?? ""} large={size === "large"} /> },
      ] };
      if (!latest) return quiet("memory", size, t("memory.emptyTitle"), t("start.memoryNone"));
      if (size === "large") return listed("memory", size, facts);
      return { words, count: known.length.toLocaleString(locale), sides: [
        { id: latest.id, body: <TileSpot title={latest.text} line={relativeTime(latest.updatedAt, locale)} /> },
        facts.length > 1 ? rows("others", size, facts.slice(1)) : undefined,
      ] };
    },

    files(size) {
      const all = [...artifacts].sort((a, b) => b.createdAt - a.createdAt);
      if (size === "small") return small("files", { back: all[0]?.title });
      if (!all.length) return quiet("files", size, t("files.empty"), t("files.emptyHint"));
      const shown = size === "medium" ? 1 : size === "wide" ? 3 : 4;
      const covers = all.slice(0, shown * 2).map(file => ({ id: file.id, kind: fileKind(file), title: file.title, line: relativeTime(file.createdAt, locale) }));
      const page = (index: number): TileSide => ({ id: `page-${index}`, body: <TileCovers covers={covers.slice(index * shown, (index + 1) * shown)} columns={size === "large" ? 2 : shown} /> });
      return { ...(all.length > shown ? { count: String(all.length) } : {}), sides: [page(0), covers.length > shown ? page(1) : undefined] };
    },

    notes(size) {
      const all = notes?.notes ?? [], [latest] = all;
      if (size === "small") return small("notes", { back: latest?.name });
      if (notes === undefined) return null;
      if (!notes || notes.away) return quiet("notes", size, t("start.notesAway"));
      if (!latest) return quiet("notes", size, t("start.notesNone"), t("start.notesNoneBody"));
      const at = (time: number) => time ? relativeTime(time, locale) : undefined, to = (path: string) => `/notes?path=${encodeURIComponent(path)}`;
      const others = all.slice(1).map(({ path, name, at: changed }): TileRow => ({ id: path, title: name, value: at(changed), href: to(path) }));
      const spot = <TileSpot title={latest.name} line={at(latest.at)} text={notes.text} large={size === "large"} href={to(latest.path)} />;
      if (size === "large") return { sides: [{ id: "latest", body: <>{spot}{others.length > 0 && <TileRows rows={others.slice(0, 4)} />}</> }, others.length > 4 ? rows("more", size, others.slice(4)) : undefined] };
      return { sides: [{ id: "latest", body: spot }, others.length ? rows("others", size, others) : undefined] };
    },

    canvas(size) {
      const all = docks ?? [];
      if (size === "small") return small("canvas", { back: all[0]?.name });
      if (docks === undefined) return null;
      if (!docks) return quiet("canvas", size, t("start.unread"));
      if (!all.length) return quiet("canvas", size, t("canvas.emptyTitle"), t("start.canvasNone"));
      return boxed("canvas", size, all.map(({ id, name, projectId, updatedAt }) => ({ id, title: name, value: relativeTime(updatedAt, locale), detail: projects.find(project => project.id === projectId)?.name, href: `/canvas/${id}` })));
    },

    connections(size) {
      const broken = connections.filter(({ state }) => state === "needs-attention"), working = connections.filter(({ state }) => state === "ready").sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
      const all = [...broken, ...working], words = broken.length ? t("nav.connectionsToFix", { count: broken.length }) : undefined;
      if (size === "small") return small("connections", { needs: broken.length, back: all[0]?.name, words: words ?? `${working.length} ${t("start.connected", { count: working.length })}`, broken: broken.length > 0 });
      if (!all.length) return quiet("connections", size, t("start.connectionsNone"), t("start.connectionsNoneBody"));
      const line = ({ app, name, state, attention, accounts, lastUsedAt }: (typeof all)[number]): TileRow => ({
        id: app, title: name, lead: <AppIcon app={app} size="sm" />,
        ...(state === "needs-attention" ? { late: true, detail: attention ?? t("start.needsConnection") } : { detail: accounts?.length ? t("connections.accountCount", { count: accounts.length }) : undefined, ...(lastUsedAt && size !== "medium" ? { value: relativeTime(lastUsedAt, locale) } : {}) }),
      });
      // Something to repair is on the front, because the back is only there for a moment.
      if (broken.length) {
        const list = broken.slice(0, ROWS[size]).map(line);
        return { words, sides: [
          { id: "broken", body: <TileCounted size={size} count={broken.length} label={t("start.toFix")} names={broken.map(({ name }) => name)} rows={list} /> },
          // A medium tile has room for their names. What to do about each is on its back.
          size === "medium" ? rows("fix", size, list) : working.length ? rows("used", size, working.map(line)) : undefined,
        ] };
      }
      if (size === "large") return listed("connections", size, all.map(line));
      return { count: String(working.length), sides: [{ id: "apps", body: <TileIcons icons={all.map(({ app }) => ({ id: app, icon: <AppIcon app={app} size="sm" /> }))} /> }, rows("used", size, working.map(line))] };
    },

    skills(size) {
      const ready = plugins.filter(({ state }) => state !== "available"), words = `${ready.length} ${t("start.skillsReady", { count: ready.length })}`;
      if (size !== "small" && !ready.length) return quiet("skills", size, t("start.skillsNone"), t("start.skillsNoneBody"));
      const asks = ready.flatMap(({ examples }) => examples?.[0] ? [examples[0]] : []);
      // Another one each day, so the tile keeps teaching.
      const example = asks[Math.floor(now / 86_400_000) % (asks.length || 1)];
      if (size === "small") return small("skills", { back: example ?? ready[0]?.name, words });
      const lines = ready.map(({ id, name, description }): TileRow => ({ id, title: name, detail: description })), list = rows("skills", size, lines);
      const tip = example ? { id: "ask", body: <TileSpot title={example} line={t("start.youCanAsk")} large={size === "large"} /> } : undefined;
      return { words, count: String(ready.length), sides: tip && size !== "large" ? [tip, list] : [list, tip] };
    },

    settings(size) {
      const model = findModel(providers, settings.defaultModel, providerCatalogs)?.name;
      if (size === "small") return small("settings", { back: model });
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

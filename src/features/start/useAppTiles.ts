import type { ListItem, TileContent } from "@unswitch/cards/tiles";
import type { AppTileName } from "@shared/start-layout";
import { classifyTodayInbox, todayItemState } from "@shared/today-inbox";
import type { TodayView } from "@shared/types";
import { useLiveTile } from "@/features/pages/livePages";
import { jobState, jobTitle } from "@/features/today/jobText";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

export interface AppTile { content: TileContent; source?: string }

/** What each of the app's own live tiles shows now, as the same content any other tile has. Null while it loads. */
export function useAppTiles(view: TodayView | undefined, problem: boolean, now: number): (name: AppTileName) => AppTile | null {
  const t = useT();
  const locale = useLocale();
  const schedules = useApp(s => s.schedules);
  const saved = useApp(s => s.tiles);
  const live = useLiveTile();
  const when = (at: number) => new Date(at).toLocaleString(locale, new Date(at).toDateString() === new Date(now).toDateString()
    ? { hour: "numeric", minute: "2-digit" }
    : { weekday: "short", hour: "numeric", minute: "2-digit" });
  const words = (title: string, text: string): AppTile => ({ content: { type: "note", title, text } });
  const list = (items: ListItem[]): AppTile => ({ content: { type: "list", items } });

  return name => {
    if (name === "schedules") {
      const next = schedules.flatMap(task => task.enabled && task.nextRunAt ? [{ task, at: task.nextRunAt }] : []).sort((a, b) => a.at - b.at);
      return next.length ? list(next.map(({ task, at }) => ({ id: task.id, title: task.name, value: when(at) }))) : words(t("schedules.emptyTitle"), t("schedules.emptyBody"));
    }
    if (!view) return problem ? { content: { type: "note", text: t("start.unread") } } : null;
    const { needsYou, working, waiting, ready } = classifyTodayInbox(view, now);
    if (name === "jobs") {
      // Jobs also run without Today, so this tile never asks for it.
      const jobs = [...needsYou.jobs, ...working.jobs, ...waiting.jobs, ...ready.jobs];
      return jobs.length ? list(jobs.map(entry => ({ id: entry.occurrence.runId, title: jobTitle(entry, t), detail: jobState(entry, t) }))) : words(t("start.jobsNone"), t("start.jobsNoneBody"));
    }
    if (!view.settings.enabled) return words(t("today.enable"), t(name === "brief" ? "start.briefOff" : "today.emptyWork"));
    if (name === "goals") {
      const goals = [...needsYou.goals, ...working.goals, ...waiting.goals];
      return goals.length ? { content: { type: "progress", items: goals.map(goal => {
        const steps = goal.steps.length;
        return {
          id: goal.id, title: goal.objective,
          detail: steps ? `${t(`today.goal.${goal.status}`)} · ${t("start.steps", { done: goal.completedSteps, total: steps })}` : t(`today.goal.${goal.status}`),
          ...(steps ? { progress: Math.min(1, goal.completedSteps / steps) } : {}),
        };
      }) } } : words(t("start.goalsNone"), t("today.emptyWork"));
    }
    const brief = view.items.filter(item => item.kind === "brief" && todayItemState(item, now) === "active").sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!brief) return words(t("start.briefNone"), t(view.summary.paused ? "start.briefPaused" : "start.briefNoneBody"));
    // The brief sits above what the person has today, from their own Calendar and Tasks tiles.
    const [calendar, tasks] = ["tile_calendar", "tile_tasks"].map(id => saved.find(tile => tile.id === id)).map(tile => tile && live(tile).content);
    const day = new Date(now);
    const today = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
    return {
      content: {
        type: "today", headline: brief.title, text: brief.detail,
        ...(calendar?.type === "calendar" ? { events: calendar.events } : {}),
        ...(tasks?.type === "tasks" ? { tasks: tasks.items.filter(item => item.status !== "done" && item.due && item.due <= today) } : {}),
      },
      source: t("start.writtenAt", { when: when(brief.createdAt) }),
    };
  };
}

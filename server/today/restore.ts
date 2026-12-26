// What a restored profile keeps of Today: the history, the hours and the goals, with nothing running.
// Accounts, sources and the place a goal may deliver to are permissions, so they are chosen again.
import type { BackgroundGoal } from "../../shared/types.ts";
import type { TodayData } from "./store.ts";

function restoredGoal({ action: _action, actionStatus: _sent, nextRunAt: _next, ...goal }: BackgroundGoal): BackgroundGoal {
  return goal.status === "completed" || goal.status === "cancelled" ? goal : { ...goal, status: "paused" };
}

export function restoredToday(today: TodayData, now = Date.now()): TodayData {
  const { settings, separateBriefTopics, lastCheckAt, lastBriefAt } = today;
  const goals = today.goals ?? [];
  return {
    separateBriefTopics, lastCheckAt, lastBriefAt,
    settings: { ...settings, enabled: false, paused: false, accounts: [], projectIds: [], notes: false, memory: false, model: null },
    revision: (today.revision ?? 0) + 1, sources: {}, pending: [], active: {},
    items: today.items ?? [],
    runs: (today.runs ?? []).map(run => run.status === "running" ? { ...run, status: "stopped", finishedAt: now } : run),
    goals: goals.map(restoredGoal),
    // Still narrower than what the person confirmed. Resume also needs Today to be on with the same sources.
    assignments: Object.fromEntries(goals.map(({ id, projectId }) => {
      const before = today.assignments?.[id];
      const notes = before?.scope.notes === true && !!before.notesWorkspace;
      return [id, {
        scope: { accounts: [], notes, memory: before?.scope.memory === true, projectId },
        ...(notes ? { notesWorkspace: before.notesWorkspace } : {}), ...(before?.evidence ? { evidence: before.evidence } : {}),
      }];
    })),
  };
}

// Today in a ZIP export: what was reported, what ran, the goals and the hours. No accounts, and nothing that could run.
import { isDeepStrictEqual } from "node:util";
import type { BackgroundGoal, TodaySource } from "../../shared/types.ts";
import { DataTransferError } from "../store/data-transfer-limits.ts";
import type { UserState } from "../store/db.ts";
import { archivedToday, recoverTodayAssignments, recoverTodayHistory } from "./policy.ts";
import { restoredToday } from "./restore.ts";
import { emptyToday, type TodayData, workspaceKey } from "./store.ts";

const BUILT_IN_NOTES = JSON.stringify(["builtin", ""]);
const MAX_ACTIVE_GOALS = 100;
const over = ({ status }: Pick<BackgroundGoal, "status">) => status === "completed" || status === "cancelled";
/** A link to a message still opens in Gmail without saying which connected account it came from. */
const withoutAccount = (source: TodaySource): TodaySource => source.gmail ? { ...source, gmail: { ...source.gmail, accountId: "restored" } } : source;

export function exportToday(state: UserState) {
  if (!state.today) return undefined;
  const data = restoredToday(state.today);
  const chats = new Set(state.chats.map(chat => chat.id));
  data.runs = data.runs.filter(run => chats.has(run.chatId));
  // The same checks as when the app starts, so nothing goes in that could not come back.
  recoverTodayHistory(data);
  recoverTodayAssignments(data);
  return archivedToday.parse({
    settings: data.settings, runs: data.runs,
    items: data.items.map(item => ({ ...item, sources: item.sources.map(withoutAccount) })),
    goals: data.goals.map(({ lastChatId, ...goal }) => {
      const assignment = data.assignments[goal.id];
      return {
        ...goal, ...(lastChatId && chats.has(lastChatId) ? { lastChatId } : {}), ...(goal.sources ? { sources: goal.sources.map(withoutAccount) } : {}),
        // The notes of an Obsidian vault are not in the export, so a goal may not look for them in other notes.
        notes: assignment?.scope.notes === true && assignment.notesWorkspace === BUILT_IN_NOTES, memory: assignment?.scope.memory === true,
      };
    }),
  });
}

interface Moved { chat: (id: unknown) => string | undefined; project: (id: string | null) => string | null }

/** Adds what is not here yet. The hours are used only when Today was never set up on this computer. */
export function planTodayImport(state: UserState, raw: unknown, to: Moved): { today?: TodayData; goals: number; skipped: number } {
  if (raw === undefined) return { goals: 0, skipped: 0 };
  const parsed = archivedToday.safeParse(raw);
  const refuse = (): never => { throw new DataTransferError("The archive contains Today entries that can't be read.", 422); };
  if (!parsed.success) return refuse();
  const current = state.today ?? emptyToday(), saved = parsed.data;
  const chat = (id: string) => to.chat(id) ?? refuse();
  const news = <T extends { id: string }>(rows: readonly T[], here: readonly { id: string }[]) => {
    const known = new Set(here.map(({ id }) => id));
    return rows.filter(({ id }) => !known.has(id) && known.add(id));
  };
  const sources = (rows: readonly TodaySource[]) => rows.map(source => ({ ...source, chatId: chat(source.chatId) }));
  const runs = news(saved.runs, current.runs).map(run => ({ ...run, chatId: chat(run.chatId), projectId: to.project(run.projectId) }));
  const items = news(saved.items, current.items).map(item => ({ ...item, chatId: chat(item.chatId), projectId: to.project(item.projectId), sources: sources(item.sources) }));
  const notesHere = workspaceKey(state) === BUILT_IN_NOTES;
  const added = news(saved.goals, current.goals).map(({ notes, memory, lastChatId, sources: from, ...goal }) => ({
    goal: {
      ...goal, projectId: to.project(goal.projectId), status: over(goal) ? goal.status : "paused",
      ...(lastChatId ? { lastChatId: chat(lastChatId) } : {}), ...(from ? { sources: sources(from.filter(source => to.chat(source.chatId))) } : {}),
    } satisfies BackgroundGoal,
    notes: notes && notesHere, memory,
  }));
  const goals = [...added.map(({ goal }) => goal), ...current.goals];
  if (goals.filter(goal => !over(goal)).length > MAX_ACTIVE_GOALS) throw new DataTransferError(`Restoring these goals would exceed the limit of ${MAX_ACTIVE_GOALS}.`, 413);
  const fresh = isDeepStrictEqual(current.settings, emptyToday().settings);
  if (!runs.length && !items.length && !added.length && !fresh) return { goals: 0, skipped: saved.goals.length };
  const today: TodayData = {
    ...current, revision: current.revision + 1, settings: fresh ? { ...current.settings, ...saved.settings } : current.settings,
    runs: [...runs, ...current.runs].sort((a, b) => b.startedAt - a.startedAt), items: [...items, ...current.items].sort((a, b) => b.createdAt - a.createdAt), goals,
    assignments: {
      ...current.assignments,
      ...Object.fromEntries(added.map(({ goal, notes, memory }) => [goal.id, {
        scope: { accounts: [], notes, memory, projectId: goal.projectId }, ...(notes ? { notesWorkspace: BUILT_IN_NOTES } : {}),
        // Nobody can tell anymore what these words were copied from.
        evidence: { tokens: [], sources: [], metadata: [], incomplete: true, untrusted: true },
      }])),
    },
  };
  const checked = { ...today };
  recoverTodayHistory(checked);
  recoverTodayAssignments(checked);
  if (checked.runs.length !== today.runs.length || checked.items.length !== today.items.length || checked.goals.length !== goals.length) refuse();
  return { today, goals: added.length, skipped: saved.goals.length - added.length };
}

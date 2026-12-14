import { z } from "zod";
import { isRecord } from "../../shared/record.ts";
import { newId, type UserState } from "../store/db.ts";

// A saved trace may contain truncated previews. Only use complete rows from a
// successfully accepted report, never text parsed from an email or a model reply.
const topic = z.object({
  kind: z.literal("brief"), title: z.string().min(1).max(140), detail: z.string().min(1).max(1024),
  draft: z.string().min(1).max(1024).optional(), sourceIds: z.array(z.string().min(1)).min(1).max(12),
  dueAt: z.undefined().optional(),
});

/** Older versions kept the first title and draft, but the last detail and citations. */
export function recoverBriefTopics(state: UserState, data: NonNullable<UserState["today"]>) {
  const runs = new Map(data.runs.map(run => [run.chatId, run]));
  return data.items.flatMap(item => {
    if (item.kind !== "brief" || item.dueAt || item.goalId) return [item];
    const run = runs.get(item.chatId);
    if (run?.status !== "done" || run.projectId !== item.projectId || run.goalId) return [item];
    const messages = state.messages[item.chatId];
    if (!Array.isArray(messages)) return [item];
    const reports = messages.flatMap(message =>
      message?.role === "assistant" && message.chatId === item.chatId && Array.isArray(message.parts) ? message.parts.flatMap(part =>
        part?.type === "activity" && part.tool === "today_report" && part.status === "done" ? [part.trace?.args] : []) : []);
    const [report] = reports;
    if (reports.length !== 1 || !isRecord(report) || !Array.isArray(report.items) || report.items.length > 12) return [item];
    const parsed = z.array(topic).safeParse(report.items.filter(row => isRecord(row) && row.kind === "brief"));
    if (!parsed.success) return [item];
    const rows = parsed.data;
    const last = rows.at(-1);
    if (!last || last.detail !== item.detail || last.sourceIds.length !== item.sources.length ||
        rows.filter(row => row.detail === item.detail).length !== 1) return [item];
    const corrected = { ...item, title: last.title, draft: last.draft };
    // On a cross-run overwrite only the surviving report can be verified.
    const [first] = rows;
    if (rows.length === 1 || !first || first.title !== item.title || first.draft !== item.draft) return [corrected];
    // Earlier source tokens expired with the run. Preserve the activity link
    // without assigning the last email's identity to any of the other topics.
    return [...rows.slice(0, -1).map(row => ({
      ...item, id: newId("item"), title: row.title, detail: row.detail, draft: row.draft, sources: [],
    })), corrected];
  });
}

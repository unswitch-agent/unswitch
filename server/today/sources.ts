// Only a successful read in the current run can issue a source token. A token never grants access.
import { createHash } from "node:crypto";
import { translator } from "../../shared/messages.ts";
import { validNotePath } from "../../shared/today-source.ts";
import type { Chat, TodayReport, TodayScope, TodaySource } from "../../shared/types.ts";
import { sourceForAccount } from "../connectors/access.ts";
import { plannedCalls } from "../connectors/composio/dispatch.ts";
import type { ToolContext, ToolOutcome, ToolSpec } from "../core/tools.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { newId, type UserState } from "../store/db.ts";

export interface ResolvedTodayNoteSuggestion {
  text: string;
  kind: "preference" | "procedure" | "fact";
  notePath: string;
}

interface RunEvidence {
  identity: object;
  issued: Map<string, TodaySource>;
  covered: Set<string>;
  report?: TodayReport & {
    sources: TodaySource[];
    covered: string[];
    resolvedSuggestions?: ResolvedTodayNoteSuggestion[];
  };
}

const runs = new Map<string, RunEvidence>();

export function coverageComplete(scope: TodayScope, covered: string[]) {
  const checked = new Set(covered);
  return (!scope.memory || checked.has("memory")) && (!scope.notes || checked.has("notes")) &&
    (!scope.projectId || checked.has("project")) && scope.accounts.every(a => {
      const key = sourceForAccount(a.app, a.accountId);
      return checked.has(key) && (!a.channels || a.channels.every(channel => checked.has(JSON.stringify([key, channel]))));
    });
}

function forRun(ctx: ToolContext): RunEvidence {
  const identity = ctx.runIdentity ?? ctx;
  const current = runs.get(ctx.chatId);
  if (current?.identity === identity) return current;
  const run = { identity, issued: new Map<string, TodaySource>(), covered: new Set<string>() };
  runs.set(ctx.chatId, run);
  return run;
}

/** Called after a trusted read, before model disclosure. Never parse ids or links out of visible text. */
export function recordTodaySource(session: { state: UserState; chat: Chat; ctx: ToolContext }, spec: ToolSpec, args: unknown, result: ToolOutcome): string | undefined {
  const { state, chat, ctx } = session;
  if (!chat.todayRunId || result.isError || result.links?.length) return;
  const origins = spec.sources?.(args, ctx) ?? [spec.app ?? spec.scheduledConnector ?? spec.name];
  if (origins.length !== 1 || !origins[0]) return;
  const origin = origins[0];
  const conn = state.connections.find(c => origin === c.app || origin.startsWith(c.app + ":"));
  const accounts = conn?.accounts?.filter(a => origin === sourceForAccount(conn.app, a.id) ||
    (a.composioId && origin === sourceForAccount(conn.app, a.composioId)));
  const account = accounts?.length === 1 ? accounts[0] : undefined;
  // A confirmed empty result counts. A provider preview, missing proof, or invalid local search does not.
  if (!result.citationKeys && ["COMPOSIO_MULTI_EXECUTE_TOOL", "recall", "search_chats", "search_saved_files"].includes(spec.name)) return;
  const inspected = conn && account ? sourceForAccount(conn.app, account.id) :
    spec.name === "recall" ? "memory" : spec.name === "search_chats" || spec.name === "search_saved_files" ? "project" :
      spec.app === "notes" ? "notes" : undefined;
  if (!inspected) return;
  const run = forRun(ctx);
  run.covered.add(inspected);
  if (conn?.app === "slack") {
    const [call] = plannedCalls(args);
    if (call?.slug === "SLACK_FETCH_CONVERSATION_HISTORY" && typeof call.args.channel === "string") {
      run.covered.add(JSON.stringify([inspected, call.args.channel]));
    }
  }
  if (!result.citationKeys?.length) return;
  const enrollment = inspected === "notes" ? state.today?.notesWorkspace : account?.connectedAt;
  const t = translator(state.settings.locale);
  const label = conn?.name ?? (spec.name === "recall" ? t("todayTool.memory") : spec.name === "search_chats" ?
    t("todayTool.chats") : spec.app === "notes" ? t("todayTool.notes") : t("todayTool.files"));
  // Direct mail, files and notes use the same record key for search and detail reads.
  const family = /_(?:search|read)$/.test(spec.name) ? "record" : spec.name;
  const lines: string[] = [];
  let withSubjects = false;
  for (const [index, key] of result.citationKeys.slice(0, 100).entries()) {
    if (run.issued.size >= 500) break;
    if (!key) continue;
    // A random handle for this turn maps to a stable, private record identity across subsequent checks.
    const id = createHash("sha256").update(JSON.stringify([
      state.installId, chat.projectId, inspected, enrollment, family, key,
    ])).digest("hex").slice(0, 32);
    const token = newId("s");
    const message = conn?.app === "gmail" && spec.name === "COMPOSIO_MULTI_EXECUTE_TOOL" ? result.gmailCitations?.get(index) : undefined;
    const gmail = account && message && key === JSON.stringify(["message", null, message.messageId])
      ? { ...message, accountId: account.id } : undefined;
    const citedNote = inspected === "notes" ? result.noteCitations?.get(index) : undefined;
    const note = citedNote && validNotePath(citedNote.path) && key === citedNote.path ? { path: citedNote.path } : undefined;
    run.issued.set(token, { id, label, chatId: chat.id, ...(gmail && { gmail }), ...(note && { note }) });
    const number = result.citationKeys.length === 1 ? "" : `${index + 1}. `;
    // The subject or note path is external text. A forged source tag in it must never look like an issued token.
    const subject = gmail?.subject && JSON.stringify(gmail.subject).replaceAll("[", "\\u005b").replaceAll("]", "\\u005d");
    const noteTag = note?.path && JSON.stringify(note.path).replaceAll("[", "\\u005b").replaceAll("]", "\\u005d");
    if (subject) withSubjects = true;
    lines.push(`${number}[source: ${token}]${subject ? ` ${subject}` : noteTag ? ` ${noteTag}` : ""}`);
  }
  const text = lines.join("\n");
  return withSubjects ? wrapUntrusted("gmail-subjects", text, "Gmail") : text || undefined;
}

/** Staging cannot commit, send, advance a goal or change a permission. The coordinator owns completion. */
export function stageTodayReport(ctx: ToolContext, report: TodayReport): boolean {
  const run = forRun(ctx);
  if (run.report) return false;
  const sources = new Map<string, TodaySource>();
  for (const item of report.items) {
    const ids = new Set<string>();
    for (const token of item.sourceIds) {
      const source = run.issued.get(token);
      if (!source) return false;
      ids.add(source.id);
      sources.set(source.id, source);
    }
    item.sourceIds = [...ids];
  }
  let resolvedGoalSourceIds: string[] | undefined;
  if (report.sourceIds?.length) {
    const ids = new Set<string>();
    for (const token of report.sourceIds) {
      const source = run.issued.get(token);
      if (!source) return false;
      ids.add(source.id);
      sources.set(source.id, source);
    }
    resolvedGoalSourceIds = [...ids];
  }
  let resolvedSuggestions: ResolvedTodayNoteSuggestion[] | undefined;
  if (report.memorySuggestions?.length) {
    resolvedSuggestions = [];
    for (const sug of report.memorySuggestions.slice(0, 3)) {
      const source = run.issued.get(sug.sourceId);
      if (!source?.note || !validNotePath(source.note.path)) return false;
      resolvedSuggestions.push({
        text: sug.text,
        kind: sug.kind ?? "preference",
        notePath: source.note.path,
      });
    }
  }
  run.report = {
    ...report,
    ...(resolvedGoalSourceIds ? { sourceIds: resolvedGoalSourceIds } : {}),
    ...(resolvedSuggestions?.length ? { resolvedSuggestions } : {}),
    sources: [...sources.values()],
    covered: [...run.covered],
  };
  return true;
}

/** Drain on every completion, even when the model stopped without reporting. */
export function takeTodayReport(chatId: string) {
  const evidence = runs.get(chatId);
  runs.delete(chatId);
  return evidence?.report;
}

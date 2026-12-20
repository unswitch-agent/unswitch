// Interactive tools propose one goal at a time. A background run can only stage a sourced report.
import { arr, compile, int, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import { z } from "zod";
import { translator } from "../../shared/messages.ts";
import { isRecord } from "../../shared/record.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import type { BackgroundGoal, TodayAccount, TodayGoalInput, TodayReport, TodayScope } from "../../shared/types.ts";
import { registerToolProvider, type Review, type ToolContext, type ToolSpec } from "../core/tools.ts";
import { chatExcerpt, copiedEvidence } from "../disclosure/model-transfer.ts";
import { resolveBackgroundModel } from "../engine/background-model.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { user, type UserState } from "../store/db.ts";
import { selectedAccount, selectedScope, validateGoal } from "./policy.ts";
import { normalizeTopicText } from "./feed.ts";
import { stageTodayReport } from "./sources.ts";
import { changeGoal, createGoal, liveTodayScope, scopeCurrent, todayView, workspaceKey } from "./store.ts";

export { takeTodayReport } from "./sources.ts";

const instant = str({ description: "ISO 8601 timestamp including time and UTC offset or Z.", maxLength: 48 });
const validInstant = z.iso.datetime({ offset: true });
const nonempty = (maxLength: number) => str({ maxLength, pattern: "\\S" });

const reportParameters = obj({
  items: arr(obj({
    kind: oneOf(["brief", "decision", "meeting", "follow-up", "completed"]),
    title: nonempty(140),
    detail: nonempty(2000),
    draft: opt(nonempty(8000)),
    dueAt: opt(instant),
    sourceIds: arr(str({ description: "Use only the opaque s_… part of a [source: s_…] tag issued this run." }),
      { minItems: 1, maxItems: 12, uniqueItems: true }),
  }), { maxItems: 12 }),
  progress: opt(nonempty(2000)),
  nextStep: opt(nonempty(240)),
  sourceIds: opt(arr(str({ description: "For goals: opaque s_… tokens of sources (such as notes) cited in progress or nextStep." }),
    { maxItems: 12, uniqueItems: true })),
  memorySuggestions: opt(arr(obj({
    text: nonempty(280),
    kind: opt(oneOf(["preference", "procedure", "fact"])),
    sourceId: str({ description: "Opaque s_… token from a note read in this run." }),
  }), { maxItems: 3 })),
  completedSteps: opt(int({ minimum: 0, maximum: 12 })),
  outcome: opt(oneOf(["waiting", "needs-input", "review", "completed"])),
});
const reportValidator = compile(reportParameters);

function parseReport(raw: unknown, goal?: BackgroundGoal): TodayReport | undefined {
  const parsed = reportValidator.validate(raw);
  if (!parsed.ok) return;
  const { items, progress, nextStep, sourceIds, memorySuggestions, completedSteps, outcome } = parsed.value;
  if (goal) {
    if (!outcome || !progress || completedSteps === undefined ||
        completedSteps < goal.completedSteps || completedSteps > goal.steps.length) return;
    if (outcome === "completed" && (completedSteps !== goal.steps.length || (goal.action && goal.actionStatus !== "confirmed"))) return;
  } else if (outcome || progress || nextStep || sourceIds?.length || completedSteps !== undefined) return;
  const report: TodayReport = { items: [], progress, nextStep, sourceIds, memorySuggestions, completedSteps, outcome };
  for (const { dueAt, ...item } of items) {
    if (dueAt !== undefined && !validInstant.safeParse(dueAt).success) return;
    if (item.kind === "meeting" && !dueAt) return;
    report.items.push({ ...item, dueAt: dueAt ? Date.parse(dueAt) : undefined });
  }
  return report;
}

export function todayReportTool(userId: string): ToolSpec {
  const t = translator(user(userId).settings.locale);
  return {
    name: "today_report", scheduledConnector: "today",
    label: t("todayTool.report"), running: () => t("todayTool.report"),
    readsPrivateData: false, readsUntrustedExternal: false,
    description: "Call exactly once at the end. Report verified updates in the user's language, most important first. One topic per item. Combine multiple messages or notes about the same task or thread into one item instead of duplicating existing Today items or goals. Its title, detail and optional draft must refer to the same cited records. Separate unrelated emails. Meetings need dueAt. Use items: [] if there are no new sourced items. Only for a goal, include progress, concise one-line nextStep, optional cited sourceIds, completedSteps and outcome. Use memorySuggestions sparingly only for lasting preferences or facts spotted inside a read note (never duplicate whole notes). Report completed only if every step and assigned action succeeded.",
    parameters: reportParameters,
    run: (raw: unknown, ctx) => {
      const state = user(userId);
      const chat = state.chats.find(c => c.id === ctx.chatId);
      if (ctx.userId !== userId || !ctx.scheduled || !chat || !liveTodayScope(state, chat)) throw new Error(t("today.scope"));
      const goal = state.today?.goals.find(g => g.lastChatId === chat.id);
      const report = parseReport(raw, goal);
      if (!report || !stageTodayReport(ctx, report)) throw new Error(t("todayTool.retry"));
      return { text: t("todayTool.recorded"), summary: t("todayTool.recorded") };
    },
  };
}

const createParameters = obj({
  objective: nonempty(4000),
  steps: arr(nonempty(300), { maxItems: 12 }),
  deadline: opt(instant),
  action: opt(obj({
    kind: oneOf(["send", "write"]),
    app: oneOf(["gmail", "outlook", "icloud-mail", "yahoo-mail", "proton-mail", "imap-mail", "notes"]),
    accountId: opt(str({ description: "For email only. Exact selected accountId from today_list." })),
    target: str({ description: "One explicit email recipient or a relative Markdown note path." }),
  })),
});
const updateParameters = obj({
  id: str({ description: "Exact goal id from today_list." }),
  command: oneOf(["pause", "resume", "steer", "cancel", "complete"]),
  instruction: opt(str({ description: "Only for steer. Additional instructions for the confirmed goal.", maxLength: 4000 })),
});
const creation = compile(createParameters);
const update = compile(updateParameters);
type GoalUpdate = Static<typeof updateParameters>;

function interactive(state: UserState, ctx: ToolContext) {
  const t = translator(state.settings.locale);
  const chat = state.chats.find(c => c.id === ctx.chatId);
  if (!chat || chat.scheduledTaskId || chat.todayRunId || chat.projectId !== ctx.projectId) {
    throw new Error(t("todayTool.manual"));
  }
  const data = state.today;
  if (!data?.settings.enabled || data.settings.paused) throw new Error(t("todayTool.disabled"));
  if (ctx.projectId && (!data.settings.projectIds.includes(ctx.projectId) || !state.projects.some(p => p.id === ctx.projectId))) {
    throw new Error(t("todayTool.select"));
  }
  return data;
}

function accountLabel(state: UserState, selected: TodayAccount) {
  const account = selectedAccount(state, selected);
  const name = state.connections.find(c => c.app === selected.app)?.name ?? selected.app;
  const label = account ? [account.alias, account.label].filter(Boolean).join(" · ") : selected.accountId;
  return [name, label, selected.channels?.join(", ")].filter(Boolean).join(" · ");
}

function listToday(state: UserState, ctx: ToolContext, id?: string) {
  const data = interactive(state, ctx);
  const t = translator(state.settings.locale);
  if (ctx.scheduled) throw new Error(t("todayTool.manual"));
  const now = Date.now();
  const { items, goals } = todayView(state);
  const evidence: Parameters<typeof copiedEvidence>[0] = [];
  const selectedGoals = goals.filter(g => g.projectId === ctx.projectId &&
    (id ? g.id === id : g.status !== "cancelled" && g.status !== "completed")).slice(0, 25);
  if (id && !selectedGoals.length) throw new Error(t("todayTool.missing"));
  const summaries = selectedGoals.map(goal => {
    const info = {
      id: goal.id, objective: id ? goal.objective : goal.objective.slice(0, 240), status: goal.status,
      progress: id ? goal.progress : goal.progress.slice(0, 240), steps: id ? goal.steps : undefined,
      completedSteps: goal.completedSteps, deadline: goal.deadline ? new Date(goal.deadline).toISOString() : undefined,
      action: id && goal.action ? {
        kind: goal.action.kind, target: goal.action.target, app: goal.action.app, accountId: goal.action.accountId,
      } : undefined, actionStatus: goal.actionStatus,
    };
    const source = data.assignments[goal.id]?.evidence;
    evidence.push({ text: JSON.stringify(info), tokens: source?.tokens, incomplete: source?.incomplete ?? false });
    return info;
  });
  const recent = items.filter(i => i.projectId === ctx.projectId && i.status === "open" &&
    (i.snoozedUntil ?? 0) <= now && (!id || id === i.goalId)).slice(0, 20).map(item => {
    const info = {
      kind: item.kind, title: item.title, detail: item.detail.slice(0, 600),
      dueAt: item.dueAt ? new Date(item.dueAt).toISOString() : undefined,
      checkedAt: new Date(item.updatedAt).toISOString(), sources: item.sources.map(source => source.label),
    };
    const text = JSON.stringify(info);
    const chat = state.chats.find(c => c.id === item.chatId && c.projectId === ctx.projectId);
    evidence.push(chat ? chatExcerpt(state, chat, text) : { text, incomplete: true });
    return info;
  });
  const accounts = data.settings.accounts.filter(a => selectedAccount(state, a)).map(a => ({
    app: a.app, accountId: a.accountId, label: accountLabel(state, a),
  }));
  const text = JSON.stringify({ paused: data.settings.paused, accounts, notes: data.settings.notes, goals: summaries, items: recent });
  return { text: wrapUntrusted("today", text, "Today"), summary: t("todayTool.list"), copiedEvidence: copiedEvidence(evidence) };
}

interface Proposal {
  goal: TodayGoalInput;
  scope: TodayScope;
  change?: GoalUpdate;
}

class DuplicateGoalError extends Error {}

function propose(state: UserState, ctx: ToolContext, raw: unknown, editing: boolean): Proposal {
  const data = interactive(state, ctx);
  const t = translator(state.settings.locale);
  const invalid = new Error(t("todayTool.invalid"));
  if (!editing) {
    const input = creation.validate(raw);
    if (!input.ok || (input.value.deadline !== undefined && !validInstant.safeParse(input.value.deadline).success)) throw invalid;
    const deadline = input.value.deadline ? Date.parse(input.value.deadline) : undefined;
    const scope = selectedScope(data.settings, ctx.projectId);
    if (!scopeCurrent(state, scope)) throw new Error(t("todayTool.changed"));
    let validated: TodayGoalInput;
    try {
      validated = validateGoal({ ...input.value, projectId: ctx.projectId, deadline }, data.settings, Date.now());
    } catch {
      throw invalid;
    }
    const normObjective = normalizeTopicText(validated.objective);
    if (normObjective) {
      const duplicate = data.goals.find(g =>
        g.projectId === ctx.projectId &&
        !["completed", "cancelled"].includes(g.status) &&
        normalizeTopicText(g.objective) === normObjective,
      );
      if (duplicate) throw new DuplicateGoalError(t("todayTool.duplicate", { id: duplicate.id }));
    }
    return { scope, goal: validated };
  }
  const parsed = update.validate(raw);
  if (!parsed.ok) throw invalid;
  const change = parsed.value;
  const goal = data.goals.find(g => g.projectId === ctx.projectId && g.id === change.id);
  const scope = data.assignments[change.id]?.scope;
  if (!goal || !scope || ["cancelled", "completed"].includes(goal.status)) throw new Error(t("todayTool.missing"));
  if (change.command === "resume" && (goal.status === "working" || goal.status === "queued")) throw invalid;
  if (change.command === "steer" ? !change.instruction?.trim() || goal.objective.length + change.instruction.trim().length >= 4000 :
    change.instruction !== undefined) throw invalid;
  if (change.command === "steer" || change.command === "resume") {
    if (!scopeCurrent(state, scope, data.assignments[change.id]) || goal.actionStatus === "uncertain" || goal.actionStatus === "pending" ||
        (goal.deadline && goal.deadline <= Date.now())) throw new Error(t("todayTool.changed"));
  }
  return { goal, scope, change };
}

function approval(state: UserState, ctx: ToolContext, { goal, scope, change }: Proposal): Review {
  const t = translator(state.settings.locale);
  const { settings } = todayView(state);
  const project = state.projects.find(p => p.id === ctx.projectId);
  const sources = scope.accounts.map(account => accountLabel(state, account));
  if (scope.notes) sources.push(t("todayTool.notes"));
  if (scope.memory) sources.push(t("todayTool.memory"));
  if (project) sources.push(t("todayTool.chats"));
  const assigned = goal.action;
  const selected = scope.accounts.find(a => a.accountId === assigned?.accountId && a.app === assigned?.app);
  const action = !assigned ? t("todayTool.none") :
    assigned.kind === "send" && selected ? t("todayTool.send", { target: assigned.target, account: accountLabel(state, selected) }) :
      t("todayTool.write", { target: assigned.target });
  const defaultModel = state.settings.defaultModel;
  const model = settings.model ?? (defaultModel && resolveBackgroundModel(state, defaultModel));
  return {
    outcome: "ask",
    request: {
      kind: "write", app: "today", title: t(`todayTool.${change?.command ?? "create"}`),
      fields: [
        { label: t("schedule.project"), value: project?.name ?? t("schedule.main"), source: "server" },
        { label: t("todayTool.sources"), value: sources.join("\n") || t("todayTool.none"), source: "server" },
        { label: t("todayTool.changes"), value: action, source: "argument" },
        { label: t("todayTool.timing"), value: t("todayTool.cadence", { minutes: settings.intervalMinutes }), source: "server" },
        { label: t("schedule.model"), value: model ? model.provider + " / " + model.id : t("schedule.defaultModel"), source: "server" },
        ...(goal.deadline ? [{ label: t("todayTool.deadline"), value: new Date(goal.deadline).toLocaleString(state.settings.locale) }] : []),
        ...(goal.steps.length ? [{ label: t("todayTool.steps"), value: goal.steps.map((s, i) => `${i + 1}. ${s}`).join("\n") }] : []),
        ...(change?.instruction ? [{ label: t("todayTool.instructions"), value: change.instruction }] : []),
        ...(ctx.privateDataRead ? [{ label: t("schedule.privacy"), value: t("todayTool.private"), source: "server" as const }] : []),
      ],
      body: goal.objective,
      ...jsonDetails({ goal, change, scope, model }),
      noAlways: true, oneTimeReason: "today-goal",
    },
  };
}

function mutation(userId: string, editing: boolean): ToolSpec {
  const t = translator(user(userId).settings.locale);
  const label = editing ? t("todayTool.update") : t("todayTool.start");
  const target = (raw: unknown, ctx: ToolContext) => {
    const state = user(userId);
    const data = interactive(state, ctx);
    const goalId = editing && isRecord(raw) && typeof raw.id === "string" ? raw.id : undefined;
    const goal = goalId ? data.goals.find(g => g.projectId === ctx.projectId && g.id === goalId) : undefined;
    const assignment = goal ? data.assignments[goal.id] : undefined;
    const scopeAccounts = editing && assignment ? assignment.scope.accounts : data.settings.accounts;
    const resolvedAccounts = scopeAccounts.map(a => {
      const conn = state.connections.find(c => c.app === a.app);
      const acc = selectedAccount(state, a);
      return acc
        ? [a.app, a.accountId, a.connectedAt ?? null, a.channels ?? null, conn?.name ?? null, acc.connectedAt ?? null, acc.composioId ?? null, acc.label ?? null, acc.alias ?? null]
        : null;
    });
    const defaultModel = state.settings.defaultModel;
    const resolvedModel = data.settings.model ?? (defaultModel ? resolveBackgroundModel(state, defaultModel) : null);
    const projectName = ctx.projectId ? state.projects.find(p => p.id === ctx.projectId)?.name ?? null : null;
    return JSON.stringify([
      data.settings, data.notesWorkspace ?? null, workspaceKey(state), resolvedAccounts, projectName,
      defaultModel, state.settings.backgroundModelTier, resolvedModel,
      ctx.chatId, ctx.projectId,
      editing ? [goal ?? null, assignment ? { scope: assignment.scope, notesWorkspace: assignment.notesWorkspace ?? null } : null] : null,
      raw,
    ]);
  };
  return {
    name: editing ? "today_update_goal" : "today_create_goal",
    app: "today", label, running: () => label, live: true,
    readsPrivateData: false, readsUntrustedExternal: false,
    description: editing
      ? "Change one of this project's active Today goals from today_list. Use steer for additional instructions. Never change a confirmed destination. Always asks for approval."
      : "Delegate a genuinely new ongoing goal to Today in this project. Call today_list first to check active goals, open items, and accountId. Use today_update_goal instead of duplicating an existing goal. Provide a self-contained objective and steps. Only include an action when the user explicitly assigned the send or write and specified the destination. Always asks for approval.",
    parameters: editing ? updateParameters : createParameters,
    targetIdentity: target,
    review: (raw: unknown, ctx) => {
      try {
        const state = user(userId);
        return approval(state, ctx, propose(state, ctx, raw, editing));
      } catch (error) {
        if (error instanceof DuplicateGoalError) {
          return { outcome: "refuse", retryable: true, reason: error.message };
        }
        return { outcome: "refuse", reason: error instanceof Error ? error.message : t("todayTool.invalid") };
      }
    },
    run: (raw: unknown, ctx) => {
      if (ctx.scheduled) throw new Error(t("todayTool.manual"));
      if (ctx.userId !== userId || ctx.reviewedTarget !== target(raw, ctx)) throw new Error(t("todayTool.changed"));
      const { goal, change } = propose(user(userId), ctx, raw, editing);
      const saved = change ? changeGoal(userId, change.id, change.command, change.instruction, ctx.chatId) : createGoal(userId, goal, ctx.chatId);
      const summary = change ? t("todayTool.updated") : t("todayTool.saved");
      return { text: `${summary} (${saved.id})`, summary };
    },
  };
}

export function buildTodayTools(userId: string): ToolSpec[] {
  const t = translator(user(userId).settings.locale);
  return [
    {
      name: "today_list", label: t("todayTool.list"), app: "today", live: true,
      readsPrivateData: true, readsUntrustedExternal: true,
      description: "Read Today’s current brief, upcoming meetings, decisions, goals and selected accounts for this project. Set id for one goal’s full plan. Respect checkedAt and gaps in coverage. Never read private drafts aloud.",
      parameters: obj({ id: opt(str()) }),
      running: () => t("todayTool.list"),
      run: (args, ctx) => listToday(user(userId), ctx, args.id),
    },
    mutation(userId, false), mutation(userId, true),
  ];
}

registerToolProvider({
  id: "today",
  tools: ({ userId, scheduled }) => {
    const settings = user(userId).today?.settings;
    return !scheduled && settings?.enabled && !settings.paused ? buildTodayTools(userId) : [];
  },
});

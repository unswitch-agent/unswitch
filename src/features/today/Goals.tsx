import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { Check, Circle, FileText, MessagesSquare, MoreHorizontal, Pause, Play, RefreshCw, Send, Trash2 } from "lucide-react";
import type { BackgroundGoal, TodayAction, TodayGoalCommand, TodayGoalInput, TodaySettings } from "@shared/types";
import { formatAccountLabel } from "@shared/format";
import { normalizeRecipientEmail } from "@shared/mail-address";
import { validNotePath } from "@shared/today-source";
import {
  Button,
  buttonClass,
  Card,
  cn,
  Field,
  IconButton,
  Menu,
  MenuItem,
  MenuSeparator,
  Modal,
  Notice,
  Select,
  StatusPill,
  TextArea,
  TextInput,
} from "@/design/ui";
import { SaveMemoryChip } from "@/features/memory/SaveMemoryChip";
import { NoteChip } from "@/features/notes/NoteChip";
import { formatDateTimeLocal } from "@/features/schedules/ScheduleTaskModal";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { api } from "@/lib/api";
import { extractGoalNextStep } from "./goalPresentation";
import { canReviewGoal, type TodayActions } from "./useToday";

export function NewGoal({ settings, actions, onClose, projectId, delivery }: {
  delivery?: {runId:string;body:string};
  settings: TodaySettings; actions: TodayActions; onClose: () => void; projectId: string | null;
}) {
  const t = useT();
  const locale = useLocale();
  const apps = useApp(s => s.connections);
  const projects = useApp(s => s.projects).filter(p => settings.projectIds.includes(p.id));
  const [objective, setObjective] = useState(delivery ? t("job.objective") : "");
  const [subject,setSubject] = useState("");
  const [plan, setPlan] = useState("");
  const [project, setProject] = useState(projectId ?? "");
  const [due, setDue] = useState("");
  const [operation, setOperation] = useState("");
  const [target, setTarget] = useState("");
  const [review, setReview] = useState(false);
  const [sources] = useState(settings);
  const changed = JSON.stringify(sources) !== JSON.stringify(settings);
  const accounts = settings.accounts.flatMap(a => {
    const conn = apps.find(c => c.app === a.app);
    const account = conn?.accounts?.find(b => b.id === a.accountId && b.connectedAt === a.connectedAt && b.status === "active");
    if (!conn || !account) return [];
    return [{ key: JSON.stringify([a.app, a.accountId]), account: a, label: `${conn.name} · ${formatAccountLabel(account)}`, readOnly: conn.access === "read" }];
  });
  const mail = accounts.filter(({ account, readOnly }) => !readOnly && (!delivery || !["gmail","outlook"].includes(account.app)) && ["gmail", "outlook", "imap-mail", "icloud-mail", "yahoo-mail", "proton-mail"].includes(account.app));
  const sender = mail.find(a => a.key === operation);
  const destination = target.trim();
  const action: TodayAction | undefined = operation === "notes" && settings.notes
    ? { kind: "write", app: "notes", target: destination }
    : sender ? { kind: "send", app: sender.account.app, accountId: sender.account.accountId, target: destination,
      ...(delivery ? {reviewedDraft:{ ...delivery, subject:subject.trim() }} : {}) } : undefined;
  const steps = plan.split("\n").map(s => s.trim()).filter(Boolean);
  const deadline = due ? new Date(due).getTime() : undefined;
  const input: TodayGoalInput = { objective: objective.trim(), steps, projectId: project || null, deadline, action };
  const invalidSteps = steps.length > 12 || steps.some(s => s.length > 300);
  const invalidTime = deadline !== undefined && !(deadline > actions.now);
  const invalidDestination = operation && (!action || (sender ? !normalizeRecipientEmail(destination) :
    !/\.md$/i.test(destination) || /[\\:]/.test(destination) || destination.split("/").some(p => !p.trim() || p.trim().startsWith("."))));
  const valid = (!delivery || (!!sender && !!subject.trim())) && !changed && !!input.objective && !invalidTime && !invalidSteps && !invalidDestination && settings.accounts.length === accounts.length &&
    (!project || projects.some(p => p.id === project));
  const submit = async () => {
    if (!valid) return;
    if (!review) return setReview(true);
    if (await actions.change(() => api.createGoal(input, actions.revision))) onClose();
  };
  return (
    <Modal key={review ? "review" : "edit"} open onOpenChange={open => { if (!open && !actions.busy) onClose(); }} title={review ? t("today.confirmGoal") : t("today.newGoal")}
      footer={<>
        <Button variant="ghost" disabled={actions.busy} onClick={review ? () => setReview(false) : onClose}>{review ? t("common.back") : t("common.cancel")}</Button>
        <Button variant="primary" disabled={!valid} loading={actions.busy} onClick={submit}>{review ? t("today.start") : t("today.review")}</Button>
      </>}>
      <div className="space-y-4 text-sm [overflow-wrap:anywhere]">
        {delivery && <div>
          {review ? <strong>{subject}</strong> :
            <Field label={t("job.subject")} htmlFor="draft-subject">
              <TextInput id="draft-subject" maxLength={200} value={subject} onChange={e => setSubject(e.target.value)} />
            </Field>}
          <pre className="max-h-56 overflow-auto whitespace-pre-wrap">{delivery.body}</pre>
          {!mail.length && <Notice tone="warn">{t("job.noMail")}</Notice>}
        </div>}
        {review ? (
          <>
            <p className="whitespace-pre-wrap font-medium">{input.objective}</p>
            {!!steps.length && <ol className="list-decimal space-y-1 pl-5">{steps.map((s, i) => <li key={i}>{s}</li>)}</ol>}
            {deadline && <p>{t("today.due", { time: new Date(deadline).toLocaleString(locale) })}</p>}
            <div>
              <h3 className="mb-1 font-medium">{t("today.sources")}</h3>
              <ul className="list-disc space-y-1 pl-5 text-ink-2">
                {project && <li>{projects.find(p => p.id === project)?.name}</li>}
                {accounts.map(entry => <li key={entry.key}>{entry.label}{entry.account.channels?.length ? " · " + entry.account.channels.join(", ") : ""}</li>)}
                {settings.notes && <li>{t("nav.notes")}</li>}
                {settings.memory && <li>{t("nav.memory")}</li>}
              </ul>
            </div>
            {action ? (
              <Notice tone="warn" icon={sender ? <Send className="size-4" /> : <FileText className="size-4" />}
                title={sender ? t("today.from", { account: sender.label }) : t("today.write")}>
                <p className="mb-1 font-medium">{destination}</p>{t("today.actionHint")}
              </Notice>
            ) : <Notice>{t("today.draftOnly")}</Notice>}
          </>
        ) : (
          <>
            <Field label={t("today.objective")} htmlFor="goal-objective">
              <TextArea id="goal-objective" rows={3} autoFocus maxLength={4000} placeholder={t("today.goalExample")}
                value={objective} onChange={e => setObjective(e.target.value)} />
            </Field>
            <Field label={t("today.steps")} htmlFor="goal-steps" hint={t("today.stepsHint")} error={invalidSteps && t("today.stepsHint")}>
              <TextArea id="goal-steps" rows={3} value={plan} onChange={e => setPlan(e.target.value)} />
            </Field>
            {projects.length > 0 && <Field label={t("schedules.projectLabel")} htmlFor="goal-project" hint={t("today.goalSources")}>
              <Select id="goal-project" value={project} onChange={setProject}>
                <option value="">{t("today.general")}</option>
                {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
            </Field>}
            <Field label={t("today.deadline")} htmlFor="goal-deadline" error={invalidTime && t("today.deadlineError")}>
              <TextInput id="goal-deadline" type="datetime-local" min={formatDateTimeLocal(actions.now)} value={due} onChange={e => setDue(e.target.value)} />
            </Field>
            <Field label={t("today.action")} htmlFor="goal-action" hint={operation ? t("today.actionHint") : t("today.draftOnly")}>
              <Select id="goal-action" value={operation} onChange={value => { setOperation(value); setTarget(""); }}>
                <option value="">{t(delivery ? "job.sender" : "today.prepare")}</option>
                {!delivery && settings.notes && <option value="notes">{t("today.write")}</option>}
                {mail.map(a => <option key={a.key} value={a.key}>{t("today.from", { account: a.label })}</option>)}
              </Select>
            </Field>
            {operation && (
              <Field label={sender ? t("today.recipient") : t("today.path")} htmlFor="goal-target"
                error={destination && invalidDestination && t("today.targetError")}>
                <TextInput id="goal-target" value={target} autoComplete="off" maxLength={512}
                  type={sender ? "email" : "text"} onChange={e => setTarget(e.target.value)} />
              </Field>
            )}
          </>
        )}
        {(changed || accounts.length !== settings.accounts.length) && <Notice tone="warn">{t("today.goalConflict")}</Notice>}
      </div>
    </Modal>
  );
}

export function GoalCard({ goal, actions, paused, onDelete }: { goal: BackgroundGoal; actions: TodayActions; paused: boolean; onDelete?: () => void }) {
  const t = useT();
  const locale = useLocale();
  const navigate = useNavigate();
  const project = useApp(s => s.projects.find(p => p.id === goal.projectId));
  const artifacts = useApp(s => s.artifacts);
  const memorySuggestions = useApp(s => s.memorySuggestions);
  const status = goal.status;
  const finished = status === "completed" || status === "cancelled";
  const locked = goal.actionStatus === "pending" || goal.actionStatus === "uncertain";
  const canContinue = !paused && !locked && status !== "overdue" && (!goal.deadline || goal.deadline > actions.now);
  const running = status === "working" || status === "queued";
  const reviewable = !paused && canReviewGoal(goal, actions.now);
  const openStartsReview = reviewable && ["needs-input", "review", "failed"].includes(status);
  const [dialog, setDialog] = useState<"steer" | "cancel">();
  const [instruction, setInstruction] = useState("");
  const command = async (cmd: TodayGoalCommand) => {
    if (await actions.change(() => api.updateGoal(goal.id, cmd, actions.revision, cmd === "steer" ? instruction : undefined))) {
      setDialog(undefined);
      setInstruction("");
    }
  };
  const remaining = 3999 - goal.objective.length;
  const nextStep = finished ? null : extractGoalNextStep(goal);
  const goalArtifacts = goal.lastChatId ? artifacts.filter(a => a.chatId === goal.lastChatId) : [];
  const notePaths = [...new Set((goal.sources ?? []).flatMap(s => s.note && validNotePath(s.note.path) ? [s.note.path] : []))];
  const noteSuggestions = memorySuggestions.filter(s =>
    goal.lastChatId && s.sourceChatId === goal.lastChatId && s.sourceNotePath && notePaths.includes(s.sourceNotePath));
  const hasResearchLog = Boolean(
    goal.steps.length > 0 ||
    goal.action ||
    goalArtifacts.length > 0 ||
    (goal.progress && goal.progress.trim() && (!nextStep || goal.progress.trim() !== nextStep || goal.progress.includes("\n"))),
  );
  const canShowPause = running || status === "waiting";
  const canShowResume = canContinue && (status === "paused" || status === "failed");
  const canShowSteer = canContinue && remaining > 0;
  const hasMenuTopItems = Boolean(
    (openStartsReview && goal.lastChatId) ||
    (!openStartsReview && reviewable) ||
    canShowSteer ||
    canShowPause ||
    canShowResume,
  );
  return (
    <Card className="min-w-0 space-y-3 p-4 text-sm [overflow-wrap:anywhere] sm:p-5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
        <StatusPill tone={running ? "accent" : finished ? "neutral" : status === "waiting" ? "ok" : "warn"}>{t(`today.goal.${status}`)}</StatusPill>
        {project && <span>{project.name}</span>}
        {goal.deadline && <span>{t("today.due", { time: new Date(goal.deadline).toLocaleString(locale) })}</span>}
      </div>
      <h3 className="font-medium whitespace-pre-wrap text-ink">{goal.objective}</h3>
      {nextStep && (
        <p className="line-clamp-1 text-sm text-ink-2">
          <span className="font-medium text-ink-3">{t("today.nextStep")}: </span>
          {nextStep}
        </p>
      )}
      {goal.actionStatus === "uncertain" && (
        <p className="text-xs font-medium text-warn">{t("today.action.uncertain")}</p>
      )}
      {(notePaths.length > 0 || noteSuggestions.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5" aria-label={t("nav.notes")}>
          {notePaths.map(path => <NoteChip key={path} path={path} />)}
          {noteSuggestions.map(suggestion => <SaveMemoryChip key={suggestion.id} suggestion={suggestion} />)}
        </div>
      )}
      {hasResearchLog && (
        <details className="rounded-xl bg-sunken/50 px-3 py-2">
          <summary className="cursor-pointer text-xs font-medium text-ink-2">
            {t("today.researchLog")}
            {goal.steps.length > 0 && ` · ${t("today.progress", { done: goal.completedSteps, total: goal.steps.length })}`}
          </summary>
          <div className="mt-2.5 space-y-2.5 text-sm">
            {goal.progress && <p className="whitespace-pre-wrap text-ink-2">{goal.progress}</p>}
            {!!goal.steps.length && (
              <ol className="space-y-1.5">{goal.steps.map((step, i) => (
                <li key={i} className="flex items-start gap-2 text-ink-2">
                  {i < goal.completedSteps ? <Check className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden /> : <Circle className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />}
                  {step}
                </li>
              ))}</ol>
            )}
            {goal.action && <p className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
              {goal.action.kind === "send" ? <Send aria-hidden className="size-3.5" /> : <FileText aria-hidden className="size-3.5" />}
              {goal.action.target}
              {goal.actionStatus && <span className={cn("font-medium", locked ? "text-warn" : "text-ok")}>{t(`today.action.${goal.actionStatus}`)}</span>}
            </p>}
            {goalArtifacts.map(a => (
              <button type="button" key={a.id} className="block text-left font-medium text-accent hover:underline" onClick={() => useApp.getState().set({ artifactId: a.id })}>
                {a.title}
              </button>
            ))}
          </div>
        </details>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {finished ? (
          <>
            {goal.lastChatId && (
              <Link className={buttonClass({ size: "sm" })} to={`/chat/${goal.lastChatId}`}>
                <MessagesSquare className="size-3.5" aria-hidden />
                {t("today.openInChat")}
              </Link>
            )}
            {onDelete && (
              <Button disabled={actions.busy} size="sm" variant="ghost" onClick={onDelete} icon={<Trash2 className="size-3.5" aria-hidden />}>
                {t("common.delete")}
              </Button>
            )}
          </>
        ) : (
          <>
            {openStartsReview ? (
              <Button disabled={actions.busy} size="sm" variant="soft" onClick={() => command("review")} icon={<MessagesSquare className="size-3.5" aria-hidden />}>
                {t("today.openInChat")}
              </Button>
            ) : goal.lastChatId ? (
              <Link className={buttonClass({ size: "sm" })} to={`/chat/${goal.lastChatId}`}>
                <MessagesSquare className="size-3.5" aria-hidden />
                {t("today.openInChat")}
              </Link>
            ) : (
              <Button disabled size="sm" variant="secondary" icon={<MessagesSquare className="size-3.5" aria-hidden />}>
                {t("today.openInChat")}
              </Button>
            )}
            <Button
              disabled={actions.busy || goal.actionStatus === "pending"}
              size="sm"
              variant="ghost"
              onClick={() => command("complete")}
              icon={<Check className="size-3.5" aria-hidden />}
            >
              {t("today.markDone")}
            </Button>
            <Menu
              align="end"
              trigger={
                <IconButton size="sm" label={t("today.goalActions")} disabled={actions.busy} tip={false} className="ml-auto">
                  <MoreHorizontal className="size-4" aria-hidden />
                </IconButton>
              }
            >
              {openStartsReview && goal.lastChatId && (
                <MenuItem icon={<MessagesSquare className="size-4" aria-hidden />} onSelect={() => navigate(`/chat/${goal.lastChatId}`)}>
                  {t("today.history")}
                </MenuItem>
              )}
              {!openStartsReview && reviewable && (
                <MenuItem icon={<RefreshCw className="size-4" aria-hidden />} hint={t("today.reviewHint")} onSelect={() => command("review")}>
                  {t("today.reviewChat")}
                </MenuItem>
              )}
              {canShowSteer && (
                <MenuItem onSelect={() => setDialog("steer")}>
                  {t("today.steer")}
                </MenuItem>
              )}
              {canShowPause && (
                <MenuItem icon={<Pause className="size-4" aria-hidden />} onSelect={() => command("pause")}>
                  {t("today.pause")}
                </MenuItem>
              )}
              {canShowResume && (
                <MenuItem icon={<Play className="size-4" aria-hidden />} onSelect={() => command("resume")}>
                  {t("today.resume")}
                </MenuItem>
              )}
              {hasMenuTopItems && <MenuSeparator />}
              <MenuItem danger onSelect={() => setDialog("cancel")}>
                {t("today.cancelGoal")}
              </MenuItem>
            </Menu>
          </>
        )}
      </div>
      {dialog && <Modal open onOpenChange={open => { if (!open) setDialog(undefined); }} title={dialog === "cancel" ? t("today.cancelGoal") : t("today.steer")}
        footer={<>
          <Button variant="ghost" disabled={actions.busy} onClick={() => setDialog(undefined)}>{t("common.back")}</Button>
          <Button loading={actions.busy} variant={dialog === "cancel" ? "danger" : "primary"} disabled={dialog === "steer" && (!instruction.trim() || !canContinue)}
            onClick={() => command(dialog)}>{dialog === "cancel" ? t("today.cancelGoal") : t("today.apply")}</Button>
        </>}>
        <p className="text-sm whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">{goal.objective}</p>
        {dialog === "steer" && <div className="mt-4">
          {goal.action && <Notice tone="warn" className="mb-3 [overflow-wrap:anywhere]">
            <p className="font-medium">{goal.action.target}</p>{t("today.actionHint")}
          </Notice>}
          <Field htmlFor="goal-instruction" label={t("today.instruction")} hint={t("today.steerHint")}>
            <TextArea autoFocus id="goal-instruction" rows={4} maxLength={remaining} value={instruction} onChange={e => setInstruction(e.target.value)} />
          </Field>
        </div>}
      </Modal>}
    </Card>
  );
}

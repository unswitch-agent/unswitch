import {
  Button,
  cn,
  EmptyState,
  IconButton,
  Modal,
  Page,
  StatusPill,
  Switch,
} from "@/design/ui";
import { api } from "@/lib/api";
import { ScheduleApprovalDetails } from "@/features/chat/ScheduleApprovalDetails";
import { relativeTime } from "@/lib/format";
import { type MessageKey, useLocale, useT } from "@/lib/i18n";
import { attempt, findModel, useApp } from "@/lib/store";
import {
  DEFAULT_SCHEDULE_TIMEOUT_MINUTES,
  resolveScheduleTimeoutMinutes,
  type ScheduledTask,
  type ScheduleSpec,
} from "@shared/types";
import {
  CalendarClock,
  Clock,
  Cpu,
  ExternalLink,
  FolderClosed,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import {
  buildScheduleFromDraft,
  DAY_KEYS,
  type DraftState,
  emptyDraft,
  ScheduleTaskModal,
} from "./ScheduleTaskModal";

function formatNextRun(ms: number | null, locale: string): string | null {
  if (!ms) return null;
  try {
    return new Date(ms).toLocaleString(locale, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return new Date(ms).toLocaleString();
  }
}

export function SchedulesPage() {
  const t = useT();
  const locale = useLocale();
  const navigate = useNavigate();
  const schedules = useApp((s) => s.schedules);
  const providers = useApp((s) => s.providers);
  const providerCatalogs = useApp((s) => s.providerCatalogs);
  const openrouterFreeModels = useApp((s) => s.openrouterFreeModels);
  const projects = useApp((s) => s.projects);

  const [editing, setEditing] = useState<{ mode: "create"; seed?: DraftState } | { mode: "edit"; task: ScheduledTask } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScheduledTask | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

  const scheduleSummary = (spec: ScheduleSpec): string => {
    switch (spec.kind) {
      case "daily":
        return t("schedules.summary.daily", { time: spec.time ?? "08:00" });
      case "weekdays":
        return t("schedules.summary.weekdays", { time: spec.time ?? "08:00" });
      case "weekly": {
        const days = (spec.daysOfWeek ?? [1]).map((d) => t(DAY_KEYS[d] ?? "schedules.day.1")).join(", ");
        return t("schedules.summary.weekly", { days, time: spec.time ?? "08:00" });
      }
      case "monthly":
        return t("schedules.summary.monthly", { day: spec.dayOfMonth ?? 1, time: spec.time ?? "08:00" });
      case "interval": {
        const mins = spec.intervalMinutes ?? 60;
        if (mins % 60 === 0) {
          const hrs = mins / 60;
          return hrs === 1 ? t("schedules.summary.hourly") : t("schedules.summary.everyHours", { count: hrs });
        }
        return t("schedules.summary.everyMinutes", { count: mins });
      }
      case "once":
        return t("schedules.summary.once", { when: formatNextRun(spec.runAt ?? null, locale) ?? "—" });
      case "cron":
        return t("schedules.summary.cron", { expr: spec.cron ?? "" });
    }
  };

  const openCreate = (seed?: Partial<DraftState>) => {
    setEditing({ mode: "create", seed: seed ? { ...emptyDraft(), ...seed } : undefined });
  };

  const openEdit = (task: ScheduledTask) => {
    setEditing({ mode: "edit", task });
  };

  const toggleEnabled = async (task: ScheduledTask, enabled: boolean) => {
    await attempt(() => api.updateSchedule(task.id, { enabled }), t("schedules.saveError"));
  };

  const runNow = async (task: ScheduledTask) => {
    setRunningId(task.id);
    const res = await attempt(() => api.runScheduleNow(task.id), t("schedules.runError"));
    setRunningId(null);
    if (res) {
      useApp.getState().toast(t("schedules.startedToast", { name: task.name }), "ok");
      navigate(`/chat/${res.chat.id}`);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    const res = await attempt(() => api.deleteSchedule(deleteTarget.id), t("schedules.deleteError"));
    setDeleting(false);
    if (res) {
      useApp.getState().toast(t("schedules.deletedToast"), "ok");
      setDeleteTarget(null);
    }
  };

  const templates: { titleKey: MessageKey; promptKey: MessageKey; seed: Partial<DraftState> }[] = [
    {
      titleKey: "schedules.tpl1Title",
      promptKey: "chat.example1Prompt",
      seed: { kind: "weekdays", time: "07:30" },
    },
    {
      titleKey: "schedules.tpl2Title",
      promptKey: "chat.example2Prompt",
      seed: { kind: "weekdays", time: "09:00" },
    },
    {
      titleKey: "schedules.tpl3Title",
      promptKey: "chat.example3Prompt",
      seed: { kind: "weekdays", time: "17:00" },
    },
  ];

  return (
    <Page
      title={t("schedules.title")}
      description={t("schedules.description")}
      width="max-w-4xl"
      actions={schedules.length > 0 && (
        <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => openCreate()}>
          {t("schedules.newTask")}
        </Button>
      )}
    >
      <p className="mb-5 text-sm leading-relaxed text-ink-3">{t("schedules.runtimeNote")}</p>
      {schedules.length === 0 ? (
        <div className="space-y-6">
          <EmptyState
            icon={<CalendarClock className="size-5" />}
            title={t("schedules.emptyTitle")}
            action={
              <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => openCreate()}>
                {t("schedules.newTask")}
              </Button>
            }
          >
            {t("schedules.emptyBody")}
          </EmptyState>

          <div>
            <p className="mb-2.5 text-xs font-semibold tracking-wide text-ink-3 uppercase">
              {t("schedules.templatesHeading")}
            </p>
            <div className="divide-y divide-line rounded-2xl border border-line bg-surface">
              {templates.map((tpl) => {
                const name = t(tpl.titleKey);
                const prompt = t(tpl.promptKey);
                return (
                  <button
                    key={tpl.titleKey}
                    type="button"
                    onClick={() => openCreate({ ...tpl.seed, name, prompt })}
                    className="flex w-full flex-col gap-1 px-4 py-3 text-left first:rounded-t-2xl last:rounded-b-2xl hover:bg-hover"
                  >
                    <span className="flex w-full flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <span className="text-[0.9375rem] font-medium text-ink">{name}</span>
                      <span className="text-[0.8125rem] text-ink-2">
                        {scheduleSummary(buildScheduleFromDraft({ ...emptyDraft(), ...tpl.seed }))}
                      </span>
                    </span>
                    <span className="line-clamp-2 text-[0.8125rem] leading-relaxed text-ink-2">{prompt}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          {schedules.map((task) => {
            const taskModel = task.model ? findModel(providers, task.model, providerCatalogs, openrouterFreeModels) : null;
            const project = task.projectId ? projects.find((p) => p.id === task.projectId) : null;
            const taskTimeoutMinutes = resolveScheduleTimeoutMinutes(task);
            const nextText = task.enabled ? formatNextRun(task.nextRunAt, locale) : null;
            const isRunning = task.lastRunStatus === "running" || runningId === task.id;

            return (
              <article
                key={task.id}
                className={cn(
                  "rounded-2xl border bg-surface px-4 py-3.5 transition-colors sm:px-5",
                  task.enabled ? "border-line" : "border-line/70 opacity-80",
                )}
              >
                <div className="flex flex-wrap items-start gap-3">
                  <span
                    className={cn(
                      "mt-0.5 grid size-10 shrink-0 place-items-center rounded-xl",
                      task.enabled ? "bg-accent-soft text-accent" : "bg-sunken text-ink-3",
                    )}
                    aria-hidden
                  >
                    <CalendarClock className="size-5" />
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="truncate font-semibold text-ink">{task.name}</h2>
                      <span className="inline-flex items-center gap-1 rounded-full bg-sunken px-2.5 py-0.5 text-xs font-medium text-ink-2">
                        <Clock className="size-3 text-ink-3" aria-hidden />
                        {scheduleSummary(task.schedule)}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-full bg-sunken px-2.5 py-0.5 text-xs font-medium text-ink-2">
                        <Cpu className="size-3 text-ink-3" aria-hidden />
                        {taskModel ? taskModel.name : t("schedules.defaultModelBadge")}
                      </span>
                      {project && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-sunken px-2.5 py-0.5 text-xs font-medium text-ink-2">
                          <FolderClosed className="size-3 text-ink-3" aria-hidden />
                          {project.name}
                        </span>
                      )}
                      {taskTimeoutMinutes !== DEFAULT_SCHEDULE_TIMEOUT_MINUTES && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-sunken px-2.5 py-0.5 text-xs font-medium text-ink-2">
                          {t("schedules.timeoutBadge", { minutes: taskTimeoutMinutes })}
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 line-clamp-2 text-sm leading-relaxed text-ink-2">{task.prompt}</p>
                    {task.needsImportReview && <p className="mt-1 text-sm text-ink-2">{t("schedules.importReview")}</p>}
                    {task.needsProjectSelection && <p className="mt-1 text-sm text-ink-2">{t("schedules.chooseProject")}</p>}
                    {task.runCount === 0 && task.lastRunStatus === "idle" && !task.needsProjectSelection && !task.needsImportReview && (
                      <p className="mt-1.5 text-xs text-ink-3 [overflow-wrap:anywhere]">{t("schedules.firstRunHint")}</p>
                    )}
                  </div>

                  <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
                    <Switch
                      disabled={task.needsProjectSelection || task.needsImportReview}
                      checked={task.enabled}
                      onChange={(v) => void toggleEnabled(task, v)}
                      label={t("schedules.toggleAria", { name: task.name })}
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<Play className="size-3.5" />}
                      loading={isRunning}
                      disabled={isRunning || savingId === task.id || task.needsProjectSelection || task.needsImportReview}
                      onClick={() => void runNow(task)}
                    >
                      {t("schedules.runNow")}
                    </Button>
                    <IconButton label={t("common.edit")} size="sm" onClick={() => openEdit(task)}>
                      <Pencil className="size-4" />
                    </IconButton>
                    <IconButton label={t("common.delete")} size="sm" onClick={() => setDeleteTarget(task)}>
                      <Trash2 className="size-4" />
                    </IconButton>
                  </div>
                </div>

                {task.stoppedFor && task.lastRunStatus === "needs-approval" && (
                  <section className="mt-3 rounded-xl bg-warn-soft p-3 text-sm [overflow-wrap:anywhere]">
                    <ScheduleApprovalDetails key={task.stoppedFor.permissionId} approval={task.stoppedFor}
                      chatId={task.lastRunChatId} fallback="schedules.needsApprovalHint"
                      disabled={isRunning || savingId !== null} saving={savingId === task.id}
                      onSaving={saving => setSavingId(saving ? task.id : null)} />
                  </section>
                )}
                <footer className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line/70 pt-2.5 text-xs text-ink-3">
                  <span>
                    {nextText ? t("schedules.nextRun", { when: nextText }) : t("schedules.paused")}
                  </span>

                  {task.lastRunStatus !== "idle" && (
                    <span className="inline-flex items-center gap-1.5">
                      <StatusPill
                        tone={
                          task.lastRunStatus === "running"
                            ? "accent"
                            : task.lastRunStatus === "ok"
                              ? "ok"
                              : task.lastRunStatus === "needs-approval" ? "warn" : "bad"
                        }
                      >
                        {task.lastRunStatus === "running"
                          ? t("schedules.status.running")
                          : task.lastRunStatus === "ok"
                            ? t("schedules.status.ok")
                            : task.lastRunStatus === "needs-approval"
                              ? t(task.stoppedFor?.savedConsent ? "parts.permission.stopped" : "schedules.status.needsApproval")
                              : t("schedules.status.error")}
                      </StatusPill>
                      {task.lastRunAt && <span>{relativeTime(task.lastRunAt, locale)}</span>}
                    </span>
                  )}

                  {task.lastError && (
                    <div className="basis-full space-y-1">
                      <span className="block text-bad [overflow-wrap:anywhere]">{task.lastError}</span>
                      <p className="text-xs text-ink-3 [overflow-wrap:anywhere]">{t("schedules.errorRunHint")}</p>
                    </div>
                  )}

                  {task.lastRunChatId && (
                    <Link
                      to={`/chat/${task.lastRunChatId}`}
                      className="ml-auto inline-flex items-center gap-1 font-semibold text-accent hover:underline"
                    >
                      {t("schedules.openLastChat")}
                      <ExternalLink className="size-3" aria-hidden />
                    </Link>
                  )}
                </footer>
              </article>
            );
          })}
        </div>
      )}



      {/* Create / Edit modal */}
      <ScheduleTaskModal
        open={editing !== null}
        mode={editing?.mode ?? "create"}
        task={editing?.mode === "edit" ? editing.task : undefined}
        initialDraft={editing?.mode === "create" ? editing.seed : undefined}
        onClose={() => setEditing(null)}
      />

      {/* Delete confirmation */}
      <Modal
        open={deleteTarget !== null}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title={t("schedules.deleteTitle", { name: deleteTarget?.name ?? "" })}
        description={t("schedules.deleteDesc")}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" loading={deleting} onClick={() => void confirmDelete()}>
              {t("common.delete")}
            </Button>
          </>
        }
      />
    </Page>
  );
}

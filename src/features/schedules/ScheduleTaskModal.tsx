import { ProviderMark } from "@/design/icons";
import {
  Button,
  cn,
  Field,
  Modal,
  Notice,
  Select,
  Spinner,
  Switch,
  TextArea,
  TextInput,
} from "@/design/ui";
import { SearchableModelMenu } from "@/features/models/SearchableModelMenu";
import { api } from "@/lib/api";
import { type MessageKey, useT } from "@/lib/i18n";
import { findModel, useApp } from "@/lib/store";
import {
  DEFAULT_SCHEDULE_TIMEOUT_MINUTES,
  MAX_SCHEDULE_TIMEOUT_MINUTES,
  MIN_SCHEDULE_TIMEOUT_MINUTES,
  resolveScheduleTimeoutMinutes,
  type Chat,
  type ModelRef,
  type ScheduleDraftResult,
  type ScheduledTask,
  type ScheduleKind,
  type ScheduleSpec,
} from "@shared/types";
import { ChevronDown, RefreshCw, Sparkles, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";

export const DAY_KEYS: MessageKey[] = [
  "schedules.day.0",
  "schedules.day.1",
  "schedules.day.2",
  "schedules.day.3",
  "schedules.day.4",
  "schedules.day.5",
  "schedules.day.6",
];

export const TIMEOUT_PRESETS = [15, 30, 60, 120] as const;

export function formatDateTimeLocal(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function defaultOnceLocal(): string {
  const d = new Date(Date.now() + 60 * 60_000);
  d.setSeconds(0, 0);
  return formatDateTimeLocal(d.getTime());
}

export function modelKey(ref: ModelRef | null): string {
  return ref ? `${ref.provider}::${ref.id}` : "";
}

export function parseModelKey(val: string): ModelRef | null {
  if (!val) return null;
  const idx = val.indexOf("::");
  if (idx === -1) return null;
  return { provider: val.slice(0, idx), id: val.slice(idx + 2) };
}

export interface DraftState {
  name: string;
  prompt: string;
  modelVal: string;
  projectId: string;
  timeoutStr: string;
  kind: ScheduleKind;
  time: string;
  daysOfWeek: number[];
  dayOfMonth: number;
  intervalValue: number;
  intervalUnit: "minutes" | "hours";
  onceLocal: string;
  cron: string;
  enabled: boolean;
}

export function parseTimeoutInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < MIN_SCHEDULE_TIMEOUT_MINUTES || n > MAX_SCHEDULE_TIMEOUT_MINUTES) return null;
  return n;
}

export function emptyDraft(): DraftState {
  return {
    name: "",
    prompt: "",
    modelVal: "",
    projectId: "",
    timeoutStr: String(DEFAULT_SCHEDULE_TIMEOUT_MINUTES),
    kind: "daily",
    time: "08:00",
    daysOfWeek: [1, 3, 5],
    dayOfMonth: 1,
    intervalValue: 2,
    intervalUnit: "hours",
    onceLocal: defaultOnceLocal(),
    cron: "0 8 * * 1-5",
    enabled: true,
  };
}

function draftFromScheduleFields(fields: {
  name: string;
  prompt: string;
  model: ModelRef | null;
  projectId: string | null;
  timeoutMinutes?: number;
  schedule: ScheduleSpec;
  enabled: boolean;
  needsProjectSelection?: boolean;
}): DraftState {
  const mins = fields.schedule.intervalMinutes ?? 60;
  const isHours = mins >= 60 && mins % 60 === 0;
  return {
    name: fields.name,
    prompt: fields.prompt,
    modelVal: modelKey(fields.model),
    projectId: fields.needsProjectSelection ? "choose-destination" : fields.projectId ?? "",
    timeoutStr: String(resolveScheduleTimeoutMinutes({ timeoutMinutes: fields.timeoutMinutes })),
    kind: fields.schedule.kind,
    time: fields.schedule.time ?? "08:00",
    daysOfWeek: fields.schedule.daysOfWeek?.length ? fields.schedule.daysOfWeek : [1],
    dayOfMonth: fields.schedule.dayOfMonth ?? 1,
    intervalValue: isHours ? mins / 60 : mins,
    intervalUnit: isHours ? "hours" : "minutes",
    onceLocal: fields.schedule.runAt ? formatDateTimeLocal(fields.schedule.runAt) : defaultOnceLocal(),
    cron: fields.schedule.cron ?? "0 8 * * 1-5",
    enabled: fields.enabled,
  };
}

export function draftFromTask(task: ScheduledTask): DraftState {
  return draftFromScheduleFields({
    name: task.name,
    prompt: task.prompt,
    model: task.model,
    projectId: task.projectId,
    timeoutMinutes: task.timeoutMinutes,
    schedule: task.schedule,
    enabled: task.enabled,
    needsProjectSelection: task.needsProjectSelection,
  });
}

export function draftFromScheduleDraft(res: ScheduleDraftResult): DraftState {
  return draftFromScheduleFields({
    name: res.name,
    prompt: res.prompt,
    model: res.model,
    projectId: res.projectId,
    timeoutMinutes: res.timeoutMinutes,
    schedule: res.schedule,
    enabled: true,
  });
}

export function buildScheduleFromDraft(d: DraftState): ScheduleSpec {
  switch (d.kind) {
    case "daily":
      return { kind: "daily", time: d.time };
    case "weekdays":
      return { kind: "weekdays", time: d.time };
    case "weekly":
      return { kind: "weekly", time: d.time, daysOfWeek: d.daysOfWeek };
    case "monthly":
      return { kind: "monthly", time: d.time, dayOfMonth: d.dayOfMonth };
    case "interval":
      return {
        kind: "interval",
        intervalMinutes: d.intervalUnit === "hours" ? d.intervalValue * 60 : d.intervalValue,
      };
    case "once": {
      const parsed = Date.parse(d.onceLocal);
      return { kind: "once", runAt: Number.isFinite(parsed) ? parsed : Date.now() + 3600_000 };
    }
    case "cron":
      return { kind: "cron", cron: d.cron.trim() };
  }
}

export function ScheduleTaskModal({
  open,
  mode,
  task,
  initialDraft,
  title,
  description,
  sourceChatId,
  topBanner,
  onSaved,
  onClose,
}: {
  open: boolean;
  mode: "create" | "edit";
  task?: ScheduledTask;
  initialDraft?: DraftState;
  title?: string;
  description?: string;
  sourceChatId?: string;
  topBanner?: ReactNode;
  onSaved?: (task: ScheduledTask) => void;
  onClose: () => void;
}) {
  const t = useT();
  const providers = useApp((s) => s.providers);
  const providerCatalogs = useApp((s) => s.providerCatalogs);
  const openrouterFreeModels = useApp((s) => s.openrouterFreeModels);
  const defaultModel = useApp((s) => s.settings.defaultModel);
  const projects = useApp((s) => s.projects);

  const [draft, setDraft] = useState<DraftState>(() =>
    mode === "edit" && task ? draftFromTask(task) : (initialDraft ?? emptyDraft()),
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setDraft(mode === "edit" && task ? draftFromTask(task) : (initialDraft ?? emptyDraft()));
    setFormError(null);
    setSaving(false);
  }, [open, mode, task, initialDraft]);

  const missingDestination = Boolean(draft.projectId) && !projects.some((p) => p.id === draft.projectId);
  const defaultModelInfo = useMemo(
    () => findModel(providers, defaultModel, providerCatalogs, openrouterFreeModels),
    [providers, defaultModel, providerCatalogs, openrouterFreeModels],
  );
  const selectedRef = useMemo(() => parseModelKey(draft.modelVal), [draft.modelVal]);
  const selectedModelInfo = useMemo(
    () => (selectedRef ? findModel(providers, selectedRef, providerCatalogs, openrouterFreeModels) : null),
    [providers, selectedRef, providerCatalogs, openrouterFreeModels],
  );

  const toggleDay = (day: number) => {
    setDraft((prev) => {
      const exists = prev.daysOfWeek.includes(day);
      const next = exists ? prev.daysOfWeek.filter((d) => d !== day) : [...prev.daysOfWeek, day].sort((a, b) => a - b);
      return { ...prev, daysOfWeek: next.length ? next : [day] };
    });
  };

  const submitForm = async () => {
    if (!open || missingDestination) return;
    const timeoutMinutes = parseTimeoutInput(draft.timeoutStr);
    if (timeoutMinutes === null) {
      setFormError(t("schedules.timeoutInvalid"));
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const payload = {
        name: draft.name.trim(),
        prompt: draft.prompt.trim(),
        model: parseModelKey(draft.modelVal),
        projectId: draft.projectId || null,
        timeoutMinutes,
        ...(mode === "create" && sourceChatId ? { sourceChatId } : {}),
        schedule: buildScheduleFromDraft(draft),
        enabled: draft.enabled,
      };
      const saved =
        mode === "edit" && task
          ? await api.updateSchedule(task.id, payload)
          : await api.createSchedule(payload);
      if (onSaved) {
        onSaved(saved);
      } else {
        useApp.getState().toast(t(mode === "edit" ? "schedules.updatedToast" : "schedules.createdToast"), "ok");
      }
      onClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t("schedules.saveError"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(o) => !o && !saving && onClose()}
      title={title ?? (mode === "edit" ? t("schedules.editModalTitle") : t("schedules.createModalTitle"))}
      description={description ?? t("schedules.modalDesc")}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={!draft.name.trim() || !draft.prompt.trim() || missingDestination || parseTimeoutInput(draft.timeoutStr) === null}
            onClick={() => void submitForm()}
          >
            {mode === "edit" ? t("common.save") : t("common.create")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submitForm();
        }}
      >
        {topBanner}
        {task?.needsImportReview && (
          <Notice tone="warn" icon={<TriangleAlert className="size-4" />}>
            {t("schedules.importReviewDetails")}
          </Notice>
        )}

        <Field label={t("schedules.nameLabel")} htmlFor="sch-name">
          <TextInput
            id="sch-name"
            autoFocus
            maxLength={80}
            value={draft.name}
            onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
            placeholder={t("schedules.namePlaceholder")}
          />
        </Field>

        <Field label={t("schedules.promptLabel")} htmlFor="sch-prompt" hint={t("schedules.promptHint")}>
          <TextArea
            id="sch-prompt"
            rows={4}
            value={draft.prompt}
            onChange={(e) => setDraft((d) => ({ ...d, prompt: e.target.value }))}
            placeholder={t("schedules.promptPlaceholder")}
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("schedules.modelLabel")} htmlFor="sch-model">
            <SearchableModelMenu
              providers={providers}
              selectedRef={selectedRef}
              onSelect={(ref) => setDraft((d) => ({ ...d, modelVal: modelKey(ref) }))}
              defaultOption={{
                label: defaultModelInfo
                  ? t("schedules.useDefaultModelNamed", { name: defaultModelInfo.name })
                  : t("schedules.useDefaultModel"),
                checked: draft.modelVal === "",
                onSelect: () => setDraft((d) => ({ ...d, modelVal: "" })),
              }}
              trigger={
                <button
                  id="sch-model"
                  type="button"
                  className="flex h-11 w-full items-center justify-between gap-2 rounded-xl border border-line-strong bg-surface px-3.5 text-left text-[0.9375rem] text-ink transition-colors hover:border-ink-3 focus:border-accent focus:outline-2 focus:outline-offset-0 focus:outline-accent/30"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {selectedModelInfo ? <ProviderMark id={selectedModelInfo.provider} size="xs" /> : null}
                    <span className="truncate">
                      {selectedModelInfo
                        ? selectedModelInfo.name
                        : defaultModelInfo
                          ? t("schedules.useDefaultModelNamed", { name: defaultModelInfo.name })
                          : t("schedules.useDefaultModel")}
                    </span>
                  </span>
                  <ChevronDown className="size-4 shrink-0 text-ink-3" aria-hidden />
                </button>
              }
            />
          </Field>

          <Field label={t("schedules.projectLabel")} htmlFor="sch-project">
            <Select
              id="sch-project"
              value={missingDestination ? "choose-destination" : draft.projectId}
              onChange={(v) => setDraft((d) => ({ ...d, projectId: v }))}
            >
              {missingDestination && <option disabled value="choose-destination">{t("schedules.selectDestination")}</option>}
              <option value="">{t("schedules.projectNone")}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <div className="space-y-3 rounded-2xl border border-line bg-sunken/50 p-4">
          <Field label={t("schedules.frequencyLabel")} htmlFor="sch-kind">
            <Select
              id="sch-kind"
              value={draft.kind}
              onChange={(v) => setDraft((d) => ({ ...d, kind: v as ScheduleKind }))}
            >
              <option value="daily">{t("schedules.kind.daily")}</option>
              <option value="weekdays">{t("schedules.kind.weekdays")}</option>
              <option value="weekly">{t("schedules.kind.weekly")}</option>
              <option value="monthly">{t("schedules.kind.monthly")}</option>
              <option value="interval">{t("schedules.kind.interval")}</option>
              <option value="once">{t("schedules.kind.once")}</option>
              <option value="cron">{t("schedules.kind.cron")}</option>
            </Select>
          </Field>

          {(draft.kind === "daily" || draft.kind === "weekdays" || draft.kind === "weekly" || draft.kind === "monthly") && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t("schedules.timeLabel")} htmlFor="sch-time">
                <TextInput
                  id="sch-time"
                  type="time"
                  value={draft.time}
                  onChange={(e) => setDraft((d) => ({ ...d, time: e.target.value }))}
                />
              </Field>

              {draft.kind === "monthly" && (
                <Field label={t("schedules.dayOfMonthLabel")} htmlFor="sch-dom">
                  <Select
                    id="sch-dom"
                    value={String(draft.dayOfMonth)}
                    onChange={(v) => setDraft((d) => ({ ...d, dayOfMonth: Number(v) }))}
                  >
                    {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                      <option key={day} value={String(day)}>
                        {day}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
            </div>
          )}

          {draft.kind === "weekly" && (
            <div>
              <p className="mb-1.5 text-sm font-medium text-ink">{t("schedules.daysLabel")}</p>
              <div className="flex flex-wrap gap-1.5">
                {DAY_KEYS.map((key, day) => {
                  const active = draft.daysOfWeek.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      aria-pressed={active}
                      onClick={() => toggleDay(day)}
                      className={cn(
                        "h-9 rounded-xl border px-3 text-xs font-semibold transition-colors",
                        active
                          ? "border-accent bg-accent text-accent-ink"
                          : "border-line-strong bg-surface text-ink-2 hover:bg-hover hover:text-ink",
                      )}
                    >
                      {t(key)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {draft.kind === "interval" && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t("schedules.everyLabel")} htmlFor="sch-interval-val">
                <TextInput
                  id="sch-interval-val"
                  type="number"
                  min={draft.intervalUnit === "minutes" ? 5 : 1}
                  max={draft.intervalUnit === "minutes" ? 10080 : 168}
                  value={draft.intervalValue}
                  onChange={(e) =>
                    setDraft((d) => ({ ...d, intervalValue: Math.max(1, Number(e.target.value) || 1) }))
                  }
                />
              </Field>
              <Field label={t("schedules.unitLabel")} htmlFor="sch-interval-unit">
                <Select
                  id="sch-interval-unit"
                  value={draft.intervalUnit}
                  onChange={(v) => {
                    const unit = v as "minutes" | "hours";
                    setDraft((d) => ({
                      ...d,
                      intervalUnit: unit,
                      intervalValue: unit === "minutes" ? Math.max(5, d.intervalValue) : Math.min(168, d.intervalValue),
                    }));
                  }}
                >
                  <option value="minutes">{t("schedules.unitMinutes")}</option>
                  <option value="hours">{t("schedules.unitHours")}</option>
                </Select>
              </Field>
            </div>
          )}

          {draft.kind === "once" && (
            <Field label={t("schedules.onceLabel")} htmlFor="sch-once">
              <TextInput
                id="sch-once"
                type="datetime-local"
                value={draft.onceLocal}
                onChange={(e) => setDraft((d) => ({ ...d, onceLocal: e.target.value }))}
              />
            </Field>
          )}

          {draft.kind === "cron" && (
            <Field label={t("schedules.cronLabel")} htmlFor="sch-cron" hint={t("schedules.cronHint")}>
              <TextInput
                id="sch-cron"
                value={draft.cron}
                onChange={(e) => setDraft((d) => ({ ...d, cron: e.target.value }))}
                placeholder="0 8 * * 1-5"
                className="font-mono text-sm"
              />
            </Field>
          )}
        </div>

        <Field label={t("schedules.timeoutLabel")} htmlFor="sch-timeout" hint={t("schedules.timeoutHint")}>
          <div className="flex flex-wrap items-center gap-2">
            <TextInput
              id="sch-timeout"
              type="number"
              min={MIN_SCHEDULE_TIMEOUT_MINUTES}
              max={MAX_SCHEDULE_TIMEOUT_MINUTES}
              step={1}
              value={draft.timeoutStr}
              onChange={(e) => setDraft((d) => ({ ...d, timeoutStr: e.target.value }))}
              className="w-28"
            />
            <div className="flex flex-wrap gap-1.5">
              {TIMEOUT_PRESETS.map((minutes) => {
                const active = parseTimeoutInput(draft.timeoutStr) === minutes;
                return (
                  <button
                    key={minutes}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setDraft((d) => ({ ...d, timeoutStr: String(minutes) }))}
                    className={cn(
                      "h-9 rounded-xl border px-3 text-xs font-semibold transition-colors",
                      active
                        ? "border-accent bg-accent text-accent-ink"
                        : "border-line-strong bg-surface text-ink-2 hover:bg-hover hover:text-ink",
                    )}
                  >
                    {t("schedules.timeoutPreset", { minutes })}
                  </button>
                );
              })}
            </div>
          </div>
        </Field>

        <label className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border border-line px-3.5 py-2.5">
          <span className="text-sm font-medium text-ink">{t("schedules.enabledLabel")}</span>
          <Switch
            checked={draft.enabled}
            onChange={(v) => setDraft((d) => ({ ...d, enabled: v }))}
            label={t("schedules.enabledLabel")}
          />
        </label>

        {formError && (
          <Notice tone="bad" icon={<TriangleAlert className="size-4" />}>
            {formError}
          </Notice>
        )}
      </form>
    </Modal>
  );
}

/** Analyzes an existing conversation into a prefilled, editable scheduled-task modal. */
export function ChatToScheduleModal({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const t = useT();
  const [requestSeq, setRequestSeq] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ScheduleDraftResult | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void api
      .draftScheduleFromChat(chat.id, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setResult(res);
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : t("schedules.saveError"));
        setLoading(false);
      });
    return () => controller.abort();
  }, [chat.id, requestSeq, t]);

  const regenerate = () => setRequestSeq((n) => n + 1);
  const initialDraft = useMemo(() => (result ? draftFromScheduleDraft(result) : undefined), [result]);

  if (loading) {
    return (
      <Modal
        open
        onOpenChange={(o) => !o && onClose()}
        title={t("schedules.fromChatModalTitle")}
        description={t("schedules.fromChatModalDesc")}
        size="lg"
        footer={
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
        }
      >
        <div role="status" className="flex flex-col items-center gap-3 py-10 text-center">
          <Spinner className="size-5 text-accent" />
          <div className="space-y-1">
            <p className="text-sm font-medium text-ink">{t("schedules.draftingTitle")}</p>
            <p className="text-xs text-ink-3">{t("schedules.draftingBody")}</p>
          </div>
        </div>
      </Modal>
    );
  }

  if (error || !result || !initialDraft) {
    return (
      <Modal
        open
        onOpenChange={(o) => !o && onClose()}
        title={t("schedules.fromChatModalTitle")}
        description={t("schedules.fromChatModalDesc")}
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" icon={<RefreshCw className="size-4" />} onClick={regenerate}>
              {t("common.tryAgain")}
            </Button>
          </>
        }
      >
        <Notice tone="bad" icon={<TriangleAlert className="size-4" />}>
          {error ?? t("schedules.saveError")}
        </Notice>
      </Modal>
    );
  }

  const topBanner = (
    <div className="space-y-2.5">
      {result.generated ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-sunken/50 px-3.5 py-2.5 text-xs text-ink-2">
          <span className="inline-flex min-w-0 items-center gap-2">
            <Sparkles className="size-3.5 shrink-0 text-accent" aria-hidden />
            <span className="[overflow-wrap:anywhere]">{t("schedules.draftedBanner")}</span>
          </span>
          <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" />} onClick={regenerate}>
            {t("schedules.regenerate")}
          </Button>
        </div>
      ) : result.fallbackReason === "privacy" ? (
        <Notice tone="warn" icon={<TriangleAlert className="size-4" />}>
          <div className="space-y-2">
            <p className="[overflow-wrap:anywhere]">{t("schedules.draftPrivacyNotice")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Link to="/connections" onClick={onClose} className="font-semibold underline underline-offset-2">
                {t("schedules.openModelPermissions")}
              </Link>
              <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" />} onClick={regenerate}>
                {t("common.tryAgain")}
              </Button>
            </div>
          </div>
        </Notice>
      ) : (
        <Notice tone="warn" icon={<TriangleAlert className="size-4" />}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="[overflow-wrap:anywhere]">{t("schedules.draftFallbackNotice")}</span>
            <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" />} onClick={regenerate}>
              {t("common.tryAgain")}
            </Button>
          </div>
        </Notice>
      )}

      {result.externalUntrustedRead && /https?:\/\//i.test(result.prompt) && (
        <Notice tone="warn" icon={<TriangleAlert className="size-4" />}>
          {t("schedules.draftLinksNotice")}
        </Notice>
      )}
    </div>
  );

  return (
    <ScheduleTaskModal
      open
      mode="create"
      initialDraft={initialDraft}
      sourceChatId={chat.id}
      title={t("schedules.fromChatModalTitle")}
      description={t("schedules.fromChatModalDesc")}
      topBanner={topBanner}
      onSaved={(saved) => useApp.getState().toast(t("schedules.createdFromChatToast", { name: saved.name }), "ok")}
      onClose={onClose}
    />
  );
}

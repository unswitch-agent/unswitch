import { useMemo, useState } from "react";
import { Link } from "react-router";
import { ArrowUpRight, Check, Trash2 } from "lucide-react";
import type { TodayItem, TodayRun } from "@shared/types";
import { Button, Card, cn, IconButton, Modal, Notice } from "@/design/ui";
import { api } from "@/lib/api";
import { useLocale, useT, type MessageKey } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { useMultiSelect } from "./useMultiSelect";
import type { TodayActions } from "./useToday";

const MAX_PREVIEW_TITLES = 5;

const runState = {
  running: "schedules.status.running",
  done: "schedules.status.ok",
  stopped: "today.stopped",
  error: "schedules.status.error",
  "needs-approval": "schedules.status.needsApproval",
} satisfies Record<TodayRun["status"], MessageKey>;

export function ActivitySection({
  runs,
  allRuns,
  allItems,
  actions,
  formatTime,
}: {
  runs: TodayRun[];
  allRuns: TodayRun[];
  allItems: TodayItem[];
  actions: TodayActions;
  formatTime: (ts: number) => string;
}) {
  const t = useT();
  const locale = useLocale();
  const projects = useApp((s) => s.projects);
  const [pendingDelete, setPendingDelete] = useState<TodayRun[] | null>(null);
  const [bulkModeDelete, setBulkModeDelete] = useState(false);

  const deletableRunIds = useMemo(
    () => runs.filter((r) => r.status !== "running").map((r) => r.id),
    [runs],
  );
  const {
    setSelecting,
    activeSelectedIds,
    selectedIdSet,
    allSelected,
    showSelecting,
    toggleRow,
    toggleAll,
    exitSelection: clearSelection,
  } = useMultiSelect(deletableRunIds);
  const selectedRuns = useMemo(
    () => runs.filter((r) => selectedIdSet.has(r.id)),
    [runs, selectedIdSet],
  );

  const exitSelection = () => {
    clearSelection();
    setPendingDelete(null);
    setBulkModeDelete(false);
  };

  const openSingleDelete = (run: TodayRun) => {
    setBulkModeDelete(false);
    setPendingDelete([run]);
  };

  const runTitle = (r: TodayRun) => {
    const project = projects.find((p) => p.id === r.projectId);
    return `${t(`today.run.${r.kind}`)}${project ? ` · ${project.name}` : ""}`;
  };

  const previewLabel = (r: TodayRun) => `${runTitle(r)} · ${formatTime(r.startedAt)}`;

  const linkedItemCount = useMemo(() => {
    if (!pendingDelete?.length) return 0;
    const pendingRunIds = new Set(pendingDelete.map((r) => r.id));
    const survivingChatIds = new Set(allRuns.filter((r) => !pendingRunIds.has(r.id)).map((r) => r.chatId));
    const removedChatIds = new Set(
      pendingDelete.filter((r) => !survivingChatIds.has(r.chatId)).map((r) => r.chatId),
    );
    return allItems.filter((item) => removedChatIds.has(item.chatId)).length;
  }, [pendingDelete, allRuns, allItems]);

  const confirmDelete = async () => {
    if (!pendingDelete?.length || actions.busy) return;
    const runIds = pendingDelete.map((r) => r.id);
    let deleted = 0;
    const ok = await actions.change(async () => {
      const res = await api.deleteTodayRuns(runIds);
      deleted = res.deletedCount;
      return res;
    });
    if (ok) {
      useApp.getState().toast(t("today.deletedActivityToast", { count: deleted || pendingDelete.length }), "ok");
      if (bulkModeDelete) {
        exitSelection();
      } else {
        setPendingDelete(null);
      }
    }
  };

  const previewRuns = pendingDelete ? pendingDelete.slice(0, MAX_PREVIEW_TITLES) : [];
  const remainingCount = pendingDelete ? Math.max(0, pendingDelete.length - previewRuns.length) : 0;

  return (
    <details
      className="group border-t border-line pt-4"
      onToggle={(e) => {
        if (!e.currentTarget.open) exitSelection();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && showSelecting && !pendingDelete) {
          e.stopPropagation();
          exitSelection();
        }
      }}
    >
      <summary className="cursor-pointer text-sm font-medium text-ink-2">
        {t("today.activity")}
        <span className="ml-1.5 text-xs font-medium text-ink-3 tabular-nums">{runs.length}</span>
      </summary>

      {deletableRunIds.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          {showSelecting ? (
            <>
              <div className="flex items-center gap-3 text-xs">
                <button
                  type="button"
                  onClick={toggleAll}
                  className="font-medium text-accent hover:underline"
                >
                  {allSelected ? t("today.deselectAll") : t("today.selectAll")}
                </button>
                <span className="text-ink-3 tabular-nums" role="status" aria-live="polite">
                  {t("today.selectedCount", { count: activeSelectedIds.length })}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="danger"
                  disabled={activeSelectedIds.length === 0 || actions.busy}
                  icon={<Trash2 className="size-3.5" aria-hidden />}
                  onClick={() => {
                    setBulkModeDelete(true);
                    setPendingDelete(selectedRuns);
                  }}
                >
                  {t("common.delete")}
                </Button>
                <Button size="sm" variant="ghost" disabled={actions.busy} onClick={exitSelection}>
                  {t("common.cancel")}
                </Button>
              </div>
            </>
          ) : (
            <div className="ml-auto">
              <Button
                size="sm"
                variant="ghost"
                aria-label={t("today.selectActivityAria")}
                onClick={() => setSelecting(true)}
              >
                {t("today.selectActivity")}
              </Button>
            </div>
          )}
        </div>
      )}

      <ol className="mt-2 divide-y divide-line">
        {runs.map((r) => {
          const isRunning = r.status === "running";
          const title = runTitle(r);
          const usage = (r.tokens || r.cost) ? (
            <span className="mt-1 block text-xs text-ink-3">
              {t("chat.usageTokens", { tokens: (r.tokens ?? 0).toLocaleString(locale) })}
              {!!r.cost && ` · ${r.cost.toLocaleString(locale, { style: "currency", currency: "USD", maximumFractionDigits: 4 })}`}
            </span>
          ) : null;

          if (showSelecting) {
            if (isRunning) {
              return (
                <li key={r.id} className="py-3 text-sm opacity-60 [overflow-wrap:anywhere]">
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <span className="inline-flex min-w-0 items-center gap-1 font-medium">{title}</span>
                    <span className="text-xs text-ink-3">{formatTime(r.startedAt)} · {t(runState[r.status])}</span>
                  </div>
                  {usage}
                  {r.error && <span className="mt-1 block text-sm text-bad">{r.error}</span>}
                </li>
              );
            }
            const checked = selectedIdSet.has(r.id);
            return (
              <li key={r.id} className="py-1.5">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  onClick={(e) => toggleRow(r.id, e.shiftKey)}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-xl px-2.5 py-2.5 text-left text-sm transition-colors [overflow-wrap:anywhere]",
                    checked ? "bg-accent-soft/50" : "hover:bg-hover",
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 grid size-4.5 shrink-0 place-items-center rounded-md border transition-colors",
                      checked ? "border-accent bg-accent text-accent-ink" : "border-line-strong bg-surface",
                    )}
                    aria-hidden
                  >
                    {checked && <Check className="size-3" strokeWidth={3} />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <span className="font-medium text-ink">{title}</span>
                      <span className="text-xs text-ink-3">{formatTime(r.startedAt)} · {t(runState[r.status])}</span>
                    </span>
                    {usage}
                    {r.error && <span className="mt-1 block text-sm text-bad">{r.error}</span>}
                  </span>
                </button>
              </li>
            );
          }

          return (
            <li key={r.id} className="flex items-start gap-2 py-3 text-sm [overflow-wrap:anywhere]">
              <div className="min-w-0 flex-1">
                <Link to={`/chat/${r.chatId}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 hover:text-accent">
                  <span className="inline-flex min-w-0 items-center gap-1 font-medium">
                    {title}
                    <ArrowUpRight className="size-4 shrink-0" />
                  </span>
                  <span className="text-xs text-ink-3">{formatTime(r.startedAt)} · {t(runState[r.status])}</span>
                </Link>
                {(r.tokens || r.cost) ? (
                  <p className="mt-1 text-xs text-ink-3">
                    {t("chat.usageTokens", { tokens: (r.tokens ?? 0).toLocaleString(locale) })}
                    {!!r.cost && ` · ${r.cost.toLocaleString(locale, { style: "currency", currency: "USD", maximumFractionDigits: 4 })}`}
                  </p>
                ) : null}
                {r.error && <p className="mt-1 text-sm text-bad">{r.error}</p>}
              </div>
              {!isRunning && (
                <IconButton
                  size="sm"
                  label={t("today.deleteActivityNamed", { title: previewLabel(r) })}
                  disabled={actions.busy}
                  onClick={() => openSingleDelete(r)}
                >
                  <Trash2 className="size-4" aria-hidden />
                </IconButton>
              )}
            </li>
          );
        })}
      </ol>

      {pendingDelete && pendingDelete.length > 0 && (
        <Modal
          open
          onOpenChange={(open) => {
            if (!open && !actions.busy) setPendingDelete(null);
          }}
          size="sm"
          title={t("today.deleteActivityTitle", { count: pendingDelete.length })}
          description={t("today.deleteActivityBody", { count: pendingDelete.length })}
          footer={
            <>
              <Button variant="ghost" disabled={actions.busy} onClick={() => setPendingDelete(null)}>
                {t("common.cancel")}
              </Button>
              <Button variant="danger" loading={actions.busy} onClick={() => void confirmDelete()}>
                {t("today.deleteActivityAction", { count: pendingDelete.length })}
              </Button>
            </>
          }
        >
          <Card className="bg-sunken/50 px-3 py-2">
            <ul className="space-y-1 text-sm text-ink-2 [overflow-wrap:anywhere]">
              {previewRuns.map((r) => (
                <li key={r.id} className="truncate font-medium text-ink">
                  {previewLabel(r)}
                </li>
              ))}
              {remainingCount > 0 && (
                <li className="text-xs text-ink-3">{t("chatMenu.andMoreCount", { count: remainingCount })}</li>
              )}
            </ul>
          </Card>
          {linkedItemCount > 0 && (
            <Notice tone="warn" className="mt-3">
              {t("today.deleteActivityLinkedNotice", { count: linkedItemCount })}
            </Notice>
          )}
        </Modal>
      )}
    </details>
  );
}

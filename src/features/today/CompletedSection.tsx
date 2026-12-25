import { type ReactNode, useMemo, useState } from "react";
import { Trash2 } from "lucide-react";
import type { BackgroundGoal, TodayItem } from "@shared/types";
import { Button, Card, Modal } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { TodayChoice } from "./TodayRow";
import { useMultiSelect } from "./useMultiSelect";
import type { TodayActions } from "./useToday";

const MAX_PREVIEW_TITLES = 5;

type CompletedEntry =
  | { key: string; kind: "goal"; id: string; title: string; detail: string; timestamp: number; goal: BackgroundGoal }
  | { key: string; kind: "item"; id: string; title: string; detail: string; timestamp: number; item: TodayItem };

export function CompletedSection({
  goals,
  items,
  actions,
  formatTime,
  renderGoal,
  renderItem,
}: {
  goals: BackgroundGoal[];
  items: TodayItem[];
  actions: TodayActions;
  formatTime: (ts: number) => string;
  renderGoal: (goal: BackgroundGoal, onDelete: () => void) => ReactNode;
  renderItem: (item: TodayItem, onDelete: () => void) => ReactNode;
}) {
  const t = useT();
  const projects = useApp((s) => s.projects);
  const [pendingDelete, setPendingDelete] = useState<CompletedEntry[] | null>(null);
  const [bulkModeDelete, setBulkModeDelete] = useState(false);

  const entries = useMemo<CompletedEntry[]>(
    () => [
      ...goals.map((goal) => ({
        key: `goal:${goal.id}`,
        kind: "goal" as const,
        id: goal.id,
        title: goal.objective,
        detail: goal.progress,
        timestamp: goal.updatedAt,
        goal,
      })),
      ...items.map((item) => ({
        key: `item:${item.id}`,
        kind: "item" as const,
        id: item.id,
        title: item.title,
        detail: item.detail,
        timestamp: item.dueAt ?? item.createdAt,
        item,
      })),
    ],
    [goals, items],
  );

  const entryKeys = useMemo(() => entries.map((e) => e.key), [entries]);
  const {
    setSelecting,
    activeSelectedIds: activeSelectedKeys,
    selectedIdSet: selectedKeySet,
    allSelected,
    showSelecting,
    toggleRow,
    toggleAll,
    exitSelection: clearSelection,
  } = useMultiSelect(entryKeys);
  const selectedEntries = useMemo(() => entries.filter((e) => selectedKeySet.has(e.key)), [entries, selectedKeySet]);

  const exitSelection = () => {
    clearSelection();
    setPendingDelete(null);
    setBulkModeDelete(false);
  };

  const openSingleDelete = (entry: CompletedEntry) => {
    setBulkModeDelete(false);
    setPendingDelete([entry]);
  };

  const confirmDelete = async () => {
    if (!pendingDelete?.length || actions.busy) return;
    const itemIds = pendingDelete.filter((e) => e.kind === "item").map((e) => e.id);
    const goalIds = pendingDelete.filter((e) => e.kind === "goal").map((e) => e.id);
    let deleted = 0;
    const ok = await actions.change(async () => {
      const res = await api.deleteCompletedToday(itemIds, goalIds);
      deleted = res.deletedCount;
      return res;
    });
    if (ok) {
      useApp.getState().toast(t("today.deletedCompletedToast", { count: deleted || pendingDelete.length }), "ok");
      if (bulkModeDelete) {
        exitSelection();
      } else {
        setPendingDelete(null);
      }
    }
  };

  const previewEntries = pendingDelete ? pendingDelete.slice(0, MAX_PREVIEW_TITLES) : [];
  const remainingCount = pendingDelete ? Math.max(0, pendingDelete.length - previewEntries.length) : 0;

  return (
    <section
      onKeyDown={(e) => {
        if (e.key === "Escape" && showSelecting && !pendingDelete) {
          e.stopPropagation();
          exitSelection();
        }
      }}
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-baseline gap-2.5 ui-heading">
          {t("today.completed")}
          {entries.length > 0 && <span className="text-base font-normal tracking-normal text-ink-3 tabular-nums">{entries.length}</span>}
        </h2>
        {entries.length > 0 && (
          showSelecting ? (
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-3 text-sm">
                <button
                  type="button"
                  onClick={toggleAll}
                  className="font-medium text-accent hover:underline"
                >
                  {allSelected ? t("today.deselectAll") : t("today.selectAll")}
                </button>
                <span className="text-ink-3 tabular-nums" role="status" aria-live="polite">
                  {t("today.selectedCount", { count: activeSelectedKeys.length })}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="danger"
                  disabled={activeSelectedKeys.length === 0 || actions.busy}
                  icon={<Trash2 className="size-3.5" aria-hidden />}
                  onClick={() => {
                    setBulkModeDelete(true);
                    setPendingDelete(selectedEntries);
                  }}
                >
                  {t("common.delete")}
                </Button>
                <Button size="sm" variant="ghost" disabled={actions.busy} onClick={exitSelection}>
                  {t("common.cancel")}
                </Button>
              </div>
            </div>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t("today.selectCompletedAria")}
              onClick={() => setSelecting(true)}
            >
              {t("today.selectCompleted")}
            </Button>
          )
        )}
      </div>

      {entries.length ? (
        <div className="today-list">
          {entries.map((entry) => {
            if (showSelecting) {
              const checked = selectedKeySet.has(entry.key);
              const projectId = entry.kind === "goal" ? entry.goal.projectId : entry.item.projectId;
              const project = projects.find((p) => p.id === projectId);
              return <TodayChoice key={entry.key} checked={checked} onToggle={shift => toggleRow(entry.key, shift)} title={entry.title} detail={entry.detail}
                meta={<><span>{t(entry.kind === "goal" ? `today.goal.${entry.goal.status}` : `today.item.${entry.item.kind}`)}</span>{project && <span>{project.name}</span>}<span>{formatTime(entry.timestamp)}</span></>} />;
            }
            return entry.kind === "goal"
              ? renderGoal(entry.goal, () => openSingleDelete(entry))
              : renderItem(entry.item, () => openSingleDelete(entry));
          })}
        </div>
      ) : (
        <p className="text-ink-2">{t("today.emptyDone")}</p>
      )}

      {pendingDelete && pendingDelete.length > 0 && (
        <Modal
          open
          onOpenChange={(open) => {
            if (!open && !actions.busy) setPendingDelete(null);
          }}
          size="sm"
          title={t("today.deleteCompletedTitle", { count: pendingDelete.length })}
          description={t("today.deleteCompletedBody", { count: pendingDelete.length })}
          footer={
            <>
              <Button variant="ghost" disabled={actions.busy} onClick={() => setPendingDelete(null)}>
                {t("common.cancel")}
              </Button>
              <Button variant="danger" loading={actions.busy} onClick={() => void confirmDelete()}>
                {t("today.deleteCompletedAction", { count: pendingDelete.length })}
              </Button>
            </>
          }
        >
          <Card className="bg-sunken/50 px-3 py-2">
            <ul className="space-y-1 text-sm text-ink-2 [overflow-wrap:anywhere]">
              {previewEntries.map((entry) => (
                <li key={entry.key} className="truncate font-medium text-ink">
                  {entry.title}
                </li>
              ))}
              {remainingCount > 0 && (
                <li className="text-xs text-ink-3">{t("chatMenu.andMoreCount", { count: remainingCount })}</li>
              )}
            </ul>
          </Card>
        </Modal>
      )}
    </section>
  );
}

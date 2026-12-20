import { type ReactNode, useMemo, useRef, useState } from "react";
import { Check, CircleCheck, Trash2 } from "lucide-react";
import type { BackgroundGoal, TodayItem } from "@shared/types";
import { Button, Card, cn, Modal, StatusPill } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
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
  const [selecting, setSelecting] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [pendingDelete, setPendingDelete] = useState<CompletedEntry[] | null>(null);
  const [bulkModeDelete, setBulkModeDelete] = useState(false);
  const lastClickedRef = useRef<string | null>(null);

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

  const entryKeySet = useMemo(() => new Set(entries.map((e) => e.key)), [entries]);
  const activeSelectedKeys = useMemo(() => selectedKeys.filter((k) => entryKeySet.has(k)), [selectedKeys, entryKeySet]);
  const selectedKeySet = useMemo(() => new Set(activeSelectedKeys), [activeSelectedKeys]);
  const selectedEntries = useMemo(() => entries.filter((e) => selectedKeySet.has(e.key)), [entries, selectedKeySet]);
  const allSelected = entries.length > 0 && activeSelectedKeys.length === entries.length;
  const showSelecting = selecting && entries.length > 0;

  const exitSelection = () => {
    setSelecting(false);
    setSelectedKeys([]);
    setPendingDelete(null);
    setBulkModeDelete(false);
    lastClickedRef.current = null;
  };

  const toggleRow = (key: string, shiftKey: boolean) => {
    setSelectedKeys((prev) => {
      const current = prev.filter((k) => entryKeySet.has(k));
      if (shiftKey && lastClickedRef.current && entryKeySet.has(lastClickedRef.current)) {
        const fromIdx = entries.findIndex((e) => e.key === lastClickedRef.current);
        const toIdx = entries.findIndex((e) => e.key === key);
        if (fromIdx !== -1 && toIdx !== -1) {
          const [start, end] = fromIdx < toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
          const next = new Set(current);
          for (let i = start; i <= end; i++) {
            const entry = entries[i];
            if (entry) next.add(entry.key);
          }
          lastClickedRef.current = key;
          return [...next];
        }
      }
      lastClickedRef.current = key;
      return current.includes(key) ? current.filter((k) => k !== key) : [...current, key];
    });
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
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <CircleCheck className="size-4 text-ok" aria-hidden />
          {t("today.completed")}
          {entries.length > 0 && <span className="text-xs font-medium text-ink-3 tabular-nums">{entries.length}</span>}
        </h2>
        {entries.length > 0 && (
          showSelecting ? (
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-3 text-xs">
                <button
                  type="button"
                  onClick={() => setSelectedKeys(allSelected ? [] : entries.map((e) => e.key))}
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
        <div className="space-y-3">
          {entries.map((entry) => {
            if (showSelecting) {
              const checked = selectedKeySet.has(entry.key);
              const projectId = entry.kind === "goal" ? entry.goal.projectId : entry.item.projectId;
              const project = projects.find((p) => p.id === projectId);
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  onClick={(e) => toggleRow(entry.key, e.shiftKey)}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-2xl border p-4 text-left text-sm transition-colors [overflow-wrap:anywhere] sm:p-5",
                    checked ? "border-accent-line bg-accent-soft/50" : "border-line bg-surface hover:bg-hover",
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
                  <span className="min-w-0 flex-1 space-y-1.5">
                    <span className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
                      {entry.kind === "goal" ? (
                        <StatusPill tone="neutral">{t(`today.goal.${entry.goal.status}`)}</StatusPill>
                      ) : (
                        <span className="font-medium">{t(`today.item.${entry.item.kind}`)}</span>
                      )}
                      {project && <span>· {project.name}</span>}
                      <span>{formatTime(entry.timestamp)}</span>
                    </span>
                    <span className="block font-medium text-ink">{entry.title}</span>
                    {entry.detail && <span className="line-clamp-2 block text-ink-2">{entry.detail}</span>}
                  </span>
                </button>
              );
            }
            return entry.kind === "goal"
              ? renderGoal(entry.goal, () => openSingleDelete(entry))
              : renderItem(entry.item, () => openSingleDelete(entry));
          })}
        </div>
      ) : (
        <p className="text-sm text-ink-3">{t("today.emptyDone")}</p>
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

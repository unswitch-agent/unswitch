import { type ReactNode, useMemo, useState } from "react";
import { Check, Trash2 } from "lucide-react";
import type { TodayItem } from "@shared/types";
import { Button, Card, cn, Modal, StatusPill } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { useMultiSelect } from "./useMultiSelect";
import type { TodayActions } from "./useToday";

const MAX_PREVIEW_TITLES = 5;

export function EarlierSection({
  items,
  actions,
  formatTime,
  renderItem,
}: {
  items: TodayItem[];
  actions: TodayActions;
  formatTime: (ts: number) => string;
  renderItem: (item: TodayItem, onDelete: () => void) => ReactNode;
}) {
  const t = useT();
  const projects = useApp((s) => s.projects);
  const [pendingDelete, setPendingDelete] = useState<TodayItem[] | null>(null);
  const [bulkModeDelete, setBulkModeDelete] = useState(false);

  const itemIds = useMemo(() => items.map((item) => item.id), [items]);
  const {
    setSelecting,
    activeSelectedIds,
    selectedIdSet,
    allSelected,
    showSelecting,
    toggleRow,
    toggleAll,
    exitSelection: clearSelection,
  } = useMultiSelect(itemIds);
  const selectedItems = useMemo(() => items.filter((item) => selectedIdSet.has(item.id)), [items, selectedIdSet]);

  const exitSelection = () => {
    clearSelection();
    setPendingDelete(null);
    setBulkModeDelete(false);
  };

  const openSingleDelete = (item: TodayItem) => {
    setBulkModeDelete(false);
    setPendingDelete([item]);
  };

  const confirmDelete = async () => {
    if (!pendingDelete?.length || actions.busy) return;
    const ids = pendingDelete.map((item) => item.id);
    let deleted = 0;
    const ok = await actions.change(async () => {
      const res = await api.deleteEarlierToday(ids);
      deleted = res.deletedCount;
      return res;
    });
    if (ok) {
      useApp.getState().toast(t("today.deletedEarlierToast", { count: deleted || pendingDelete.length }), "ok");
      if (bulkModeDelete) {
        exitSelection();
      } else {
        setPendingDelete(null);
      }
    }
  };

  const previewItems = pendingDelete ? pendingDelete.slice(0, MAX_PREVIEW_TITLES) : [];
  const remainingCount = pendingDelete ? Math.max(0, pendingDelete.length - previewItems.length) : 0;

  return (
    <details
      className="border-t border-line pt-4"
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
        {t("today.earlier")}
        <span className="ml-1.5 text-xs font-medium text-ink-3 tabular-nums">{items.length}</span>
      </summary>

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
                  setPendingDelete(selectedItems);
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
              aria-label={t("today.selectEarlierAria")}
              onClick={() => setSelecting(true)}
            >
              {t("today.selectEarlier")}
            </Button>
          </div>
        )}
      </div>

      <div className="mt-3 space-y-3">
        {items.map((item) => {
          if (showSelecting) {
            const checked = selectedIdSet.has(item.id);
            const project = projects.find((p) => p.id === item.projectId);
            const snoozed = (item.snoozedUntil ?? 0) > actions.now;
            return (
              <button
                key={item.id}
                type="button"
                role="checkbox"
                aria-checked={checked}
                onClick={(e) => toggleRow(item.id, e.shiftKey)}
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
                    {item.status === "dismissed" && (
                      <StatusPill tone="neutral">{t("today.dismissed")}</StatusPill>
                    )}
                    <span className="font-medium">{t(`today.item.${item.kind}`)}</span>
                    {project && <span>· {project.name}</span>}
                    <span>{formatTime(item.dueAt ?? item.createdAt)}</span>
                    {snoozed && item.snoozedUntil && (
                      <span>{t("today.until", { time: formatTime(item.snoozedUntil) })}</span>
                    )}
                  </span>
                  <span className="block font-medium text-ink">{item.title}</span>
                  {item.detail && <span className="line-clamp-2 block text-ink-2">{item.detail}</span>}
                </span>
              </button>
            );
          }
          return renderItem(item, () => openSingleDelete(item));
        })}
      </div>

      {pendingDelete && pendingDelete.length > 0 && (
        <Modal
          open
          onOpenChange={(open) => {
            if (!open && !actions.busy) setPendingDelete(null);
          }}
          size="sm"
          title={t("today.deleteEarlierTitle", { count: pendingDelete.length })}
          description={t("today.deleteEarlierBody", { count: pendingDelete.length })}
          footer={
            <>
              <Button variant="ghost" disabled={actions.busy} onClick={() => setPendingDelete(null)}>
                {t("common.cancel")}
              </Button>
              <Button variant="danger" loading={actions.busy} onClick={() => void confirmDelete()}>
                {t("today.deleteEarlierAction", { count: pendingDelete.length })}
              </Button>
            </>
          }
        >
          <Card className="bg-sunken/50 px-3 py-2">
            <ul className="space-y-1 text-sm text-ink-2 [overflow-wrap:anywhere]">
              {previewItems.map((item) => (
                <li key={item.id} className="truncate font-medium text-ink">
                  {item.title}
                </li>
              ))}
              {remainingCount > 0 && (
                <li className="text-xs text-ink-3">{t("chatMenu.andMoreCount", { count: remainingCount })}</li>
              )}
            </ul>
          </Card>
        </Modal>
      )}
    </details>
  );
}

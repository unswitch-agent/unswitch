import type { Artifact, ArtifactSearchMatch } from "@shared/types";
import { Check, FileText, Sparkles, Trash2 } from "lucide-react";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { artifactLabel } from "@/design/icons";
import { Button, cn, EmptyState, IconButton, Modal } from "@/design/ui";
import { api } from "@/lib/api";
import { shortDate } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { FileCover } from "./FileCover";

const MAX_PREVIEW_NAMES = 5;

export function FileList({
  artifacts,
  showLocation = false,
  preserveOrder = false,
  matchById,
  headerMeta,
  emptyState,
}: {
  artifacts: Artifact[];
  showLocation?: boolean;
  preserveOrder?: boolean;
  matchById?: ReadonlyMap<string, ArtifactSearchMatch>;
  headerMeta?: ReactNode;
  emptyState?: ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const projects = useApp((s) => s.projects);
  const [selected, setSelected] = useState<Artifact | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmBulk, setConfirmBulk] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkFailed, setBulkFailed] = useState(false);
  const lastClickedRef = useRef<string | null>(null);

  const ordered = useMemo(
    () => (preserveOrder ? artifacts : [...artifacts].sort((a, b) => b.createdAt - a.createdAt)),
    [artifacts, preserveOrder],
  );
  const orderedIdSet = useMemo(() => new Set(ordered.map((a) => a.id)), [ordered]);
  const activeSelectedIds = useMemo(() => selectedIds.filter((id) => orderedIdSet.has(id)), [selectedIds, orderedIdSet]);
  const selectedIdSet = useMemo(() => new Set(activeSelectedIds), [activeSelectedIds]);
  const selectedFiles = useMemo(() => ordered.filter((a) => selectedIdSet.has(a.id)), [ordered, selectedIdSet]);
  const allSelected = ordered.length > 0 && activeSelectedIds.length === ordered.length;

  const exitSelection = () => {
    setSelecting(false);
    setSelectedIds([]);
    setConfirmBulk(false);
    setBulkFailed(false);
    lastClickedRef.current = null;
  };

  const toggleRow = (id: string, shiftKey: boolean) => {
    setSelectedIds((prev) => {
      const current = prev.filter((x) => orderedIdSet.has(x));
      if (shiftKey && lastClickedRef.current && orderedIdSet.has(lastClickedRef.current)) {
        const fromIdx = ordered.findIndex((a) => a.id === lastClickedRef.current);
        const toIdx = ordered.findIndex((a) => a.id === id);
        if (fromIdx !== -1 && toIdx !== -1) {
          const [start, end] = fromIdx < toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
          const next = new Set(current);
          for (let i = start; i <= end; i++) {
            const entry = ordered[i];
            if (entry) next.add(entry.id);
          }
          lastClickedRef.current = id;
          return [...next];
        }
      }
      lastClickedRef.current = id;
      return current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
    });
  };

  async function remove() {
    if (!selected || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await api.deleteArtifact(selected.id);
      useApp.setState((s) => ({
        artifacts: s.artifacts.filter((a) => a.id !== selected.id),
        ...(s.artifactId === selected.id && { artifactId: null }),
      }));
      setSelected(null);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  async function removeSelected() {
    if (activeSelectedIds.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    setBulkFailed(false);
    try {
      const res = await api.batchDeleteArtifacts(activeSelectedIds);
      const deletedSet = new Set(res.deletedIds);
      useApp.setState((s) => ({
        artifacts: s.artifacts.filter((a) => !deletedSet.has(a.id)),
        ...(s.artifactId && deletedSet.has(s.artifactId) ? { artifactId: null } : {}),
      }));
      if (res.failedIds.length === 0) {
        if (res.deletedIds.length > 0) {
          useApp.getState().toast(t("files.deletedToast", { count: res.deletedIds.length }), "ok");
        }
        exitSelection();
      } else {
        setSelectedIds(res.failedIds);
        setBulkFailed(true);
      }
    } catch {
      setBulkFailed(true);
    } finally {
      setBulkBusy(false);
    }
  }

  const bulkPreview = selectedFiles.slice(0, MAX_PREVIEW_NAMES);
  const bulkRemaining = Math.max(0, selectedFiles.length - bulkPreview.length);

  return (
    <div
      className="space-y-2.5"
      onKeyDown={(e) => {
        if (e.key === "Escape" && selecting && !confirmBulk && !selected) {
          e.stopPropagation();
          exitSelection();
        }
      }}
    >
      {(ordered.length > 0 || headerMeta) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {selecting && ordered.length > 0 ? (
            <>
              <div className="flex items-center gap-3 text-xs">
                <button
                  type="button"
                  onClick={() => setSelectedIds(allSelected ? [] : ordered.map((a) => a.id))}
                  className="font-medium text-accent hover:underline"
                >
                  {allSelected ? t("files.deselectAll") : t("files.selectAll")}
                </button>
                <span className="text-ink-3 tabular-nums" role="status" aria-live="polite">
                  {t("files.selectedCount", { count: activeSelectedIds.length })}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="danger"
                  disabled={activeSelectedIds.length === 0}
                  icon={<Trash2 className="size-3.5" aria-hidden />}
                  onClick={() => {
                    setBulkFailed(false);
                    setConfirmBulk(true);
                  }}
                >
                  {t("common.delete")}
                </Button>
                <Button size="sm" variant="ghost" onClick={exitSelection}>
                  {t("common.cancel")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="min-w-0 flex-1 text-xs text-ink-3">{headerMeta}</div>
              {ordered.length > 0 && (
                <Button size="sm" variant="ghost" onClick={() => setSelecting(true)}>
                  {t("files.select")}
                </Button>
              )}
            </>
          )}
        </div>
      )}

      {ordered.length ? (
        <ul className="tile-grid gap-y-5 [--tile:9rem] sm:[--tile:15rem]">
          {ordered.map((a) => {
            const source =
              a.file?.source === "upload"
                ? t("files.uploaded")
                : a.file?.source === "connector"
                  ? t("files.received")
                  : t("files.created");
            const location = showLocation && (projects.find((p) => p.id === a.projectId)?.name ?? t("files.general"));
            const match = matchById?.get(a.id);
            const checked = selectedIdSet.has(a.id);
            const title = `file-${a.id}`;

            return (
              <li key={a.id} className="relative min-w-0">
                <FileCover artifact={a} className={cn("uc-tile-live", checked && "outline-3 outline-offset-2 outline-accent")} />
                {selecting ? (
                  <button type="button" role="checkbox" aria-checked={checked} aria-labelledby={title} onClick={(e) => toggleRow(a.id, e.shiftKey)} className="uc-open">
                    <span
                      className={cn("absolute top-2 right-2 grid size-6 place-items-center border-2", checked ? "border-white bg-tile-accent text-white" : "border-ink-3 bg-surface")}
                      aria-hidden
                    >
                      {checked && <Check className="size-4" strokeWidth={3} />}
                    </span>
                  </button>
                ) : (
                  <button type="button" aria-labelledby={title} onClick={() => useApp.getState().set({ artifactId: a.id })} className="uc-open" />
                )}
                <div className="mt-2 flex items-start gap-1">
                  <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    <h3 id={title} className="line-clamp-2 row-title">{a.title}</h3>
                    <p className="mt-0.5 text-[0.875rem] text-ink-3">
                      {/* On a phone the cover already says what it is. */}
                      {location && <>{location} · </>}<span className="max-sm:hidden">{source} · {artifactLabel(a.kind, locale)} · </span>{shortDate(a.createdAt, locale)}
                    </p>
                    {match?.matchType === "semantic" && (
                      <p className="mt-1 flex items-center gap-1 text-xs font-medium text-accent">
                        <Sparkles className="size-3 shrink-0" aria-hidden />
                        {t("files.matchByMeaning")}
                      </p>
                    )}
                    {match?.snippet && <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-ink-2">{match.snippet}</p>}
                  </div>
                  {!selecting && (
                    <IconButton
                      label={t("files.deleteNamed", { name: a.title })}
                      className="relative z-[2] -mt-1.5"
                      onClick={() => {
                        setFailed(false);
                        setSelected(a);
                      }}
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </IconButton>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        (emptyState ?? (
          <EmptyState icon={<FileText className="size-5" aria-hidden />} title={t("files.empty")}>
            {t("files.emptyHint")}
          </EmptyState>
        ))
      )}

      {selected && (
        <Modal
          open
          onOpenChange={(open) => {
            if (!open && !busy) setSelected(null);
          }}
          title={t("files.deleteTitle")}
          description={
            <span className="[overflow-wrap:anywhere]">
              {t("files.deleteBody", {
                name: selected.title,
                location: projects.find((p) => p.id === selected.projectId)?.name ?? t("files.general"),
              })}
            </span>
          }
          footer={
            <>
              <Button variant="ghost" disabled={busy} onClick={() => setSelected(null)}>
                {t("common.cancel")}
              </Button>
              <Button variant="danger" loading={busy} onClick={() => void remove()}>
                {t("common.delete")}
              </Button>
            </>
          }
        >
          {failed ? <p role="alert" className="text-sm text-bad">{t("files.deleteError")}</p> : undefined}
        </Modal>
      )}

      {confirmBulk && (
        <Modal
          open
          onOpenChange={(open) => {
            if (!open && !bulkBusy) setConfirmBulk(false);
          }}
          size="sm"
          title={t("files.deleteSelectedTitle", { count: activeSelectedIds.length })}
          description={t("files.deleteSelectedBody", { count: activeSelectedIds.length })}
          footer={
            <>
              <Button variant="ghost" disabled={bulkBusy} onClick={() => setConfirmBulk(false)}>
                {t("common.cancel")}
              </Button>
              <Button variant="danger" loading={bulkBusy} onClick={() => void removeSelected()}>
                {t("files.deleteSelectedAction", { count: activeSelectedIds.length })}
              </Button>
            </>
          }
        >
          <div className="space-y-3">
            <ul className="space-y-1 rounded-xl bg-sunken px-3 py-2 text-sm text-ink-2">
              {bulkPreview.map((file) => (
                <li key={file.id} className="truncate font-medium text-ink">
                  {file.title}
                </li>
              ))}
              {bulkRemaining > 0 && (
                <li className="text-xs text-ink-3">{t("chatMenu.andMoreCount", { count: bulkRemaining })}</li>
              )}
            </ul>
            {bulkFailed && <p role="alert" className="text-sm text-bad">{t("files.deleteSelectedError")}</p>}
          </div>
        </Modal>
      )}
    </div>
  );
}

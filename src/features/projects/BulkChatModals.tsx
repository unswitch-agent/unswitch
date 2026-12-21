import { Button, cn, Field, Modal, Notice, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import type { Chat } from "@shared/types";
import { Check, FolderMinus, FolderPlus, Search } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import { ProjectMark } from "./shared";

const MAX_PREVIEW_TITLES = 5;

/** Modal to move one or more selected chats into an existing project, create a new project inline, or remove them from projects. */
export function MoveChatsToProjectModal({
  chats,
  onClose,
  onMoved,
}: {
  chats: Chat[];
  onClose: () => void;
  onMoved?: () => void;
}) {
  const t = useT();
  const projects = useApp((s) => s.projects);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(projects.length === 0);
  const [newName, setNewName] = useState("");
  const [newError, setNewError] = useState<string | null>(null);

  const sorted = useMemo(() => [...projects].sort((a, b) => b.updatedAt - a.updatedAt), [projects]);
  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () => (q ? sorted.filter((p) => p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q)) : sorted),
    [q, sorted],
  );

  const hasAnyProject = chats.some((c) => c.projectId !== null);
  const hasRunning = chats.some((c) => c.running);
  const allInProject = (projectId: string) => chats.length > 0 && chats.every((c) => c.projectId === projectId);
  const chatIds = useMemo(() => chats.map((c) => c.id), [chats]);

  const moveTo = async (targetProjectId: string | null) => {
    if (busy || chatIds.length === 0) return;
    if (targetProjectId !== null && allInProject(targetProjectId)) {
      onMoved?.();
      onClose();
      return;
    }
    setBusy(true);
    const moved = await useApp.getState().moveChatsToProject(chatIds, targetProjectId);
    setBusy(false);
    if (moved) {
      onMoved?.();
      onClose();
    }
  };

  const createAndMove = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || chatIds.length === 0) return;
    const trimmed = newName.trim();
    if (!trimmed) {
      setNewError(t("projects.nameRequired"));
      return;
    }
    setNewError(null);
    setBusy(true);
    const created = await attempt(() => api.createProject({ name: trimmed }), t("projects.createFailed"));
    if (!created) {
      setBusy(false);
      return;
    }
    useApp.getState().upsertProject(created);
    const moved = await useApp.getState().moveChatsToProject(chatIds, created.id);
    setBusy(false);
    if (moved) {
      onMoved?.();
      onClose();
    } else {
      setCreating(false);
      setNewName("");
    }
  };

  const showCreateForm = creating || projects.length === 0;

  return (
    <Modal
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      size="sm"
      title={t("chatMenu.moveSelectedTitle", { count: chats.length })}
      description={t("chatMenu.moveSelectedDesc", { count: chats.length })}
    >
      <div className="space-y-3">
        {hasRunning && <Notice tone="warn">{t("projects.moveRunningNotice")}</Notice>}

        {projects.length > 4 && (
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
            <TextInput
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("chatMenu.searchProjects")}
              aria-label={t("chatMenu.searchProjects")}
              className="pl-10"
              disabled={busy}
            />
          </div>
        )}

        {projects.length > 0 && (
          <div className="space-y-1">
            {filtered.map((p) => {
              const current = allInProject(p.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  disabled={busy}
                  onClick={() => void moveTo(p.id)}
                  className={cn(
                    "flex min-h-12 w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors hover:bg-hover disabled:opacity-50",
                    current && "bg-accent-soft/60",
                  )}
                >
                  <ProjectMark tint={p.tint} size="sm" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-ink">{p.name}</span>
                    {p.description && <span className="block truncate text-xs text-ink-3">{p.description}</span>}
                  </span>
                  {current && <Check className="size-4 shrink-0 text-accent" aria-hidden />}
                </button>
              );
            })}
            {filtered.length === 0 && (
              <p className="py-4 text-center text-sm text-ink-3">{t("chatMenu.noMatchingProjects")}</p>
            )}
          </div>
        )}

        {hasAnyProject && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void moveTo(null)}
            className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-line px-3 py-2 text-left transition-colors hover:bg-hover disabled:opacity-50"
          >
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-sunken text-ink-2" aria-hidden>
              <FolderMinus className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-ink">{t("chatMenu.removeFromProject")}</span>
              <span className="block truncate text-xs text-ink-3">{t("chatMenu.removeFromProjectHint")}</span>
            </span>
          </button>
        )}

        <div className={cn(projects.length > 0 && "border-t border-line pt-3")}>
          {projects.length === 0 && <p className="mb-3 text-sm text-ink-2">{t("chatMenu.noProjectsYet")}</p>}

          {!showCreateForm ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setNewError(null);
                setCreating(true);
              }}
              className="flex min-h-11 w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm font-medium text-accent transition-colors hover:bg-hover disabled:opacity-50"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent" aria-hidden>
                <FolderPlus className="size-4" />
              </span>
              <span className="truncate">{t("chatMenu.newProjectOption")}</span>
            </button>
          ) : (
            <form onSubmit={createAndMove} className="space-y-3">
              <Field label={t("common.name")} htmlFor="move-many-new-project-name" error={newError}>
                <TextInput
                  id="move-many-new-project-name"
                  value={newName}
                  onChange={(e) => {
                    setNewName(e.target.value);
                    if (newError) setNewError(null);
                  }}
                  placeholder={t("projects.namePlaceholder")}
                  maxLength={60}
                  autoFocus
                  autoComplete="off"
                  disabled={busy}
                />
              </Field>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {projects.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setCreating(false);
                      setNewName("");
                      setNewError(null);
                    }}
                  >
                    {t("common.cancel")}
                  </Button>
                )}
                <Button type="submit" variant="primary" size="sm" loading={busy}>
                  {t("chatMenu.createAndMove")}
                </Button>
              </div>
            </form>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** Confirmation modal to permanently delete one or more selected chats. */
export function DeleteChatsModal({
  chats,
  onClose,
  onDeleted,
}: {
  chats: Chat[];
  onClose: () => void;
  onDeleted?: (deletedIds: string[]) => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);

  const preview = chats.slice(0, MAX_PREVIEW_TITLES);
  const remaining = Math.max(0, chats.length - preview.length);

  const confirmBulk = async () => {
    if (busy || chats.length === 0) return;
    setBusy(true);
    const res = await useApp.getState().deleteChats(chats.map((c) => c.id));
    setBusy(false);
    if (!res) return;
    onDeleted?.(res.deletedIds);
    onClose();
  };

  return (
    <Modal
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      size="sm"
      title={t("chatMenu.deleteSelectedTitle", { count: chats.length })}
      description={t("chatMenu.deleteSelectedDesc", { count: chats.length })}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="danger" loading={busy} onClick={() => void confirmBulk()}>
            {t("chatMenu.deleteSelectedAction", { count: chats.length })}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <ul className="space-y-1 rounded-xl border border-line bg-sunken/50 px-3 py-2 text-sm text-ink-2">
          {preview.map((chat) => (
            <li key={chat.id} className="truncate font-medium text-ink">
              {chat.title}
            </li>
          ))}
          {remaining > 0 && (
            <li className="text-xs text-ink-3">{t("chatMenu.andMoreCount", { count: remaining })}</li>
          )}
        </ul>
        <p className="text-sm text-ink-3">{t("chatMenu.cannotUndo")}</p>
      </div>
    </Modal>
  );
}

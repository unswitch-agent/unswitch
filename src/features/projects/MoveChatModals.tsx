import { Button, cn, Field, Modal, Notice, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { relativeTime, sortChats } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import type { Chat, Project } from "@shared/types";
import { Check, FolderClosed, FolderMinus, FolderPlus, Search } from "lucide-react";
import { type FormEvent, useId, useMemo, useState } from "react";
import { ProjectMark } from "./shared";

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
  const nameId = useId();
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
  const allInProject = (projectId: string) => chats.length > 0 && chats.every((c) => c.projectId === projectId);
  const chatIds = chats.map((c) => c.id);
  const single = chats.length === 1 ? chats[0] : undefined;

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
      title={single
        ? t(single.projectId ? "chatMenu.changeProject" : "chatMenu.moveToProject")
        : t("chatMenu.moveSelectedTitle", { count: chats.length })}
      description={
        <span className="block [overflow-wrap:anywhere]">
          {single ? t("chatMenu.moveToProjectDesc", { title: single.title }) : t("chatMenu.moveSelectedDesc", { count: chats.length })}
        </span>
      }
    >
      <div className="space-y-3">
        {chats.some((c) => c.running) && <Notice tone="warn">{t(single ? "chatMenu.moveRunningNotice" : "projects.moveRunningNotice")}</Notice>}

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
              <Field label={t("common.name")} htmlFor={nameId} error={newError}>
                <TextInput
                  id={nameId}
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

/** Modal to pick one or more existing chats and move them into a project. */
export function AddExistingChatsModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const allChats = useApp((s) => s.chats);
  const projects = useApp((s) => s.projects);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const projectsById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const candidates = useMemo(
    () => sortChats(allChats.filter((c) => !c.todayRunId && c.projectId !== project.id && (c.title !== "New chat" || Boolean(c.preview) || c.running))),
    [allChats, project.id],
  );
  const candidateIds = useMemo(() => new Set(candidates.map((c) => c.id)), [candidates]);
  const activeSelected = useMemo(() => selected.filter((id) => candidateIds.has(id)), [selected, candidateIds]);
  const selectedSet = useMemo(() => new Set(activeSelected), [activeSelected]);

  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      q
        ? candidates.filter((c) => {
            const ownerName = c.projectId ? (projectsById.get(c.projectId)?.name ?? "") : "";
            return (
              c.title.toLowerCase().includes(q) ||
              c.preview.toLowerCase().includes(q) ||
              ownerName.toLowerCase().includes(q)
            );
          })
        : candidates,
    [q, candidates, projectsById],
  );

  const hasSelectedRunning = candidates.some((c) => selectedSet.has(c.id) && c.running);

  const toggle = (id: string) => {
    setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  };

  const submit = async () => {
    if (busy || activeSelected.length === 0) return;
    setBusy(true);
    const moved = await useApp.getState().moveChatsToProject(activeSelected, project.id);
    setBusy(false);
    if (!moved) return;
    const movedIds = new Set(moved.map((c) => c.id));
    const left = activeSelected.filter((id) => !movedIds.has(id));
    if (left.length === 0) onClose();
    else setSelected(left);
  };

  return (
    <Modal
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      size="md"
      title={t("projects.addExistingTitle")}
      description={<span className="block [overflow-wrap:anywhere]">{t("projects.addExistingDesc", { name: project.name })}</span>}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" loading={busy} disabled={activeSelected.length === 0} onClick={() => void submit()}>
            {t("projects.addExistingConfirm", { count: activeSelected.length })}
          </Button>
        </>
      }
    >
      {candidates.length === 0 ? (
        <p className="py-6 text-center text-sm text-ink-3">{t("projects.addExistingEmpty")}</p>
      ) : (
        <div className="space-y-3">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
            <TextInput
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("projects.addExistingSearch")}
              aria-label={t("projects.addExistingSearch")}
              className="pl-10"
              disabled={busy}
            />
          </div>

          {hasSelectedRunning && <Notice tone="warn">{t("projects.moveRunningNotice")}</Notice>}

          <div className="space-y-1">
            {filtered.map((c) => {
              const checked = selectedSet.has(c.id);
              const owner = c.projectId ? projectsById.get(c.projectId) : undefined;
              return (
                <button
                  key={c.id}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  disabled={busy}
                  onClick={() => toggle(c.id)}
                  className={cn(
                    "flex min-h-14 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-hover disabled:opacity-50",
                    checked && "bg-accent-soft/50",
                  )}
                >
                  <span
                    className={cn(
                      "grid size-4.5 shrink-0 place-items-center rounded-md border transition-colors",
                      checked ? "border-accent bg-accent text-accent-ink" : "border-line-strong bg-surface",
                    )}
                    aria-hidden
                  >
                    {checked && <Check className="size-3" strokeWidth={3} />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-ink">{c.title}</span>
                    {c.preview && <span className="mt-0.5 block truncate text-xs text-ink-3">{c.preview}</span>}
                  </span>
                  <span className="shrink-0 text-right">
                    {owner && (
                      <span className="mb-0.5 inline-flex max-w-28 items-center gap-1 rounded-md bg-sunken px-2 py-0.5 text-[0.75rem] text-ink-2">
                        <FolderClosed className="size-3 shrink-0" aria-hidden />
                        <span className="truncate">{owner.name}</span>
                      </span>
                    )}
                    <span className="block text-xs text-ink-3">{relativeTime(c.updatedAt, locale)}</span>
                  </span>
                </button>
              );
            })}
            {filtered.length === 0 && (
              <p className="py-6 text-center text-sm text-ink-3">{t("projects.addExistingNoMatch")}</p>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

import {
  Button,
  cn,
  EmptyState,
  IconButton,
  Menu,
  MenuItem,
  MenuSeparator,
  Notice,
  Segmented,
  Spinner,
} from "@/design/ui";
import { api, ApiError } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useScreenPart } from "@/lib/screenParts";
import { useApp } from "@/lib/store";
import type { NoteTreeNode, NotesWorkspace } from "@shared/types";
import { shownPath } from "@shared/windows-paths";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  FilePlus,
  FileText,
  FolderClosed,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  Search,
  Settings,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { MovedFromNotion } from "./MovedFromNotion";
import { NoteActionModals } from "./NoteActionModals";
import { foundAt, useNotesLive } from "./notesLive";
import { NoteConflict } from "./NoteConflict";
import { RichNoteEditor } from "./RichNoteEditor";
import { moveUnsaved, useNote } from "./useNote";
import { vaultIssueHints } from "./vaultStatus";

type ViewMode = "rich" | "markdown";

function displayLabel(node: NoteTreeNode): string {
  if (node.kind === "note" && node.name.toLowerCase().endsWith(".md")) {
    return node.name.slice(0, -3);
  }
  return node.name;
}

function firstNotePath(nodes: NoteTreeNode[]): string | null {
  for (const node of nodes) {
    if (node.kind === "note") return node.path;
    if (node.children) {
      const found = firstNotePath(node.children);
      if (found) return found;
    }
  }
  return null;
}

function containsNote(nodes: NoteTreeNode[], target: string): boolean {
  for (const node of nodes) {
    if (node.kind === "note" && node.path === target) return true;
    if (node.children && containsNote(node.children, target)) return true;
  }
  return false;
}

function filterTree(nodes: NoteTreeNode[], query: string): NoteTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const out: NoteTreeNode[] = [];
  for (const node of nodes) {
    const match = node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q);
    if (node.kind === "folder") {
      const children = filterTree(node.children ?? [], q);
      if (match || children.length > 0) out.push({ ...node, children });
    } else if (match) {
      out.push(node);
    }
  }
  return out;
}

function ancestorFolders(relPath: string): string[] {
  const parts = relPath.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    out.push(parts.slice(0, i).join("/"));
  }
  return out;
}

function starterNoteContent(relPath: string): string {
  const base = relPath.split("/").pop() ?? "Note";
  const title = base.replace(/\.md$/i, "").trim() || "Note";
  return `# ${title}\n\n`;
}

interface TreeRowProps {
  node: NoteTreeNode;
  depth: number;
  activePath: string | null;
  expanded: Set<string>;
  forceExpand: boolean;
  onToggleFolder: (path: string) => void;
  onOpenNote: (path: string) => void;
  onCreateNoteIn: (folderPath: string) => void;
  onCreateFolderIn: (folderPath: string) => void;
  onRename: (node: NoteTreeNode) => void;
  onDelete: (node: NoteTreeNode) => void;
}

function TreeRow({
  node,
  depth,
  activePath,
  expanded,
  forceExpand,
  onToggleFolder,
  onOpenNote,
  onCreateNoteIn,
  onCreateFolderIn,
  onRename,
  onDelete,
}: TreeRowProps) {
  const t = useT();
  const isFolder = node.kind === "folder";
  const isOpen = isFolder && (forceExpand || expanded.has(node.path));
  const isActive = !isFolder && node.path === activePath;
  const padLeft = 10 + depth * 14;

  return (
    <li>
      <div className="group relative flex items-center">
        <button
          type="button"
          onClick={() => (isFolder ? onToggleFolder(node.path) : onOpenNote(node.path))}
          style={{ paddingLeft: `${padLeft}px` }}
          data-current={isActive || undefined}
          className="menu-item min-w-0 flex-1 gap-2 pr-8"
        >
          {isFolder ? (
            <>
              <ChevronRight
                className={cn("size-3.5 shrink-0 text-ink-3 transition-transform duration-150", isOpen && "rotate-90")}
                aria-hidden
              />
              {isOpen ? (
                <FolderOpen className="size-4 shrink-0 text-ink-3" aria-hidden />
              ) : (
                <FolderClosed className="size-4 shrink-0 text-ink-3" aria-hidden />
              )}
            </>
          ) : (
            <FileText className={cn("ml-[1.125rem] size-4 shrink-0", !isActive && "text-ink-3")} aria-hidden />
          )}
          <span className="min-w-0 flex-1 truncate">{displayLabel(node)}</span>
        </button>

        <span className="absolute right-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100">
          <Menu
            align="end"
            trigger={
              <IconButton label={t("notes.entryActions", { name: displayLabel(node) })} size="sm" tip={false} className={isActive ? "text-white!" : undefined}>
                <MoreHorizontal className="size-4" />
              </IconButton>
            }
          >
            {isFolder && (
              <>
                <MenuItem icon={<FilePlus className="size-4" />} onSelect={() => onCreateNoteIn(node.path)}>
                  {t("notes.newNoteHere")}
                </MenuItem>
                <MenuItem icon={<FolderPlus className="size-4" />} onSelect={() => onCreateFolderIn(node.path)}>
                  {t("notes.newFolderHere")}
                </MenuItem>
                <MenuSeparator />
              </>
            )}
            <MenuItem icon={<Pencil className="size-4" />} onSelect={() => onRename(node)}>
              {t("notes.renameOrMove")}
            </MenuItem>
            <MenuItem icon={<Trash2 className="size-4" />} danger onSelect={() => onDelete(node)}>
              {t("common.delete")}
            </MenuItem>
          </Menu>
        </span>
      </div>

      {isFolder && isOpen && node.children && node.children.length > 0 && (
        <ul className="mt-0.5 space-y-0.5">
          {node.children.map((child) => (
            <TreeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              activePath={activePath}
              expanded={expanded}
              forceExpand={forceExpand}
              onToggleFolder={onToggleFolder}
              onOpenNote={onOpenNote}
              onCreateNoteIn={onCreateNoteIn}
              onCreateFolderIn={onCreateFolderIn}
              onRename={onRename}
              onDelete={onDelete}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function NotesPage() {
  const t = useT();
  const [searchParams] = useSearchParams();
  const requestedPath = searchParams.get("path");
  /** The note the address asks for, until it or another one was opened. */
  const requestedPathRef = useRef<string | null>(null);
  useEffect(() => { requestedPathRef.current = requestedPath; }, [requestedPath]);
  const notesVersion = useApp((s) => s.notesVersion);
  useNotesLive();

  const [workspace, setWorkspace] = useState<NotesWorkspace | null>(null);
  /** The fingerprint of the notes when the list was read. */
  const listedAt = useRef<string | undefined>(undefined);
  const [loadingTree, setLoadingTree] = useState(true);
  const [activePath, setActivePath] = useState<string | null>(null);
  const note = useNote(activePath);
  const { content } = note;
  const [viewMode, setViewMode] = useState<ViewMode>("rich");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  // Beside the list there is always a note. On a phone the list comes first, and a note opens when someone asks for it.
  const [mobileShowList, setMobileShowList] = useState(true);

  // Dialog states
  const [createNoteModal, setCreateNoteModal] = useState<{ folder: string } | null>(null);
  const [createFolderModal, setCreateFolderModal] = useState<{ folder: string } | null>(null);
  const [renameTarget, setRenameTarget] = useState<NoteTreeNode | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<NoteTreeNode | null>(null);
  const [draftInput, setDraftInput] = useState("");
  const [nameTaken, setNameTaken] = useState(false);
  const [modalBusy, setModalBusy] = useState(false);

  const activePathRef = useRef<string | null>(null);
  const noteRef = useRef(note);
  activePathRef.current = activePath;
  noteRef.current = note;

  // Leaving a note saves it. An edit that can't be saved is kept until the note is opened again.
  const openNote = useCallback((relPath: string, asked = true) => {
    setActivePath(relPath);
    if (asked) {
      requestedPathRef.current = null;
      setMobileShowList(false);
    }
    setExpanded((prev) => {
      const ancestors = ancestorFolders(relPath);
      if (ancestors.every((a) => prev.has(a))) return prev;
      return new Set([...prev, ...ancestors]);
    });
  }, []);

  const tRef = useRef(t);
  tRef.current = t;

  // Initial load & live refresh when assistant modifies notes (SSE notes.changed)
  useEffect(() => {
    // The page's own save raises the version twice: by its event, and by the next look, which finds what is listed already.
    if (!requestedPathRef.current && listedAt.current !== undefined && listedAt.current === foundAt(notesVersion)) return;
    let alive = true;
    void api
      .getNotes()
      .then((res) => {
        if (!alive) return;
        listedAt.current = res.fingerprint;
        setWorkspace(res.workspace);
        setLoadingTree(false);
        if (res.workspace.vaultIssue) return;
        const cur = activePathRef.current;
        const wanted = requestedPathRef.current;
        if (wanted && containsNote(res.workspace.tree, wanted)) {
          openNote(wanted);
        } else if (!cur || (!containsNote(res.workspace.tree, cur) && noteRef.current.save === "saved")) {
          const first = firstNotePath(res.workspace.tree);
          if (first) openNote(first, false);
          else setActivePath(null);
        }
      })
      .catch((err) => {
        if (!alive) return;
        setLoadingTree(false);
        useApp.getState().toast(err instanceof Error ? err.message : tRef.current("notes.loadError"), "bad");
      });
    return () => {
      alive = false;
    };
  }, [notesVersion, requestedPath, openNote]);

  const toggleFolder = useCallback((path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const openCreateNote = (folder = "") => {
    setDraftInput("");
    setNameTaken(false);
    setCreateNoteModal({ folder });
  };

  const openCreateFolder = (folder = "") => {
    setDraftInput("");
    setCreateFolderModal({ folder });
  };

  const submitCreateNote = async () => {
    if (!createNoteModal) return;
    const raw = draftInput.trim().replace(/^\/+/, "");
    if (!raw) return;
    const combined = createNoteModal.folder ? `${createNoteModal.folder}/${raw}` : raw;
    const withExt = combined.toLowerCase().endsWith(".md") ? combined : `${combined}.md`;
    setModalBusy(true);
    try {
      const res = await api.createNote(withExt, starterNoteContent(withExt));
      setWorkspace(res.workspace);
      openNote(res.note.path);
      setCreateNoteModal(null);
    } catch (err) {
      if (err instanceof ApiError && err.code === "note-changed") setNameTaken(true);
      else useApp.getState().toast(err instanceof Error ? err.message : t("notes.createError"), "bad");
    } finally {
      setModalBusy(false);
    }
  };

  const submitCreateFolder = async () => {
    if (!createFolderModal) return;
    const raw = draftInput.trim().replace(/^\/+|\/+$/g, "");
    if (!raw) return;
    const combined = createFolderModal.folder ? `${createFolderModal.folder}/${raw}` : raw;
    setModalBusy(true);
    try {
      const res = await api.createNoteFolder(combined);
      setWorkspace(res.workspace);
      setExpanded((prev) => {
        const next = new Set(prev);
        for (const a of ancestorFolders(res.path)) next.add(a);
        next.add(res.path);
        return next;
      });
      setCreateFolderModal(null);
    } catch (err) {
      useApp.getState().toast(err instanceof Error ? err.message : t("notes.createError"), "bad");
    } finally {
      setModalBusy(false);
    }
  };

  const submitRename = async () => {
    if (!renameTarget) return;
    const raw = draftInput.trim().replace(/^\/+|\/+$/g, "");
    if (!raw || raw === renameTarget.path) {
      setRenameTarget(null);
      return;
    }
    const nextPath = renameTarget.kind === "note" && !raw.toLowerCase().endsWith(".md") ? `${raw}.md` : raw;
    setModalBusy(true);
    try {
      // A conflict has to be settled first, or the edit would stay behind under the old name.
      if (!await note.saveNow()) {
        setRenameTarget(null);
        return;
      }
      const res = await api.renameNoteEntry(renameTarget.path, nextPath);
      moveUnsaved(renameTarget.path, res.path);
      setWorkspace(res.workspace);
      const cur = activePathRef.current;
      if (cur) {
        if (cur === renameTarget.path) {
          setActivePath(res.path);
        } else if (renameTarget.kind === "folder" && cur.startsWith(`${renameTarget.path}/`)) {
          setActivePath(`${res.path}${cur.slice(renameTarget.path.length)}`);
        }
      }
      setExpanded((prev) => {
        const next = new Set(prev);
        for (const a of ancestorFolders(res.path)) next.add(a);
        return next;
      });
      setRenameTarget(null);
    } catch (err) {
      useApp.getState().toast(err instanceof Error ? err.message : t("notes.renameError"), "bad");
    } finally {
      setModalBusy(false);
    }
  };

  const submitDelete = async () => {
    if (!deleteTarget) return;
    setModalBusy(true);
    try {
      const target = deleteTarget;
      const res = await api.deleteNoteEntry(target.path);
      moveUnsaved(target.path, null);
      setWorkspace(res.workspace);
      setDeleteTarget(null);
      const cur = activePathRef.current;
      const wasAffected = cur === target.path || (target.kind === "folder" && cur?.startsWith(`${target.path}/`));
      if (wasAffected) {
        note.discard();
        const nextNote = firstNotePath(res.workspace.tree);
        if (nextNote) openNote(nextNote);
        else setActivePath(null);
      }
    } catch (err) {
      useApp.getState().toast(err instanceof Error ? err.message : t("notes.deleteError"), "bad");
    } finally {
      setModalBusy(false);
    }
  };

  const root = useRef<HTMLDivElement>(null);
  const notesIn = (nodes: readonly NoteTreeNode[]): NoteTreeNode[] => nodes.flatMap(node => node.kind === "folder" ? notesIn(node.children ?? []) : [node]);
  useScreenPart({
    root: () => root.current, loading: loadingTree,
    items: () => notesIn(workspace?.tree ?? []).map(node => ({ words: [displayLabel(node), node.path], open: () => openNote(node.path) })),
  });

  const visibleTree = useMemo(() => filterTree(workspace?.tree ?? [], query), [workspace?.tree, query]);
  const breadcrumbs = activePath ? activePath.split("/") : [];

  const viewOptions: { value: ViewMode; label: string }[] = [
    { value: "rich", label: t("notes.modeRich") },
    { value: "markdown", label: t("notes.modeMarkdown") },
  ];

  const providerBadge =
    workspace?.provider === "obsidian"
      ? t("notes.providerBadgeObsidian")
      : t("notes.providerBadgeBuiltIn");

  if (workspace?.vaultIssue) {
    const permission = workspace.vaultIssue === "permission";
    return (
      <section className="grid h-full overflow-y-auto p-5" aria-label={t("nav.notes")}>
        <div className="m-auto max-w-md text-center">
          <h1 className="font-display text-xl text-ink">{t(permission ? "notes.vaultPermission" : "notes.vaultUnavailable")}</h1>
          <p className="my-3 text-sm text-ink-2">{t(vaultIssueHints[workspace.vaultIssue])}</p>
          <p className="mb-4 font-mono text-xs text-ink-3 [overflow-wrap:anywhere]">{shownPath(workspace.rootPath)}</p>
          <Link className="inline-flex min-h-11 items-center font-medium text-accent hover:underline" to="/settings?section=notes">{t("notes.settingsLink")}</Link>
        </div>
      </section>
    );
  }

  return (
    <div ref={root} className="note-panes flex h-full min-h-0 overflow-hidden">
      {/* Left hierarchical tree */}
      <aside
        aria-label={t("notes.treeAria")}
        className={cn(
          "flex h-full w-full shrink-0 flex-col border-r border-line bg-bg md:w-68 lg:w-72",
          activePath && !mobileShowList ? "hidden md:flex" : "flex",
        )}
      >
        <div className="corner-room flex h-14 shrink-0 items-center justify-between gap-2 pr-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="page-name truncate font-hero text-[2.125rem] text-ink">{t("nav.notes")}</h1>
          </div>
          <div className="flex items-center gap-0.5">
            <IconButton label={t("notes.newNote")} size="sm" onClick={() => openCreateNote()}>
              <FilePlus className="size-4" />
            </IconButton>
            <IconButton label={t("notes.newFolder")} size="sm" onClick={() => openCreateFolder()}>
              <FolderPlus className="size-4" />
            </IconButton>
            <Link
              to="/settings?section=notes"
              aria-label={t("notes.settingsLink")}
              className="inline-flex size-8 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-hover hover:text-ink"
            >
              <Settings className="size-4" />
            </Link>
          </div>
        </div>
        <div className="shrink-0 px-3.5 empty:hidden"><MovedFromNotion /></div>

        <div className="px-3 pt-2.5 pb-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" aria-hidden />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("notes.searchPlaceholder")}
              aria-label={t("notes.searchPlaceholder")}
              className="h-9 w-full rounded-xl border border-line-strong bg-surface pr-3 pl-8 text-sm text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {loadingTree ? (
            <div className="grid h-32 place-items-center">
              <Spinner />
            </div>
          ) : visibleTree.length === 0 ? (
            <div className="px-3 py-8 text-center text-sm text-ink-3">
              {query.trim() ? t("notes.noMatches") : t("notes.emptyTree")}
            </div>
          ) : (
            <ul className="space-y-0.5">
              {visibleTree.map((node) => (
                <TreeRow
                  key={node.path}
                  node={node}
                  depth={0}
                  activePath={activePath}
                  expanded={expanded}
                  forceExpand={query.trim().length > 0}
                  onToggleFolder={toggleFolder}
                  onOpenNote={openNote}
                  onCreateNoteIn={(f) => openCreateNote(f)}
                  onCreateFolderIn={(f) => openCreateFolder(f)}
                  onRename={(n) => {
                    setDraftInput(n.path);
                    setRenameTarget(n);
                  }}
                  onDelete={(n) => setDeleteTarget(n)}
                />
              ))}
            </ul>
          )}
        </div>

        {workspace && (
          <footer className="shrink-0 border-t border-line px-3.5 py-2.5 text-xs text-ink-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-ink-2">{providerBadge}</span>
              <Link to="/settings?section=notes" className="text-accent hover:underline">
                {t("common.change")}
              </Link>
            </div>
            <p className="mt-1 truncate font-mono text-[0.75rem] text-ink-3" title={shownPath(workspace.rootPath)}>
              {shownPath(workspace.rootPath)}
            </p>
          </footer>
        )}
      </aside>

      {/* Right WYSIWYG Rich / Markdown editor pane */}
      <section
        aria-label={t("notes.editorAria")}
        className={cn(
          "flex min-w-0 flex-1 flex-col bg-surface",
          activePath && !mobileShowList ? "flex" : "hidden md:flex",
        )}
      >
        {!activePath ? (
          <div className="grid flex-1 place-items-center p-6">
            <EmptyState
              icon={<NotebookPen className="size-5" />}
              title={t("notes.selectTitle")}
              action={
                <Button variant="primary" icon={<FilePlus className="size-4" />} onClick={() => openCreateNote()}>
                  {t("notes.newNote")}
                </Button>
              }
            >
              {t("notes.selectBody")}
            </EmptyState>
          </div>
        ) : (
          <>
            <header className="flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-1.5 max-md:pl-14 sm:px-5">
              <div className="flex min-w-0 flex-1 basis-44 items-center gap-2">
                <IconButton label={t("notes.backToList")} size="sm" tip={false} className="md:hidden" onClick={() => setMobileShowList(true)}>
                  <ChevronLeft className="size-4.5" />
                </IconButton>
                <div className="flex min-w-0 items-center gap-1 text-sm">
                  {breadcrumbs.map((part, i) => {
                    const last = i === breadcrumbs.length - 1;
                    return (
                      <span key={`${i}:${part}`} className="flex min-w-0 items-center gap-1">
                        {i > 0 && <span className="text-ink-3">/</span>}
                        <span className={cn("truncate", last ? "font-semibold text-ink" : "text-ink-3")}>
                          {part}
                        </span>
                      </span>
                    );
                  })}
                </div>
                <span className="hidden items-center gap-1 rounded-md bg-sunken px-2 py-0.5 text-[0.75rem] font-medium text-ink-3 sm:inline-flex">
                  {note.save === "saving" ? (
                    <>
                      <Spinner className="size-3" />
                      {t("notes.saving")}
                    </>
                  ) : note.save !== "saved" ? (
                    t("notes.unsaved")
                  ) : (
                    <>
                      <Check className="size-3 text-ok" strokeWidth={2.5} aria-hidden />
                      {t("notes.saved")}
                    </>
                  )}
                </span>
              </div>

              <div className="flex max-w-full flex-wrap items-center gap-2">
                <Segmented
                  label={t("notes.viewModeAria")}
                  value={viewMode}
                  onChange={setViewMode}
                  options={viewOptions}
                  className="[&>button]:h-8 [&>button]:px-2 [&>button]:text-xs"
                />
                <IconButton
                  label={t("notes.renameOrMove")}
                  size="sm"
                  onClick={() => {
                    const name = activePath.split("/").pop() ?? activePath;
                    setDraftInput(activePath);
                    setRenameTarget({ path: activePath, name, kind: "note" });
                  }}
                >
                  <Pencil className="size-4" />
                </IconButton>
                <IconButton
                  label={t("common.delete")}
                  size="sm"
                  onClick={() => {
                    const name = activePath.split("/").pop() ?? activePath;
                    setDeleteTarget({ path: activePath, name, kind: "note" });
                  }}
                >
                  <Trash2 className="size-4" />
                </IconButton>
              </div>
            </header>

            {note.save === "conflict" && <NoteConflict gone={note.gone} onResolve={note.resolve} />}
            {note.status === "loading" ? (
              <div className="grid flex-1 place-items-center">
                <Spinner />
              </div>
            ) : note.status === "failed" ? (
              <div className="grid flex-1 place-items-center p-6">
                <Notice tone="bad" action={<Button size="sm" onClick={note.reload}>{t("common.tryAgain")}</Button>}>{t("notes.drawer.loadError")}</Notice>
              </div>
            ) : viewMode === "rich" ? (
              <RichNoteEditor
                key={activePath}
                value={content}
                externalRevision={note.revision}
                placeholder={t("notes.richPlaceholder")}
                ariaLabel={t("notes.editorAria")}
                onChange={note.edit}
                onSaveNow={() => void note.saveNow()}
                onBlurSave={() => void note.saveNow()}
              />
            ) : (
              <textarea
                value={content}
                onChange={(e) => note.edit(e.target.value)}
                onBlur={() => void note.saveNow()}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    void note.saveNow();
                  } else if (e.key === "Tab") {
                    e.preventDefault();
                    const el = e.currentTarget;
                    const s = el.selectionStart;
                    const end = el.selectionEnd;
                    const next = `${content.slice(0, s)}  ${content.slice(end)}`;
                    note.edit(next);
                    window.requestAnimationFrame(() => el.setSelectionRange(s + 2, s + 2));
                  }
                }}
                placeholder={t("notes.editorPlaceholder")}
                aria-label={t("notes.editorAria")}
                spellCheck
                className="h-full min-h-0 flex-1 resize-none bg-surface p-5 font-mono text-sm leading-relaxed text-ink outline-none placeholder:text-ink-3 sm:p-7"
              />
            )}
          </>
        )}
      </section>

      <NoteActionModals
        createNoteModal={createNoteModal}
        onCloseCreateNote={() => setCreateNoteModal(null)}
        onSubmitCreateNote={() => void submitCreateNote()}
        createFolderModal={createFolderModal}
        onCloseCreateFolder={() => setCreateFolderModal(null)}
        onSubmitCreateFolder={() => void submitCreateFolder()}
        renameTarget={renameTarget}
        onCloseRename={() => setRenameTarget(null)}
        onSubmitRename={() => void submitRename()}
        deleteTarget={deleteTarget}
        deleteTargetName={deleteTarget ? displayLabel(deleteTarget) : ""}
        onCloseDelete={() => setDeleteTarget(null)}
        onSubmitDelete={() => void submitDelete()}
        nameTaken={nameTaken}
        draftInput={draftInput}
        onDraftInputChange={(value) => {
          setDraftInput(value);
          setNameTaken(false);
        }}
        modalBusy={modalBusy}
      />
    </div>
  );
}

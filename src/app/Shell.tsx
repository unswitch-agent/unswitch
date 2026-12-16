import { ErrorBoundary } from "@/design/ErrorBoundary";
import { Logo, Wordmark } from "@/design/icons";
import { cn, Dot, IconButton, Kbd, StatusPill, Tip } from "@/design/ui";
import { ArtifactPanel } from "@/features/chat/ArtifactPanel";
import { PluginSidePanels } from "@/lib/pluginUi";
import { ProjectMark } from "@/features/projects/shared";
import { useTodayAlerts } from "@/features/today/useTodayAlerts";
import { modKey, sortChats } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { readFlag, STORAGE_KEYS, writeFlag } from "@/lib/storage";
import { useApp } from "@/lib/store";
import type { Chat } from "@shared/types";
import {
  Activity,
  Brain,
  CalendarClock,
  ChevronRight,
  ChevronUp,
  FolderClosed,
  Files,
  FolderOpen,
  KeyRound,
  NotebookPen,
  PanelLeft,
  PanelLeftClose,
  Pin,
  Plug,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  SquarePen,
  Sun,
  Wand,
  X,
} from "lucide-react";
import { Dialog, Popover } from "radix-ui";
import { type DragEvent, useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { ChatMenu } from "./ChatMenu";

const CHAT_DRAG_MIME = "application/x-unswitch-chat";

function isChatDrag(e: DragEvent): boolean {
  return Boolean(e.dataTransfer && Array.from(e.dataTransfer.types).includes(CHAT_DRAG_MIME));
}

function closeNav() {
  useApp.getState().set({ navOpen: false });
}

function setCollapsed(value: boolean) {
  useApp.getState().set({ navCollapsed: value });
  writeFlag(STORAGE_KEYS.navCollapsed, value);
}

/** Opens navigation: drawer on small screens, sidebar on desktop. */
export function NavToggle({ className }: { className?: string }) {
  const t = useT();
  const collapsed = useApp((s) => s.navCollapsed);
  return (
    <>
      <IconButton label={t("nav.openMenu")} tip={false} className={cn("md:hidden", className)} onClick={() => useApp.getState().set({ navOpen: true })}>
        <PanelLeft className="size-5" />
      </IconButton>
      {collapsed && (
        <IconButton label={t("nav.showSidebar")} className={cn("hidden md:inline-flex", className)} onClick={() => setCollapsed(false)}>
          <PanelLeft className="size-5" />
        </IconButton>
      )}
    </>
  );
}

function NavItem({
  to,
  icon,
  label,
  badge,
  disabled,
  disabledReason,
}: {
  to: string;
  icon: React.ReactNode;
  label: string;
  badge?: React.ReactNode;
  disabled?: boolean;
  disabledReason?: string;
}) {
  if (disabled) {
    const button = (
      <button
        type="button"
        disabled
        aria-disabled="true"
        aria-label={disabledReason ? `${label} — ${disabledReason}` : label}
        className="flex h-9 w-full cursor-not-allowed items-center gap-3 rounded-xl px-3 text-left text-[0.9rem] text-ink-3 opacity-55"
      >
        <span className="text-ink-3">{icon}</span>
        <span className="flex-1 truncate">{label}</span>
        {badge}
      </button>
    );
    return disabledReason ? (
      <Tip label={disabledReason} side="right">
        <span className="block" title={disabledReason}>
          {button}
        </span>
      </Tip>
    ) : (
      button
    );
  }
  return (
    <NavLink
      to={to}
      onClick={closeNav}
      className={({ isActive }) =>
        cn(
          "flex h-9 items-center gap-3 rounded-xl px-3 text-[0.9rem] transition-colors",
          isActive ? "bg-pressed font-medium text-ink" : "text-ink-2 hover:bg-hover hover:text-ink",
        )
      }
    >
      <span className="text-ink-3">{icon}</span>
      <span className="flex-1 truncate">{label}</span>
      {badge}
    </NavLink>
  );
}

function NavSection({
  id,
  label,
  storageKey,
  badge,
  children,
}: {
  id: string;
  label: string;
  storageKey: string;
  badge?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(() => readFlag(storageKey, true));
  const toggle = () => {
    const next = !open;
    setOpen(next);
    writeFlag(storageKey, next);
  };
  return (
    <div>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={id}
        className="group flex h-7 w-full items-center gap-1.5 rounded-lg px-2.5 text-left text-[0.6875rem] font-semibold tracking-[0.06em] text-ink-3/90 uppercase transition-colors hover:text-ink-2"
      >
        <ChevronRight
          className={cn("size-3 shrink-0 transition-transform duration-150", open && "rotate-90")}
          aria-hidden
        />
        <span className="flex-1 truncate">{label}</span>
        {!open && badge}
      </button>
      {open && (
        <div id={id} className="mt-0.5 space-y-0.5">
          {children}
        </div>
      )}
    </div>
  );
}

function LocalStatusPill() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const offline = useApp((s) => s.status === "offline");
  const runtime = useApp((s) => s.runtime);
  const chats = useApp((s) => s.chats);
  const schedules = useApp((s) => s.schedules);
  const connections = useApp((s) => s.connections);

  const runningChats = chats.filter((c) => c.running).length;
  const enabledSchedules = schedules.filter((s) => s.enabled).length;
  const runningSchedules = schedules.filter((s) => s.lastRunStatus === "running").length;
  const readyApps = connections.filter((c) => c.state === "ready").length;
  const attentionApps = connections.filter((c) => c.state === "needs-attention").length;

  const sandboxLabel =
    runtime?.sandboxEngine === "macos-seatbelt"
      ? t("folders.sandboxEngine.macos")
      : runtime?.sandboxEngine === "linux-bwrap"
        ? t("folders.sandboxEngine.linux")
        : t("common.off");

  const isolation = runtime?.isolation;
  const isolationLabel =
    isolation?.state !== "enforced"
      ? t("nav.statusPopover.isolationOff")
      : isolation.engine === "macos-seatbelt"
        ? t("folders.sandboxEngine.macos")
        : t("folders.sandboxEngine.linux");

  const keyringLabel =
    runtime?.keyring === "macos-keychain"
      ? t("settings.privacy.keyring.macos")
      : runtime?.keyring === "linux-secret-service"
        ? t("settings.privacy.keyring.linux")
        : runtime?.keyring === "windows-dpapi"
          ? t("settings.privacy.keyring.windows")
          : runtime?.keyring === "env"
            ? t("settings.privacy.keyring.env")
            : t("settings.privacy.keyring.fileFallback");

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="mt-1.5 flex h-9 w-full items-center gap-2.5 rounded-full border border-line/85 bg-surface/85 px-3 text-left text-[0.8125rem] font-medium text-ink-2 shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors hover:border-line-strong hover:bg-surface hover:text-ink"
        >
          <span className="grid size-4 shrink-0 place-items-center">
            <Dot tone={offline ? "warn" : "ok"} pulse={offline || runningChats > 0 || runningSchedules > 0} />
          </span>
          <span className="min-w-0 flex-1 truncate">
            {offline ? t("nav.reconnecting") : t("nav.runningOn", { location: t("nav.thisComputer") })}
          </span>
          <ChevronUp
            className={cn("size-3.5 shrink-0 text-ink-3 transition-transform duration-150", open && "rotate-180")}
            aria-hidden
          />
        </button>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="z-[75] w-72 animate-pop rounded-2xl border border-line bg-raised p-3.5 shadow-overlay outline-none"
        >
          <div className="flex items-center justify-between gap-2 pb-3">
            <StatusPill tone={offline ? "warn" : "ok"}>
              {offline ? t("nav.reconnecting") : t("nav.statusPopover.healthy")}
            </StatusPill>
            {runtime?.version && (
              <span className="inline-flex items-baseline gap-1.5 font-mono text-[0.6875rem] text-ink-3">
                <span>v{runtime.version}</span>
                <span className="font-sans text-[0.625rem] font-medium tracking-[0.03em] text-ink-3/85 lowercase">
                  {t("common.experimental")}
                </span>
              </span>
            )}
          </div>

          <div className="space-y-2 border-t border-line pt-3 text-xs">
            <Link
              to="/schedules"
              onClick={() => {
                setOpen(false);
                closeNav();
              }}
              className="flex items-start gap-2.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-hover"
            >
              <Activity className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-medium text-ink">{t("nav.statusPopover.background")}</p>
                <p className="text-ink-3">
                  {runningChats > 0
                    ? t("nav.statusPopover.runningChats", { count: runningChats })
                    : t("nav.statusPopover.idleChats")}{" "}
                  · {t("nav.statusPopover.scheduledCount", { count: enabledSchedules })}
                </p>
              </div>
            </Link>

            <Link
              to="/connections"
              onClick={() => {
                setOpen(false);
                closeNav();
              }}
              className="flex items-start gap-2.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-hover"
            >
              <Plug className="mt-0.5 size-3.5 shrink-0 text-ink-3" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-medium text-ink">{t("nav.statusPopover.sync")}</p>
                <p className={cn(attentionApps > 0 ? "text-warn" : "text-ink-3")}>
                  {attentionApps > 0
                    ? t("nav.statusPopover.appsAttention", { ready: readyApps, attention: attentionApps })
                    : t("nav.statusPopover.appsReady", { count: readyApps })}
                </p>
              </div>
            </Link>

            <div className="flex items-start gap-2.5 px-2 py-1">
              <ShieldCheck className={cn("mt-0.5 size-3.5 shrink-0", runtime?.sandbox === "os" ? "text-ok" : "text-warn")} aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-medium text-ink">{t("nav.statusPopover.sandbox")}</p>
                <p className="truncate text-ink-3">{sandboxLabel}</p>
              </div>
            </div>

            <div className="flex items-start gap-2.5 px-2 py-1">
              <ShieldCheck className={cn("mt-0.5 size-3.5 shrink-0", isolation?.state === "enforced" ? "text-ok" : "text-warn")} aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-medium text-ink">{t("nav.statusPopover.isolation")}</p>
                <p className="truncate text-ink-3">{isolationLabel}</p>
              </div>
            </div>

            <div className="flex items-start gap-2.5 px-2 py-1">
              <KeyRound className="mt-0.5 size-3.5 shrink-0 text-ink-3" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-medium text-ink">{t("nav.statusPopover.vault")}</p>
                <p className="truncate text-ink-3">{keyringLabel}</p>
              </div>
            </div>
          </div>

          <div className="mt-3 flex items-center justify-between border-t border-line pt-2.5 text-xs">
            <Link
              to="/settings?section=privacy"
              onClick={() => {
                setOpen(false);
                closeNav();
              }}
              className="font-semibold text-accent hover:underline"
            >
              {t("nav.statusPopover.privacyLink")}
            </Link>
            <Link
              to="/settings"
              onClick={() => {
                setOpen(false);
                closeNav();
              }}
              className="text-ink-3 hover:text-ink"
            >
              {t("nav.settings")}
            </Link>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

const PROJECTS_SHOWN = 8;

function ProjectsNav() {
  const t = useT();
  const projects = useApp((s) => s.projects);
  const chats = useApp((s) => s.chats);
  const location = useLocation();
  const [open, setOpen] = useState(() => readFlag(STORAGE_KEYS.navProjects, true));
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    writeFlag(STORAGE_KEYS.navProjects, next);
  };

  const path = location.pathname;
  const chatId = path.startsWith("/chat/") ? path.slice("/chat/".length) : null;
  const currentId = path.startsWith("/projects/") ? path.slice("/projects/".length) : chatId ? (chats.find((c) => c.id === chatId)?.projectId ?? null) : null;
  const onList = path === "/projects";

  const recent = [...projects].sort((a, b) => b.updatedAt - a.updatedAt);
  const shown = recent.slice(0, PROJECTS_SHOWN);
  const current = currentId ? recent.find((p) => p.id === currentId) : undefined;
  if (current && !shown.includes(current)) shown[shown.length - 1] = current;
  const Folder = open ? FolderOpen : FolderClosed;

  return (
    <div>
      <button
        type="button"
        onClick={toggle}
        onDragOver={(e) => {
          if (!isChatDrag(e)) return;
          e.preventDefault();
          if (!open) {
            setOpen(true);
            writeFlag(STORAGE_KEYS.navProjects, true);
          }
        }}
        aria-expanded={open}
        aria-controls="nav-projects"
        className={cn(
          "flex h-9 w-full items-center gap-3 rounded-xl px-3 text-left text-[0.9rem] transition-colors hover:bg-hover hover:text-ink",
          !open && (onList || currentId) ? "bg-pressed font-medium text-ink" : "text-ink-2",
        )}
      >
        <Folder className="size-4.5 text-ink-3" aria-hidden />
        <span className="flex-1 truncate">{t("nav.projects")}</span>
        {!open && projects.length > 0 && <span className="text-xs text-ink-3">{projects.length}</span>}
        <ChevronRight className={cn("size-4 text-ink-3 transition-transform duration-150", open && "rotate-90")} aria-hidden />
      </button>

      {open && (
        <ul id="nav-projects" className="mt-0.5 ml-[1.3rem] space-y-0.5 border-l border-line pl-2">
          {shown.map((project) => {
            const projectChats = chats.filter((c) => !c.todayRunId && c.projectId === project.id);
            const hasWaiting = projectChats.some((c) => Boolean(c.waiting));
            const hasRunning = projectChats.some((c) => c.running);
            return (
              <li
                key={project.id}
                onDragOver={(e) => {
                  if (!isChatDrag(e)) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dropTargetId !== project.id) setDropTargetId(project.id);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropTargetId === project.id) {
                    setDropTargetId(null);
                  }
                }}
                onDrop={(e) => {
                  if (!isChatDrag(e)) return;
                  e.preventDefault();
                  setDropTargetId(null);
                  const draggedChatId = e.dataTransfer.getData(CHAT_DRAG_MIME);
                  if (draggedChatId) void useApp.getState().moveChatToProject(draggedChatId, project.id);
                }}
              >
                <NavLink
                  to={`/projects/${project.id}`}
                  onClick={closeNav}
                  aria-current={project.id === currentId ? "page" : undefined}
                  className={cn(
                    "flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm transition-colors",
                    project.id === currentId ? "bg-pressed font-medium text-ink" : "text-ink-2 hover:bg-hover hover:text-ink",
                    dropTargetId === project.id && "bg-accent-soft text-ink ring-2 ring-accent",
                  )}
                >
                  <ProjectMark tint={project.tint} size="xs" />
                  <span className="min-w-0 flex-1 truncate">{project.name}</span>
                  {(hasWaiting || hasRunning) && (
                    <Dot tone={hasWaiting ? "warn" : "accent"} pulse={!hasWaiting} />
                  )}
                </NavLink>
              </li>
            );
          })}
          <li>
            <NavLink
              to="/projects"
              end
              onClick={closeNav}
              className={({ isActive }) =>
                cn("flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm transition-colors", isActive ? "bg-pressed font-medium text-ink" : "text-ink-3 hover:bg-hover hover:text-ink")
              }
            >
              {projects.length === 0 ? (
                <>
                  <Plus className="size-4" aria-hidden />
                  {t("nav.newProject")}
                </>
              ) : projects.length > shown.length ? (
                t("nav.allProjectsCount", { count: projects.length })
              ) : (
                t("nav.allProjects")
              )}
            </NavLink>
          </li>
        </ul>
      )}
    </div>
  );
}

function ChatRow({ chat }: { chat: Chat }) {
  const t = useT();
  const [dragging, setDragging] = useState(false);
  const state = chat.waiting ? "waiting" : chat.running ? "running" : null;
  const stateLabel = state === "waiting" ? t("nav.waitingForYou") : t("nav.working");
  return (
    <div className="group relative">
      <NavLink
        to={`/chat/${chat.id}`}
        onClick={closeNav}
        draggable
        onDragStart={(e) => {
          if (!e.dataTransfer) return;
          e.dataTransfer.setData(CHAT_DRAG_MIME, chat.id);
          e.dataTransfer.setData("text/plain", chat.title);
          e.dataTransfer.effectAllowed = "move";
          setDragging(true);
        }}
        onDragEnd={() => setDragging(false)}
        className={({ isActive }) =>
          cn(
            "flex h-9 items-center gap-2 rounded-xl pr-9 pl-3 text-[0.9rem] transition-colors",
            state && "pointer-coarse:pr-16",
            isActive ? "bg-pressed font-medium text-ink" : "text-ink-2 hover:bg-hover hover:text-ink",
            dragging && "opacity-50",
          )
        }
      >
        {chat.pinned && <Pin className="size-3 shrink-0 text-ink-3" aria-hidden />}
        <span className="min-w-0 flex-1 truncate">{chat.title}</span>
      </NavLink>
      <div className="absolute inset-y-0 right-1 flex items-center gap-0.5">
        {state && (
          <Tip label={stateLabel} side="right">
            <span className="grid size-8 place-items-center group-focus-within:hidden group-hover:hidden pointer-coarse:grid" role="status" aria-label={stateLabel}>
              <Dot tone={state === "waiting" ? "warn" : "accent"} pulse={state === "running"} />
            </span>
          </Tip>
        )}
        <span className={cn("opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100", state && "hidden group-focus-within:block group-hover:block pointer-coarse:block")}>
          <ChatMenu chat={chat} />
        </span>
      </div>
    </div>
  );
}

function Sidebar({ drawer }: { drawer?: boolean }) {
  const t = useT();
  const chats = useApp((s) => s.chats);
  const connections = useApp((s) => s.connections);
  const schedules = useApp((s) => s.schedules);
  const suggestionCount = useApp((s) => (s.memorySuggestions ?? []).length);
  const unread = useApp((s) => s.today?.unread ?? 0);
  const notesDisabled = useApp((s) => s.settings.notes?.provider === "notion");
  const navigate = useNavigate();
  // Only standalone (non-project) chats appear in the main Conversations list; project chats live inside their project.
  const visibleChats = sortChats(chats.filter((c) => !c.todayRunId && !c.projectId && (c.title !== "New chat" || c.running)));
  const orderedChats = [...visibleChats.filter((c) => c.pinned), ...visibleChats.filter((c) => !c.pinned)];
  const waitingChats = visibleChats.some((c) => Boolean(c.waiting));
  const runningChats = visibleChats.some((c) => c.running);
  const attention = connections.filter((c) => c.state === "needs-attention").length;
  const blockedSchedules = schedules.filter(s => s.lastRunStatus === "needs-approval" && !s.stoppedFor?.savedConsent).length;
  const activeSchedules = schedules.filter((s) => s.enabled).length;
  const runningSchedules = schedules.some((s) => s.lastRunStatus === "running");

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between pr-2 pl-4">
        <NavLink to="/" onClick={closeNav} className="flex items-center gap-2.5 rounded-lg" aria-label={t("nav.brandHome")}>
          <Logo />
          <Wordmark />
        </NavLink>
        {drawer ? (
          <Dialog.Close asChild>
            <IconButton label={t("nav.closeMenu")} tip={false}>
              <X className="size-5" />
            </IconButton>
          </Dialog.Close>
        ) : (
          <IconButton label={t("nav.hideSidebar")} onClick={() => setCollapsed(true)}>
            <PanelLeftClose className="size-5" />
          </IconButton>
        )}
      </div>

      <div className="space-y-1 px-2.5 pt-1">
        <button
          type="button"
          onClick={() => {
            closeNav();
            navigate("/");
          }}
          className="flex h-9.5 w-full items-center gap-3 rounded-xl border border-line/90 bg-surface/95 px-3 text-[0.9rem] font-medium text-ink shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors hover:border-line-strong hover:bg-surface"
        >
          <SquarePen className="size-4 text-ink-2" />
          {t("nav.newChat")}
        </button>
        <NavItem
          to="/today"
          icon={<Sun className="size-4" />}
          label={t("nav.today")}
          badge={unread > 0 ? (
            <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent tabular-nums"
              aria-label={t("today.unread", { count: unread })}>{unread}</span>
          ) : undefined}
        />
        <button
          type="button"
          onClick={() => {
            closeNav();
            useApp.getState().set({ paletteOpen: true });
          }}
          className="flex h-9 w-full items-center gap-3 rounded-xl px-3 text-[0.9rem] text-ink-2 transition-colors hover:bg-hover hover:text-ink"
        >
          <Search className="size-4 text-ink-3" />
          <span className="flex-1 text-left">{t("nav.search")}</span>
          <span className="hidden md:block">
            <Kbd>{modKey} K</Kbd>
          </span>
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pt-0.5 pb-3">
        <nav aria-label={t("nav.main")} className="space-y-3">
          <div className="space-y-0.5">
            <ProjectsNav />
            <NavItem
              to="/schedules"
              icon={<CalendarClock className="size-4" />}
              label={t("nav.schedules")}
              badge={
                blockedSchedules > 0 ? (
                  <span className="rounded-full bg-warn-soft px-2 text-xs font-semibold text-warn" aria-label={t("schedules.status.needsApproval")}>{blockedSchedules}</span>
                ) : runningSchedules ? (
                  <Dot tone="accent" pulse />
                ) : activeSchedules > 0 ? (
                  <span className="text-xs text-ink-3 tabular-nums">{activeSchedules}</span>
                ) : undefined
              }
            />
          </div>

          <NavSection
            id="nav-data"
            label={t("nav.group.yourData")}
            storageKey={STORAGE_KEYS.navData}
            badge={
              suggestionCount > 0 ? (
                <span className="rounded-full bg-accent-soft px-1.5 py-0.25 text-[0.6875rem] font-semibold text-accent tabular-nums">
                  {suggestionCount}
                </span>
              ) : undefined
            }
          >
            <NavItem
              to="/memory"
              icon={<Brain className="size-4" />}
              label={t("nav.memory")}
              badge={
                suggestionCount > 0 ? (
                  <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent tabular-nums">
                    {suggestionCount}
                  </span>
                ) : undefined
              }
            />
            <NavItem to="/files" icon={<Files className="size-4" />} label={t("nav.files")} />
            <NavItem
              to="/notes"
              icon={<NotebookPen className="size-4" />}
              label={t("nav.notes")}
              disabled={notesDisabled}
              disabledReason={notesDisabled ? t("nav.notesDisabledNotion") : undefined}
              badge={
                notesDisabled ? (
                  <span className="shrink-0 rounded-full bg-sunken px-2 py-0.5 text-[0.6875rem] font-medium text-ink-3">
                    {t("notes.pref.notionTitle")}
                  </span>
                ) : undefined
              }
            />
          </NavSection>

          <NavSection
            id="nav-capabilities"
            label={t("nav.group.capabilities")}
            storageKey={STORAGE_KEYS.navCapabilities}
            badge={
              attention > 0 ? (
                <span className="rounded-full bg-warn-soft px-1.5 py-0.25 text-[0.6875rem] font-semibold text-warn">
                  {attention}
                </span>
              ) : undefined
            }
          >
            <NavItem
              to="/connections"
              icon={<Plug className="size-4" />}
              label={t("nav.connections")}
              badge={attention > 0 ? <span className="rounded-full bg-warn-soft px-2 py-0.5 text-xs font-medium text-warn">{t("nav.connectionsToFix", { count: attention })}</span> : undefined}
            />
            <NavItem to="/skills" icon={<Wand className="size-4" />} label={t("nav.skills")} />
          </NavSection>

          <div className="mx-0.5 border-t border-line/70" aria-hidden />

          <div aria-label={t("nav.group.conversations")}>
            <NavSection
              id="nav-conversations"
              label={t("nav.group.conversations")}
              storageKey={STORAGE_KEYS.navConversations}
              badge={
                waitingChats ? (
                  <Dot tone="warn" />
                ) : runningChats ? (
                  <Dot tone="accent" pulse />
                ) : orderedChats.length > 0 ? (
                  <span className="text-[0.6875rem] font-medium text-ink-3 tabular-nums">{orderedChats.length}</span>
                ) : undefined
              }
            >
              {orderedChats.length === 0 ? (
                <p className="px-3 pt-1.5 text-sm text-ink-3">{t("nav.chatsEmpty")}</p>
              ) : (
                orderedChats.map((chat) => <ChatRow key={chat.id} chat={chat} />)
              )}
            </NavSection>
          </div>
        </nav>
      </div>

      <div className="safe-b shrink-0 border-t border-line/80 px-2.5 pt-2 pb-2.5">
        <NavItem to="/settings" icon={<Settings className="size-4" />} label={t("nav.settings")} />
        <LocalStatusPill />
      </div>
    </div>
  );
}

export function Shell() {
  useTodayAlerts();
  const t = useT();
  const navOpen = useApp((s) => s.navOpen);
  const collapsed = useApp((s) => s.navCollapsed);
  const voiceOpen = useApp((s) => s.voiceFor !== null);
  const artifactId = useApp((s) => s.artifactId);
  const plugins = useApp((s) => s.plugins);
  const enabledPluginIds = new Set(plugins.filter((p) => p.state === "ready").map((p) => p.id));
  const location = useLocation();
  const navigate = useNavigate();
  const isChat = location.pathname === "/" || location.pathname.startsWith("/chat/");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (useApp.getState().voiceFor !== null) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        useApp.getState().set({ paletteOpen: !useApp.getState().paletteOpen });
      }
      if (mod && e.shiftKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        navigate("/");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);

  return (
    <div className="canvas flex h-dvh overflow-clip">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:rounded-lg focus:bg-ink focus:px-3 focus:py-2 focus:text-sm focus:text-surface">
        {t("nav.skipToContent")}
      </a>

      {!collapsed && (
        <aside className="hidden w-[17.5rem] shrink-0 md:block">
          <Sidebar />
        </aside>
      )}

      <Dialog.Root open={navOpen} onOpenChange={(open) => useApp.getState().set({ navOpen: open })}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 animate-fade bg-scrim md:hidden" />
          <Dialog.Content aria-describedby={undefined} className="safe-t fixed inset-y-0 left-0 z-40 w-[min(20rem,86vw)] animate-drawer bg-bg shadow-overlay outline-none md:hidden">
            <Dialog.Title className="sr-only">{t("nav.menu")}</Dialog.Title>
            <Sidebar drawer />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <div className={cn("flex min-w-0 flex-1 md:py-2 md:pr-2", collapsed && "md:pl-2")}>
        <div className="flex min-w-0 flex-1 overflow-clip bg-surface md:rounded-2xl md:border md:border-line md:shadow-soft">
          <main id="main" tabIndex={-1} className="safe-t flex min-w-0 flex-1 flex-col outline-none">
            {!isChat && (
              <div className={cn("flex h-14 shrink-0 items-center gap-2 px-3", !collapsed && "md:hidden")}>
                <NavToggle />
              </div>
            )}
            <div className="relative min-h-0 flex-1">
              <ErrorBoundary variant="view" resetKey={`${location.pathname}${location.search}`}>
                <Outlet />
              </ErrorBoundary>
            </div>
          </main>
          {!voiceOpen && (
            <>
              <ErrorBoundary compact resetKey={artifactId ?? "none"}>
                <ArtifactPanel />
              </ErrorBoundary>
              <ErrorBoundary compact resetKey="plugin-side-panels">
                <PluginSidePanels enabledPluginIds={enabledPluginIds} />
              </ErrorBoundary>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

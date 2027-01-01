import { PendingPermission } from "@/features/chat/DispatchPermissions";
import { ErrorBoundary, lazyImport, OverlayErrorBoundary } from "@/design/ErrorBoundary";
import { Wordmark } from "@/design/icons";
import { cn, Dot, IconButton, StatusPill, useDialogFocus } from "@/design/ui";
import { PluginSidePanels, usePluginPages } from "@/lib/pluginUi";
import { ProjectMark } from "@/features/projects/shared";
import { useSceneTheme } from "@/features/scene/sceneContext";
import { modKey } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { readFlag, STORAGE_KEYS, writeFlag } from "@/lib/storage";
import { SHARE_PIN } from "@shared/pins";
import { usePin } from "@/lib/pinned";
import { useApp } from "@/lib/store";
import { useVoiceCovers } from "@/lib/voiceLayout";
import {
  Activity,
  ArrowRight,
  Brain,
  CalendarClock,
  CalendarDays,
  ChevronRight,
  ChevronUp,
  Files,
  FolderClosed,
  FolderOpen,
  Inbox,
  KeyRound,
  LayoutGrid,
  ListChecks,
  NotebookPen,
  PanelLeft,
  PanelsTopLeft,
  Plug,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  SquarePen,
  Sun,
  TextAlignStart,
  Wand,
  X,
} from "lucide-react";
import { Dialog, Popover } from "radix-ui";
import { type DragEvent, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { SidebarConversations } from "./SidebarConversations";
import { pageArrived } from "./openTile";
import { taskWaits, useWaiting } from "./waiting";

const ArtifactPanel = lazyImport(() => import("@/features/chat/ArtifactPanel"), m => m.ArtifactPanel);
const NoteSideDrawer = lazyImport(() => import("@/features/notes/NoteSideDrawer"), m => m.NoteSideDrawer);
const WallBehind = lazyImport(() => import("@/features/scene/WallBehind"), m => m.WallBehind);
const PageCount = lazyImport(() => import("@/features/pages/PageCount"), m => m.PageCount);
const PinDialog = lazyImport(() => import("@/features/pin/PinDialog"), m => m.PinDialog);
const PinPage = lazyImport(() => import("@/features/pin/PinPage"), m => m.PinPage);
const PinnedBar = lazyImport(() => import("@/features/pin/PinnedBar"), m => m.PinnedBar);
const AlertOffer = lazyImport(() => import("@/features/settings/AlertOffer"), m => m.AlertOffer);
const KeepCurrent = lazyImport(() => import("@/features/pages/KeepCurrent"), m => m.KeepCurrent);

const CHAT_DRAG_MIME = "application/x-unswitch-chat";

function isChatDrag(e: DragEvent): boolean {
  return Boolean(e.dataTransfer && Array.from(e.dataTransfer.types).includes(CHAT_DRAG_MIME));
}

function closeNav() {
  useApp.getState().set({ navOpen: false });
}

/** Beside the page on a wide window, or hidden until the button is pressed. Hidden is how it comes. */
function setDocked(value: boolean) {
  useApp.getState().set({ navDocked: value, navOpen: false });
  writeFlag(STORAGE_KEYS.navDocked, value);
}

/** The menu's button, in the same corner of every page. It also says how much is waiting, since the menu itself is hidden. */
export function NavToggle({ className }: { className?: string }) {
  const t = useT();
  const docked = useApp((s) => s.navDocked);
  const open = useApp((s) => s.navOpen);
  const start = useApp((s) => s.settings.start !== false);
  const { count } = useWaiting();
  const waiting = start && count > 0;
  return (
    <button type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={waiting ? `${t("nav.openMenu")}, ${t("nav.waitingCount", { count })}` : t("nav.openMenu")}
      className={cn("menu-toggle", docked && "md:hidden", className)} onClick={() => useApp.getState().set({ navOpen: true })}>
      <TextAlignStart className="size-5" aria-hidden />
      {waiting && <span aria-hidden>{count > 99 ? "99+" : count}</span>}
    </button>
  );
}

function NavItem({
  to,
  icon,
  label,
  badge,
}: {
  to: string;
  icon: React.ReactNode;
  label: string;
  badge?: React.ReactNode;
}) {
  const { pathname } = useLocation();
  return (
    <div className="menu-row">
      <NavLink
        to={to}
        onClick={closeNav}
        className="menu-item"
      >
        {icon}
        <span className="flex-1 truncate">{label}</span>
        {badge}
      </NavLink>
      {pathname === to && <Suspense fallback={null}><PinPage path={to} /></Suspense>}
    </div>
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
        className="menu-head"
      >
        <ChevronRight
          className={cn("size-3 shrink-0 transition-transform duration-150", open && "rotate-90")}
          aria-hidden
        />
        <span className="flex-1 truncate">{label}</span>
        {!open && badge}
      </button>
      {open && (
        <div id={id} className="mt-0.5 space-y-px">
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
          className="menu-item"
        >
          <span className="grid size-4 shrink-0 place-items-center">
            <Dot tone={offline ? "warn" : "ok"} pulse={offline || runningChats > 0 || runningSchedules > 0} />
          </span>
          <span className="min-w-0 flex-1 truncate">
            {offline ? t("nav.reconnecting") : t("nav.runningOn", { location: t("nav.thisComputer") })}
          </span>
          <ChevronUp
            className={cn("size-3.5 transition-transform duration-150", open && "rotate-180")}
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
          className="float-plate z-[75] w-72 animate-pop rounded-3xl border border-line bg-raised p-3.5 shadow-overlay outline-none"
        >
          <div className="flex items-center justify-between gap-2 pb-3">
            <StatusPill tone={offline ? "warn" : "ok"}>
              {offline ? t("nav.reconnecting") : t("nav.statusPopover.healthy")}
            </StatusPill>
            {runtime?.version && (
              <span className="inline-flex items-baseline gap-1.5 font-mono text-[0.75rem] text-ink-3">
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
              className="flex items-start gap-2.5 rounded-md px-2 py-1.5 transition-colors hover:bg-hover"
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
              className="flex items-start gap-2.5 rounded-md px-2 py-1.5 transition-colors hover:bg-hover"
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
        data-current={(!open && (onList || currentId)) || undefined}
        className="menu-item"
      >
        <Folder className="size-5" aria-hidden />
        <span className="flex-1 truncate">{t("nav.projects")}</span>
        {!open && projects.length > 0 && <span className="text-xs">{projects.length}</span>}
        <ChevronRight className={cn("size-4 transition-transform duration-150", open && "rotate-90")} aria-hidden />
      </button>

      {open && (
        <ul id="nav-projects" className="mt-0.5 ml-[1.3rem] space-y-px border-l border-line pl-2">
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
                  if (draggedChatId) void useApp.getState().moveChatsToProject([draggedChatId], project.id);
                }}
              >
                <NavLink
                  to={`/projects/${project.id}`}
                  onClick={closeNav}
                  aria-current={project.id === currentId ? "page" : undefined}
                  className={cn("menu-item", dropTargetId === project.id && "bg-accent-soft text-ink ring-2 ring-accent")}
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
              className="menu-item"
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

function Sidebar({ drawer }: { drawer?: boolean }) {
  const pluginPages = usePluginPages();
  const canvas = useApp((s) => s.settings.canvas === true);
  const start = useApp((s) => s.settings.start !== false);
  const { count: waiting } = useWaiting();
  const t = useT();
  const connections = useApp((s) => s.connections);
  const schedules = useApp((s) => s.schedules);
  const suggestionCount = useApp((s) => (s.memorySuggestions ?? []).length);
  const unread = useApp((s) => s.today?.unread ?? 0);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const attention = connections.filter((c) => c.state === "needs-attention").length;
  const blockedSchedules = schedules.filter(taskWaits).length;
  const activeSchedules = schedules.filter((s) => s.enabled).length;
  const runningSchedules = schedules.some((s) => s.lastRunStatus === "running");

  return (
    <div className="menu flex h-full flex-col">
      <div className="menu-top">
        <button type="button" className="menu-toggle" aria-label={t(drawer ? "nav.closeMenu" : "nav.hideMenu")} onClick={() => drawer ? closeNav() : setDocked(false)}>
          <X className="size-5" aria-hidden />
        </button>
        <NavLink to={start ? "/start" : "/"} onClick={closeNav} aria-label={t(start ? "nav.brandStart" : "nav.brandHome")}><Wordmark /></NavLink>
        {drawer && (
          <IconButton label={t("nav.keepMenu")} size="lg" className="ml-auto max-md:hidden" onClick={() => setDocked(true)}>
            <PanelLeft className="size-5" />
          </IconButton>
        )}
      </div>

      <div className="px-3 pb-2">
        <button
          type="button"
          onClick={() => {
            closeNav();
            useApp.getState().set({ paletteOpen: true });
          }}
          className="menu-item menu-search"
        >
          <Search className="size-5" />
          <span className="flex-1">{t("nav.search")}</span>
          <span className="text-xs max-md:hidden" aria-hidden>{modKey} K</span>
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {start && waiting > 0 && (
          <NavLink to="/start" onClick={closeNav} className="menu-item menu-wait">{t("nav.waitingCount", { count: waiting })}<ArrowRight className="ml-auto size-5" aria-hidden /></NavLink>
        )}
        <button
          type="button"
          onClick={() => {
            closeNav();
            navigate("/");
          }}
          aria-current={pathname === "/" ? "page" : undefined}
          className="menu-item bg-hover font-medium text-ink"
        >
          <SquarePen className="size-5" />
          {t("nav.newChat")}
        </button>
        {start && (
          <NavItem
            to="/start"
            icon={<LayoutGrid className="size-5" />}
            label={t("nav.start")}
          />
        )}
        <NavItem
          to="/today"
          icon={<Sun className="size-5" />}
          label={t("nav.today")}
          badge={unread > 0 ? (
            <span className="menu-badge"
              aria-label={t("today.unread", { count: unread })}>{unread}</span>
          ) : undefined}
        />
        <NavItem to="/calendar" icon={<CalendarDays className="size-5" />} label={t("nav.calendar")} />
        <NavItem to="/tasks" icon={<ListChecks className="size-5" />} label={t("nav.tasks")} badge={<Suspense><PageCount id="tile_tasks" /></Suspense>} />
        <NavItem to="/inbox" icon={<Inbox className="size-5" />} label={t("nav.inbox")} badge={<Suspense><PageCount id="tile_inbox" /></Suspense>} />
        <nav aria-label={t("nav.main")} className="space-y-3">
          <div className="space-y-px">
            <ProjectsNav />
            <NavItem
              to="/schedules"
              icon={<CalendarClock className="size-5" />}
              label={t("nav.schedules")}
              badge={
                blockedSchedules > 0 ? (
                  <span className="menu-badge" data-tone="warn" aria-label={t("schedules.status.needsApproval")}>{blockedSchedules}</span>
                ) : runningSchedules ? (
                  <Dot tone="accent" pulse />
                ) : activeSchedules > 0 ? (
                  <span className="text-xs tabular-nums opacity-85">{activeSchedules}</span>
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
                <span className="menu-badge">
                  {suggestionCount}
                </span>
              ) : undefined
            }
          >
            <NavItem
              to="/memory"
              icon={<Brain className="size-5" />}
              label={t("nav.memory")}
              badge={
                suggestionCount > 0 ? (
                  <span className="menu-badge">
                    {suggestionCount}
                  </span>
                ) : undefined
              }
            />
            {pluginPages.map(({ id, path, name, Icon }) => <NavItem key={id} to={`/${path}`} icon={<Icon className="size-5" />} label={name} />)}
            {canvas && <NavItem to="/canvas" icon={<PanelsTopLeft className="size-5" />} label={t("nav.canvas")} />}
            <NavItem to="/files" icon={<Files className="size-5" />} label={t("nav.files")} />
            <NavItem to="/notes" icon={<NotebookPen className="size-5" />} label={t("nav.notes")} />
          </NavSection>

          <NavSection
            id="nav-capabilities"
            label={t("nav.group.capabilities")}
            storageKey={STORAGE_KEYS.navCapabilities}
            badge={
              attention > 0 ? (
                <span className="menu-badge" data-tone="warn">
                  {attention}
                </span>
              ) : undefined
            }
          >
            <NavItem
              to="/connections"
              icon={<Plug className="size-5" />}
              label={t("nav.connections")}
              badge={attention > 0 ? <span className="menu-badge" data-tone="warn">{t("nav.connectionsToFix", { count: attention })}</span> : undefined}
            />
            <NavItem to="/skills" icon={<Wand className="size-5" />} label={t("nav.skills")} />
          </NavSection>

          <div className="mx-0.5 border-t border-line/70" aria-hidden />

          <SidebarConversations closeNav={closeNav} chatDragMime={CHAT_DRAG_MIME} />
        </nav>
      </div>

      <div className="safe-b shrink-0 border-t border-line px-3 pt-2 [--safe-b:0.625rem]">
        <NavItem to="/settings" icon={<Settings className="size-5" />} label={t("nav.settings")} />
        <LocalStatusPill />
      </div>
    </div>
  );
}

export function Shell() {
  const canvas = useApp((s) => s.settings.canvas === true);
  const focus = useDialogFocus();
  const t = useT();
  const navOpen = useApp((s) => s.navOpen);
  const docked = useApp((s) => s.navDocked);
  const voiceOpen = useVoiceCovers();
  const artifactId = useApp((s) => s.artifactId);
  const noteDrawerPath = useApp((s) => s.noteDrawerPath);
  const theme = useSceneTheme();
  const page = useRef<HTMLDivElement>(null);
  const pin = usePin();
  const pinning = useApp((s) => s.pinning);
  const plugins = useApp((s) => s.plugins);
  const enabledPluginIds = new Set(plugins.filter((p) => p.state === "ready").map((p) => p.id));
  const location = useLocation();
  const navigate = useNavigate();
  // A dock has its own header and shows its own conversation, as a chat does.
  useLayoutEffect(() => pageArrived(), [location]);
  const isChat = location.pathname === "/" || location.pathname.startsWith("/chat/") || (canvas && location.pathname.startsWith("/canvas/"));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (voiceOpen) return;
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
  }, [navigate, voiceOpen]);

  return (
    <div className="canvas flex h-[calc(100dvh-var(--voice-bar,0px))] overflow-clip" data-wall={theme ?? "flat"} data-docked={docked || undefined} data-menu={navOpen || undefined}>
      <ErrorBoundary compact resetKey="keep-current"><Suspense fallback={null}><KeepCurrent /></Suspense></ErrorBoundary>
      <a href="#main" className="skip-link sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:rounded-lg focus:bg-ink focus:px-3 focus:py-2 focus:text-sm focus:text-surface">
        {t("nav.skipToContent")}
      </a>

      {docked && (
        <aside className="menu-docked hidden w-[17.5rem] shrink-0 border-r border-line md:block">
          <Sidebar />
        </aside>
      )}

      <Dialog.Root open={navOpen} onOpenChange={(open) => useApp.getState().set({ navOpen: open })}>
        <Dialog.Portal>
          <Dialog.Overlay className="menu-scrim fixed inset-0 z-40" />
          <Dialog.Content {...focus} aria-describedby={undefined} className="menu-sheet safe-t fixed inset-y-0 left-0 z-40 w-[min(20rem,88vw)] shadow-overlay outline-none">
            <Dialog.Title className="sr-only">{t("nav.menu")}</Dialog.Title>
            <Sidebar drawer />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <div className="menu-beside">
        <main id="main" tabIndex={-1} className="safe-t flex min-w-0 flex-1 flex-col outline-none">
          {pin && <ErrorBoundary compact resetKey={pin}><Suspense fallback={null}><PinnedBar pin={pin} /></Suspense></ErrorBoundary>}
          {(!pin || pin === SHARE_PIN) && !voiceOpen && <ErrorBoundary compact resetKey="alert-offer"><Suspense fallback={null}><AlertOffer /></Suspense></ErrorBoundary>}
          <div ref={page} className="relative min-h-0 flex-1">
            {!isChat && <div className="page-corner"><NavToggle /></div>}
            <ErrorBoundary variant="view" resetKey={`${location.pathname}${location.search}`}>
              <Outlet />
            </ErrorBoundary>
          </div>
          {!isChat && !voiceOpen && <PendingPermission />}
        </main>
        {!voiceOpen && (
          <>
            <ErrorBoundary compact resetKey={artifactId ?? "none"}>
              {artifactId && <Suspense fallback={null}><ArtifactPanel /></Suspense>}
            </ErrorBoundary>
            {noteDrawerPath && (
              <ErrorBoundary compact resetKey={noteDrawerPath}>
                <Suspense fallback={null}>
                  <NoteSideDrawer />
                </Suspense>
              </ErrorBoundary>
            )}
            <ErrorBoundary compact resetKey="plugin-side-panels">
              <PluginSidePanels enabledPluginIds={enabledPluginIds} />
            </ErrorBoundary>
          </>
        )}
      </div>
      {pinning && <OverlayErrorBoundary resetKey={pinning} onError={() => useApp.getState().set({ pinning: null })}><Suspense fallback={null}><PinDialog view={pinning} /></Suspense></OverlayErrorBoundary>}
      {theme && <ErrorBoundary compact resetKey={theme}><Suspense fallback={null}><WallBehind theme={theme} view={page} /></Suspense></ErrorBoundary>}
    </div>
  );
}

import { cn, useDialogFocus, Kbd } from "@/design/ui";
import { relativeTime, sortChats } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { usePin } from "@/lib/pinned";
import { useApp } from "@/lib/store";
import { isBuiltInTile } from "@shared/tiles";
import { Brain, CalendarClock, CalendarDays, Files, FolderClosed, Inbox, LayoutGrid, ListChecks, MessageSquare, Moon, NotebookPen, PanelsTopLeft, Pin, Plug, Search, Settings, Sparkles, SquarePen, Sun, Wand } from "lucide-react";
import { Dialog } from "radix-ui";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { pageAt, usePinApps } from "./places";

interface Item {
  id: string;
  label: string;
  hint?: string;
  icon: ReactNode;
  group: string;
  run: () => void;
  preview?: string;
}

export function CommandPalette() {
  const focus = useDialogFocus();
  const t = useT();
  const locale = useLocale();
  const open = useApp((s) => s.paletteOpen);
  const chats = useApp((s) => s.chats);
  const projects = useApp((s) => s.projects);
  const tiles = useApp((s) => s.tiles);
  const canvas = useApp((s) => s.settings.canvas === true);
  const start = useApp((s) => s.settings.start !== false);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const pinned = usePin();
  const appOf = usePinApps(), view = pageAt(pathname), app = view && appOf(view), pinName = app && app.pin !== pinned ? app.name : undefined;
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const close = () => useApp.getState().set({ paletteOpen: false });

  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
    }
  }, [open]);

  const items = useMemo<Item[]>(() => {
    const go = (to: string) => () => navigate(to);
    const dark = document.documentElement.dataset.theme === "dark";
    const goToGroup = t("palette.goTo");
    const chatsGroup = t("palette.chats");
    const actions: Item[] = [
      { id: "new", label: t("nav.newChat"), icon: <SquarePen className="size-4" />, group: goToGroup, run: go("/") },
      ...(start ? [{ id: "start", label: t("nav.start"), icon: <LayoutGrid className="size-4" />, group: goToGroup, run: go("/start") }] : []),
      { id: "today", label: t("nav.today"), icon: <Sun className="size-4" />, group: goToGroup, run: go("/today") },
      { id: "calendar", label: t("nav.calendar"), icon: <CalendarDays className="size-4" />, group: goToGroup, run: go("/calendar") },
      { id: "tasks", label: t("nav.tasks"), icon: <ListChecks className="size-4" />, group: goToGroup, run: go("/tasks") },
      { id: "inbox", label: t("nav.inbox"), icon: <Inbox className="size-4" />, group: goToGroup, run: go("/inbox") },
      { id: "projects", label: t("nav.projects"), icon: <FolderClosed className="size-4" />, group: goToGroup, run: go("/projects") },
      { id: "schedules", label: t("nav.schedules"), icon: <CalendarClock className="size-4" />, group: goToGroup, run: go("/schedules") },
      { id: "memory", label: t("nav.memory"), icon: <Brain className="size-4" />, group: goToGroup, run: go("/memory") },
      ...(canvas ? [{ id: "canvas", label: t("nav.canvas"), icon: <PanelsTopLeft className="size-4" />, group: goToGroup, run: go("/canvas") }] : []),
      { id: "files", label: t("nav.files"), icon: <Files className="size-4" />, group: goToGroup, run: go("/files") },
      { id: "notes", label: t("nav.notes"), icon: <NotebookPen className="size-4" />, group: goToGroup, run: go("/notes") },
      { id: "connections", label: t("nav.connections"), icon: <Plug className="size-4" />, group: goToGroup, run: go("/connections") },
      { id: "skills", label: t("nav.skills"), icon: <Wand className="size-4" />, group: goToGroup, run: go("/skills") },
      { id: "personality", label: t("settings.nav.personality"), icon: <Sparkles className="size-4" />, group: goToGroup, run: go("/settings?section=personality") },
      { id: "settings", label: t("nav.settings"), icon: <Settings className="size-4" />, group: goToGroup, run: go("/settings") },
      ...(view && pinName ? [{ id: "pin", label: t("pin.action", { name: pinName }), icon: <Pin className="size-4" />, group: goToGroup, run: () => useApp.getState().set({ pinning: view }) }] : []),
      {
        id: "theme",
        label: dark ? t("palette.switchLight") : t("palette.switchDark"),
        icon: dark ? <Sun className="size-4" /> : <Moon className="size-4" />,
        group: goToGroup,
        run: () => void useApp.getState().patchSettings({ theme: dark ? "light" : "dark" }),
      },
    ];
    const tileItems: Item[] = tiles.filter((tile) => !isBuiltInTile(tile.id)).map((tile) => ({
      id: tile.id, label: tile.title, icon: <LayoutGrid className="size-4" />, group: t("start.tiles"), run: go(`/tile/${tile.id}`),
    }));
    const chatItems: Item[] = sortChats(chats)
      .filter((c) => !c.todayRunId && c.title !== "New chat")
      .map((c) => ({
        id: c.id,
        label: c.title,
        hint: [projects.find((p) => p.id === c.projectId)?.name, relativeTime(c.updatedAt, locale)].filter(Boolean).join(" · "),
        icon: <MessageSquare className="size-4" />,
        group: chatsGroup,
        run: go(`/chat/${c.id}`),
        preview: c.preview,
      }));
    const q = query.trim().toLowerCase();
    if (!q) return [...actions.slice(0, start ? 6 : 5), ...chatItems.slice(0, 6)];
    const match = (text: string) => text.toLowerCase().includes(q);
    return [
      ...chatItems.filter((c) => match(c.label) || match(c.preview ?? "") || match(c.hint ?? "")),
      ...actions.filter((a) => match(a.label)),
      ...tileItems.filter((tile) => match(tile.label)),
    ];
  }, [chats, tiles, projects, canvas, start, query, navigate, locale, t, view, pinName]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const run = (item: Item | undefined) => {
    if (!item) return;
    close();
    item.run();
  };

  let lastGroup = "";

  return (
    <Dialog.Root open={open} onOpenChange={(o) => useApp.getState().set({ paletteOpen: o })}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-scrim" />
        <Dialog.Content {...focus}
          aria-describedby={undefined}
          className="dialog-card fixed inset-x-3 top-[max(0.75rem,env(safe-area-inset-top))] z-[60] mx-auto flex max-h-[min(32rem,80dvh)] max-w-xl flex-col overflow-hidden rounded-3xl border border-line bg-raised shadow-overlay outline-none sm:top-[14vh]"
        >
          <Dialog.Title className="sr-only">{t("palette.title")}</Dialog.Title>
          <div className="flex items-center gap-3 border-b border-line px-5">
            <Search className="size-4.5 shrink-0 text-ink-3" aria-hidden />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActive((a) => (items.length === 0 ? 0 : Math.min(a + 1, items.length - 1)));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActive((a) => Math.max(a - 1, 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  run(items[active]);
                }
              }}
              placeholder={t("palette.placeholder")}
              aria-label={t("palette.title")}
              role="combobox"
              aria-expanded
              aria-controls="palette-list"
              aria-activedescendant={items[active] ? `palette-${items[active].id}` : undefined}
              className="h-14 min-w-0 flex-1 bg-transparent text-base text-ink outline-none placeholder:text-ink-3"
            />
            <span className="hidden sm:block">
              <Kbd>Esc</Kbd>
            </span>
          </div>
          <div ref={listRef} id="palette-list" role="listbox" className="relative min-h-0 flex-1 overflow-y-auto p-2">
            {items.length === 0 && <p className="px-3 py-8 text-center text-sm text-ink-3">{t("palette.noMatch", { query })}</p>}
            {items.map((item, i) => {
              const header = item.group !== lastGroup ? item.group : null;
              lastGroup = item.group;
              return (
                <div key={item.id}>
                  {header && <p className="px-3 pt-2.5 pb-1.5 text-xs font-medium text-ink-3">{header}</p>}
                  <button
                    type="button"
                    id={`palette-${item.id}`}
                    role="option"
                    tabIndex={-1}
                    aria-selected={i === active}
                    data-index={i}
                    onMouseMove={() => setActive(i)}
                    onClick={() => run(item)}
                    className={cn("flex min-h-11 w-full items-center gap-3 rounded-xl px-3 text-left text-[0.9375rem]", i === active ? "bg-tile-accent text-white" : "text-ink")}
                  >
                    <span className={cn("shrink-0", i !== active && "text-ink-3")}>{item.icon}</span>
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {item.hint && <span className={cn("shrink-0 text-xs", i !== active && "text-ink-3")}>{item.hint}</span>}
                  </button>
                </div>
              );
            })}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

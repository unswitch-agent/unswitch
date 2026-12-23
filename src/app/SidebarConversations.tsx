import { lazyImport } from "@/design/ErrorBoundary";
import { Button, cn, Dot, Tip } from "@/design/ui";
import { sortChats } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { readFlag, STORAGE_KEYS, writeFlag } from "@/lib/storage";
import { useApp } from "@/lib/store";
import type { Chat } from "@shared/types";
import { Check, ChevronRight, FolderInput, Pin, Trash2 } from "lucide-react";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { NavLink, useLocation, useNavigate } from "react-router";
import { ChatMenu } from "./ChatMenu";

const MoveChatsToProjectModal = lazyImport(() => import("@/features/projects/BulkChatModals"), (m) => m.MoveChatsToProjectModal);
const DeleteChatsModal = lazyImport(() => import("@/features/projects/BulkChatModals"), (m) => m.DeleteChatsModal);

function ChatRow({
  chat,
  closeNav,
  chatDragMime,
  selecting,
  checked,
  onToggle,
}: {
  chat: Chat;
  closeNav: () => void;
  chatDragMime: string;
  selecting: boolean;
  checked: boolean;
  onToggle: (shiftKey: boolean) => void;
}) {
  const t = useT();
  const [dragging, setDragging] = useState(false);
  const pending = useApp(s => s.pendingPermission?.chatId === chat.id);
  const state = chat.waiting || pending ? "waiting" : chat.running ? "running" : null;
  const stateLabel = state === "waiting" ? t("nav.waitingForYou") : t("nav.working");

  if (selecting) {
    return (
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        onClick={(e) => onToggle(e.shiftKey)}
        className={cn(
          "flex h-9 w-full items-center gap-2 rounded-xl px-2.5 text-left text-sm transition-colors",
          checked ? "bg-accent-soft/60 font-medium text-ink" : "text-ink-2 hover:bg-hover hover:text-ink",
        )}
      >
        <span
          className={cn(
            "grid size-4 shrink-0 place-items-center rounded-md border transition-colors",
            checked ? "border-accent bg-accent text-accent-ink" : "border-line-strong bg-surface",
          )}
          aria-hidden
        >
          {checked && <Check className="size-3" strokeWidth={3} />}
        </span>
        {chat.pinned && <Pin className="size-3 shrink-0 text-ink-3" aria-hidden />}
        <span className="min-w-0 flex-1 truncate">{chat.title}</span>
        {state && <Dot tone={state === "waiting" ? "warn" : "accent"} pulse={state === "running"} />}
      </button>
    );
  }

  return (
    <div className="group relative">
      <NavLink
        to={`/chat/${chat.id}`}
        onClick={closeNav}
        draggable
        onDragStart={(e) => {
          if (!e.dataTransfer) return;
          e.dataTransfer.setData(chatDragMime, chat.id);
          e.dataTransfer.setData("text/plain", chat.title);
          e.dataTransfer.effectAllowed = "move";
          setDragging(true);
        }}
        onDragEnd={() => setDragging(false)}
        className={({ isActive }) =>
          cn(
            "flex h-9 items-center gap-2 rounded-xl pr-9 pl-3 text-sm transition-colors",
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

/** Collapsible sidebar Conversations list with drag-and-drop and multi-select move/delete. */
export function SidebarConversations({
  closeNav,
  chatDragMime,
}: {
  closeNav: () => void;
  chatDragMime: string;
}) {
  const t = useT();
  const chats = useApp((s) => s.chats);
  const navigate = useNavigate();
  const location = useLocation();
  const [open, setOpen] = useState(() => readFlag(STORAGE_KEYS.navConversations, true));
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [dialog, setDialog] = useState<"move" | "delete" | null>(null);
  const lastClickedRef = useRef<string | null>(null);

  const orderedChats = useMemo(() => {
    const visible = sortChats(chats.filter((c) => !c.todayRunId && !c.projectId && (c.title !== "New chat" || c.running)));
    return [...visible.filter((c) => c.pinned), ...visible.filter((c) => !c.pinned)];
  }, [chats]);

  const orderedIdSet = useMemo(() => new Set(orderedChats.map((c) => c.id)), [orderedChats]);
  const activeSelectedIds = useMemo(() => selectedIds.filter((id) => orderedIdSet.has(id)), [selectedIds, orderedIdSet]);
  const selectedSet = useMemo(() => new Set(activeSelectedIds), [activeSelectedIds]);
  const selectedChats = useMemo(() => orderedChats.filter((c) => selectedSet.has(c.id)), [orderedChats, selectedSet]);
  const allSelected = orderedChats.length > 0 && activeSelectedIds.length === orderedChats.length;

  const pendingChat = useApp(s => s.pendingPermission?.chatId);
  const waitingChats = orderedChats.some((c) => c.waiting || c.id === pendingChat);
  const runningChats = orderedChats.some((c) => c.running);

  const exitSelection = () => {
    setSelecting(false);
    setSelectedIds([]);
    setDialog(null);
    lastClickedRef.current = null;
  };

  useEffect(() => {
    if (!selecting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !dialog) {
        setSelecting(false);
        setSelectedIds([]);
        lastClickedRef.current = null;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selecting, dialog]);

  const toggleSection = () => {
    const next = !open;
    setOpen(next);
    writeFlag(STORAGE_KEYS.navConversations, next);
    if (!next && selecting) exitSelection();
  };

  const toggleRow = (id: string, shiftKey: boolean) => {
    setSelectedIds((prev) => {
      const current = prev.filter((x) => orderedIdSet.has(x));
      if (shiftKey && lastClickedRef.current && orderedIdSet.has(lastClickedRef.current)) {
        const fromIdx = orderedChats.findIndex((c) => c.id === lastClickedRef.current);
        const toIdx = orderedChats.findIndex((c) => c.id === id);
        if (fromIdx !== -1 && toIdx !== -1) {
          const [start, end] = fromIdx < toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
          const next = new Set(current);
          for (let i = start; i <= end; i++) {
            const entry = orderedChats[i];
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

  const toggleAll = () => {
    setSelectedIds(allSelected ? [] : orderedChats.map((c) => c.id));
  };

  const showSelecting = selecting && orderedChats.length > 0 && open;

  return (
    <div aria-label={t("nav.group.conversations")}>
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={toggleSection}
          aria-expanded={open}
          aria-controls="nav-conversations"
          className="group flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2.5 text-left text-[0.6875rem] font-semibold tracking-[0.06em] text-ink-3/90 uppercase transition-colors hover:text-ink-2"
        >
          <ChevronRight
            className={cn("size-3 shrink-0 transition-transform duration-150", open && "rotate-90")}
            aria-hidden
          />
          <span className="flex-1 truncate">{t("nav.group.conversations")}</span>
          {!open && (
            waitingChats ? (
              <Dot tone="warn" />
            ) : runningChats ? (
              <Dot tone="accent" pulse />
            ) : orderedChats.length > 0 ? (
              <span className="text-[0.6875rem] font-medium text-ink-3 tabular-nums">{orderedChats.length}</span>
            ) : null
          )}
        </button>
        {open && orderedChats.length > 0 && (
          <button
            type="button"
            onClick={() => (selecting ? exitSelection() : setSelecting(true))}
            aria-label={selecting ? t("common.cancel") : t("chatMenu.selectChatsAria")}
            className="shrink-0 rounded-md px-2 py-1 text-[0.6875rem] font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink"
          >
            {selecting ? t("common.cancel") : t("chatMenu.selectChats")}
          </button>
        )}
      </div>

      {open && (
        <div id="nav-conversations" className="mt-0.5 space-y-0.5">
          {showSelecting && (
            <div className="mb-1.5 space-y-1.5 rounded-xl border border-line bg-sunken/60 p-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <button
                  type="button"
                  onClick={toggleAll}
                  className="font-medium text-accent hover:underline"
                >
                  {allSelected ? t("chatMenu.deselectAll") : t("chatMenu.selectAll")}
                </button>
                <span className="text-ink-3 tabular-nums" role="status" aria-live="polite">
                  {t("chatMenu.selectedCount", { count: activeSelectedIds.length })}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  className="flex-1 px-2"
                  disabled={activeSelectedIds.length === 0}
                  icon={<FolderInput className="size-3.5" aria-hidden />}
                  onClick={() => setDialog("move")}
                >
                  {t("chatMenu.moveSelectedShort")}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  className="flex-1 px-2"
                  disabled={activeSelectedIds.length === 0}
                  icon={<Trash2 className="size-3.5" aria-hidden />}
                  onClick={() => setDialog("delete")}
                >
                  {t("common.delete")}
                </Button>
              </div>
            </div>
          )}

          {orderedChats.length === 0 ? (
            <p className="px-3 pt-1.5 text-sm text-ink-3">{t("nav.chatsEmpty")}</p>
          ) : (
            orderedChats.map((chat) => (
              <ChatRow
                key={chat.id}
                chat={chat}
                closeNav={closeNav}
                chatDragMime={chatDragMime}
                selecting={showSelecting}
                checked={selectedSet.has(chat.id)}
                onToggle={(shiftKey) => toggleRow(chat.id, shiftKey)}
              />
            ))
          )}
        </div>
      )}

      <Suspense fallback={null}>
        {dialog === "move" && selectedChats.length > 0 && (
          <MoveChatsToProjectModal
            chats={selectedChats}
            onClose={() => setDialog(null)}
            onMoved={() => exitSelection()}
          />
        )}

        {dialog === "delete" && selectedChats.length > 0 && (
          <DeleteChatsModal
            chats={selectedChats}
            onClose={() => setDialog(null)}
            onDeleted={(deletedIds) => {
              exitSelection();
              if (deletedIds.some((id) => location.pathname === `/chat/${id}`)) {
                navigate("/");
              }
            }}
          />
        )}
      </Suspense>
    </div>
  );
}

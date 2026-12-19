import type { Chat } from "@shared/types";
import { Check, FolderInput, MessageSquare, Pin, SquarePen, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { ChatMenu } from "@/app/ChatMenu";
import { Button, Card, cn, Dot, EmptyState } from "@/design/ui";
import { relativeTime } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { DeleteChatsModal, MoveChatsToProjectModal } from "../BulkChatModals";

export function ChatsTab({ chats, onNewChat, onAddExisting }: { chats: Chat[]; onNewChat: () => void; onAddExisting?: () => void }) {
  const t = useT();
  const locale = useLocale();
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [dialog, setDialog] = useState<"move" | "delete" | null>(null);
  const lastClickedRef = useRef<string | null>(null);

  const chatIdSet = useMemo(() => new Set(chats.map((c) => c.id)), [chats]);
  const activeSelectedIds = useMemo(() => selectedIds.filter((id) => chatIdSet.has(id)), [selectedIds, chatIdSet]);
  const selectedSet = useMemo(() => new Set(activeSelectedIds), [activeSelectedIds]);
  const selectedChats = useMemo(() => chats.filter((c) => selectedSet.has(c.id)), [chats, selectedSet]);
  const allSelected = chats.length > 0 && activeSelectedIds.length === chats.length;

  const exitSelection = () => {
    setSelecting(false);
    setSelectedIds([]);
    setDialog(null);
    lastClickedRef.current = null;
  };

  const toggleRow = (id: string, shiftKey: boolean) => {
    setSelectedIds((prev) => {
      const current = prev.filter((x) => chatIdSet.has(x));
      if (shiftKey && lastClickedRef.current && chatIdSet.has(lastClickedRef.current)) {
        const fromIdx = chats.findIndex((c) => c.id === lastClickedRef.current);
        const toIdx = chats.findIndex((c) => c.id === id);
        if (fromIdx !== -1 && toIdx !== -1) {
          const [start, end] = fromIdx < toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
          const next = new Set(current);
          for (let i = start; i <= end; i++) {
            const entry = chats[i];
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

  if (!chats.length) {
    return (
      <EmptyState
        icon={<MessageSquare className="size-5" aria-hidden />}
        title={t("projects.chatsEmptyTitle")}
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button variant="primary" icon={<SquarePen className="size-4" aria-hidden />} onClick={onNewChat}>
              {t("nav.newChat")}
            </Button>
            {onAddExisting && (
              <Button variant="secondary" icon={<FolderInput className="size-4" aria-hidden />} onClick={onAddExisting}>
                {t("projects.addExistingAction")}
              </Button>
            )}
          </div>
        }
      >
        {t("projects.chatsEmptyBody")}
      </EmptyState>
    );
  }

  return (
    <div
      className="space-y-2.5"
      onKeyDown={(e) => {
        if (e.key === "Escape" && selecting && !dialog) {
          e.stopPropagation();
          exitSelection();
        }
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {selecting ? (
          <>
            <div className="flex items-center gap-3 text-xs">
              <button
                type="button"
                onClick={() => setSelectedIds(allSelected ? [] : chats.map((c) => c.id))}
                className="font-medium text-accent hover:underline"
              >
                {allSelected ? t("chatMenu.deselectAll") : t("chatMenu.selectAll")}
              </button>
              <span className="text-ink-3 tabular-nums" role="status" aria-live="polite">
                {t("chatMenu.selectedCount", { count: activeSelectedIds.length })}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={activeSelectedIds.length === 0}
                icon={<FolderInput className="size-3.5" aria-hidden />}
                onClick={() => setDialog("move")}
              >
                {t("chatMenu.moveSelectedShort")}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={activeSelectedIds.length === 0}
                icon={<Trash2 className="size-3.5" aria-hidden />}
                onClick={() => setDialog("delete")}
              >
                {t("common.delete")}
              </Button>
              <Button size="sm" variant="ghost" onClick={exitSelection}>
                {t("common.cancel")}
              </Button>
            </div>
          </>
        ) : (
          <div className="ml-auto">
            <Button
              size="sm"
              variant="ghost"
              aria-label={t("chatMenu.selectChatsAria")}
              onClick={() => setSelecting(true)}
            >
              {t("chatMenu.selectChats")}
            </Button>
          </div>
        )}
      </div>

      <Card className="divide-y divide-line overflow-hidden">
        {chats.map((chat) => {
          const checked = selectedSet.has(chat.id);
          if (selecting) {
            return (
              <button
                key={chat.id}
                type="button"
                role="checkbox"
                aria-checked={checked}
                onClick={(e) => toggleRow(chat.id, e.shiftKey)}
                className={cn(
                  "flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left transition-colors sm:px-5",
                  checked ? "bg-accent-soft/50" : "hover:bg-hover",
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
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-1.5 text-[0.9375rem] font-medium text-ink">
                    {chat.pinned && <Pin className="size-3.5 shrink-0 text-ink-3" aria-hidden />}
                    <span className="truncate">{chat.title}</span>
                  </p>
                  {chat.preview && <p className="mt-0.5 truncate text-sm text-ink-3">{chat.preview}</p>}
                </div>
                {chat.running ? (
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-[0.8125rem] font-medium text-accent">
                    <Dot tone={chat.waiting ? "warn" : "accent"} pulse />
                    {chat.waiting ? t("projects.needsYou") : t("nav.working")}
                  </span>
                ) : (
                  <span className="shrink-0 text-[0.8125rem] text-ink-3">{relativeTime(chat.updatedAt, locale)}</span>
                )}
              </button>
            );
          }

          return (
            <div key={chat.id} className="group flex min-h-16 items-center gap-1 pr-2 transition-colors hover:bg-hover sm:pr-3">
              <Link to={`/chat/${chat.id}`} className="flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 sm:pl-5">
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-1.5 text-[0.9375rem] font-medium text-ink">
                    {chat.pinned && <Pin className="size-3.5 shrink-0 text-ink-3" aria-hidden />}
                    <span className="truncate">{chat.title}</span>
                  </p>
                  {chat.preview && <p className="mt-0.5 truncate text-sm text-ink-3">{chat.preview}</p>}
                </div>
                {chat.running ? (
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-[0.8125rem] font-medium text-accent">
                    <Dot tone={chat.waiting ? "warn" : "accent"} pulse />
                    {chat.waiting ? t("projects.needsYou") : t("nav.working")}
                  </span>
                ) : (
                  <span className="shrink-0 text-[0.8125rem] text-ink-3">{relativeTime(chat.updatedAt, locale)}</span>
                )}
              </Link>
              <div className="flex shrink-0 items-center gap-0.5">
                <ChatMenu chat={chat} size="md" quickDelete />
              </div>
            </div>
          );
        })}
      </Card>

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
          onDeleted={() => exitSelection()}
        />
      )}
    </div>
  );
}

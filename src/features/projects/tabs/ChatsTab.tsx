import type { Chat } from "@shared/types";
import { FolderInput, MessageSquare, Pin, SquarePen } from "lucide-react";
import { Link } from "react-router";
import { ChatMenu } from "@/app/ChatMenu";
import { Button, Card, Dot, EmptyState } from "@/design/ui";
import { relativeTime } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";

export function ChatsTab({ chats, onNewChat, onAddExisting }: { chats: Chat[]; onNewChat: () => void; onAddExisting?: () => void }) {
  const t = useT();
  const locale = useLocale();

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
    <Card className="divide-y divide-line overflow-hidden">
      {chats.map((chat) => (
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
      ))}
    </Card>
  );
}

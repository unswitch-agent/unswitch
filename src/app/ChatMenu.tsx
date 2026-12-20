import { lazyImport } from "@/design/ErrorBoundary";
import { Button, Field, IconButton, Menu, MenuItem, MenuSeparator, Modal, TextInput } from "@/design/ui";
import { MoveChatToProjectModal } from "@/features/projects/MoveChatModals";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import type { Chat } from "@shared/types";
import { BrainCircuit, CalendarClock, Ellipsis, FolderInput, FolderMinus, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { Suspense, useState } from "react";
import { useNavigate, useParams } from "react-router";

const ChatToScheduleModal = lazyImport(() => import("@/features/schedules/ScheduleTaskModal"), (m) => m.ChatToScheduleModal);

export function ChatMenu({
  chat,
  size = "sm",
  className,
  quickDelete = false,
}: {
  chat: Chat;
  size?: "sm" | "md";
  className?: string;
  quickDelete?: boolean;
}) {
  const t = useT();
  const memoryOn = useApp((s) => s.settings.memoryEnabled);
  const [dialog, setDialog] = useState<"rename" | "move" | "schedule" | "delete" | null>(null);
  const [title, setTitle] = useState(chat.title);
  const [deleting, setDeleting] = useState(false);
  const navigate = useNavigate();
  const { chatId } = useParams();

  const rename = async () => {
    const next = title.trim();
    if (!next) return;
    const updated = await attempt(() => api.patchChat(chat.id, { title: next }));
    if (updated) useApp.getState().upsertChat(updated);
    setDialog(null);
  };

  const remove = async () => {
    setDeleting(true);
    const ok = await attempt(() => api.deleteChat(chat.id));
    setDeleting(false);
    if (!ok) return;
    setDialog(null);
    useApp.getState().removeChat(chat.id);
    if (ok.pluginCleanupFailed) useApp.getState().toast(t("chatMenu.cleanupFailed"), "bad");
    if (chatId === chat.id) navigate(chat.projectId ? `/projects/${chat.projectId}` : "/");
  };

  return (
    <>
      {quickDelete && (
        <IconButton
          label={t("chatMenu.deleteAction")}
          size={size}
          className="text-ink-3 opacity-0 transition-opacity hover:text-bad focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
          onClick={() => setDialog("delete")}
        >
          <Trash2 className="size-4" />
        </IconButton>
      )}
      <Menu
        align="end"
        trigger={
          <IconButton label={t("chatMenu.options")} size={size} tip={false} className={className}>
            <Ellipsis className="size-4.5" />
          </IconButton>
        }
      >
        <MenuItem
          icon={<Pencil className="size-4" />}
          onSelect={() => {
            setTitle(chat.title);
            setDialog("rename");
          }}
        >
          {t("common.rename")}
        </MenuItem>
        <MenuItem
          icon={chat.pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
          onSelect={() => void attempt(() => api.patchChat(chat.id, { pinned: !chat.pinned })).then((u) => u && useApp.getState().upsertChat(u))}
        >
          {chat.pinned ? t("chatMenu.unpin") : t("chatMenu.pin")}
        </MenuItem>
        {memoryOn && (
          <MenuItem
            icon={<BrainCircuit className="size-4" />}
            checked={chat.memoryPaused}
            hint={chat.memoryPaused ? t("chatMenu.memoryPausedHint") : t("chatMenu.memoryPauseHint")}
            onSelect={() => void attempt(() => api.patchChat(chat.id, { memoryPaused: !chat.memoryPaused })).then((u) => u && useApp.getState().upsertChat(u))}
          >
            {t("chatMenu.dontRemember")}
          </MenuItem>
        )}
        <MenuSeparator />
        <MenuItem icon={<CalendarClock className="size-4" />} onSelect={() => setDialog("schedule")}>
          {t("chatMenu.turnIntoSchedule")}
        </MenuItem>
        <MenuSeparator />
        <MenuItem icon={<FolderInput className="size-4" />} onSelect={() => setDialog("move")}>
          {chat.projectId ? t("chatMenu.changeProject") : t("chatMenu.moveToProject")}
        </MenuItem>
        {chat.projectId && (
          <MenuItem icon={<FolderMinus className="size-4" />} onSelect={() => void useApp.getState().moveChatToProject(chat.id, null)}>
            {t("chatMenu.removeFromProject")}
          </MenuItem>
        )}
        <MenuSeparator />
        <MenuItem danger icon={<Trash2 className="size-4" />} onSelect={() => setDialog("delete")}>
          {t("common.delete")}
        </MenuItem>
      </Menu>

      <Modal
        open={dialog === "rename"}
        onOpenChange={(o) => !o && setDialog(null)}
        title={t("chatMenu.renameTitle")}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDialog(null)}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" onClick={rename} disabled={!title.trim()}>
              {t("common.save")}
            </Button>
          </>
        }
      >
        <Field label={t("common.name")} htmlFor="chat-title">
          <TextInput id="chat-title" value={title} autoFocus maxLength={80} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void rename()} />
        </Field>
      </Modal>

      {dialog === "move" && <MoveChatToProjectModal chat={chat} onClose={() => setDialog(null)} />}

      {dialog === "schedule" && (
        <Suspense fallback={null}>
          <ChatToScheduleModal chat={chat} onClose={() => setDialog(null)} />
        </Suspense>
      )}

      <Modal
        open={dialog === "delete"}
        onOpenChange={(o) => !o && !deleting && setDialog(null)}
        title={t("chatMenu.deleteTitle")}
        description={t("chatMenu.deleteDescription", { title: chat.title })}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDialog(null)} disabled={deleting}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" onClick={remove} loading={deleting}>
              {t("chatMenu.deleteAction")}
            </Button>
          </>
        }
      >
        <p className="text-sm text-ink-3">{t("chatMenu.cannotUndo")}</p>
      </Modal>
    </>
  );
}

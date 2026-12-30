import { lazyImport } from "@/design/ErrorBoundary";
import { Button, Field, IconButton, Menu, MenuItem, MenuSeparator, Modal, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { canHaveDock } from "@/lib/dock-link";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { canBecomeSkill } from "@shared/saved-skills";
import type { Chat } from "@shared/types";
import { BrainCircuit, CalendarClock, Ellipsis, FolderInput, FolderMinus, PanelsTopLeft, Pencil, Pin, PinOff, Trash2, Wand } from "lucide-react";
import { Suspense, useState } from "react";
import { useNavigate, useParams } from "react-router";

const MoveChatsToProjectModal = lazyImport(() => import("@/features/projects/MoveChatModals"), (m) => m.MoveChatsToProjectModal);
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
  const { chatId, dockId } = useParams();
  const canvas = useApp((s) => s.settings.canvas === true);

  // A conversation belongs to at most one dock, so this goes to the one it has or makes it.
  const openInCanvas = async () => {
    const dock = await attempt(async () => (await api.listDocks()).docks.find((d) => d.chatId === chat.id) ??
      await api.createDock({ name: chat.title.trim().slice(0, 80) || t("canvas.untitled"), projectId: chat.projectId, chatId: chat.id }));
    if (dock) navigate(`/canvas/${dock.id}`);
  };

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
        {canBecomeSkill(chat) && (
          <MenuItem icon={<Wand className="size-4" />} disabled={chat.running} onSelect={() => useApp.getState().set({ skillReview: { chatId: chat.id } })}>
            {t("chat.saveAsSkill")}
          </MenuItem>
        )}
        <MenuSeparator />
        {canvas && !dockId && canHaveDock(chat) && (
          <MenuItem icon={<PanelsTopLeft className="size-4" />} onSelect={() => void openInCanvas()}>
            {t("chatMenu.openInCanvas")}
          </MenuItem>
        )}
        <MenuItem icon={<FolderInput className="size-4" />} onSelect={() => setDialog("move")}>
          {chat.projectId ? t("chatMenu.changeProject") : t("chatMenu.moveToProject")}
        </MenuItem>
        {chat.projectId && (
          <MenuItem icon={<FolderMinus className="size-4" />} onSelect={() => void useApp.getState().moveChatsToProject([chat.id], null)}>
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

      {dialog === "move" && (
        <Suspense fallback={null}>
          <MoveChatsToProjectModal chats={[chat]} onClose={() => setDialog(null)} />
        </Suspense>
      )}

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

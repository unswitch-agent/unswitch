import { Button, Modal } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import type { Chat } from "@shared/types";
import { useState } from "react";

const MAX_PREVIEW_TITLES = 5;

/** Confirmation modal to permanently delete one or more selected chats. */
export function DeleteChatsModal({
  chats,
  onClose,
  onDeleted,
}: {
  chats: Chat[];
  onClose: () => void;
  onDeleted?: (deletedIds: string[]) => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);

  const preview = chats.slice(0, MAX_PREVIEW_TITLES);
  const remaining = Math.max(0, chats.length - preview.length);

  const confirmBulk = async () => {
    if (busy || chats.length === 0) return;
    setBusy(true);
    const res = await useApp.getState().deleteChats(chats.map((c) => c.id));
    setBusy(false);
    if (!res) return;
    onDeleted?.(res.deletedIds);
    onClose();
  };

  return (
    <Modal
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      size="sm"
      title={t("chatMenu.deleteSelectedTitle", { count: chats.length })}
      description={t("chatMenu.deleteSelectedDesc", { count: chats.length })}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="danger" loading={busy} onClick={() => void confirmBulk()}>
            {t("chatMenu.deleteSelectedAction", { count: chats.length })}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <ul className="space-y-1 rounded-xl bg-sunken px-3 py-2 text-sm text-ink-2">
          {preview.map((chat) => (
            <li key={chat.id} className="truncate font-medium text-ink">
              {chat.title}
            </li>
          ))}
          {remaining > 0 && (
            <li className="text-xs text-ink-3">{t("chatMenu.andMoreCount", { count: remaining })}</li>
          )}
        </ul>
        <p className="text-sm text-ink-3">{t("chatMenu.cannotUndo")}</p>
      </div>
    </Modal>
  );
}

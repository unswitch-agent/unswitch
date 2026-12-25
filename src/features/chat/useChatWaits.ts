import { useApp } from "@/lib/store";

/** What a chat waits for from the person: an approval, a connection or a permission. A new one has a new name. */
export function useChatWaits(chatId: string | undefined): string | undefined {
  return useApp(s => {
    if (!chatId) return;
    const card = s.messages[chatId]?.findLast(message => message.role === "assistant")?.parts
      ?.find(part => (part.type === "approval" || part.type === "connect") && part.status === "pending");
    if (card) return card.id;
    if (s.pendingPermission && (!s.pendingPermission.chatId || s.pendingPermission.chatId === chatId)) return s.pendingPermission.id;
    return s.chats.find(chat => chat.id === chatId)?.waiting ?? undefined;
  });
}

import { Button } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useChatWaits } from "./useChatWaits";

/** On a sheet that covers the chat, while the chat needs an answer. */
export function ChatWaitsBar({ chatId, onChat, className = "" }: { chatId: string | undefined; onChat: () => void; className?: string }) {
  const t = useT();
  if (!useChatWaits(chatId)) return null;
  return (
    <div role="status" className={`flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line bg-warn-soft px-3 py-2 ${className}`}>
      <p className="min-w-0 flex-1 basis-40 text-sm font-medium text-ink">{t("chat.waitsForYou")}</p>
      <Button size="sm" variant="primary" onClick={onChat}>{t("chat.answer")}</Button>
    </div>
  );
}

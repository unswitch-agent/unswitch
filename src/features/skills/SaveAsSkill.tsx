import { Wand } from "lucide-react";
import { canBecomeSkill } from "@shared/saved-skills";
import type { ChatMessage } from "@shared/types";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

const askedFor = (message: ChatMessage) => !!message.parts?.some(part => part.type === "activity" && part.status === "done" && part.skillReview);

/** Under the last answer of a chat, because a skill is written from all of it. Afterwards it leads to the skill. */
export function SaveAsSkill({ message }: { message: ChatMessage }) {
  const t = useT();
  const { chatId } = message;
  const last = useApp(s => {
    const chat = s.chats.find(({ id }) => id === chatId);
    const said = s.messages[chatId] ?? [];
    // A chat in which a skill ran and nothing was added holds nothing new.
    return !!chat && !chat.running && canBecomeSkill(chat) && said.at(-1)?.id === message.id && said.some(({ role, text }) => role === "user" && text);
  });
  const saved = useApp(s => s.savedSkills.find(skill => skill.chatId === chatId));
  if (!last || !saved && askedFor(message)) return null;
  const open = () => useApp.getState().set({ skillReview: saved ? { skillId: saved.id } : { chatId } });
  return (
    <button type="button" onClick={open} className="inline-flex min-h-8 max-w-60 items-center gap-1.5 rounded-lg px-1.5 hover:bg-hover hover:text-ink pointer-coarse:min-h-11">
      <Wand className="size-4 shrink-0" aria-hidden /><span className="truncate">{saved ? t("chat.savedAsSkill", { name: saved.name }) : t("chat.saveAsSkill")}</span>
    </button>
  );
}

/** When someone asked for it in words and this window did not open the review by itself. */
export function ReviewSkillLink({ message }: { message: ChatMessage }) {
  const t = useT();
  const { chatId } = message;
  const saved = useApp(s => s.savedSkills.some(skill => skill.chatId === chatId && skill.updatedAt > message.createdAt));
  if (saved || !askedFor(message)) return null;
  return (
    <button type="button" onClick={() => useApp.getState().set({ skillReview: { chatId } })}
      className="mt-2 inline-flex min-h-9 items-center gap-1.5 rounded-md bg-sunken px-3 text-xs font-medium text-ink-2 hover:bg-accent-soft/60 hover:text-accent pointer-coarse:min-h-11">
      <Wand className="size-3.5 shrink-0" aria-hidden />{t("chat.reviewSkill")}
    </button>
  );
}

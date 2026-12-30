import { useRef, useState } from "react";
import { useNavigate } from "react-router";
import type { ChatAbout } from "@shared/chat-about";
import type { SkillStart } from "@shared/saved-skills";
import type { Attachment } from "@shared/types";
import { useScreenPart } from "@/lib/screenParts";
import { useApp } from "@/lib/store";
import { Composer } from "./Composer";
import { ModelPicker } from "./ModelPicker";
import { startChat } from "./startChat";

/** The message box that starts a chat, on the New chat screen and on Start. Both share one draft and one model choice. On a tile's page, what the person is on goes along, unless they take it out. */
export function NewChatComposer({ projectId = null, about, asked = 0, placeholder, autoFocus }: {
  projectId?: string | null;
  about?: ChatAbout;
  /** Goes up whenever someone asks to write about what they picked. It goes along again then, also after they took it out. */
  asked?: number;
  placeholder: string;
  autoFocus?: boolean;
}) {
  const navigate = useNavigate();
  const voiceKey = projectId ? `new:${projectId}` : "new";
  const draftKey = about?.tile ?? voiceKey;
  // Taking out the whole page lasts while it is open, whatever arrives on it. The next message or event someone picks goes along again.
  const what = `${asked} ${about?.whole || !about?.ids ? "page" : about.ids.join()}`;
  const [without, setWithout] = useState<string>();
  const along = without === what ? undefined : about;
  const pending = useApp((s) => s.pendingModels[draftKey] ?? null);
  const pendingEffort = useApp((s) => s.pendingEfforts[draftKey] ?? null);

  // Someone who speaks from this page sends the same along, and takes it out with the same switch.
  const mark = useRef<HTMLSpanElement>(null);
  useScreenPart({ root: () => mark.current, ...(about ? { about: () => along } : {}) });

  const start = async (text: string, attachments: Attachment[] = [], skill?: SkillStart) => {
    const chat = await startChat(draftKey, text, { about: along, attachments, skill, projectId });
    if (!chat) return false;
    navigate(chat);
    return true;
  };

  return <>
    <span ref={mark} hidden />
    <Composer
      key={draftKey}
      id={about && `composer-${about.tile}`}
      about={about && { label: about.label, on: !!along, whole: about.whole || !about.ids, onToggle: () => setWithout(along ? what : undefined) }}
      draftKey={draftKey}
      autoFocus={autoFocus}
      placeholder={placeholder}
      onSend={start}
      onVoice={() => useApp.getState().set({ voiceFor: voiceKey, voiceNewChatOptions: { model: pending, thinkingEffort: pendingEffort, about: along } })}
      modelSlot={
        <ModelPicker
          pending={pending}
          onPending={(m) => useApp.getState().setPendingModel(draftKey, m)}
          pendingEffort={pendingEffort}
          onPendingEffort={(e) => useApp.getState().setPendingEffort(draftKey, e)}
        />
      }
    />
  </>;
}

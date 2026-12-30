import type { ChatAbout } from "@shared/chat-about";
import type { SkillStart } from "@shared/saved-skills";
import type { Attachment } from "@shared/types";
import { useApp } from "@/lib/store";

/** Starts a chat with the model that was chosen in this message box, and says where it is. */
export async function startChat(draftKey: string, text: string, opts: { about?: ChatAbout; attachments?: Attachment[]; skill?: SkillStart; projectId?: string | null } = {}): Promise<string | undefined> {
  const app = useApp.getState();
  const id = await app.send(null, text, { ...opts, model: app.pendingModels[draftKey] ?? null, thinkingEffort: app.pendingEfforts[draftKey] ?? null });
  if (!id) return undefined;
  useApp.getState().setPendingModel(draftKey, null);
  useApp.getState().setPendingEffort(draftKey, null);
  return `/chat/${id}`;
}

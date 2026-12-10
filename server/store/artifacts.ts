import type { Artifact } from "../../shared/types.ts";
import { removeAudio } from "./audio.ts";
import { removeChatFile } from "./chat-files.ts";
import { emit, save, user } from "./db.ts";

/** Remove the app-owned copy and its links. A chat can already have been deleted. */
export function removeArtifact(userId: string, artifact: Artifact): void {
  const state = user(userId);
  const { id, chatId } = artifact;
  if (artifact.file) removeChatFile(id);
  if (artifact.kind === "audio") removeAudio(id);
  state.artifacts = state.artifacts.filter(a => a.id !== id);
  for (const message of state.messages[chatId] ?? []) {
    const attached = message.attachments?.some(a => a.id === id);
    const linked = message.parts?.some(p => p.type === "artifact" && p.artifactId === id);
    if (!attached && !linked) continue;
    if (attached) message.attachments = message.attachments?.filter(a => a.id !== id);
    if (linked) message.parts = message.parts?.filter(p => p.type !== "artifact" || p.artifactId !== id);
    emit(userId, { type: "message.upsert", chatId, message });
  }
  emit(userId, { type: "artifact.removed", id });
  save();
}

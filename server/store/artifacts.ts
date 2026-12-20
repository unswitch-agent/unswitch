import type { Artifact } from "../../shared/types.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { removeAudio } from "./audio.ts";
import { notifyArtifactMutated, removeChatFile } from "./chat-files.ts";
import { emit, save, user } from "./db.ts";
import { retainedTranscript } from "./transcript-privacy.ts";

/** Remove the app-owned copy and its links. A chat can already have been deleted. */
export function removeArtifact(userId: string, artifact: Artifact, opts?: { deferSave?: boolean }): void {
  const state = user(userId);
  const { id, chatId } = artifact;
  if (artifact.file) removeChatFile(id);
  if (artifact.kind === "audio") removeAudio(id);
  state.artifacts = state.artifacts.filter(a => a.id !== id);
  const messages = state.messages[chatId] ?? [];
  for (const message of messages) {
    const attached = message.attachments?.some(a => a.id === id);
    const linked = message.parts?.some(p => p.type === "artifact" && p.artifactId === id);
    if (!attached && !linked) continue;
    if (attached) message.attachments = message.attachments?.filter(a => a.id !== id);
    if (linked) message.parts = message.parts?.filter(p => p.type !== "artifact" || p.artifactId !== id);
    emit(userId, { type: "message.upsert", chatId, message });
  }
  if (artifact.file) {
    invalidatePendingSends(messages);
    const history = state.transcripts[chatId];
    if (history) state.transcripts[chatId] = retainedTranscript(history, messages, true);
  }
  emit(userId, { type: "artifact.removed", id });
  notifyArtifactMutated(id);
  if (!opts?.deferSave) save();
}

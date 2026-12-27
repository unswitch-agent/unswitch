import type { Artifact } from "../../shared/types.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { audioFile, removeAudio } from "./audio.ts";
import { chatFilePath, notifyArtifactMutated, removeChatFile } from "./chat-files.ts";
import { emit, flush, user } from "./db.ts";
import { retainedTranscript } from "./transcript-privacy.ts";

/** Removed artifacts whose files are still there, with the user they belonged to. */
const unfinished = new Map<Artifact, string>();

/** Remove the entry and its links. Call finishRemoval afterwards. A chat can already have been deleted. */
export function removeArtifact(userId: string, artifact: Artifact): void {
  const state = user(userId);
  const { id, chatId } = artifact;
  // An unknown ID or an unsafe folder must fail before anything changes.
  if (artifact.file) chatFilePath(id);
  if (artifact.kind === "audio") audioFile(id);
  unfinished.set(artifact, userId);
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
}

/**
 * Saves the removals, then deletes the files. A failed save throws and keeps them, because the saved profile still
 * names them. Returns the IDs whose files could not be deleted. The next call tries again.
 */
export function finishRemoval(): string[] {
  flush();
  for (const [artifact, userId] of unfinished) {
    try {
      // An import can have brought it back.
      if (!user(userId).artifacts.some(a => a.id === artifact.id)) {
        if (artifact.file) removeChatFile(artifact.id);
        if (artifact.kind === "audio") removeAudio(artifact.id);
      }
      unfinished.delete(artifact);
    } catch {
      // Stays in the list, which the caller reports.
    }
  }
  return [...unfinished.keys()].map(artifact => artifact.id);
}

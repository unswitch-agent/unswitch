import type { ArtifactKind, ChatMessage } from "../../../shared/types.ts";
import { toSpokenSentences } from "../../../shared/voice-speech.ts";

export const LONG_REPLY_CHARS = 420;
export const LONG_REPLY_PARAGRAPHS = 3;
export const URL_PATTERN = /\[[^\]]+\]\(https?:\/\/[^)]+\)|\bhttps?:\/\/[^\s)]+|\bwww\.[^\s)]+/i;

export interface VoiceReplyDetails {
  show: boolean;
  autoOpen: boolean;
}

/**
 * Decides whether Voice Mode needs the secondary "Full reply" panel and whether
 * it should open automatically. Ordinary short spoken replies omit the panel so
 * Voice Mode does not duplicate the caption already on screen.
 */
export function voiceReplyDetails(
  message: ChatMessage | undefined,
  detailsOnScreen: boolean,
  hasVoiceArtifactRenderer: (kind: ArtifactKind) => boolean,
): VoiceReplyDetails {
  if (!message) return { show: false, autoOpen: false };

  const parts = message.parts ?? [];
  const markdown = parts
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n\n")
    .trim();

  const hasError = message.status === "error" || Boolean(message.error) || Boolean(message.stoppedFor);
  const hasSuggestedMemory = parts.some((p) => p.type === "memory" && p.status === "suggested");
  const hasNonVisualArtifact = parts.some((p) => p.type === "artifact" && !hasVoiceArtifactRenderer(p.kind));
  const hasLinkCard = parts.some((p) => p.type === "link" || p.type === "unsent");
  const hasSkippedContent = detailsOnScreen || (markdown.length > 0 && toSpokenSentences(markdown, true).skipped);

  if (hasError || hasSuggestedMemory || hasNonVisualArtifact || hasLinkCard || hasSkippedContent) {
    return { show: true, autoOpen: true };
  }

  const hasUndoableMemory = parts.some((p) => p.type === "memory" && p.status !== "removed");
  const hasInlineUrl = URL_PATTERN.test(markdown);
  const paragraphCount = markdown ? markdown.split(/\n\s*\n/).filter((p) => p.trim().length > 0).length : 0;
  const isLongReply = markdown.length > LONG_REPLY_CHARS || paragraphCount >= LONG_REPLY_PARAGRAPHS;

  if (hasUndoableMemory || hasInlineUrl || isLongReply) {
    return { show: true, autoOpen: false };
  }

  return { show: false, autoOpen: false };
}

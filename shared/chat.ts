// Pure chat message helpers shared across server engines, memory, and tools.

export interface TextLikeMessage {
  role: string;
  text?: string;
  parts?: { type: string; text?: string }[];
}

/** Extracts plain text from either a user message or an assistant message's text parts. */
export function messagePlainText(message: TextLikeMessage, joiner = "\n\n"): string {
  if (message.role === "user") return message.text ?? "";
  return (message.parts ?? [])
    .map((p) => (p.type === "text" ? (p.text ?? "") : ""))
    .filter(Boolean)
    .join(joiner);
}

/** Whether a turn answers anything but the first request in its chat, which in a task's chat is the task itself. */
export const isFollowUp = (messages: readonly { role: string }[]): boolean => messages.filter(m => m.role === "user").length > 1;

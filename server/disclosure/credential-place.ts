import { credentialFinding } from "./precheck.ts";

/** Which part of a refused model request holds text that looks like a credential. Never the text itself. */
export type CredentialPlace = "message" | "attachment" | "earlier" | "reply" | "result" | "memory" | "instructions" | "tools";

const found = (value: unknown) => credentialFinding(value) === "credential";

/**
 * The same for a request Claude Code wrote itself. The app checked the prompt, the instructions and the tools
 * before the CLI started, so only the steps added since then can be named.
 */
export function locateInClaudeRequest(request: unknown): CredentialPlace | undefined {
  const messages = request && typeof request === "object" && "messages" in request ? request.messages : undefined;
  const message = Array.isArray(messages) ? messages.findLast(found) : undefined;
  if (message?.role === "assistant") return "reply";
  const results = Array.isArray(message?.content) ? message.content.filter((part: { type?: unknown } | null) => part?.type === "tool_result") : [];
  return results.some(found) ? "result" : undefined;
}

/**
 * Explains a refusal the credential scan already made. It allows nothing.
 * Saved instructions and tools come first because a new chat would send them again.
 */
export function locateCredential(outgoing: unknown, known: {
  request: string;
  sections: readonly { text: string; source?: string }[];
  /** Exact blocks the app put in front of the person's message for this turn. */
  contexts: Iterable<string>;
  parts?: readonly { text: string; tool?: string; historyRole?: "assistant" | "user" }[];
}): CredentialPlace | undefined {
  const section = known.sections.find(({ text }) => found(text));
  if (section) return section.source === "memory" ? "memory" : "instructions";
  if (!outgoing || typeof outgoing !== "object") return undefined;
  const { systemPrompt, tools, prompt, messages, ...rest } = outgoing as Record<string, unknown>;
  if (found(systemPrompt)) return "instructions";
  if (found(tools)) return "tools";

  const current = (text: unknown): CredentialPlace | undefined => {
    if (found(known.request)) return "message";
    if (!found(text)) return undefined;
    return typeof text === "string" && text.includes("<attached-file-") ? "attachment" : "message";
  };
  if (typeof prompt === "string") {
    const parts: NonNullable<typeof known.parts> = known.parts ?? [{ text: prompt }];
    const now = current(parts.at(-1)?.text);
    if (now) return now;
    const part = parts.findLast(({ text }) => found(text));
    return part && (part.tool ? "result" : part.historyRole === "assistant" ? "reply" : "earlier");
  }
  if (!Array.isArray(messages)) return "tool" in rest && found(rest) ? "result" : undefined;

  const contexts = [...known.contexts];
  const typed = (content: unknown) => {
    const text = typeof content === "string" ? content
      : Array.isArray(content) ? content.map(part => typeof part?.text === "string" ? part.text : "").join("") : "";
    const context = contexts.find(block => text.startsWith(block));
    return context ? text.slice(context.length) : text;
  };
  const newest = messages.findLastIndex(message => message?.role === "user");
  const now = newest >= 0 ? current(typed(messages[newest].content)) : undefined;
  if (now) return now;
  const message = messages.findLast(found);
  switch (message?.role) {
    // Pi sends the instructions and tools as a leading system message.
    case "system": return found(message.content) ? "instructions" : "tools";
    case "assistant": return "reply";
    case "toolResult": return "result";
    case "user": return "earlier";
    default: return undefined;
  }
}

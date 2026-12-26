import type { ChatMessage } from "./types/chat.ts";

export const weeklySections = ["Open decisions", "Highlights", "Next steps"];

/** A finished weekly update that used nothing but skills. Memory notes are added under a finished reply, so they don't count against it. */
export function weeklyDraft(message?: ChatMessage): string | undefined {
  if (message?.parts?.some(p => p.type !== "text" && p.type !== "thinking" && p.type !== "memory" &&
    !(p.type === "activity" && p.status === "done" && ["load_skill","search_skills","load_tools"].includes(p.tool)))) return;
  return weeklyUpdate(message);
}

/** The text of a finished reply with the three sections in order, whatever was read to write it. */
export function weeklyUpdate(message?: ChatMessage): string | undefined {
  if (!message || message.role !== "assistant" || message.status !== "done" ||
    message.truncated || message.error || message.stoppedFor) return;
  const text = message.parts?.flatMap(p => p.type === "text" ? [p.text] : []).join("\n") || message.text;
  if (!text) return;
  const headings = [...text.matchAll(/^#{1,4}[ \t]+(.+)$/gm)].map(m => m[1]?.trim().toLowerCase());
  if (headings.length === weeklySections.length && weeklySections.every((section,i) => headings.indexOf(section.toLowerCase()) >= 0 &&
    (!i || headings.indexOf(section.toLowerCase()) > headings.indexOf(weeklySections[i-1]!.toLowerCase())))) return text;
}

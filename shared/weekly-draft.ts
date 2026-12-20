import type { ChatMessage } from "./types/chat.ts";

export const weeklySections = ["Open decisions", "Highlights", "Next steps"];

export function weeklyDraft(message?: ChatMessage): string | undefined {
  if (!message || message.role !== "assistant" || message.status !== "done" ||
    message.truncated || message.error || message.stoppedFor ||
    message.parts?.some(p => p.type !== "text" && p.type !== "thinking" &&
      !(p.type === "activity" && p.status === "done" && ["load_skill","search_skills","load_tools"].includes(p.tool)))) return;
  const text = message.parts?.flatMap(p => p.type === "text" ? [p.text] : []).join("\n") || message.text;
  if (!text) return;
  const headings = [...text.matchAll(/^#{1,4}[ \t]+(.+)$/gm)].map(m => m[1]?.trim().toLowerCase());
  if (headings.length === weeklySections.length && weeklySections.every((section,i) => headings.indexOf(section.toLowerCase()) >= 0 &&
    (!i || headings.indexOf(section.toLowerCase()) > headings.indexOf(weeklySections[i-1]!.toLowerCase())))) return text;
}

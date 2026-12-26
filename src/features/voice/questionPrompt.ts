// How this window asks about something it is about to do on its own pages. See src/features/screen/confirm.ts.
import type { MessageKey } from "@/lib/i18n";
import type { ScreenQuestion } from "@/lib/screenParts";
import { spoken, type Translate } from "./voiceApproval";

const QUESTIONS = {
  send: ["voice.screen.send", "parts.approval.sendYes"], write: ["voice.approval.write", "voice.approval.approve"], delete: ["voice.approval.delete", "common.delete"],
  press: ["voice.screen.pressSpoken", "voice.screen.pressYes"],
} as const satisfies Record<ScreenQuestion["kind"], readonly [MessageKey, MessageKey]>;
/** What this window asks about the page, answered with the same few words. What it is about stays on screen. */
export const questionPrompt = ({ kind, say }: Pick<ScreenQuestion, "kind" | "say">, t: Translate) => spoken(say ?? t(QUESTIONS[kind][0], { count: 1 }), t(QUESTIONS[kind][1]), t("common.yes"), t("common.no"), t);

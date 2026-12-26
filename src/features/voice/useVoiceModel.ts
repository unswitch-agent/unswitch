// The model suggestion as voice starts, and what the person decided about it. A Yes also counts for the next new voice chats.
// They have no history yet, so nothing is shared that wasn't said there.
import { useEffect, useMemo, useState } from "react";
import { DEFAULT_THINKING_EFFORT } from "@shared/types";
import { type MessageKey, useT } from "@/lib/i18n";
import { readString, STORAGE_KEYS, writeString } from "@/lib/storage";
import { useApp } from "@/lib/store";
import { type QuickModel, suggestForVoice, type VoiceSuggestion } from "./voiceModel";

const CHOICE = `${STORAGE_KEYS.voice}.model`;
/** `quick`: new voice chats start with the quick model. `own`: they use the same model as other chats, and nothing is suggested. */
export type VoiceModelChoice = "quick" | "own";
export const voiceModelChoice = (): VoiceModelChoice | undefined => { const chosen = readString(CHOICE); return chosen === "quick" || chosen === "own" ? chosen : undefined; };
export const chooseVoiceModel = (choice: VoiceModelChoice) => writeString(CHOICE, choice);

export interface VoiceModelTip { text: string; yes: string; no: string; onYes: () => void; onNo: () => void }

const TEXTS: Record<VoiceSuggestion["kind"], { text: MessageKey; yes: MessageKey }> = {
  switch: { text: "voice.model.switch", yes: "browser.modelSwitch.switch" },
  effort: { text: "voice.model.effort", yes: "voice.model.useLow" },
  connect: { text: "voice.model.connect", yes: "voice.model.setUp" },
};

export function useVoiceModel(voiceFor: string): VoiceModelTip | undefined {
  const t = useT();
  const isNew = voiceFor === "new" || voiceFor.startsWith("new:");
  const chat = useApp(s => isNew ? undefined : s.chats.find(({ id }) => id === voiceFor));
  const options = useApp(s => isNew ? s.voiceNewChatOptions : undefined);
  const providers = useApp(s => s.providers), settings = useApp(s => s.settings);
  const [choice, setChoice] = useState(voiceModelChoice);
  // A chat that isn't loaded yet may have a history.
  const talked = useApp(s => !!chat && s.messages[chat.id]?.length !== 0);

  const model = chat?.model ?? options?.model ?? settings.defaultModel;
  const effort = chat?.thinkingEffort ?? options?.thinkingEffort ?? settings.defaultThinkingEffort ?? DEFAULT_THINKING_EFFORT;
  const suggestion = useMemo(() => suggestForVoice(model, effort, providers), [model, effort, providers]);

  // What was chosen for this new chat itself comes first.
  const already = choice === "quick" && isNew && !options?.model && !options?.thinkingEffort && suggestion && suggestion.kind !== "connect" ? suggestion : undefined;
  useEffect(() => { if (already) start(already); }, [already]);

  if (!suggestion || already || choice === "own" || chat?.running || (!isNew && !chat)) return undefined;
  const { text, yes } = TEXTS[suggestion.kind];
  const shares = suggestion.kind === "switch" && talked;
  return {
    text: shares ? t("voice.model.shares", { provider: suggestion.provider }) : t(text), yes: t(yes), no: t("browser.modelSwitch.keep"),
    onYes: () => {
      if (suggestion.kind === "connect") { useApp.getState().set({ modelDialog: true, modelDialogProvider: "google" }); return; }
      setChoice("quick");
      chooseVoiceModel("quick");
      if (isNew) { start(suggestion); useApp.getState().toast(t("voice.model.on"), "ok"); return; }
      void useApp.getState().applyDraftModelSelection(voiceFor, { model: suggestion.model, thinkingEffort: suggestion.effort })
        .then(done => useApp.getState().toast(t(done ? "voice.model.on" : "settings.saveFailed"), done ? "ok" : "bad"));
    },
    onNo: () => { setChoice("own"); chooseVoiceModel("own"); },
  };
}

/** Only this chat starts with it. What is written next to it in the message box stays as it was. */
function start({ model, effort }: QuickModel) {
  const { voiceNewChatOptions, set } = useApp.getState();
  set({ voiceNewChatOptions: { ...voiceNewChatOptions, model, thinkingEffort: effort } });
}

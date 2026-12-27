// The model suggestion as voice starts, and what the person decided about it. A Yes also counts for the next new voice chats.
// They have no history yet, so nothing is shared that wasn't said there.
import { useEffect, useMemo, useState } from "react";
import { clampEffortForModel, DEFAULT_THINKING_EFFORT } from "@shared/types";
import { EFFORT_LABEL_KEY } from "@/features/chat/ModelPicker";
import { type MessageKey, useT } from "@/lib/i18n";
import { readString, STORAGE_KEYS, writeString } from "@/lib/storage";
import { findModel, useApp } from "@/lib/store";
import { type QuickModel, shortName, spokenName, suggestForVoice, type VoiceSuggestion } from "./voiceModel";

const CHOICE = `${STORAGE_KEYS.voice}.model`;
/** `quick`: new voice chats start with the quick model. `own`: they use the same model as other chats, and nothing is suggested. */
export type VoiceModelChoice = "quick" | "own";
export const voiceModelChoice = (): VoiceModelChoice | undefined => { const chosen = readString(CHOICE); return chosen === "quick" || chosen === "own" ? chosen : undefined; };
export const chooseVoiceModel = (choice: VoiceModelChoice) => writeString(CHOICE, choice);

export interface VoiceModelTip { text: string; yes: string; no: string; onYes: () => void; onNo: () => void }

const TEXTS: Record<VoiceSuggestion["kind"], { text: MessageKey; yes: MessageKey }> = {
  switch: { text: "voice.model.switch", yes: "voice.model.switchTo" },
  effort: { text: "voice.model.effort", yes: "voice.model.useLow" },
  connect: { text: "voice.model.connect", yes: "voice.model.setUp" },
};

/** `using`: the model that answers, for the screen. The message box of the page can show another one. */
export function useVoiceModel(voiceFor: string): { tip?: VoiceModelTip; using?: string } {
  const t = useT();
  const isNew = voiceFor === "new" || voiceFor.startsWith("new:");
  const chat = useApp(s => isNew ? undefined : s.chats.find(({ id }) => id === voiceFor));
  const options = useApp(s => isNew ? s.voiceNewChatOptions : undefined);
  const providers = useApp(s => s.providers), settings = useApp(s => s.settings);
  const catalogs = useApp(s => s.providerCatalogs), free = useApp(s => s.openrouterFreeModels);
  const [choice, setChoice] = useState(voiceModelChoice);
  // A chat that isn't loaded yet may have a history.
  const talked = useApp(s => !!chat && s.messages[chat.id]?.length !== 0);

  const model = chat?.pinnedRoute ?? chat?.model ?? options?.model ?? settings.defaultModel;
  const effort = chat?.thinkingEffort ?? options?.thinkingEffort ?? settings.defaultThinkingEffort ?? DEFAULT_THINKING_EFFORT;
  const suggestion = useMemo(() => suggestForVoice(model, effort, providers), [model, effort, providers]);

  // What was chosen for this new chat itself comes first.
  const already = choice === "quick" && isNew && !options?.model && !options?.thinkingEffort && suggestion && suggestion.kind !== "connect" ? suggestion : undefined;
  useEffect(() => { if (already) start(already); }, [already]);

  if (!isNew && !chat) return {};
  const active = findModel(providers, model, catalogs, free), level = clampEffortForModel(effort, active?.thinkingLevels);
  const using = active ? `${shortName(active.name)}${level ? ` · ${t(EFFORT_LABEL_KEY[level])}` : ""}` : undefined;
  if (!suggestion || already || choice === "own" || chat?.running) return { using };
  const { text, yes } = TEXTS[suggestion.kind], name = suggestion.kind === "connect" ? "" : suggestion.name;
  const newcomer = suggestion.kind === "switch" && talked ? suggestion.newcomer : undefined, on = t("voice.model.on", { model: name });
  const tip: VoiceModelTip = {
    text: newcomer ? t("voice.model.shares", { model: name, provider: newcomer }) : t(text, { model: name }), yes: t(yes, { model: spokenName(name) }), no: t("browser.modelSwitch.keep"),
    onYes: () => {
      if (suggestion.kind === "connect") { useApp.getState().set({ modelDialog: true, modelDialogProvider: "google" }); return; }
      setChoice("quick");
      chooseVoiceModel("quick");
      if (isNew) { start(suggestion); useApp.getState().toast(on, "ok"); return; }
      void useApp.getState().applyDraftModelSelection(voiceFor, { model: suggestion.model, thinkingEffort: suggestion.effort })
        .then(done => useApp.getState().toast(done ? on : t("settings.saveFailed"), done ? "ok" : "bad"));
    },
    onNo: () => { setChoice("own"); chooseVoiceModel("own"); },
  };
  return { tip, using };
}

/** Only this chat starts with it. What is written next to it in the message box stays as it was. */
function start({ model, effort }: QuickModel) {
  const { voiceNewChatOptions, set } = useApp.getState();
  set({ voiceNewChatOptions: { ...voiceNewChatOptions, model, thinkingEffort: effort } });
}

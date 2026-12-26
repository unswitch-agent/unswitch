import { useState } from "react";
import { heliumIn } from "@shared/helium";
import { Field, Select } from "@/design/ui";
import { chooseVoiceModel, voiceModelChoice } from "@/features/voice/useVoiceModel";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

/** Which model new voice chats start with. It is only a choice while a provider with the quick one is set up. */
export function VoiceModelField() {
  const t = useT();
  const offered = useApp(s => s.settings.defaultModel?.provider !== "local" && !!(heliumIn("google", s.providers) ?? heliumIn("openrouter", s.providers)));
  const [choice, setChoice] = useState(voiceModelChoice);
  if (!offered) return null;
  return (
    <Field label={t("settings.voice.model")} hint={t("settings.voice.modelHint")} htmlFor="voice-model">
      <Select id="voice-model" className="max-w-sm" value={choice ?? "own"} onChange={value => { const next = value === "quick" ? "quick" : "own"; setChoice(next); chooseVoiceModel(next); }}>
        <option value="own">{t("settings.voice.modelOwn")}</option>
        <option value="quick">{t("settings.voice.modelQuick")}</option>
      </Select>
    </Field>
  );
}

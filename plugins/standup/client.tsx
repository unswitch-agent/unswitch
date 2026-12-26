// Standup Comedy plugin client settings panel: registers into the plugin UI slot rendered inside SkillDetails.

import { useId } from "react";
import { Field, Select } from "@/design/ui";
import { ElevenLabsPluginSettings } from "@/features/skills/ElevenLabsPluginSettings";
import { useT } from "@/lib/i18n";
import { registerPluginSettings } from "@/lib/pluginUi";
import type { StandupStatus } from "./types";

function StandupSettingsPanel() {
  const t = useT();
  const voiceSelectId = useId();
  return (
    <ElevenLabsPluginSettings<StandupStatus>
      pluginId="standup"
      titleKey="standup.sectionTitle"
      hintKey="standup.sectionHint"
      connectedKey="standup.toastConnected"
    >
      {({ status, disabled, save }) => (
        <div className="border-t border-line pt-3">
          <Field label={t("standup.voiceLabel")} htmlFor={voiceSelectId} hint={t("standup.voiceHint")}>
            <Select id={voiceSelectId} value={status.voiceId} disabled={disabled} onChange={(voiceId) => save({ voiceId }, "standup.toastVoiceSaved")}>
              <option value="">{t("standup.voiceAuto")}</option>
              {status.voices.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      )}
    </ElevenLabsPluginSettings>
  );
}

registerPluginSettings("standup", StandupSettingsPanel);

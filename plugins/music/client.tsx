// Music Generator plugin client settings panel: registers into the plugin UI slot rendered inside SkillDetails.

import { ElevenLabsPluginSettings } from "@/features/skills/ElevenLabsPluginSettings";
import { registerPluginSettings } from "@/lib/pluginUi";

function MusicSettingsPanel() {
  return (
    <ElevenLabsPluginSettings
      pluginId="music"
      titleKey="music.sectionTitle"
      hintKey="music.sectionHint"
      extraNoteKey="music.paidPlanNote"
      connectedKey="music.toastConnected"
    />
  );
}

registerPluginSettings("music", MusicSettingsPanel);

// Music Generator plugin client settings panel: registers into the plugin UI slot rendered inside SkillDetails.

import { DISCLOSURE_TRUST_OWNERS } from "@shared/consent-registry";
import type { DisclosurePolicy } from "@shared/types";
import { useState } from "react";
import { ElevenLabsPluginSettings } from "@/features/skills/ElevenLabsPluginSettings";
import { usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { registerPluginSettings } from "@/lib/pluginUi";
import { useApp } from "@/lib/store";
import type { MusicStatus } from "./types";

const musicApi = {
  status: () => apiRequest<MusicStatus>("GET", "/plugins/music/status"),
  update: (body: { key?: string; disclosurePolicy?: DisclosurePolicy }) =>
    apiRequest<MusicStatus>("POST", "/plugins/music/settings", body),
  revokeDisclosure: () => apiRequest<MusicStatus>(...DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints.music),
};

function MusicSettingsPanel() {
  const t = useT();
  const settings = useApp((s) => s.settings);
  const pluginRecord = useApp((s) => s.plugins.find((p) => p.id === "music"));
  const enabled = !pluginRecord || pluginRecord.state === "ready";
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const { status, setStatus, fallback } = usePluginStatus(musicApi.status, [pluginRecord, settings]);

  if (!status) return fallback;

  const saveKey = async (key: string): Promise<boolean> => {
    setBusy(true);
    setProblem(null);
    try {
      const updated = await musicApi.update({ key });
      setStatus(updated);
      useApp.getState().toast(t("music.toastConnected"), "ok");
      return true;
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("podcast.checkError"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const changeDisclosure = async (policy: DisclosurePolicy) => {
    if (busy || policy === status.disclosurePolicy) return;
    if (policy === "trust" && !enabled) return;
    setBusy(true);
    setProblem(null);
    try {
      const updated =
        policy === "ask"
          ? await musicApi.revokeDisclosure()
          : await musicApi.update({ disclosurePolicy: policy });
      setStatus(updated);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("podcast.saveError"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ElevenLabsPluginSettings
      titleKey="music.sectionTitle"
      hintKey="music.sectionHint"
      extraNoteKey="music.paidPlanNote"
      status={status}
      enabled={enabled}
      busy={busy}
      problem={problem}
      onSaveKey={saveKey}
      onChangeDisclosure={changeDisclosure}
    />
  );
}

registerPluginSettings("music", MusicSettingsPanel);

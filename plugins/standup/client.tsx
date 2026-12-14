// Standup Comedy plugin client settings panel: registers into the plugin UI slot rendered inside SkillDetails.

import { DISCLOSURE_TRUST_OWNERS } from "@shared/consent-registry";
import type { DisclosurePolicy } from "@shared/types";
import { useId, useState } from "react";
import { Field, Select } from "@/design/ui";
import { ElevenLabsPluginSettings } from "@/features/skills/ElevenLabsPluginSettings";
import { usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { registerPluginSettings } from "@/lib/pluginUi";
import { useApp } from "@/lib/store";
import type { StandupStatus } from "./types";

const standupApi = {
  status: () => apiRequest<StandupStatus>("GET", "/plugins/standup/status"),
  update: (body: { key?: string; voiceId?: string; disclosurePolicy?: DisclosurePolicy }) =>
    apiRequest<StandupStatus>("POST", "/plugins/standup/settings", body),
  revokeDisclosure: () => apiRequest<StandupStatus>(...DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints.standup),
};

function StandupSettingsPanel() {
  const t = useT();
  const settings = useApp((s) => s.settings);
  const pluginRecord = useApp((s) => s.plugins.find((p) => p.id === "standup"));
  const enabled = !pluginRecord || pluginRecord.state === "ready";
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const voiceSelectId = useId();

  const { status, setStatus, fallback } = usePluginStatus(standupApi.status, [pluginRecord, settings]);

  if (!status) return fallback;

  const saveKey = async (key: string): Promise<boolean> => {
    setBusy(true);
    setProblem(null);
    try {
      const updated = await standupApi.update({ key });
      setStatus(updated);
      useApp.getState().toast(t("standup.toastConnected"), "ok");
      return true;
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("podcast.checkError"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const changeVoice = async (voiceId: string) => {
    if (!enabled || busy || voiceId === status.voiceId) return;
    setBusy(true);
    setProblem(null);
    try {
      const updated = await standupApi.update({ voiceId });
      setStatus(updated);
      useApp.getState().toast(t("standup.toastVoiceSaved"), "ok");
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("podcast.saveError"));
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
          ? await standupApi.revokeDisclosure()
          : await standupApi.update({ disclosurePolicy: policy });
      setStatus(updated);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("podcast.saveError"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ElevenLabsPluginSettings
      titleKey="standup.sectionTitle"
      hintKey="standup.sectionHint"
      status={status}
      enabled={enabled}
      busy={busy}
      problem={problem}
      onSaveKey={saveKey}
      onChangeDisclosure={changeDisclosure}
    >
      <div className="border-t border-line pt-3">
        <Field label={t("standup.voiceLabel")} htmlFor={voiceSelectId} hint={t("standup.voiceHint")}>
          <Select
            id={voiceSelectId}
            value={status.voiceId}
            disabled={busy || !enabled}
            onChange={(next) => void changeVoice(next)}
          >
            <option value="">{t("standup.voiceAuto")}</option>
            {status.voices.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </Select>
        </Field>
      </div>
    </ElevenLabsPluginSettings>
  );
}

registerPluginSettings("standup", StandupSettingsPanel);

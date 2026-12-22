import { PhoneCall } from "lucide-react";
import { useState } from "react";
import {
  CLAWCALL_LANGUAGES,
  CLAWCALL_VOICES,
  type ClawCallAccountPreferences,
  type ClawCallHandoffMode,
  type ClawCallLanguage,
  type ClawCallOutboundSettings,
  type ClawCallStatus,
  type ClawCallVoice,
  type ClawCallVoicemailMode,
} from "@shared/clawcall";
import { Button, Choices, Switch } from "@/design/ui";
import { usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";

const BASE = "/plugins/clawcall";
const loadPrefs = () => apiRequest<ClawCallAccountPreferences>("GET", BASE + "/preferences");

const FALLBACK_TIME_ZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
  "America/Toronto",
  "America/Vancouver",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Sofia",
  "Asia/Tokyo",
  "Australia/Sydney",
  "UTC",
] as const;

function detectLocalTimeZone(): string | undefined {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && tz.trim() ? tz.trim() : undefined;
  } catch {
    return undefined;
  }
}

function getTimeZoneOptions(current: string, localTz: string | undefined): string[] {
  let raw: string[];
  try {
    const intl = Intl as { supportedValuesOf?: (key: string) => string[] };
    const supported = intl.supportedValuesOf?.("timeZone");
    raw = Array.isArray(supported) && supported.length > 0 ? supported : [...FALLBACK_TIME_ZONES];
  } catch {
    raw = [...FALLBACK_TIME_ZONES];
  }
  const set = new Set<string>(raw);
  if (current && !set.has(current)) set.add(current);
  if (localTz) set.delete(localTz);
  return [...set].sort((a, b) => a.localeCompare(b));
}

const LOCAL_TIME_ZONE = detectLocalTimeZone();

function normalizeRemotePrefs(raw: ClawCallAccountPreferences | undefined) {
  const voice: ClawCallVoice = raw?.voice && CLAWCALL_VOICES.includes(raw.voice) ? raw.voice : "eric";
  const handoff_mode: ClawCallHandoffMode =
    raw?.handoff_mode === "direct" || raw?.handoff_mode === "three_way" || raw?.handoff_mode === "warm"
      ? raw.handoff_mode
      : raw?.warm_greeting === false
        ? "direct"
        : "warm";
  const post_bridge_capture = raw?.post_bridge_capture !== false;
  const time_zone = typeof raw?.time_zone === "string" ? raw.time_zone : "";
  return { voice, handoff_mode, post_bridge_capture, time_zone };
}

export function ClawCallOutboundPanel({
  status,
  disabled,
  onStatus,
}: {
  status: ClawCallStatus;
  disabled: boolean;
  onStatus: (next: ClawCallStatus) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<ClawCallOutboundSettings>(status.outbound);
  const [remoteLoaded, setRemoteLoaded] = useState(false);
  const [remoteSnap, setRemoteSnap] = useState(() => normalizeRemotePrefs(undefined));
  const [remoteDraft, setRemoteDraft] = useState(() => normalizeRemotePrefs(undefined));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

  const { fallback: prefsFallback } = usePluginStatus(
    loadPrefs,
    [BASE, status.connected],
    (prefs) => {
      const normalized = normalizeRemotePrefs(prefs);
      setRemoteSnap(normalized);
      setRemoteDraft(normalized);
      setRemoteLoaded(true);
    },
    t("clawcall.outbound.prefsUnavailable"),
  );

  const isOAuth = status.authMode === "oauth";

  const save = async () => {
    setSaving(true);
    setError(undefined);
    setSaved(false);
    try {
      const next = await apiRequest<ClawCallStatus>("PATCH", BASE + "/outbound", {
        assistantName: draft.assistantName?.trim() || undefined,
        onBehalfOf: draft.onBehalfOf?.trim() || undefined,
        language: draft.language,
        handoffEnabled: draft.handoffEnabled,
        delegationEnabled: isOAuth && draft.delegationEnabled,
        voicemailMode: draft.voicemailMode,
      });
      onStatus(next);
      setDraft(next.outbound);

      if (remoteLoaded) {
        const patch: Record<string, unknown> = {};
        if (remoteDraft.voice !== remoteSnap.voice) patch.voice = remoteDraft.voice;
        if (remoteDraft.handoff_mode !== remoteSnap.handoff_mode) patch.handoff_mode = remoteDraft.handoff_mode;
        if (remoteDraft.post_bridge_capture !== remoteSnap.post_bridge_capture) {
          patch.post_bridge_capture = remoteDraft.post_bridge_capture;
        }
        const tzClean = remoteDraft.time_zone.trim();
        if (tzClean !== remoteSnap.time_zone) patch.time_zone = tzClean || null;

        if (Object.keys(patch).length > 0) {
          const updated = await apiRequest<ClawCallAccountPreferences>("PATCH", BASE + "/preferences", patch);
          const normalized = normalizeRemotePrefs({ ...remoteDraft, ...updated });
          setRemoteSnap(normalized);
          setRemoteDraft(normalized);
        }
      }
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.actionFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-3 border-t border-line pt-3">
      <div className="flex items-start gap-2">
        <PhoneCall className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
        <div className="space-y-0.5">
          <h4 className="ui-heading text-ink">{t("clawcall.outbound.title")}</h4>
          <p className="ui-hint text-ink-2">{t("clawcall.outbound.hint")}</p>
        </div>
      </div>

      <div className="space-y-2.5 rounded-xl border border-line bg-sunken/50 p-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="space-y-1 text-xs text-ink">
            <span>{t("clawcall.outbound.assistantName")}</span>
            <input
              value={draft.assistantName ?? ""}
              maxLength={60}
              placeholder="Jessica"
              disabled={disabled || saving}
              onChange={(e) => { setSaved(false); setDraft((d) => ({ ...d, assistantName: e.target.value })); }}
              className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink"
            />
          </label>
          <label className="space-y-1 text-xs text-ink">
            <span>{t("clawcall.outbound.onBehalfOf")}</span>
            <input
              value={draft.onBehalfOf ?? ""}
              maxLength={120}
              disabled={disabled || saving}
              onChange={(e) => { setSaved(false); setDraft((d) => ({ ...d, onBehalfOf: e.target.value })); }}
              className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="space-y-1 text-xs text-ink">
            <span>{t("clawcall.outbound.language")}</span>
            <select
              value={draft.language}
              disabled={disabled || saving}
              onChange={(e) => { setSaved(false); setDraft((d) => ({ ...d, language: e.target.value as ClawCallLanguage })); }}
              className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink"
            >
              {CLAWCALL_LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </label>
          <Choices<ClawCallVoicemailMode>
            compact
            label={t("clawcall.outbound.voicemail")}
            disabled={disabled || saving}
            value={draft.voicemailMode}
            options={[
              { value: "leave_message", label: t("clawcall.outbound.voicemailLeave") },
              { value: "end", label: t("clawcall.outbound.voicemailEnd") },
            ]}
            onChange={(voicemailMode) => { setSaved(false); setDraft((d) => ({ ...d, voicemailMode })); }}
          />
        </div>

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="text-xs text-ink">{t("clawcall.outbound.handoff")}</span>
          <Switch
            checked={draft.handoffEnabled}
            label={t("clawcall.outbound.handoff")}
            disabled={disabled || saving}
            onChange={() => { setSaved(false); setDraft((d) => ({ ...d, handoffEnabled: !d.handoffEnabled })); }}
          />
        </div>

        <div className="space-y-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-ink">{t("clawcall.outbound.delegation")}</span>
            <Switch
              checked={isOAuth && draft.delegationEnabled}
              label={t("clawcall.outbound.delegation")}
              disabled={disabled || saving || !isOAuth}
              onChange={() => { setSaved(false); setDraft((d) => ({ ...d, delegationEnabled: !d.delegationEnabled })); }}
            />
          </div>
          {!isOAuth && <p className="text-xs text-ink-3">{t("clawcall.outbound.delegationOAuthOnly")}</p>}
        </div>

        {remoteLoaded ? (
          <div className="space-y-2.5 border-t border-line pt-2.5">
            <p className="text-xs font-medium text-ink-2">{t("clawcall.outbound.accountSection")}</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="space-y-1 text-xs text-ink">
                <span>{t("clawcall.outbound.voice")}</span>
                <select
                  value={remoteDraft.voice}
                  disabled={disabled || saving}
                  onChange={(e) => { setSaved(false); setRemoteDraft((d) => ({ ...d, voice: e.target.value as ClawCallVoice })); }}
                  className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink"
                >
                  {CLAWCALL_VOICES.map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              </label>
              <label className="space-y-1 text-xs text-ink">
                <span>{t("clawcall.outbound.timeZone")}</span>
                <select
                  value={remoteDraft.time_zone}
                  disabled={disabled || saving}
                  onChange={(e) => { setSaved(false); setRemoteDraft((d) => ({ ...d, time_zone: e.target.value })); }}
                  className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink"
                >
                  <option value="">{t("clawcall.outbound.timeZoneAuto")}</option>
                  {LOCAL_TIME_ZONE && (
                    <option value={LOCAL_TIME_ZONE}>{t("clawcall.outbound.timeZoneLocal", { zone: LOCAL_TIME_ZONE })}</option>
                  )}
                  {getTimeZoneOptions(remoteDraft.time_zone, LOCAL_TIME_ZONE).map((tz) => (
                    <option key={tz} value={tz}>{tz}</option>
                  ))}
                </select>
              </label>
            </div>

            <Choices<ClawCallHandoffMode>
              compact
              label={t("clawcall.outbound.handoffMode")}
              disabled={disabled || saving}
              value={remoteDraft.handoff_mode}
              options={[
                { value: "warm", label: t("clawcall.outbound.handoffWarm") },
                { value: "direct", label: t("clawcall.outbound.handoffDirect") },
                { value: "three_way", label: t("clawcall.outbound.handoffThreeWay") },
              ]}
              onChange={(handoff_mode) => { setSaved(false); setRemoteDraft((d) => ({ ...d, handoff_mode })); }}
            />

            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-ink">{t("clawcall.outbound.postBridgeCapture")}</span>
              <Switch
                checked={remoteDraft.post_bridge_capture}
                label={t("clawcall.outbound.postBridgeCapture")}
                disabled={disabled || saving}
                onChange={() => { setSaved(false); setRemoteDraft((d) => ({ ...d, post_bridge_capture: !d.post_bridge_capture })); }}
              />
            </div>
          </div>
        ) : prefsFallback ? (
          <div className="border-t border-line pt-2">{prefsFallback}</div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={disabled || saving} loading={saving} onClick={() => void save()}>
          {t("clawcall.outbound.save")}
        </Button>
        {saved && <span className="text-xs text-good">{t("common.saved")}</span>}
        {error && <span role="alert" className="text-xs text-bad">{error}</span>}
      </div>
    </section>
  );
}

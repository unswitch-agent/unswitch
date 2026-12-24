import { PhoneCall } from "lucide-react";
import { useRef, useState } from "react";
import {
  TELEBEE_LANGUAGES,
  TELEBEE_VOICES,
  type TelebeeAccountPreferences,
  type TelebeeHandoffMode,
  type TelebeeLanguage,
  type TelebeeOutboundSettings,
  type TelebeeStatus,
  type TelebeeVoice,
  type TelebeeVoicemailMode,
} from "@shared/telebee";
import { Button, Choices, Switch } from "@/design/ui";
import { usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";

const BASE = "/plugins/telebee";
const loadPrefs = () => apiRequest<TelebeeAccountPreferences>("GET", BASE + "/preferences");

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

function normalizeRemotePrefs(raw: TelebeeAccountPreferences | undefined) {
  const voice: TelebeeVoice = raw?.voice && TELEBEE_VOICES.includes(raw.voice) ? raw.voice : "eric";
  const handoff_mode: TelebeeHandoffMode =
    raw?.handoff_mode === "direct" || raw?.handoff_mode === "three_way" || raw?.handoff_mode === "warm"
      ? raw.handoff_mode
      : raw?.warm_greeting === false
        ? "direct"
        : "warm";
  const post_bridge_capture = raw?.post_bridge_capture !== false;
  const time_zone = typeof raw?.time_zone === "string" ? raw.time_zone : "";
  return { voice, handoff_mode, post_bridge_capture, time_zone };
}

export function TelebeeOutboundPanel({
  status,
  disabled,
  onStatus,
}: {
  status: TelebeeStatus;
  disabled: boolean;
  onStatus: (next: TelebeeStatus) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<TelebeeOutboundSettings>(status.outbound);
  const [remoteLoaded, setRemoteLoaded] = useState(false);
  const [remoteSnap, setRemoteSnap] = useState(() => normalizeRemotePrefs(undefined));
  const [remoteDraft, setRemoteDraft] = useState(() => normalizeRemotePrefs(undefined));
  const remoteLoadedRef = useRef(false);
  const remoteSnapRef = useRef(remoteSnap);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

  const { fallback: prefsFallback } = usePluginStatus(
    loadPrefs,
    [BASE, status.connected],
    (prefs) => {
      const normalized = normalizeRemotePrefs(prefs);
      const wasLoaded = remoteLoadedRef.current;
      const prevSnap = remoteSnapRef.current;
      remoteLoadedRef.current = true;
      remoteSnapRef.current = normalized;
      setRemoteSnap(normalized);
      setRemoteLoaded(true);
      setRemoteDraft((prev) => {
        if (!wasLoaded) return normalized;
        const dirty =
          prev.voice !== prevSnap.voice ||
          prev.handoff_mode !== prevSnap.handoff_mode ||
          prev.post_bridge_capture !== prevSnap.post_bridge_capture ||
          prev.time_zone !== prevSnap.time_zone;
        return dirty ? prev : normalized;
      });
    },
    t("telebee.outbound.prefsUnavailable"),
  );

  const isOAuth = status.authMode === "oauth";

  const save = async () => {
    setSaving(true);
    setError(undefined);
    setSaved(false);
    try {
      const next = await apiRequest<TelebeeStatus>("PATCH", BASE + "/outbound", {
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
          const updated = await apiRequest<TelebeeAccountPreferences>("PATCH", BASE + "/preferences", patch);
          const normalized = normalizeRemotePrefs({ ...remoteDraft, ...updated });
          remoteSnapRef.current = normalized;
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
          <h4 className="ui-heading text-ink">{t("telebee.outbound.title")}</h4>
          <p className="ui-hint text-ink-2">{t("telebee.outbound.hint")}</p>
        </div>
      </div>

      <div className="space-y-2.5 rounded-xl bg-sunken p-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="space-y-1 text-xs text-ink">
            <span>{t("telebee.outbound.assistantName")}</span>
            <input
              value={draft.assistantName ?? ""}
              maxLength={60}
              placeholder="Jessica"
              disabled={disabled || saving}
              onChange={(e) => { setSaved(false); setDraft((d) => ({ ...d, assistantName: e.target.value })); }}
              className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
            />
          </label>
          <label className="space-y-1 text-xs text-ink">
            <span>{t("telebee.outbound.onBehalfOf")}</span>
            <input
              value={draft.onBehalfOf ?? ""}
              maxLength={120}
              disabled={disabled || saving}
              onChange={(e) => { setSaved(false); setDraft((d) => ({ ...d, onBehalfOf: e.target.value })); }}
              className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="space-y-1 text-xs text-ink">
            <span>{t("telebee.outbound.language")}</span>
            <select
              value={draft.language}
              disabled={disabled || saving}
              onChange={(e) => { setSaved(false); setDraft((d) => ({ ...d, language: e.target.value as TelebeeLanguage })); }}
              className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
            >
              {TELEBEE_LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </label>
          <Choices<TelebeeVoicemailMode>
            compact
            label={t("telebee.outbound.voicemail")}
            disabled={disabled || saving}
            value={draft.voicemailMode}
            options={[
              { value: "leave_message", label: t("telebee.outbound.voicemailLeave") },
              { value: "end", label: t("telebee.outbound.voicemailEnd") },
            ]}
            onChange={(voicemailMode) => { setSaved(false); setDraft((d) => ({ ...d, voicemailMode })); }}
          />
        </div>

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="text-xs text-ink">{t("telebee.outbound.handoff")}</span>
          <Switch
            checked={draft.handoffEnabled}
            label={t("telebee.outbound.handoff")}
            disabled={disabled || saving}
            onChange={() => { setSaved(false); setDraft((d) => ({ ...d, handoffEnabled: !d.handoffEnabled })); }}
          />
        </div>

        <div className="space-y-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-ink">{t("telebee.outbound.delegation")}</span>
            <Switch
              checked={isOAuth && draft.delegationEnabled}
              label={t("telebee.outbound.delegation")}
              disabled={disabled || saving || !isOAuth}
              onChange={() => { setSaved(false); setDraft((d) => ({ ...d, delegationEnabled: !d.delegationEnabled })); }}
            />
          </div>
          {!isOAuth && <p className="text-xs text-ink-3">{t("telebee.outbound.delegationOAuthOnly")}</p>}
        </div>

        {remoteLoaded ? (
          <div className="space-y-2.5 border-t border-line pt-2.5">
            <p className="text-xs font-medium text-ink-2">{t("telebee.outbound.accountSection")}</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="space-y-1 text-xs text-ink">
                <span>{t("telebee.outbound.voice")}</span>
                <select
                  value={remoteDraft.voice}
                  disabled={disabled || saving}
                  onChange={(e) => { setSaved(false); setRemoteDraft((d) => ({ ...d, voice: e.target.value as TelebeeVoice })); }}
                  className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
                >
                  {TELEBEE_VOICES.map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              </label>
              <label className="space-y-1 text-xs text-ink">
                <span>{t("telebee.outbound.timeZone")}</span>
                <select
                  value={remoteDraft.time_zone}
                  disabled={disabled || saving}
                  onChange={(e) => { setSaved(false); setRemoteDraft((d) => ({ ...d, time_zone: e.target.value })); }}
                  className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
                >
                  <option value="">{t("telebee.outbound.timeZoneAuto")}</option>
                  {LOCAL_TIME_ZONE && (
                    <option value={LOCAL_TIME_ZONE}>{t("telebee.outbound.timeZoneLocal", { zone: LOCAL_TIME_ZONE })}</option>
                  )}
                  {getTimeZoneOptions(remoteDraft.time_zone, LOCAL_TIME_ZONE).map((tz) => (
                    <option key={tz} value={tz}>{tz}</option>
                  ))}
                </select>
              </label>
            </div>

            <Choices<TelebeeHandoffMode>
              compact
              label={t("telebee.outbound.handoffMode")}
              disabled={disabled || saving}
              value={remoteDraft.handoff_mode}
              options={[
                { value: "warm", label: t("telebee.outbound.handoffWarm") },
                { value: "direct", label: t("telebee.outbound.handoffDirect") },
                { value: "three_way", label: t("telebee.outbound.handoffThreeWay") },
              ]}
              onChange={(handoff_mode) => { setSaved(false); setRemoteDraft((d) => ({ ...d, handoff_mode })); }}
            />

            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-ink">{t("telebee.outbound.postBridgeCapture")}</span>
              <Switch
                checked={remoteDraft.post_bridge_capture}
                label={t("telebee.outbound.postBridgeCapture")}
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
          {t("telebee.outbound.save")}
        </Button>
        {saved && <span className="text-xs text-good">{t("common.saved")}</span>}
        {error && <span role="alert" className="text-xs text-bad">{error}</span>}
      </div>
    </section>
  );
}

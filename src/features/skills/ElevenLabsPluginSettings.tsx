// Shared ElevenLabs settings panel for ElevenLabs-only plugins (Standup Comedy, Music Generator).
// Reuses the single encrypted ElevenLabs API key configured in Settings → Voice so users never
// have to enter their key more than once.

import { DISCLOSURE_TRUST_OWNERS } from "@shared/consent-registry";
import type { DisclosurePolicy } from "@shared/types";
import type { ElevenLabsPluginStatus } from "@shared/voice";
import { CircleAlert, CircleCheck, ExternalLink, Settings } from "lucide-react";
import { type ReactNode, useCallback, useId, useState } from "react";
import { useNavigate } from "react-router";
import { Button, cn, SecretInput, Spinner } from "@/design/ui";
import { DisclosurePolicyControl } from "@/features/connections/DisclosurePolicyControl";
import { disclosureTrustControlId } from "@/features/connections/consentControls";
import { usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { type MessageKey, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

const ELEVENLABS_KEYS_URL = "https://elevenlabs.io/app/developers/api-keys";

interface ElevenLabsPluginSettingsProps<Status> {
  pluginId: "music" | "standup";
  titleKey: MessageKey;
  hintKey: MessageKey;
  extraNoteKey?: MessageKey;
  connectedKey: MessageKey;
  /** The plugin's own choices. `save` shows the message once the choice is saved. */
  children?: (panel: { status: Status; disabled: boolean; save: (body: Partial<Status>, saved: MessageKey) => void }) => ReactNode;
}

export function ElevenLabsPluginSettings<Status extends ElevenLabsPluginStatus>({
  pluginId,
  titleKey,
  hintKey,
  extraNoteKey,
  connectedKey,
  children,
}: ElevenLabsPluginSettingsProps<Status>) {
  const t = useT();
  const navigate = useNavigate();
  const keyId = useId();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const settings = useApp((s) => s.settings);
  const plugin = useApp((s) => s.plugins.find((p) => p.id === pluginId));
  const enabled = !plugin || plugin.state === "ready";
  const load = useCallback(() => apiRequest<Status>("GET", `/plugins/${pluginId}/status`), [pluginId]);
  const { status, setStatus, fallback } = usePluginStatus(load, [plugin, settings]);
  if (!status) return fallback;

  const change = async (request: () => Promise<Status>, failed: MessageKey, saved?: MessageKey) => {
    setBusy(true);
    setProblem(null);
    try {
      setStatus(await request());
      if (saved) useApp.getState().toast(t(saved), "ok");
      return true;
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t(failed));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const post = (body: object) => () => apiRequest<Status>("POST", `/plugins/${pluginId}/settings`, body);

  const changeDisclosure = (policy: DisclosurePolicy) => {
    if (busy || policy === status.disclosurePolicy || (policy === "trust" && !enabled)) return;
    const [method, path] = DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints[pluginId];
    void change(
      policy === "ask"
        ? () => apiRequest<Status>(method, path)
        : post({ disclosurePolicy: policy }),
      "podcast.saveError",
    );
  };
  const connected = status.elevenLabs.connected;

  const submitKey = async () => {
    const trimmed = key.trim();
    if (!enabled || !trimmed) return;
    if (await change(post({ key: trimmed }), "podcast.checkError", connectedKey)) setKey("");
  };

  return (
    <section data-hands="" className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-ink">{t(titleKey)}</h3>
        <p className="mt-0.5 text-[0.875rem] leading-relaxed text-ink-3">{t(hintKey)}</p>
        {extraNoteKey && <p className="mt-1 text-xs leading-relaxed text-ink-3">{t(extraNoteKey)}</p>}
      </div>

      {!connected && status.disclosurePolicy === "trust" && (
        <div data-consent-control={disclosureTrustControlId("plugin")} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-surface px-4 py-3.5">
          <div className="min-w-0 flex-1 basis-48">
            <p className="text-sm font-medium text-ink">ElevenLabs · {t("disclosure.sensitiveCheck")}</p>
            <p className="text-xs text-ink-3">{t("disclosure.audioPluginHint")}</p>
          </div>
          {enabled ? (
            <DisclosurePolicyControl
              label={`ElevenLabs · ${t("disclosure.sensitiveCheck")}`}
              value={status.disclosurePolicy}
              disabled={busy}
              onChange={changeDisclosure}
            />
          ) : (
            <Button size="sm" disabled={busy} onClick={() => changeDisclosure("ask")}>
              {t("sensitive.revoke")}
            </Button>
          )}
        </div>
      )}

      <div className="rounded-2xl bg-surface px-4 py-3.5">
        {connected ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="min-w-0 flex-1 basis-48">
                <p className="flex items-center gap-2 text-sm font-medium text-ink">
                  <CircleCheck className="size-4 shrink-0 text-ok" aria-hidden />
                  <span>
                    {status.elevenLabs.keyHint
                      ? t("podcast.connectedHint", { hint: status.elevenLabs.keyHint.replace(/•/g, "") })
                      : t("podcast.connected")}
                  </span>
                </p>
                <p className="mt-0.5 text-xs text-ink-3">{t("elevenlabsPlugin.sharedWithVoice")}</p>
              </div>
              <Button
                size="sm"
                variant="ghost"
                icon={<Settings className="size-3.5" aria-hidden />}
                onClick={() => navigate("/settings?section=voice")}
              >
                {t("elevenlabsPlugin.manageInVoice")}
              </Button>
            </div>

            {children?.({
              status,
              disabled: busy || !enabled,
              save: (body, saved) => void change(post(body), "podcast.saveError", saved),
            })}

            <div data-consent-control={disclosureTrustControlId("plugin")} className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
              <div className="min-w-0 flex-1 basis-48">
                <p className="text-sm font-medium text-ink">{t("disclosure.sensitiveCheck")}</p>
                <p className="text-xs text-ink-3">{t("disclosure.audioPluginHint")}</p>
              </div>
              {!enabled && status.disclosurePolicy === "trust" ? (
                <Button size="sm" disabled={busy} onClick={() => changeDisclosure("ask")}>
                  {t("sensitive.revoke")}
                </Button>
              ) : (
                <DisclosurePolicyControl
                  label={`ElevenLabs · ${t("disclosure.sensitiveCheck")}`}
                  value={status.disclosurePolicy}
                  disabled={busy || !enabled}
                  onChange={changeDisclosure}
                />
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-sunken/70 px-3.5 py-2.5">
              <p className="min-w-0 flex-1 basis-48 text-xs leading-relaxed text-ink-2">
                {t("elevenlabsPlugin.missingKeyBanner")}
              </p>
              <Button
                size="sm"
                icon={<Settings className="size-3.5" aria-hidden />}
                onClick={() => navigate("/settings?section=voice")}
              >
                {t("elevenlabsPlugin.openVoiceSettings")}
              </Button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitKey();
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor={keyId} className="block text-sm font-medium text-ink">
                  {t("podcast.keyLabel")}
                </label>
                <a
                  href={ELEVENLABS_KEYS_URL}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1 text-xs font-semibold text-accent hover:underline"
                >
                  {t("settings.voice.getElevenKey")}
                  <ExternalLink className="size-3" aria-hidden />
                </a>
              </div>
              <p className="mt-0.5 text-[0.875rem] text-ink-3">{t("elevenlabsPlugin.keyHelp")}</p>
              <div className="mt-2.5 flex flex-wrap gap-2">
                <div className="min-w-0 flex-1 basis-56">
                  <SecretInput
                    id={keyId}
                    value={key}
                    disabled={busy || !enabled}
                    onChange={(e) => setKey(e.target.value)}
                    placeholder="sk_…"
                  />
                </div>
                <Button type="submit" variant="primary" disabled={busy || !enabled || key.trim().length < 16}>
                  {busy ? (
                    <>
                      <Spinner className="text-white" />
                      {t("podcast.checking")}
                    </>
                  ) : (
                    t("podcast.checkAndUse")
                  )}
                </Button>
              </div>
            </form>
          </div>
        )}
      </div>

      {problem && (
        <p className={cn("flex items-start gap-2 rounded-xl bg-bad-soft px-3.5 py-2.5 text-sm text-ink")} role="alert">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-bad" aria-hidden />
          <span>{problem}</span>
        </p>
      )}
    </section>
  );
}

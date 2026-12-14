// Shared ElevenLabs settings panel for ElevenLabs-only plugins (Standup Comedy, Music Generator).
// Reuses the single encrypted ElevenLabs API key configured in Settings → Voice so users never
// have to enter their key more than once.

import type { DisclosurePolicy } from "@shared/types";
import { CircleAlert, CircleCheck, ExternalLink, Settings } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { useNavigate } from "react-router";
import { Button, cn, SecretInput, Spinner } from "@/design/ui";
import { DisclosurePolicyControl } from "@/features/connections/DisclosurePolicyControl";
import { disclosureTrustControlId } from "@/features/connections/consentControls";
import { type MessageKey, useT } from "@/lib/i18n";

const ELEVENLABS_KEYS_URL = "https://elevenlabs.io/app/developers/api-keys";

export interface ElevenLabsSharedStatus {
  disclosurePolicy: DisclosurePolicy;
  elevenLabs: { connected: boolean; keyHint?: string };
}

interface ElevenLabsPluginSettingsProps {
  titleKey: MessageKey;
  hintKey: MessageKey;
  extraNoteKey?: MessageKey;
  status: ElevenLabsSharedStatus;
  enabled: boolean;
  busy: boolean;
  problem: string | null;
  onSaveKey: (key: string) => Promise<boolean>;
  onChangeDisclosure: (policy: DisclosurePolicy) => Promise<void>;
  children?: ReactNode;
}

export function ElevenLabsPluginSettings({
  titleKey,
  hintKey,
  extraNoteKey,
  status,
  enabled,
  busy,
  problem,
  onSaveKey,
  onChangeDisclosure,
  children,
}: ElevenLabsPluginSettingsProps) {
  const t = useT();
  const navigate = useNavigate();
  const keyId = useId();
  const [key, setKey] = useState("");
  const connected = status.elevenLabs.connected;

  const submitKey = async () => {
    const trimmed = key.trim();
    if (!enabled || !trimmed) return;
    const ok = await onSaveKey(trimmed);
    if (ok) setKey("");
  };

  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-ink">{t(titleKey)}</h3>
        <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{t(hintKey)}</p>
        {extraNoteKey && <p className="mt-1 text-xs leading-relaxed text-ink-3">{t(extraNoteKey)}</p>}
      </div>

      {!connected && status.disclosurePolicy === "trust" && (
        <div data-consent-control={disclosureTrustControlId("plugin")} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-4 py-3.5">
          <div className="min-w-0 flex-1 basis-48">
            <p className="text-sm font-medium text-ink">ElevenLabs · {t("disclosure.sensitiveCheck")}</p>
            <p className="text-xs text-ink-3">{t("disclosure.sensitiveCheckHint")}</p>
          </div>
          {enabled ? (
            <DisclosurePolicyControl
              label={`ElevenLabs · ${t("disclosure.sensitiveCheck")}`}
              value={status.disclosurePolicy}
              disabled={busy}
              onChange={(policy) => void onChangeDisclosure(policy)}
            />
          ) : (
            <Button size="sm" disabled={busy} onClick={() => void onChangeDisclosure("ask")}>
              {t("sensitive.revoke")}
            </Button>
          )}
        </div>
      )}

      <div className="rounded-2xl border border-line bg-surface px-4 py-3.5">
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

            {children}

            <div data-consent-control={disclosureTrustControlId("plugin")} className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
              <div className="min-w-0 flex-1 basis-48">
                <p className="text-sm font-medium text-ink">{t("disclosure.sensitiveCheck")}</p>
                <p className="text-xs text-ink-3">{t("disclosure.sensitiveCheckHint")}</p>
              </div>
              {!enabled && status.disclosurePolicy === "trust" ? (
                <Button size="sm" disabled={busy} onClick={() => void onChangeDisclosure("ask")}>
                  {t("sensitive.revoke")}
                </Button>
              ) : (
                <DisclosurePolicyControl
                  label={`ElevenLabs · ${t("disclosure.sensitiveCheck")}`}
                  value={status.disclosurePolicy}
                  disabled={busy || !enabled}
                  onChange={(policy) => void onChangeDisclosure(policy)}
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
              <p className="mt-0.5 text-[0.8125rem] text-ink-3">{t("elevenlabsPlugin.keyHelp")}</p>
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

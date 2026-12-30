import { Button, cn, Field, Notice, SecretInput, Select, Spinner, StatusPill } from "@/design/ui";
import { SpeechPlayer } from "@/features/voice/player";
import { VoiceTerms } from "@/features/voice/VoiceTerms";
import {
  getVoiceSettings,
  prepareVoice,
  removeElevenLabsVoiceKey,
  saveVoiceSettings,
} from "@/features/voice/voiceApi";
import { useLocale, useT } from "@/lib/i18n";
import { STORAGE_KEYS, writeString } from "@/lib/storage";
import { useApp } from "@/lib/store";
import type { DisclosurePolicy } from "@shared/types";
import type { VoiceSettingsStatus, VoiceTtsProvider } from "@shared/voice";
import { DisclosurePolicyControl } from "@/features/connections/DisclosurePolicyControl";
import { Check, ExternalLink, Laptop, Play, Sparkles, TriangleAlert } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Section } from "./SectionFrame";
import { VoiceModelField } from "./VoiceModelField";

const ELEVENLABS_KEYS_URL = "https://elevenlabs.io/app/developers/api-keys";

export function VoiceSection() {
  const t = useT();
  const locale = useLocale();
  const voiceSetting = useApp((s) => s.settings.voice);
  const [status, setStatus] = useState<VoiceSettingsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<VoiceTtsProvider>("kokoro");
  const [apiKey, setApiKey] = useState("");
  const [voiceId, setVoiceId] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const playerRef = useRef<{ ctx: AudioContext; player: SpeechPlayer } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await getVoiceSettings();
      setStatus(next);
      setSelected(next.provider);
      setVoiceId(next.elevenLabs.voiceId);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.voice.loadError"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load, voiceSetting?.ttsProvider, voiceSetting?.elevenLabsVoiceId, voiceSetting?.disclosurePolicy]);

  useEffect(() => {
    return () => {
      if (playerRef.current) {
        playerRef.current.player.close();
        void playerRef.current.ctx.close().catch(() => undefined);
        playerRef.current = null;
      }
    };
  }, []);

  const localProvider = status?.local.available === false ? "none" : "kokoro";
  const chooseLocal = async () => {
    setSelected(localProvider);
    setError(null);
    if (!status || status.provider === localProvider) return;
    setSaving(true);
    try {
      const res = await saveVoiceSettings({ provider: localProvider });
      setStatus(res.status);
      setSelected(res.status.provider);
      useApp.getState().toast(t(localProvider === "none" ? "settings.voice.textReplies" : "settings.voice.toastLocal"), "ok");
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const chooseElevenLabs = async () => {
    setSelected("elevenlabs");
    setError(null);
    if (!status?.elevenLabs.connected || status.provider === "elevenlabs") return;
    setSaving(true);
    try {
      const res = await saveVoiceSettings({ provider: "elevenlabs", voiceId });
      setStatus(res.status);
      setSelected(res.status.provider);
      useApp.getState().toast(t("settings.voice.toastElevenLabs"), "ok");
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const saveElevenLabsKeyAndUse = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await saveVoiceSettings({
        provider: "elevenlabs",
        apiKey: apiKey.trim() || undefined,
        voiceId,
      });
      setStatus(res.status);
      setSelected(res.status.provider);
      setVoiceId(res.status.elevenLabs.voiceId);
      writeString(`${STORAGE_KEYS.voice}.elevenlabs`, res.status.elevenLabs.voiceId);
      setApiKey("");
      useApp.getState().toast(t("settings.voice.toastElevenLabs"), "ok");
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const changeElevenLabsVoice = async (nextVoice: string) => {
    setVoiceId(nextVoice);
    writeString(`${STORAGE_KEYS.voice}.elevenlabs`, nextVoice);
    if (!status?.elevenLabs.connected) return;
    setSaving(true);
    setError(null);
    try {
      const res = await saveVoiceSettings({ provider: "elevenlabs", voiceId: nextVoice });
      setStatus(res.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const changeDisclosurePolicy = async (policy: DisclosurePolicy) => {
    if (!status || saving || removing || policy === status.elevenLabs.disclosurePolicy) return;
    setSaving(true);
    setError(null);
    try {
      const res = await saveVoiceSettings({
        provider: status.provider,
        voiceId: voiceId || status.elevenLabs.voiceId,
        disclosurePolicy: policy,
      });
      setStatus(res.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const removeKey = async () => {
    setRemoving(true);
    setError(null);
    try {
      const next = await removeElevenLabsVoiceKey();
      setStatus(next);
      setSelected(next.provider);
      useApp.getState().toast(t("settings.voice.toastKeyRemoved"), "ok");
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setRemoving(false);
    }
  };

  const previewElevenLabs = async () => {
    if (!status?.elevenLabs.connected) return;
    if (playerRef.current) {
      playerRef.current.player.close();
      void playerRef.current.ctx.close().catch(() => undefined);
      playerRef.current = null;
    }
    setTesting(true);
    setError(null);
    try {
      const ctx = new AudioContext();
      await ctx.resume();
      const targetVoice = voiceId || status.elevenLabs.voiceId;
      const player = new SpeechPlayer(
        ctx,
        () => targetVoice,
        {
          onSentence: () => undefined,
          onIdle: () => {
            setTesting(false);
            if (playerRef.current?.player === player) {
              playerRef.current = null;
              void ctx.close().catch(() => undefined);
            }
          },
          onProblem: (msg) => {
            setError(msg);
          },
        },
        "elevenlabs",
        () => locale,
      );
      playerRef.current = { ctx, player };
      player.enqueue(t("settings.voice.sampleSentence"), undefined, { preview: true });
    } catch (err) {
      setTesting(false);
      setError(err instanceof Error ? err.message : t("settings.voice.previewError"));
    }
  };

  if (loading && !status) {
    return (
      <Section title={t("settings.nav.voice")} description={t("settings.voice.desc")}>
        <div className="grid h-32 place-items-center">
          <Spinner />
        </div>
      </Section>
    );
  }

  const elevenConnected = Boolean(status?.elevenLabs.connected);

  return (
    <Section title={t("settings.nav.voice")} description={t("settings.voice.desc")} voice="ask">
      <VoiceModelField />
      <div className="space-y-3" data-hands="">
        <RadioGroup.Root
          value={selected}
          onValueChange={(value) => {
            if (value === "elevenlabs") void chooseElevenLabs();
            else void chooseLocal();
          }}
          aria-label={t("settings.nav.voice")}
          className="space-y-3"
        >
        {/* Local default */}
        <div
          className={cn(
            "rounded-2xl border-2 bg-surface transition-colors",
            selected === localProvider ? "border-accent" : "border-transparent hover:border-line-strong",
          )}
        >
          <RadioGroup.Item
            value={localProvider}
            className="flex w-full items-start gap-3.5 p-4 text-left"
          >
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-sunken text-ink-2" aria-hidden>
              <Laptop className="size-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-ink">{t(localProvider === "none" ? "settings.voice.textReplies" : "settings.voice.localTitle")}</span>
                <span className="rounded-md bg-sunken px-2 py-0.5 text-[0.75rem] font-semibold text-ink-2">
                  {t("common.default")}
                </span>
              </span>
              <span className="mt-0.5 block text-[0.875rem] leading-relaxed text-ink-2">
                {t(localProvider === "none" ? "settings.voice.textRepliesDesc" : "settings.voice.localDesc")}
              </span>
            </span>
            <span
              className={cn(
                "mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border transition-colors",
                selected === localProvider ? "border-accent bg-accent text-accent-ink" : "border-line-strong bg-surface",
              )}
            >
              <Check className={cn("size-3", selected === localProvider ? "opacity-100" : "opacity-0")} strokeWidth={3.5} aria-hidden />
            </span>
          </RadioGroup.Item>

          {selected === "kokoro" && status && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line/80 px-4 py-3 text-[0.875rem]">
              {status.local.downloaded ? (
                <StatusPill tone="ok">{t("settings.voice.localReady")}</StatusPill>
              ) : (
                <>
                  <span className="text-ink-3">{t("settings.voice.localNotDownloaded")}</span>
                  <Button
                    size="sm"
                    onClick={() => {
                      void prepareVoice()
                        .then(() => void load())
                        .catch((err) => useApp.getState().toast(err instanceof Error ? err.message : t("voice.couldNotStart"), "bad"));
                      useApp.getState().toast(t("settings.voice.localDownloadStarted"), "neutral");
                    }}
                  >
                    {t("voice.download")}
                  </Button>
                  <VoiceTerms href={status.local.terms} className="basis-full text-[0.8125rem] leading-relaxed text-ink-3" />
                </>
              )}
            </div>
          )}
        </div>

        {/* ElevenLabs (Streaming paid option) */}
        <div
          className={cn(
            "rounded-2xl border-2 bg-surface transition-colors",
            selected === "elevenlabs" ? "border-accent" : "border-transparent hover:border-line-strong",
          )}
        >
          <RadioGroup.Item
            value="elevenlabs"
            className="flex w-full items-start gap-3.5 p-4 text-left"
          >
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent" aria-hidden>
              <Sparkles className="size-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-ink">{t("settings.voice.elevenTitle")}</span>
                <span className="rounded-md bg-accent-soft px-2 py-0.5 text-[0.75rem] font-semibold text-accent">
                  {t("voice.streamingBadge")}
                </span>
              </span>
              <span className="mt-0.5 block text-[0.875rem] leading-relaxed text-ink-2">
                {t("settings.voice.elevenDesc")}
              </span>
            </span>
            <span
              className={cn(
                "mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border transition-colors",
                selected === "elevenlabs" ? "border-accent bg-accent text-accent-ink" : "border-line-strong bg-surface",
              )}
            >
              <Check className={cn("size-3", selected === "elevenlabs" ? "opacity-100" : "opacity-0")} strokeWidth={3.5} aria-hidden />
            </span>
          </RadioGroup.Item>

          {selected === "elevenlabs" && status && (
            <div className="space-y-4 border-t border-line/80 px-4 pt-3.5 pb-4">
              {elevenConnected && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-sunken px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <StatusPill tone="ok">{t("settings.voice.elevenConnected")}</StatusPill>
                    {status.elevenLabs.keyHint && (
                      <span className="truncate font-mono text-xs text-ink-3">···{status.elevenLabs.keyHint}</span>
                    )}
                  </div>
                  <Button size="sm" variant="ghost" loading={removing} onClick={() => void removeKey()}>
                    {t("podcast.removeKey")}
                  </Button>
                </div>
              )}

              {elevenConnected && (
                <>
                  <div className="flex flex-wrap items-end gap-2.5">
                    <div className="min-w-48 flex-1">
                      <Field label={t("settings.voice.voiceLabel")} htmlFor="eleven-voice-select">
                        <Select
                          id="eleven-voice-select"
                          value={voiceId}
                          onChange={(next) => void changeElevenLabsVoice(next)}
                        >
                          {status.elevenLabs.voices.map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.name}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    </div>
                    <Button
                      icon={<Play className="size-3.5" />}
                      loading={testing}
                      onClick={() => void previewElevenLabs()}
                      className="h-11"
                    >
                      {t("settings.voice.previewBtn")}
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line/80 pt-3">
                    <div className="min-w-0 flex-1 basis-48">
                      <p className="text-sm font-medium text-ink">{t("disclosure.sensitiveCheck")}</p>
                      <p className="text-xs text-ink-3">{t("disclosure.playbackHint")}</p>
                    </div>
                    <DisclosurePolicyControl
                      label={`ElevenLabs · ${t("disclosure.sensitiveCheck")}`}
                      value={status.elevenLabs.disclosurePolicy}
                      disabled={saving || removing}
                      onChange={(policy) => void changeDisclosurePolicy(policy)}
                    />
                  </div>
                </>
              )}

              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveElevenLabsKeyAndUse();
                }}
              >
                <Field
                  label={
                    <span className="flex flex-wrap items-center justify-between gap-2">
                      <span>{elevenConnected ? t("settings.voice.replaceKeyLabel") : t("podcast.keyLabel")}</span>
                      <a
                        href={ELEVENLABS_KEYS_URL}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="inline-flex items-center gap-1 text-xs font-semibold text-accent hover:underline"
                      >
                        {t("settings.voice.getElevenKey")}
                        <ExternalLink className="size-3" aria-hidden />
                      </a>
                    </span>
                  }
                  htmlFor="voice-eleven-key"
                  hint={t("settings.voice.sharedKeyHint")}
                >
                  <SecretInput
                    id="voice-eleven-key"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="sk_…"
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    className="h-auto! min-h-10 max-w-full whitespace-normal! py-2"
                    variant="primary"
                    loading={saving}
                    disabled={!apiKey.trim() && (!elevenConnected || status.provider === "elevenlabs")}
                  >
                    {elevenConnected && !apiKey.trim() ? t("settings.voice.useElevenLabs") : t("podcast.checkAndUse")}
                  </Button>
                </div>
              </form>
            </div>
          )}
        </div>
        </RadioGroup.Root>

        {(selected !== "elevenlabs" || !elevenConnected) && status?.elevenLabs.disclosurePolicy === "trust" && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-surface px-4 py-3.5">
            <div className="min-w-0 flex-1 basis-48">
              <p className="text-sm font-medium text-ink">ElevenLabs · {t("disclosure.sensitiveCheck")}</p>
              <p className="text-xs text-ink-3">{t("disclosure.playbackHint")}</p>
            </div>
            <DisclosurePolicyControl
              label={`ElevenLabs · ${t("disclosure.sensitiveCheck")}`}
              value={status.elevenLabs.disclosurePolicy}
              disabled={saving || removing}
              onChange={(policy) => void changeDisclosurePolicy(policy)}
            />
          </div>
        )}

        {error && (
          <Notice tone="bad" icon={<TriangleAlert className="size-4" />}>
            {error}
          </Notice>
        )}

        <p className="text-xs leading-relaxed text-ink-3">{t("settings.voice.sttPrivacyNote")}</p>
      </div>
    </Section>
  );
}

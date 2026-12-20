import { clampEffortForModel, THINKING_EFFORTS } from "@shared/types";
import { Button, Card, Notice, RadioCard, Segmented, Select, Spinner, StatusPill, Switch, TextInput } from "@/design/ui";
import { EFFORT_LABEL_KEY } from "@/features/chat/ModelPicker";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { FastForward, Lock, Monitor, Plus, Radio, Shield, ShieldCheck, Sparkles, Trash2, X } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { useId, useState } from "react";
import {
  DEFAULT_COMPUTER_USE_THINKING_EFFORT,
  recommendComputerUseModel,
  resolveComputerUseSelection,
} from "../core/computer-use-model";
import type { ComputerUseAccess, FastForwardHotkey, FastForwardStatus } from "../settings";
import { ComputerUseTimings } from "./ComputerUseTimings";
import type { FastForwardReadyModel, SaveFastForwardPatch } from "./types";

export function ComputerUseCard({
  status,
  readyModels,
  busy,
  confirmingHost = false,
  onSavePatch,
}: {
  status: FastForwardStatus;
  readyModels: FastForwardReadyModel[];
  busy: boolean;
  confirmingHost?: boolean;
  onSavePatch: SaveFastForwardPatch;
}) {
  const t = useT();
  const cuModelSelectId = useId();
  const cuEscalationSelectId = useId();
  const providers = useApp((st) => st.providers);
  const defaultModel = useApp((st) => st.settings.defaultModel);
  const s = status.settings;

  const recommendedCu = recommendComputerUseModel(defaultModel, providers);
  const resolvedCu = resolveComputerUseSelection(s, defaultModel, providers);
  const selectedCuModelKey = s.computerUseModel ? `${s.computerUseModel.provider}:${s.computerUseModel.id}` : "";
  const selectedEscalationKey = s.computerUseEscalationModel
    ? `${s.computerUseEscalationModel.provider}:${s.computerUseEscalationModel.id}`
    : "";
  const isLocalDefault = defaultModel?.provider === "local";
  const cloudReadyModels = readyModels.filter(
    (m) =>
      m.provider !== "local" &&
      !(resolvedCu && m.provider === resolvedCu.model.provider && m.id === resolvedCu.model.id),
  );
  const googleReady = readyModels.some((m) => m.provider === "google");
  const cuTargetInfo = resolvedCu
    ? readyModels.find((m) => m.provider === resolvedCu.model.provider && m.id === resolvedCu.model.id)?.info
    : undefined;
  const cuThinkingLevels = cuTargetInfo ? cuTargetInfo.thinkingLevels : THINKING_EFFORTS;
  const effectiveCuEffort = cuThinkingLevels?.length
    ? (clampEffortForModel(s.computerUseThinkingEffort, cuThinkingLevels) ?? DEFAULT_COMPUTER_USE_THINKING_EFFORT)
    : undefined;

  return (
    <Card className="p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink">
            <Monitor className="size-4 text-accent" aria-hidden />
            {t("fastforward.cuTitle")}
            <span className="rounded-full bg-warn-soft px-2 py-0.5 text-[0.6875rem] font-medium text-warn">
              {t("fastforward.cuExperimental")}
            </span>
            <StatusPill className="h-auto! min-h-6 max-w-full whitespace-normal! py-1" tone="neutral" dot={false}>{t("fastforward.cuStopHint")}</StatusPill>
          </h3>
          <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{t("fastforward.cuDesc")}</p>
        </div>
        <Switch
          checked={s.computerUseEnabled}
          onChange={(v) => void onSavePatch({ computerUseEnabled: v })}
          label={t("fastforward.cuTitle")}
          disabled={busy}
        />
      </div>

      {confirmingHost && (
        <p
          role="status"
          aria-live="polite"
          className="mt-3 flex items-center gap-2 rounded-lg bg-accent-soft px-3 py-2 text-xs font-medium text-accent"
        >
          <Spinner className="size-3.5 shrink-0 text-accent" />
          <span>{status.platform === "win32" ? t("fastforward.confirmingHostWin") : t("fastforward.confirmingHost")}</span>
        </p>
      )}

      {s.desktopNeedsReauthorization && !s.computerUseEnabled && (
        <p role="status" className="mt-3 text-sm text-ink-2">{t("fastforward.cuReauthorize")}</p>
      )}
      {s.computerUseEnabled && (
        <div className="mt-4 space-y-4 border-t border-line pt-4">
          <div>
            <p className="mb-2 text-xs font-semibold tracking-wide text-ink-3 uppercase">{t("fastforward.accessLabel")}</p>
            <RadioGroup.Root
              value={s.computerUseAccess}
              onValueChange={(v) => void onSavePatch({ computerUseAccess: v as ComputerUseAccess })}
              aria-label={t("fastforward.accessLabel")}
              className="grid gap-2"
              disabled={busy}
            >
              <RadioCard
                value="full-control"
                title={t("fastforward.accessFullControlTitle")}
                badge={
                  <span className="rounded-full bg-sunken px-2 py-0.5 text-xs font-medium text-ink-2 group-data-[state=checked]:bg-surface">
                    {t("common.default")}
                  </span>
                }
                description={t("fastforward.accessFullControlDesc")}
              />
              <RadioCard
                value="read-only"
                title={t("fastforward.accessReadOnlyTitle")}
                description={t("fastforward.accessReadOnlyDesc")}
              />
              <RadioCard
                value="ask-every"
                title={t("fastforward.accessAskEveryTitle")}
                description={t("fastforward.accessAskEveryDesc")}
              />
            </RadioGroup.Root>
          </div>

          {s.computerUseAccess === "full-control" && (
            <div className="space-y-2 rounded-xl bg-sunken/70 px-3 py-2.5">
              <div className="min-w-0">
                <p className="text-sm font-medium text-ink">{t("fastforward.commitGateTitle")}</p>
                <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{t("fastforward.commitGateDesc")}</p>
              </div>
              <Segmented<"ask" | "allow">
                value={s.fullControlCommitGate ? "ask" : "allow"}
                options={[
                  { value: "ask", label: t("connections.access.ask") },
                  { value: "allow", label: t("sensitive.allow") },
                ]}
                onChange={value => void onSavePatch({ fullControlCommitGate: value === "ask" })}
                label={t("fastforward.commitGateTitle")}
                disabled={busy}
              />
            </div>
          )}

          <div className="space-y-3">
            <div>
              <label htmlFor={cuModelSelectId} className="block text-sm font-medium text-ink">
                {t("fastforward.cuModelLabel")}
              </label>
              <p className="mb-1.5 text-[0.8125rem] leading-relaxed text-ink-3">
                {recommendedCu
                  ? t("fastforward.cuModelHint", {
                      model: recommendedCu.modelName,
                      effort: t(EFFORT_LABEL_KEY[recommendedCu.thinkingEffort ?? DEFAULT_COMPUTER_USE_THINKING_EFFORT]).toLowerCase(),
                    })
                  : t("fastforward.cuModelHintFallback")}
              </p>
              <Select
                id={cuModelSelectId}
                value={selectedCuModelKey}
                onChange={(v) => {
                  if (busy) return;
                  if (!v) return void onSavePatch({ computerUseModel: null });
                  const picked = readyModels.find((m) => m.key === v);
                  if (picked) void onSavePatch({ computerUseModel: { provider: picked.provider, id: picked.id } });
                }}
                aria-label={t("fastforward.cuModelLabel")}
              >
                <option value="">
                  {recommendedCu
                    ? t("fastforward.cuModelAuto", { model: recommendedCu.modelName })
                    : t("fastforward.inferenceModelDefault")}
                </option>
                {readyModels.map((m) => {
                  const isRec = Boolean(recommendedCu && m.provider === recommendedCu.model.provider && m.id === recommendedCu.model.id);
                  return (
                    <option key={m.key} value={m.key}>
                      {isRec ? `${m.label} (${t("common.recommended")})` : m.label}
                    </option>
                  );
                })}
              </Select>
            </div>

            {cuThinkingLevels && cuThinkingLevels.length > 0 && effectiveCuEffort && (
              <div>
                <p className="mb-1 text-sm font-medium text-ink">{t("fastforward.cuThinkingLabel")}</p>
                <p className="mb-2 text-[0.8125rem] text-ink-3">{t("fastforward.cuThinkingHint")}</p>
                <Segmented
                  value={effectiveCuEffort}
                  onChange={(v) => void onSavePatch({ computerUseThinkingEffort: v })}
                  label={t("fastforward.cuThinkingLabel")}
                  disabled={busy}
                  options={cuThinkingLevels.map((level) => ({
                    value: level,
                    label: t(EFFORT_LABEL_KEY[level]),
                  }))}
                />
              </div>
            )}

            {!isLocalDefault && cloudReadyModels.length > 0 && (
              <div>
                <label htmlFor={cuEscalationSelectId} className="block text-sm font-medium text-ink">
                  {t("fastforward.cuEscalationLabel")}
                </label>
                <p className="mb-1.5 text-[0.8125rem] leading-relaxed text-ink-3">{t("fastforward.cuEscalationHint")}</p>
                <Select
                  id={cuEscalationSelectId}
                  value={selectedEscalationKey}
                  onChange={(v) => {
                    if (busy) return;
                    if (!v) return void onSavePatch({ computerUseEscalationModel: null });
                    const picked = cloudReadyModels.find((m) => m.key === v);
                    if (picked) {
                      void onSavePatch({ computerUseEscalationModel: { provider: picked.provider, id: picked.id } });
                    }
                  }}
                  aria-label={t("fastforward.cuEscalationLabel")}
                >
                  <option value="">{t("fastforward.cuEscalationNone")}</option>
                  {cloudReadyModels.map((m) => (
                    <option key={m.key} value={m.key}>
                      {m.label}
                    </option>
                  ))}
                </Select>
              </div>
            )}
          </div>

          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-medium text-ink">{t("fastforward.physicalInputTitle")}</p>
                {!s.allowPhysicalInput && s.computerUseAccess !== "read-only" && (
                  <StatusPill className="h-auto! min-h-6 max-w-full whitespace-normal! py-1" tone="warn">{t("fastforward.physicalInputRecommended")}</StatusPill>
                )}
              </div>
              <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{t(s.computerUseAccess === "read-only" ? "fastforward.physicalInputInactive" : "fastforward.physicalInputDesc")}</p>
            </div>
            <Switch
              checked={s.computerUseAccess !== "read-only" && s.allowPhysicalInput}
              onChange={(v) => void onSavePatch({ allowPhysicalInput: v })}
              label={t("fastforward.physicalInputTitle")}
              disabled={busy || s.computerUseAccess === "read-only"}
            />
          </div>

          {status.platform !== "linux" && (
            <div className="flex items-start justify-between gap-3 rounded-xl border border-line bg-sunken/50 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Radio className="size-3.5 text-accent" aria-hidden />
                  <p className="text-sm font-medium text-ink">{t("fastforward.liveStreamTitle")}</p>
                </div>
                <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{t("fastforward.liveStreamDesc")}</p>
                {s.computerUseAccess !== "full-control" ? (
                  <p className="mt-1 text-xs text-warn">{t("fastforward.liveStreamNeedsFullControl")}</p>
                ) : !googleReady && (
                  <p className="mt-1 text-xs text-warn">{t("fastforward.liveStreamNeedsGoogle")}</p>
                )}
              </div>
              <Switch
                checked={s.computerUseAccess === "full-control" && s.liveStreamingEnabled}
                onChange={(v) => void onSavePatch({ liveStreamingEnabled: v })}
                label={t("fastforward.liveStreamTitle")}
                disabled={busy || s.computerUseAccess !== "full-control"}
              />
            </div>
          )}

          <ComputerUseTimings />
        </div>
      )}
    </Card>
  );
}

export function PromptPrepCard({
  status,
  readyModels,
  liveObserving,
  busy,
  confirmingHost = false,
  onSavePatch,
  onStopObservation,
  onForget,
}: {
  status: FastForwardStatus;
  readyModels: FastForwardReadyModel[];
  liveObserving: boolean;
  busy: boolean;
  confirmingHost?: boolean;
  onSavePatch: SaveFastForwardPatch;
  onStopObservation: () => void;
  onForget: () => void;
}) {
  const t = useT();
  const screensId = useId();
  const modelSelectId = useId();
  const s = status.settings;
  const isMac = status.platform === "darwin";
  const isWin = status.platform === "win32";
  const isLinux = status.platform === "linux";
  const selectedModelKey = s.inferenceModel ? `${s.inferenceModel.provider}:${s.inferenceModel.id}` : "";
  const prepDescText = isMac ? t("fastforward.prepDesc") : isWin ? t("fastforward.prepDescWin") : isLinux ? t("fastforward.prepDescLinux") : t("fastforward.prepDescDesktop");
  const standbyLabel = isMac ? t("fastforward.statusStandby") : isWin ? t("fastforward.statusStandbyWin") : isLinux ? t("fastforward.statusStandbyLinux") : t("fastforward.statusStandbyDesktop");

  return (
    <Card className="p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
            <FastForward className="size-4 text-accent" aria-hidden />
            {t("fastforward.prepTitle")}
          </h3>
          <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{prepDescText}</p>
        </div>
        <Switch
          checked={s.promptPrepEnabled}
          onChange={(v) => void onSavePatch({ promptPrepEnabled: v })}
          label={t("fastforward.prepTitle")}
          disabled={busy}
        />
      </div>

      {confirmingHost && (
        <p
          role="status"
          aria-live="polite"
          className="mt-3 flex items-center gap-2 rounded-lg bg-accent-soft px-3 py-2 text-xs font-medium text-accent"
        >
          <Spinner className="size-3.5 shrink-0 text-accent" />
          <span>{status.platform === "win32" ? t("fastforward.confirmingHostWin") : t("fastforward.confirmingHost")}</span>
        </p>
      )}

      {/* Explicit RAM-only Privacy Notice (always visible so users know before toggling on) */}
      <Notice
        tone="accent"
        icon={<ShieldCheck className="size-4" aria-hidden />}
        title={t("fastforward.privacyTitle")}
        className="mt-3"
      >
        <p className="text-[0.8125rem] leading-relaxed">
          {isMac ? t("fastforward.privacyBody") : t("fastforward.privacyBodyDesktop")}
        </p>
      </Notice>

      {s.promptPrepEnabled && (
        <div className="mt-4 space-y-4 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-sunken/70 px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
              <StatusPill tone={s.paused ? "warn" : liveObserving || status.native.observing ? "ok" : "neutral"}>
                {s.paused
                  ? t("fastforward.statusPaused")
                  : liveObserving || status.native.observing
                    ? t("fastforward.statusObserving")
                    : standbyLabel}
              </StatusPill>
              {(isMac ? status.native.running : true) && (liveObserving || status.native.observing) && (
                <span>{t("fastforward.ramBufferCount", { count: status.native.bufferedScreens })}</span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              {(liveObserving || status.native.observing) && (
                <Button size="sm" variant="secondary" disabled={busy} onClick={onStopObservation}>
                  {t("fastforward.stopObserving")}
                </Button>
              )}
              <Button size="sm" variant="ghost" disabled={busy} icon={<Trash2 className="size-3.5" />} onClick={onForget}>
                {t("fastforward.forgetLastHour")}
              </Button>
            </div>
          </div>

          <div>
            <p className="mb-1.5 text-sm font-medium text-ink">
              {isMac ? t("fastforward.hotkeyLabel") : isWin ? t("fastforward.hotkeyLabelWin") : t("fastforward.hotkeyLabelLinux")}
            </p>
            <p className="mb-2 text-[0.8125rem] text-ink-3">
              {isMac ? t("fastforward.hotkeyHint") : isWin ? t("fastforward.hotkeyHintWin") : t("fastforward.hotkeyHintLinux")}
            </p>
            {isMac ? (
              <Segmented<FastForwardHotkey>
                value={s.hotkey}
                onChange={(v) => void onSavePatch({ hotkey: v })}
                label={t("fastforward.hotkeyLabel")}
                options={[
                  { value: "right-option", label: t("fastforward.hotkeyRightOption") },
                  { value: "alt-shift-f", label: t("fastforward.hotkeyAltShiftF") },
                  { value: "off", label: t("fastforward.hotkeyOff") },
                ]}
              />
            ) : (
              <Segmented<"alt-shift-f" | "off">
                value={s.hotkey === "off" ? "off" : "alt-shift-f"}
                onChange={(v) => void onSavePatch({ hotkey: v })}
                label={isWin ? t("fastforward.hotkeyLabelWin") : t("fastforward.hotkeyLabelLinux")}
                options={[
                  { value: "alt-shift-f", label: t("fastforward.hotkeyAltShiftFDesktop") },
                  { value: "off", label: t("fastforward.hotkeyOff") },
                ]}
              />
            )}
          </div>

          {(isMac || isWin) && s.hotkey !== "off" && (
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-ink">{t("fastforward.focusOnHotkeyTitle")}</p>
                <p className="mt-0.5 text-[0.8125rem] text-ink-3">{t("fastforward.focusOnHotkeyDesc")}</p>
              </div>
              <Switch
                checked={s.focusOnHotkey}
                onChange={(v) => void onSavePatch({ focusOnHotkey: v })}
                label={t("fastforward.focusOnHotkeyTitle")}
                disabled={busy}
              />
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor={screensId} className="block text-sm font-medium text-ink">
                {t("fastforward.screensDepthLabel")}
              </label>
              <p className="mb-1.5 text-xs text-ink-3">{t("fastforward.screensDepthHint")}</p>
              <Select
                id={screensId}
                value={String(s.recorderScreens)}
                onChange={(v) => void onSavePatch({ recorderScreens: Number(v) })}
                aria-label={t("fastforward.screensDepthLabel")}
              >
                {[6, 8, 10, 12, 16, 20].map((n) => (
                  <option key={n} value={String(n)}>
                    {t("fastforward.screensCountOption", { count: n })}
                  </option>
                ))}
              </Select>
            </div>

            <div>
              <label htmlFor={modelSelectId} className="block text-sm font-medium text-ink">
                {t("fastforward.inferenceModelLabel")}
              </label>
              <p className="mb-1.5 text-xs text-ink-3">{t("fastforward.inferenceModelHint")}</p>
              <Select
                id={modelSelectId}
                value={selectedModelKey}
                onChange={(v) => {
                  if (!v) return void onSavePatch({ inferenceModel: null });
                  const picked = readyModels.find((m) => m.key === v);
                  if (picked) void onSavePatch({ inferenceModel: { provider: picked.provider, id: picked.id } });
                }}
                aria-label={t("fastforward.inferenceModelLabel")}
              >
                <option value="">{t("fastforward.inferenceModelDefault")}</option>
                {readyModels.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-ink">{t("fastforward.shareTypedTitle")}</p>
              <p className="mt-0.5 text-[0.8125rem] text-ink-3">{t("fastforward.shareTypedDesc")}</p>
            </div>
            <Switch
              checked={s.shareTypedContext}
              onChange={(v) => void onSavePatch({ shareTypedContext: v })}
              label={t("fastforward.shareTypedTitle")}
              disabled={busy}
            />
          </div>
        </div>
      )}
    </Card>
  );
}

export function GhostWriterCard({
  status,
  localUrl,
  localModel,
  busy,
  onChangeLocalUrl,
  onChangeLocalModel,
  onSavePatch,
}: {
  status: FastForwardStatus;
  localUrl: string;
  localModel: string;
  busy: boolean;
  onChangeLocalUrl: (value: string) => void;
  onChangeLocalModel: (value: string) => void;
  onSavePatch: SaveFastForwardPatch;
}) {
  const t = useT();
  const localUrlId = useId();
  const localModelId = useId();
  const s = status.settings;
  const isMac = status.platform === "darwin";

  return (
    <Card className="p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
            <Sparkles className="size-4 text-accent" aria-hidden />
            {t("fastforward.ghostTitle")}
          </h3>
          <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{t("fastforward.ghostDesc")}</p>
        </div>
        <Switch
          checked={s.ghostTextEnabled}
          onChange={(v) => void onSavePatch({ ghostTextEnabled: v })}
          label={t("fastforward.ghostTitle")}
          disabled={busy || !isMac}
        />
      </div>

      <Notice
        tone="ok"
        icon={<Lock className="size-4" aria-hidden />}
        title={isMac ? t("fastforward.ghostPrivacyTitle") : t("fastforward.ghostPrivacyTitleOther")}
        className="mt-3"
      >
        <p className="text-[0.8125rem] leading-relaxed">
          {isMac ? t("fastforward.ghostPrivacyBody") : t("fastforward.ghostMacOnly")}
        </p>
      </Notice>

      {isMac && s.ghostTextEnabled && (
        <div className="mt-4 space-y-4 border-t border-line pt-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-medium text-ink">{t("fastforward.ghostAppleModelTitle")}</p>
                <StatusPill tone={status.native.onDeviceModelAvailable ? "ok" : "neutral"}>
                  {status.native.onDeviceModelAvailable ? t("fastforward.available") : t("fastforward.unavailable")}
                </StatusPill>
              </div>
              <p className="mt-0.5 text-[0.8125rem] text-ink-3">{t("fastforward.ghostAppleModelDesc")}</p>
            </div>
            <Switch
              checked={s.onDeviceCompletions}
              onChange={(v) => void onSavePatch({ onDeviceCompletions: v })}
              label={t("fastforward.ghostAppleModelTitle")}
              disabled={busy}
            />
          </div>

          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-ink">{t("fastforward.ghostDictTitle")}</p>
              <p className="mt-0.5 text-[0.8125rem] text-ink-3">{t("fastforward.ghostDictDesc")}</p>
            </div>
            <Switch
              checked={s.dictionaryCompletions}
              onChange={(v) => void onSavePatch({ dictionaryCompletions: v })}
              label={t("fastforward.ghostDictTitle")}
              disabled={busy}
            />
          </div>

          <div className="space-y-3 border-t border-line pt-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-ink">{t("fastforward.ghostLocalLlmTitle")}</p>
                <p className="mt-0.5 text-[0.8125rem] text-ink-3">{t("fastforward.ghostLocalLlmDesc")}</p>
              </div>
              <Switch
                checked={s.localLLMEnabled}
                onChange={(v) => void onSavePatch({ localLLMEnabled: v, localLLMURL: localUrl.trim() || s.localLLMURL })}
                label={t("fastforward.ghostLocalLlmTitle")}
                disabled={busy}
              />
            </div>

            {s.localLLMEnabled && (
              <div className="grid gap-2.5 sm:grid-cols-2">
                <div>
                  <label htmlFor={localUrlId} className="block text-xs font-medium text-ink-2">
                    {t("fastforward.ghostLocalUrlLabel")}
                  </label>
                  <TextInput
                    id={localUrlId}
                    value={localUrl}
                    onChange={(e) => onChangeLocalUrl(e.target.value)}
                    placeholder="http://127.0.0.1:11434/v1/completions"
                    className="mt-1 h-9 font-mono text-xs"
                  />
                </div>
                <div>
                  <label htmlFor={localModelId} className="block text-xs font-medium text-ink-2">
                    {t("fastforward.ghostLocalModelLabel")}
                  </label>
                  <TextInput
                    id={localModelId}
                    value={localModel}
                    onChange={(e) => onChangeLocalModel(e.target.value)}
                    placeholder="qwen2.5:1.5b"
                    className="mt-1 h-9 font-mono text-xs"
                  />
                </div>
                <div className="sm:col-span-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void onSavePatch(
                        { localLLMURL: localUrl.trim(), localLLMModel: localModel.trim() },
                        "fastforward.savedToast",
                      )
                    }
                  >
                    {t("fastforward.saveLocalServer")}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

export function BlockedAppsCard({
  status,
  busy,
  onSavePatch,
}: {
  status: FastForwardStatus;
  busy: boolean;
  onSavePatch: SaveFastForwardPatch;
}) {
  const t = useT();
  const [newBlocked, setNewBlocked] = useState("");
  const blockedInputId = useId();
  const s = status.settings;
  const blockedPlaceholder = status.platform === "darwin" ? t("fastforward.addBlockedPlaceholder") : t("fastforward.addBlockedPlaceholderDesktop");

  const addBlockedApp = () => {
    const trimmed = newBlocked.trim();
    if (!trimmed) return;
    setNewBlocked("");
    void onSavePatch({ extraBlockedBundleIds: [...s.extraBlockedBundleIds, trimmed] });
  };

  const removeBlockedApp = (id: string) => {
    void onSavePatch({ extraBlockedBundleIds: s.extraBlockedBundleIds.filter((x) => x !== id) });
  };

  return (
    <Card className="p-4">
      <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
        <Shield className="size-4 text-accent" aria-hidden />
        {t("fastforward.blockedTitle")}
      </h3>
      <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{t("fastforward.blockedDesc")}</p>

      <div className="mt-3 flex flex-wrap gap-1.5">
        {status.defaultBlockedBundleIds.map((id) => (
          <span key={id} className="rounded-full bg-sunken px-2.5 py-0.5 font-mono text-[0.6875rem] text-ink-3">
            {id}
          </span>
        ))}
      </div>

      {s.extraBlockedBundleIds.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5 border-t border-line pt-3">
          {s.extraBlockedBundleIds.map((id) => (
            <span
              key={id}
              className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface px-2.5 py-0.5 font-mono text-xs text-ink"
            >
              {id}
              <button
                type="button"
                onClick={() => removeBlockedApp(id)}
                aria-label={t("fastforward.removeBlocked", { id })}
                className="text-ink-3 hover:text-bad"
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          addBlockedApp();
        }}
      >
        <label htmlFor={blockedInputId} className="sr-only">
          {blockedPlaceholder}
        </label>
        <TextInput
          id={blockedInputId}
          value={newBlocked}
          onChange={(e) => setNewBlocked(e.target.value)}
          placeholder={blockedPlaceholder}
          className="h-9 font-mono text-xs"
        />
        <Button type="submit" size="sm" variant="secondary" disabled={busy || !newBlocked.trim()} icon={<Plus className="size-3.5" />}>
          {t("fastforward.addBlocked")}
        </Button>
      </form>
    </Card>
  );
}

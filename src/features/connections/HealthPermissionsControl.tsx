// Shared read-consent and scheduled-task permission controls for Garmin Connect and Oura Ring plugins.

import { scheduledConnectorEnabled } from "@shared/scheduled-connectors";
import type { HealthPermissionPolicy, HealthProvider, HealthReadPolicy, ScheduledHealthPolicy } from "@shared/types";
import { useId, useState } from "react";
import { Button, Choices, Switch } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { InactiveScheduledGrant } from "./InactiveScheduledGrant";
import { consentControlId } from "./consentControls";

export interface HealthPermissionsControlProps {
  provider: HealthProvider;
  providerName: string;
  connected: boolean;
  enabled: boolean;
  readPolicy: HealthReadPolicy;
  scheduledReadPolicy: ScheduledHealthPolicy;
  disabled?: boolean;
  onPolicyChange: (next: HealthPermissionPolicy) => void;
  onError?: (message: string | null) => void;
}

// Both entry points edit the same policy. Inheriting an automatic chat rule can widen scheduled access.
export function healthScheduleOptions(t: ReturnType<typeof useT>, read: HealthReadPolicy, scheduled: ScheduledHealthPolicy, canAllow: boolean) {
  return [
    { value: "inherit", label: t("schedules.folder.policy.inherit"),
      hint: t(read === "allow" ? "health.scheduled.hint.inheritAllow" : "health.scheduled.hint.inheritChat"),
      disabled: !canAllow && read === "allow" && scheduled === "chat" },
    { value: "chat", label: t("health.scheduled.askLabel"), hint: t("health.scheduled.hint.chat"), disabled: false },
    { value: "allow", label: t("health.scheduled.allowLabel"), hint: t("health.scheduled.hint.allow"),
      disabled: !canAllow && scheduled !== "allow" },
  ] as const;
}

export function HealthPermissionsControl({
  provider,
  providerName,
  connected,
  enabled,
  readPolicy,
  scheduledReadPolicy,
  disabled = false,
  onPolicyChange,
  onError,
}: HealthPermissionsControlProps) {
  const t = useT();
  const scheduledConnectors = useApp((s) => s.settings?.scheduledConnectors);
  const scheduledEnabled = scheduledConnectorEnabled(scheduledConnectors, provider);
  const [busy, setBusy] = useState(false);
  const scheduledSwitchId = useId();
  const canWiden = enabled && connected;
  const locked = disabled || busy;

  const changeReadPolicy = async (next: HealthReadPolicy) => {
    if (locked || next === readPolicy) return;
    if (next === "allow" && !canWiden) return;
    setBusy(true);
    onError?.(null);
    try {
      const updated = !enabled && next === "chat"
        ? await api.revokeHealthReadPolicy(provider, "chat")
        : await api.setHealthReadPolicy(provider, { readPolicy: next });
      onPolicyChange({ readPolicy: updated.readPolicy, scheduledReadPolicy: updated.scheduledReadPolicy });
      useApp.getState().toast(
        t(next === "allow" ? "health.readPolicy.toastAllow" : "health.readPolicy.toastChat", { name: providerName }),
        "ok",
      );
    } catch (err) {
      onError?.(err instanceof Error ? err.message : t("health.readPolicy.saveError"));
    } finally {
      setBusy(false);
    }
  };

  const toggleScheduled = async (nextEnabled: boolean) => {
    if (locked) return;
    setBusy(true);
    onError?.(null);
    try {
      const updatedSettings = await api.setScheduledConnector(provider, nextEnabled);
      useApp.getState().set({ settings: updatedSettings });
      if (!nextEnabled && scheduledReadPolicy === "allow") {
        onPolicyChange({ readPolicy, scheduledReadPolicy: "inherit" });
      }
    } catch (err) {
      onError?.(err instanceof Error ? err.message : t("health.readPolicy.saveError"));
    } finally {
      setBusy(false);
    }
  };

  const options = healthScheduleOptions(t, readPolicy, scheduledReadPolicy, canWiden && scheduledEnabled);
  const changeScheduledPolicy = async (next: ScheduledHealthPolicy | "revoke") => {
    if (locked || next === scheduledReadPolicy) return;
    if (next !== "revoke" && !options.some(o => o.value === next && !o.disabled)) return;
    setBusy(true);
    onError?.(null);
    try {
      const updated = next === "revoke"
        ? await api.revokeHealthReadPolicy(provider, "scheduled")
        : await api.setHealthReadPolicy(provider, { scheduledReadPolicy: next });
      onPolicyChange({ readPolicy: updated.readPolicy, scheduledReadPolicy: updated.scheduledReadPolicy });
      useApp.getState().toast(t("health.scheduled.toastUpdated", { name: providerName }), "ok");
    } catch (err) {
      onError?.(err instanceof Error ? err.message : t("health.readPolicy.saveError"));
    } finally {
      setBusy(false);
    }
  };

  const readHint = !enabled
    ? t("health.readPolicy.enableFirst")
    : !connected
      ? t("health.readPolicy.connectFirst")
      : t("health.readPolicy.hint");

  return (
    <div className="space-y-3.5">
      <div className="space-y-2" data-consent-control={consentControlId("health-read-auto")}>
        <div>
          <p className="text-sm font-medium text-ink">{t("health.readPolicy.title")}</p>
          <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{readHint}</p>
        </div>
        {!enabled && readPolicy === "allow" ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-4 py-3">
            <div className="min-w-0 flex-1 basis-44">
              <p className="text-sm font-medium text-ink">{t("health.readPolicy.allow")}</p>
              <p className="text-xs text-ink-3">{t("health.readPolicy.allowHint", { name: providerName })}</p>
            </div>
            <Button size="sm" disabled={locked} onClick={() => void changeReadPolicy("chat")}>
              {t("sensitive.revoke")}
            </Button>
          </div>
        ) : (
          <Choices<HealthReadPolicy>
            compact
            label={`${providerName} · ${t("health.readPolicy.title")}`}
            value={readPolicy}
            disabled={locked || (!canWiden && readPolicy !== "allow")}
            onChange={(next) => void changeReadPolicy(next)}
            options={[
              {
                value: "chat",
                label: t("connections.readPolicy.chat"),
                hint: t("health.readPolicy.chatHint", { name: providerName }),
              },
              {
                value: "allow",
                label: t("health.readPolicy.allow"),
                hint: t("health.readPolicy.allowHint", { name: providerName }),
              },
            ]}
          />
        )}
      </div>

      <div
        className="space-y-3 rounded-2xl border border-line bg-surface px-4 py-3.5"
        data-consent-control={consentControlId("health-read-scheduled")}
      >
        <div className="flex items-start justify-between gap-4">
          <label htmlFor={scheduledSwitchId} className="min-w-0 flex-1 cursor-pointer [overflow-wrap:anywhere]">
            <span className="block text-sm font-medium text-ink">{t("otherAppDialog.scheduledLabel")}</span>
            <span className="mt-0.5 block text-[0.8125rem] leading-relaxed text-ink-3">
              {t("health.scheduled.hint", { name: providerName })}
            </span>
          </label>
          <Switch
            id={scheduledSwitchId}
            checked={scheduledEnabled}
            onChange={(next) => void toggleScheduled(next)}
            disabled={locked}
            label={`${providerName} · ${t("schedules.useConnector")}`}
          />
        </div>

        {(scheduledEnabled || scheduledReadPolicy === "allow") && (
          <div className="space-y-2 border-t border-line pt-3">
            <p className="text-xs font-medium text-ink-2">{t("health.scheduled.readsTitle")}</p>
            {(!canWiden || !scheduledEnabled) && scheduledReadPolicy === "allow" ? (
              <InactiveScheduledGrant label={t("health.scheduled.aria", { name: providerName })}
                reason={t("health.scheduled.inactive")} disabled={locked} onRevoke={() => void changeScheduledPolicy("revoke")} />
            ) : (
              <>
                <Choices<ScheduledHealthPolicy>
                  compact
                  label={t("health.scheduled.aria", { name: providerName })}
                  value={scheduledReadPolicy}
                  disabled={locked || !canWiden}
                  onChange={(next) => void changeScheduledPolicy(next)}
                  options={options.map(option => ({ ...option, hint: canWiden ? option.hint : undefined }))}
                />
                {!enabled ? (
                  <p className="text-xs text-ink-3">{t("health.scheduled.enableToAllow", { name: providerName })}</p>
                ) : !connected ? (
                  <p className="text-xs text-ink-3">{t("health.scheduled.connectToAllow", { name: providerName })}</p>
                ) : null}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

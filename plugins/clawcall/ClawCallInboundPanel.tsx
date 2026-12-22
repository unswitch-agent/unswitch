import { ShieldCheck } from "lucide-react";
import { useState } from "react";
import type { ClawCallInboundMode, ClawCallInboundSettings, ClawCallStatus } from "@shared/clawcall";
import { Button, Choices, Switch } from "@/design/ui";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";

const BASE = "/plugins/clawcall";

export function ClawCallInboundPanel({
  status,
  disabled,
  onStatus,
}: {
  status: ClawCallStatus;
  disabled: boolean;
  onStatus: (next: ClawCallStatus) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<ClawCallInboundSettings>(status.inbound);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

  const inboundAllowed = status.inboundCapable === true;

  const toggleCalendar = (app: ClawCallStatus["availableCalendars"][number]["app"], accountId: string, connectedAt?: number) => {
    setSaved(false);
    setDraft((prev) => {
      const exists = prev.calendarAvailability.accounts.some((a) => a.app === app && a.accountId === accountId);
      const accounts = exists
        ? prev.calendarAvailability.accounts.filter((a) => !(a.app === app && a.accountId === accountId))
        : [...prev.calendarAvailability.accounts, { app, accountId, ...(connectedAt !== undefined ? { connectedAt } : {}) }];
      return {
        ...prev,
        calendarAvailability: { ...prev.calendarAvailability, accounts, enabled: accounts.length > 0 && prev.calendarAvailability.enabled },
      };
    });
  };

  const toggleNote = (path: string) => {
    setSaved(false);
    setDraft((prev) => {
      const exists = prev.notes.allowedPaths.includes(path);
      const allowedPaths = exists
        ? prev.notes.allowedPaths.filter((p) => p !== path)
        : [...prev.notes.allowedPaths, path].slice(0, 25);
      return {
        ...prev,
        notes: { ...prev.notes, allowedPaths, enabled: allowedPaths.length > 0 && prev.notes.enabled },
      };
    });
  };

  const save = async () => {
    setSaving(true);
    setError(undefined);
    setSaved(false);
    try {
      const next = await apiRequest<ClawCallStatus>("PATCH", `${BASE}/inbound`, draft);
      onStatus(next);
      setDraft(next.inbound);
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
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
        <div className="space-y-0.5">
          <h4 className="ui-heading text-ink">{t("clawcall.inbound.title")}</h4>
          <p className="ui-hint text-ink-2">{t("clawcall.inbound.hint")}</p>
        </div>
      </div>

      {!inboundAllowed && (
        <p className="rounded-xl bg-warn-soft px-3 py-2 text-xs text-ink">{t("clawcall.inbound.planRequired")}</p>
      )}

      <Choices<ClawCallInboundMode>
        compact
        label={t("clawcall.inbound.mode")}
        disabled={disabled || saving || !inboundAllowed}
        value={inboundAllowed ? draft.mode : "off"}
        options={[
          { value: "off", label: t("clawcall.inbound.modeOff") },
          { value: "notify-only", label: t("clawcall.inbound.modeNotify") },
          { value: "live-lookups", label: t("clawcall.inbound.modeLive") },
        ]}
        onChange={(mode) => { setSaved(false); setDraft((d) => ({ ...d, mode })); }}
      />

      <div className="flex items-center justify-between gap-2">
        <span className="text-sm text-ink">{t("clawcall.inbound.alerts")}</span>
        <Switch
          checked={draft.notifications}
          label={t("clawcall.inbound.alerts")}
          disabled={disabled || saving || !inboundAllowed}
          onChange={() => { setSaved(false); setDraft((d) => ({ ...d, notifications: !d.notifications })); }}
        />
      </div>

      {inboundAllowed && draft.mode === "live-lookups" && (
        <div className="space-y-3 rounded-xl border border-line bg-sunken/50 p-3">
          <p className="text-xs text-ink-2">{t("clawcall.inbound.reviewRule")}</p>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-ink">{t("clawcall.inbound.calendar")}</span>
              <Switch
                checked={draft.calendarAvailability.enabled}
                label={t("clawcall.inbound.calendar")}
                disabled={disabled || saving || status.availableCalendars.length === 0}
                onChange={() => {
                  setSaved(false);
                  setDraft((d) => ({ ...d, calendarAvailability: { ...d.calendarAvailability, enabled: !d.calendarAvailability.enabled } }));
                }}
              />
            </div>
            <p className="text-xs text-ink-2">{t("clawcall.inbound.calendarHint")}</p>
            {status.availableCalendars.length > 0 ? (
              <div className="space-y-1 pt-1">
                {status.availableCalendars.map((cal) => {
                  const checked = draft.calendarAvailability.accounts.some(
                    (a) => a.app === cal.app && a.accountId === cal.accountId,
                  );
                  return (
                    <label key={`${cal.app}:${cal.accountId}`} className="flex cursor-pointer items-center gap-2 text-xs text-ink">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled || saving}
                        onChange={() => toggleCalendar(cal.app, cal.accountId, cal.connectedAt)}
                      />
                      <span>{cal.appName}: {cal.label}</span>
                    </label>
                  );
                })}
                <label className="flex items-center gap-2 pt-1 text-xs text-ink-2">
                  <span>{t("clawcall.inbound.horizon")}</span>
                  <input
                    type="number"
                    min={1}
                    max={14}
                    value={draft.calendarAvailability.horizonDays}
                    disabled={disabled || saving}
                    onChange={(e) => {
                      const val = Math.max(1, Math.min(14, Math.round(Number(e.target.value) || 7)));
                      setSaved(false);
                      setDraft((d) => ({ ...d, calendarAvailability: { ...d.calendarAvailability, horizonDays: val } }));
                    }}
                    className="w-16 rounded-md border border-line bg-surface px-2 py-0.5 text-ink"
                  />
                </label>
              </div>
            ) : (
              <p className="text-xs text-ink-3">{t("clawcall.inbound.noCalendars")}</p>
            )}
          </div>

          <div className="space-y-1.5 border-t border-line pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-ink">{t("clawcall.inbound.notes")}</span>
              <Switch
                checked={draft.notes.enabled}
                label={t("clawcall.inbound.notes")}
                disabled={disabled || saving || status.notesProvider !== "builtin" || status.availableNotePaths.length === 0}
                onChange={() => {
                  setSaved(false);
                  setDraft((d) => ({ ...d, notes: { ...d.notes, enabled: !d.notes.enabled } }));
                }}
              />
            </div>
            <p className="text-xs text-ink-2">{t("clawcall.inbound.notesHint")}</p>
            {status.notesProvider !== "builtin" ? (
              <p className="text-xs text-ink-3">{t("clawcall.inbound.notesBuiltinOnly")}</p>
            ) : status.availableNotePaths.length === 0 ? (
              <p className="text-xs text-ink-3">{t("clawcall.inbound.noNotes")}</p>
            ) : (
              <div className="max-h-36 space-y-1 overflow-y-auto pt-1">
                {status.availableNotePaths.map((p) => (
                  <label key={p} className="flex cursor-pointer items-center gap-2 text-xs text-ink">
                    <input
                      type="checkbox"
                      checked={draft.notes.allowedPaths.includes(p)}
                      disabled={disabled || saving}
                      onChange={() => toggleNote(p)}
                    />
                    <span className="truncate">{p}</span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <p className="border-t border-line pt-2 text-xs text-ink-3">{t("clawcall.inbound.blockedList")}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={disabled || saving || !inboundAllowed} loading={saving} onClick={() => void save()}>
          {t("clawcall.inbound.save")}
        </Button>
        {saved && <span className="text-xs text-good">{t("common.saved")}</span>}
        {error && <span role="alert" className="text-xs text-bad">{error}</span>}
      </div>
    </section>
  );
}

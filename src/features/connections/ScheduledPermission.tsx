// One control for every connector whose reads or lookups have a scheduled choice.
import { useState } from "react";
import { SCHEDULED_READ_CHOICES, type ScheduledReadChoice } from "@shared/scheduled-connectors";
import type { ReusableConsentKind } from "@shared/consent-registry";
import { useT } from "@/lib/i18n";
import { attempt } from "@/lib/store";
import { InactiveScheduledGrant } from "./InactiveScheduledGrant";
import { consentControlId } from "./consentControls";

export interface ScheduledChoice {
  kind: ReusableConsentKind;
  /** Names the select for assistive technology. */
  label: string;
  /** The permission chats use now, in the words its own settings use. */
  chat: string;
  chatAllows: boolean;
  value: ScheduledReadChoice;
  /** Connected, turned on and able to run. Only then can the choice be widened. */
  usable: boolean;
  inactive: string;
  hints: Record<ScheduledReadChoice, string>;
  /** "revoke" withdraws an inactive Always allow. It never falls back to a chat permission that allows. */
  save: (next: ScheduledReadChoice | "revoke") => Promise<unknown>;
}

/** Every connector offers the same three answers, with the same words. */
export function scheduledOptions(t: ReturnType<typeof useT>, { value, usable, chatAllows }: Pick<ScheduledChoice, "value" | "usable" | "chatAllows">) {
  const label = { inherit: t("schedules.folder.policy.inherit"), ask: t("disclosure.policy.ask"), allow: t("disclosure.policy.allow") };
  return SCHEDULED_READ_CHOICES.map(choice => ({ value: choice, label: label[choice],
    // Following chat widens access too, when chat allows what schedules now ask about.
    disabled: !usable && value !== choice && (choice === "allow" || (choice === "inherit" && chatAllows)) }));
}

export function ScheduledPermissionSelect({ choice, unconfirmed }: { choice: ScheduledChoice; unconfirmed?: boolean }) {
  const t = useT();
  const [saving, setSaving] = useState(false);
  const { value, usable, label } = choice;
  // The row already says why an unusable connector cannot run.
  if (!usable && value !== "allow") return null;
  const options = scheduledOptions(t, choice);
  const change = async (next: ScheduledReadChoice | "revoke") => {
    if (saving || next === value) return;
    setSaving(true);
    await attempt(() => choice.save(next));
    setSaving(false);
  };
  return (
    <div className="mt-2 space-y-1.5 border-t border-line/60 pt-2.5" data-consent-control={consentControlId(choice.kind)}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <span className="min-w-0 text-xs text-ink-3">{t("schedules.inChat", { permission: choice.chat })}</span>
        {!usable ? (
          <InactiveScheduledGrant label={label} reason={choice.inactive} disabled={saving} onRevoke={() => void change("revoke")} />
        ) : (
          <select aria-label={label} value={value} disabled={saving}
            onChange={event => { const next = options.find(o => o.value === event.target.value); if (next && !next.disabled) void change(next.value); }}
            className="min-h-11 w-full shrink-0 rounded-lg border border-line-strong bg-surface px-2.5 text-sm text-ink sm:w-auto sm:min-w-44 sm:max-w-[55%]">
            {options.map(o => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
          </select>
        )}
      </div>
      {usable && <p className="text-xs text-ink-3">{unconfirmed ? t("schedules.unconfirmed") : choice.hints[value]}</p>}
    </div>
  );
}

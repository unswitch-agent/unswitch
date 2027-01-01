// One control for every connector whose reads or lookups have a scheduled choice.
import { useState } from "react";
import { SCHEDULED_READ_CHOICES, type ScheduledReadChoice } from "@shared/scheduled-connectors";
import type { ReusableConsentKind } from "@shared/consent-registry";
import { Button, Select } from "@/design/ui";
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
  /** An app's changes, which this choice also covers: what chats may do now, and what each answer means for them. */
  changes?: { chat: string; hints: Record<ScheduledReadChoice, string> };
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

export function ScheduledPermissionSelect({ name, choice, unconfirmed, unconfirmedEdits }: { name: string; choice: ScheduledChoice; unconfirmed?: boolean; unconfirmedEdits?: boolean }) {
  const t = useT();
  const [saving, setSaving] = useState(false);
  const { value, usable, label, changes } = choice;
  // The row already says why an unusable connector cannot run.
  if (!usable && value !== "allow") return null;
  const options = scheduledOptions(t, choice);
  // An account connected later is not covered yet. A list says nothing when the same answer is chosen again, so a button does.
  const confirm = unconfirmed && value === "allow";
  const change = async (next: ScheduledReadChoice | "revoke") => {
    if (saving || (next === value && !confirm)) return;
    setSaving(true);
    await attempt(() => choice.save(next));
    setSaving(false);
  };
  return (
    <div data-hands="" className="mt-2 space-y-1.5 border-t border-line/60 pt-2.5" data-consent-control={consentControlId(choice.kind)}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <span className="min-w-0 text-xs text-ink-3">
          {t(changes ? "schedules.inChat.reads" : "schedules.inChat", { permission: choice.chat })}
          {changes && <span className="block">{t("schedules.inChat.changes", { permission: changes.chat })}</span>}
        </span>
        {!usable ? (
          <InactiveScheduledGrant label={label} reason={choice.inactive} disabled={saving} onRevoke={() => void change("revoke")} />
        ) : (
          <Select aria-label={label} value={value} disabled={saving}
            onChange={chosen => { const next = options.find(o => o.value === chosen); if (next && !next.disabled) void change(next.value); }} className="w-full shrink-0 sm:w-auto sm:min-w-44 sm:max-w-[55%]">
            {options.map(o => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
          </Select>
        )}
      </div>
      {usable && <p className="text-xs text-ink-3">
        {confirm ? t("schedules.unconfirmedAllow") : unconfirmed ? t("schedules.unconfirmed") : choice.hints[value]}
        {changes && " " + (unconfirmedEdits && value !== "ask" ? t("schedules.edits.unconfirmed") : changes.hints[value])}
      </p>}
      {usable && confirm && <Button size="sm" disabled={saving} aria-label={t("connections.readPolicy.confirmFor", { name })} onClick={() => void change("allow")}>
        {t("connections.readPolicy.confirm")}
      </Button>}
    </div>
  );
}

import { Button, Checkbox } from "@/design/ui";
import { api, ApiError } from "@/lib/api";
import { acceptDecisionClick } from "@/lib/decisionGuard";
import { type MessageKey, useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { offerTrust, scheduledPermissionMode } from "@shared/consent-registry";
import { stopEvidence } from "@shared/schedule-stop";
import { sensitiveLabel } from "@shared/sensitive-changes";
import type { ScheduleApproval } from "@shared/types";
import { CirclePause, ShieldAlert } from "lucide-react";
import { useState } from "react";
import { ApprovalConsent } from "./ApprovalConsent";
import { rememberLabel, sourceName } from "./approvalCopy";
import { EndsAskFirstNote, TrustNote } from "./ApprovalPermissionChoice";
import { ChangeList, permissionContent, permissionPurpose, permissionRememberLabel } from "./DispatchPermissions";

/** Both views of the stop can save a server-issued permission. Retrying is a separate action. */
export function ScheduleApprovalDetails({ approval, chatId, fallback, disabled, saving, onSaving }: {
  approval: ScheduleApproval;
  chatId: string | null;
  fallback: MessageKey;
  disabled: boolean;
  saving: boolean;
  onSaving: (saving: boolean) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const { permissionId, remember: offer, refused, changeAccess } = approval;
  // List the exact changes that the click signs.
  const changes = refused?.changes ?? (changeAccess && { app: changeAccess.app, list: changeAccess.changes });
  const [checked, setChecked] = useState(false);
  const [outcome, setOutcome] = useState<"saved" | "expired">();
  const today = useApp(s => Boolean(s.chats.find(c => c.id === chatId)?.todayRunId));
  const taskId = useApp(s => s.schedules.find(task => task.lastRunChatId === chatId &&
    task.lastRunStatus === "needs-approval" && !task.needsImportReview && !task.needsProjectSelection &&
    task.stoppedFor?.permissionId === permissionId && !task.stoppedFor?.savedConsent)?.id);
  const name = useApp(s => s.connections.find(c => c.app === approval.app)?.name ?? s.plugins.find(p => p.id === approval.app)?.name);
  const receipt = outcome === "saved" || approval.savedConsent;
  const Icon = receipt ? CirclePause : ShieldAlert;
  const hasConsent = Boolean(offer || approval.oneTimeReason || refused);
  // Name the service in words. An internal id tells the reader nothing.
  const service = approval.app === "model-provider" ? t("dispatch.conversation")
    : sourceName(approval.app, t) ?? name;
  // Reads name their account. Anything else says what is sent and where, because the title only names the step.
  const covers = refused && !refused.accountReads && !refused.model && !refused.changes
    ? [refused.provider, permissionPurpose(t, refused.purpose), permissionContent(t, refused), approval.account ?? refused.account] : undefined;
  const scope = (covers ?? [offer ? undefined : service, approval.account]).filter(Boolean).join(" · ");
  const mode = today || approval.oneTimeReason ? "unavailable" : refused ? (refused.reach === "schedules" ? "scheduled" : "shared")
    : offer ? scheduledPermissionMode(offer) : "unavailable";
  const scopeHint = mode === "scheduled" ? "parts.permission.scheduledOnly"
    : offer?.kind === "disclosure-trust" && offer.target.kind === "connection" ? "parts.permission.allAccounts"
    : "parts.permission.allRuns";
  const label = !approval.savedConsent && !outcome && chatId && taskId && permissionId && (mode === "shared" || mode === "scheduled")
    ? refused ? permissionRememberLabel(t, refused) : rememberLabel(offer, approval, name || approval.app || t("parts.approval.thisApp"), t)
    : undefined;
  const save = async (button: HTMLElement) => {
    if (!label || !chatId || !taskId || !permissionId || disabled || saving || !checked || !acceptDecisionClick(button, permissionId)) return;
    onSaving(true);
    const result = await attempt(() => api.saveSchedulePermission(taskId, chatId, permissionId, stopEvidence(approval)).catch(error => {
      if (error instanceof ApiError && error.status === 409) setOutcome("expired");
      throw error;
    }));
    if (result?.ok) {
      setOutcome("saved");
      useApp.getState().toast(t("parts.permission.saved"), "ok");
    }
    onSaving(false);
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Icon className="size-4 shrink-0 text-warn" aria-hidden />
        <h4 className="font-semibold text-ink">{t(receipt ? "parts.permission.stopped" : "schedules.status.needsApproval")}</h4>
      </div>
      <p className="mt-1 font-medium text-ink">{approval.title}</p>
      {hasConsent ? <ApprovalConsent approval={receipt ? { ...approval, savedConsent: true } : approval} today={today} />
        : approval.reason && <p className="mt-0.5 text-xs text-ink-2">{approval.reason}</p>}
      {scope && <p className="mt-0.5 text-xs text-ink-3">{scope}</p>}
      {approval.fields.length > 0 && (
        <dl className="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-xl bg-surface/65 p-2.5 text-xs" tabIndex={0}>
          {approval.fields.map((field, index) => (
            <div key={index}>
              <dt className="font-medium text-ink">{field.label}</dt>
              <dd className="whitespace-pre-wrap text-ink-2">{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="mt-2.5 rounded-xl bg-surface/75 px-3 py-2 text-xs leading-relaxed text-ink-2">
        {label ? (
          <div className="flex flex-wrap items-center gap-2 [&_label]:items-start">
            <div className="min-w-0 flex-1 basis-64">
              <Checkbox checked={checked} disabled={disabled || saving} onChange={setChecked}>
                <span className="min-w-0 font-medium text-ink">
                  {label}
                  {changes ? <ChangeList changes={changes} scheduled /> : offer?.kind === "sensitive" && <span className="block">{offer.scopes.map(s => sensitiveLabel(s, locale)).join(" · ")}</span>}
                  {offerTrust(offer) && <TrustNote offer={offer} />}
                  <EndsAskFirstNote offer={offer} />
                  <span className="block text-xs font-normal text-ink-2">{t(scopeHint)}</span>
                </span>
              </Checkbox>
            </div>
            <Button size="sm" variant={checked ? "primary" : "secondary"} className="h-auto! min-h-8 max-w-full whitespace-normal!"
              disabled={disabled || !checked} loading={saving} onClick={e => void save(e.currentTarget)}>
              {t("parts.permission.save")}
            </Button>
          </div>
        ) : (
          <p role={receipt ? "status" : undefined}>
            {t(today && !receipt ? "today.approvalHint" : receipt ? "parts.permission.savedStop" : approval.connect ? "parts.scheduleApproval.connect" : hasConsent ? "parts.permission.rerun" : fallback)}
            {!receipt && mode !== "unavailable" && <> {t("parts.permission.rememberOnRun")}</>}
          </p>
        )}
      </div>
    </>
  );
}

import { ConnectCard, LinkCard } from "@/features/chat/Parts";
import { ApprovalCardBody } from "@/features/chat/ApprovalCardBody";
import { resolveApprovalPresentation } from "@/features/chat/approvalPresentation";
import { acceptDecisionClick } from "@/lib/decisionGuard";
import { AppIcon } from "@/design/icons";
import { Button } from "@/design/ui";
import { ApprovalPermissionChoice } from "@/features/chat/ApprovalPermissionChoice";
import type { RememberChoice } from "@/lib/webApproval";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { isBrowserModelSwitch, type approvalPrompt, type VoiceDecision } from "./voiceApproval";
import { useState, type ReactNode } from "react";
import type { ApprovalPart, ConnectPart, LinkPart } from "@shared/types";

export function VoiceApprovalCard({ approval, prompt, busy, status, onDecide, excludedPreviewIds, onTogglePreview }: {
  approval: ApprovalPart;
  prompt: ReturnType<typeof approvalPrompt>;
  busy: boolean;
  status: ReactNode;
  onDecide: (choice: VoiceDecision, remember?: RememberChoice) => void;
  excludedPreviewIds?: readonly string[];
  onTogglePreview?: (id: string) => void;
}) {
  const tr = useT();
  const [remember, setRemember] = useState<RememberChoice>(false);
  const connection = useApp((s) => s.connections.find((c) => c.app === approval.app));
  const presentation = resolveApprovalPresentation(approval, connection, tr);
  const switchModel = isBrowserModelSwitch(approval);
  // Only button decisions carry the selected scope.
  // Spoken voice commands never opt into permanent grants (enforced in useVoiceSession and server-side).
  return (
    <section aria-label={approval.title} className="mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col overflow-y-auto overscroll-contain px-4 sm:px-6">
      <div role="region" aria-label={approval.title} tabIndex={0} className="min-h-16 flex-1 overflow-y-auto rounded-2xl border border-line bg-bg p-4 whitespace-pre-wrap [overflow-wrap:anywhere] sm:p-5">
        <div className="flex items-start gap-3">
          <AppIcon app={approval.app} size="sm" />
          <div className="min-w-0">
            <p className="text-xs font-medium break-words [overflow-wrap:anywhere] text-ink-2">
              {presentation.serviceName}
              {presentation.accountLabel && ` · ${presentation.accountLabel}`}
            </p>
            {presentation.isLocalComputer && (
              <p className="text-xs break-words [overflow-wrap:anywhere] text-ink-3">{tr("parts.approval.onComputer")}</p>
            )}
            <h3 className="mt-1 font-display text-xl text-ink">{approval.title}</h3>
          </div>
        </div>
        <ApprovalCardBody
          part={approval}
          alwaysExpandDetails
          compact
          excludedPreviewIds={excludedPreviewIds}
          onTogglePreview={onTogglePreview}
        />
      </div>
      <div className="shrink-0 pt-2.5">
        {presentation.showPermissionChoice && (
          <div className="mb-2.5 max-h-[clamp(3rem,100dvh_-_19rem,30dvh)] overflow-y-auto text-left [&_label]:items-start">
            <ApprovalPermissionChoice part={approval} label={presentation.alwaysChoiceLabel} value={remember} onChange={setRemember} disabled={busy} compact />
          </div>
        )}
        <div className="text-center">
          <p className="text-sm font-medium text-ink">{prompt.question}</p>
          <div role="status" className="mb-2 text-sm text-ink-2">{status}</div>
          <div className="flex flex-wrap justify-center gap-2">
            <Button disabled={busy} onClick={e => acceptDecisionClick(e.currentTarget, approval.id) && onDecide("deny")}>{switchModel ? presentation.noLabel : prompt.deny}</Button>
            <Button variant="primary" disabled={busy} onClick={e => acceptDecisionClick(e.currentTarget, approval.id) && onDecide("approve", presentation.showPermissionChoice && remember)}>
              {switchModel ? presentation.yesLabel : prompt.approve}
            </Button>
            {presentation.secondaryAlwaysButtonLabel ? (
              <Button
                className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!"
                disabled={busy}
                onClick={e => acceptDecisionClick(e.currentTarget, approval.id) && onDecide("approve", true)}
              >
                {presentation.secondaryAlwaysButtonLabel}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

// Share the same account, sign-in, resume instructions and destination with text chat.
export function VoiceConnectCard({ connect, chatId }: { connect: ConnectPart; chatId: string }) {
  return <ConnectCard part={connect} chatId={chatId} />;
}

export function VoiceLinkCard({ link, onDismiss }: { link: LinkPart; onDismiss?: () => void }) {
  return <LinkCard part={link} inVoice onDismiss={onDismiss} />;
}

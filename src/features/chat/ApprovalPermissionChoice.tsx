import type { ReactNode } from "react";
import { Checkbox, Choices } from "@/design/ui";
import { canRememberBrowserResources, deriveRememberOffer, offerTrust, type RememberOffer } from "@shared/consent-registry";
import { sensitiveLabel } from "../../../shared/sensitive-changes.ts";
import { type MessageKey, useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { webApprovalWords, type RememberChoice } from "@/lib/webApproval";
import { isRoutineEdit, type AccountChange } from "@shared/account-changes";
import type { ApprovalPart } from "@shared/types";
import { extractVerifiedWebRequest } from "./ApprovalCardBody";

/** A combined choice also trusts the destination, for every account of the app. Say so wherever it can be saved. */
export function TrustNote({ offer }: { offer: RememberOffer | undefined }) {
  const t = useT();
  const trust = offerTrust(offer);
  return trust ? <span className="block">{t("parts.permission.alsoTrust", { name: trust.label })}</span> : null;
}

/** Always allow on a read in a scheduled task replaces Ask first for the whole app, so the card says what else that allows. */
export function EndsAskFirstNote({ offer }: { offer: RememberOffer | undefined }) {
  const t = useT();
  const asksFirst = useApp(s => offer?.kind === "account-read-auto" && s.settings.scheduledReads?.[offer.app] === "ask");
  return asksFirst ? <span className="block text-xs font-normal text-ink-2">{t("dispatch.endsAskFirst")}</span> : null;
}

/** The vault reviews every file transfer, so a saved send never covers attachments in an automatic run. */
export function AttachmentNote({ changes }: { changes: readonly AccountChange[] }) {
  const t = useT();
  return changes.some(change => change.sensitive?.effect === "sendMail") ? <span className="block text-xs text-ink-2">{t("dispatch.attachmentsAsk")}</span> : null;
}

/** Only the server can supply scopes and destinations. Browser session choices are independent of saved access. */
export function ApprovalPermissionChoice({ part, label, value, onChange, disabled, compact }: {
  part: ApprovalPart;
  label: string;
  value: RememberChoice;
  onChange: (value: RememberChoice) => void;
  disabled: boolean;
  compact?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const offer = deriveRememberOffer(part);
  const chatTyping = part.browserChatTyping === true && !part.scheduled;
  if (part.app === "browser" && (part.browserSession || chatTyping)) {
    const selected = typeof value === "object" ? value : { always: value === true };
    const session = part.browserSession;
    return (
      <div className="flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere] [&_label]:items-start">
        {chatTyping && (
          <Checkbox checked={!!selected.chatTyping} disabled={disabled} onChange={next => onChange({ ...selected, chatTyping: next })}>
            <span>{t("browser.chatTyping.label")}<span className="block text-xs text-ink-2">{t("browser.chatTyping.hint")}</span></span>
          </Checkbox>
        )}
        {session?.actions && (
          <Checkbox checked={!!selected.actions} disabled={disabled} onChange={next => onChange({ ...selected, actions: next })}>
            <span>{t("browser.session.actions")}<span className="block text-xs text-ink-2">{t("browser.session.actionsHint")}</span></span>
          </Checkbox>
        )}
        {session?.resources && (
          <Checkbox checked={!!selected.resources} disabled={disabled} onChange={next => onChange({ ...selected, resources: next, rememberResources: false })}>
            <span>{t("browser.session.resources", { site: session.origin })}<span className="block text-xs text-ink-2">{t("browser.session.resourcesHint")}</span></span>
          </Checkbox>
        )}
        {selected.resources && canRememberBrowserResources(part) && (
          <div className="pl-5">
            <Checkbox disabled={disabled} checked={!!selected.rememberResources} onChange={next => onChange({ ...selected, rememberResources: next })}>
              {t("browser.site.alwaysResources")}
            </Checkbox>
          </div>
        )}
        {offer?.kind === "browser-site" && label && (
          <Checkbox disabled={disabled} checked={!!selected.always} onChange={next => onChange({ ...selected, always: next })}>
            <span>{label}</span>
          </Checkbox>
        )}
      </div>
    );
  }
  if (part.app === "desktop" && part.desktopSession && !part.scheduled) {
    return (
      <Checkbox checked={typeof value === "object" && !!value.desktopSession} disabled={disabled} onChange={desktopSession => onChange({ desktopSession })}>
        <span className="min-w-0 [overflow-wrap:anywhere]">{t("desktop.session.autoApprove", { app: part.desktopSession.app })}<span className="block text-xs text-ink-2">{t("desktop.session.hint")}</span></span>
      </Checkbox>
    );
  }
  if (!offer) return null;
  if (offer.kind === "model-disclosure") return null;
  // Except for routine edits, a change saved in a chat never covers automatic runs. The card says which of these it saves.
  const reach = part.changeAccess && <>
    <span className="block text-xs text-ink-2">{t(changeReach(part.changeAccess.changes, part.changeAccess.schedules === true))}</span>
    {part.changeAccess.schedules && <AttachmentNote changes={part.changeAccess.changes} />}
  </>;
  if (offer.kind === "sensitive") {
    return (
      <div className="text-sm text-ink-2">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {label}
          <span className="block">{offer.scopes.map((scope) => sensitiveLabel(scope, locale)).join(" · ")}</span>
          {reach}
          <TrustNote offer={offer} />
        </span>
      </div>
    );
  }
  // Even an exact-page-only offer must send the selected scope to the broker.
  if (offer.kind === "web-scope") {
    const verified = extractVerifiedWebRequest(part);
    const scopes = [offer.primary, ...offer.alternatives].map((scope) =>
      scope.kind === "domain" && verified?.primaryOrigin
        ? { ...scope, value: verified.primaryOrigin }
        : scope,
    );
    return (
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <Choices
          compact={compact}
          label={t("web.permissions.scope")}
          value={typeof value === "string" ? value : "once"}
          onChange={(kind) => onChange(kind === "once" ? false : kind)}
          disabled={disabled}
          options={[
            { value: "once", label: t("web.permissions.once") },
            ...scopes.map((scope) => ({
              value: scope.kind,
              label: webApprovalWords(scope, t).always,
            })),
          ]}
        />
      </div>
    );
  }
  if (!label) return null;
  return <RememberPermission label={label} note={<>{reach}<TrustNote offer={offer} />{part.scheduled && <EndsAskFirstNote offer={offer} />}</>} checked={value === true} disabled={disabled} onChange={onChange} />;
}

/** Where a saved choice for changes applies. A choice made in a chat stays there, except for the routine edits it lists. */
export const changeReach = (changes: readonly AccountChange[], schedules: boolean): MessageKey =>
  schedules ? "dispatch.everywhere" : changes.some(isRoutineEdit) ? "dispatch.chatsAndEdits" : "dispatch.interactive";

export function RememberPermission({ label, note, checked, disabled, onChange }: {
  label: string; note?: ReactNode; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void;
}) {
  return (
    <Checkbox disabled={disabled} checked={checked} onChange={onChange}>
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {label}
        {note}
      </span>
    </Checkbox>
  );
}

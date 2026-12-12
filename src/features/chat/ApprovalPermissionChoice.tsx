import { Checkbox, Choices } from "@/design/ui";
import { deriveRememberOffer } from "@shared/consent-registry";
import { sensitiveLabel } from "../../../shared/sensitive-changes.ts";
import { useLocale, useT } from "@/lib/i18n";
import { webApprovalWords, type RememberChoice } from "@/lib/webApproval";
import type { ApprovalPart } from "@shared/types";
import { extractVerifiedWebRequest } from "./ApprovalCardBody";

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
  if (part.app === "browser" && part.browserSession) {
    const selected = typeof value === "object" ? value : { always: value === true };
    const { actions, resources, origin } = part.browserSession;
    return (
      <div className="min-w-0 space-y-2 [overflow-wrap:anywhere]">
        {actions && (
          <Checkbox checked={!!selected.actions} disabled={disabled} onChange={next => onChange({ ...selected, actions: next })}>
            <span>{t("browser.session.actions")}<span className="block text-xs text-ink-2">{t("browser.session.actionsHint")}</span></span>
          </Checkbox>
        )}
        {resources && (
          <Checkbox checked={!!selected.resources} disabled={disabled} onChange={next => onChange({ ...selected, resources: next })}>
            <span>{t("browser.session.resources", { site: origin })}<span className="block text-xs text-ink-2">{t("browser.session.resourcesHint")}</span></span>
          </Checkbox>
        )}
        {offer?.kind === "browser-site" && label && (
          <Checkbox disabled={disabled} checked={!!selected.always} onChange={next => onChange({ ...selected, always: next })}>
            <span>{label}</span>
          </Checkbox>
        )}
      </div>
    );
  }
  if (!offer) return null;
  if (offer.kind === "model-disclosure") return null;
  if (offer.kind === "sensitive") {
    return (
      <div className="text-sm text-ink-2">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {t("sensitive.remember", { account: part.account ?? "" })}
          <span className="block">{offer.scopes.map((scope) => sensitiveLabel(scope, locale)).join(" · ")}</span>
        </span>
      </div>
    );
  }
  if (offer.kind === "web-scope" && offer.alternatives.length > 0) {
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
  return (
    <Checkbox disabled={disabled} checked={value === true} onChange={onChange}>
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {offer.kind === "folder-write"
          ? t(offer.scheduled ? "folders.rememberScheduled" : "folders.remember", { path: offer.path })
          : label}
      </span>
    </Checkbox>
  );
}

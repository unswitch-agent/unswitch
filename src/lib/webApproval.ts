import type { DecisionBody, WebPermission } from "@shared/types";
import type { useT } from "./i18n";

export type RememberChoice = boolean | WebPermission["kind"] |
  { always?: boolean; chatTyping?: boolean; desktopSession?: boolean; actions?: boolean; resources?: boolean; rememberResources?: boolean };

export function rememberApproval(choice: RememberChoice): Pick<DecisionBody,
  "always" | "webPermissionKind" | "browserChatTyping" | "desktopSession" | "browserSession" | "rememberBrowserResources"> {
  if (!choice) return {};
  if (typeof choice === "object") {
    return {
      ...(choice.always ? { always: true } : {}),
      ...(choice.chatTyping ? { browserChatTyping: true } : {}),
      ...(choice.desktopSession ? { desktopSession: true } : {}),
      ...(choice.resources && choice.rememberResources ? { rememberBrowserResources: true } : {}),
      ...(choice.actions || choice.resources ? { browserSession: {
        ...(choice.actions ? { actions: true } : {}), ...(choice.resources ? { resources: true } : {}),
      } } : {}),
    };
  }
  return typeof choice === "string" ? { always: true, webPermissionKind: choice } : { always: true };
}

export function webApprovalWords(scope: WebPermission, t: ReturnType<typeof useT>) {
  return {
    yes: t(scope.kind === "query" || scope.kind === "searches" ? "web.approve.search" : "web.approve.fetch"),
    no: t("parts.approval.readNo"),
    always: t(`web.remember.${scope.kind}`, scope.kind === "domain" ? { site: scope.value } : undefined),
  };
}

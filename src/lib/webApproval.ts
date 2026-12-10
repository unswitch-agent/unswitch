import type { DecisionBody, WebPermission } from "@shared/types";
import type { useT } from "./i18n";

export type RememberChoice = boolean | WebPermission["kind"];

export function rememberApproval(choice: RememberChoice): Pick<DecisionBody, "always" | "webPermissionKind"> {
  if (!choice) return {};
  return typeof choice === "string" ? { always: true, webPermissionKind: choice } : { always: true };
}

export function webApprovalWords(scope: WebPermission, t: ReturnType<typeof useT>) {
  return {
    yes: t(scope.kind === "query" || scope.kind === "searches" ? "web.approve.search" : "web.approve.fetch"),
    no: t("parts.approval.readNo"),
    always: t(`web.remember.${scope.kind}`, scope.kind === "domain" ? { site: scope.value } : undefined),
  };
}

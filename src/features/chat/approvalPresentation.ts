import type { MessageKey } from "@/lib/i18n";
import { deriveRememberOffer, type RememberOffer } from "@shared/consent-registry";
import type { ApprovalPart, Connection } from "@shared/types";
import { approvalAccountLabel, approvalServiceName, approvalWords, isLocalComputerApproval } from "./approvalCopy";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

export interface ApprovalPresentation {
  serviceName: string;
  accountLabel: string | undefined;
  isLocalComputer: boolean;
  yesLabel: string;
  noLabel: string;
  alwaysChoiceLabel: string;
  showPermissionChoice: boolean;
  secondaryAlwaysButtonLabel: string | null;
  showAskChanges: boolean;
  hasRememberOption: boolean;
  rememberOffer: RememberOffer | undefined;
}

/**
 * Single presentation resolver shared by Text chat (`Parts.tsx`) and Voice mode (`VoiceCards.tsx`).
 * Switches exhaustively on `RememberOffer` so both surfaces expose identical consent choices,
 * delegating label text derivation to `approvalWords` in `approvalCopy.ts`.
 */
export function resolveApprovalPresentation(
  part: ApprovalPart,
  connection: Connection | undefined,
  t: Translate,
): ApprovalPresentation {
  const serviceName = approvalServiceName(part, connection, t);
  const words = approvalWords(part, serviceName, t);
  const base = {
    serviceName,
    accountLabel: approvalAccountLabel(part, t),
    isLocalComputer: isLocalComputerApproval(part),
    yesLabel: words.yes,
    noLabel: words.no,
    showAskChanges: part.app !== "model-provider",
  };
  const rememberOffer = deriveRememberOffer(part);

  if (!rememberOffer) {
    return {
      ...base,
      alwaysChoiceLabel: "",
      showPermissionChoice:
        (part.app === "browser" && (!!part.browserSession || (part.browserChatTyping === true && !part.scheduled))) ||
        (part.app === "desktop" && !!part.desktopSession && !part.scheduled),
      secondaryAlwaysButtonLabel: null,
      hasRememberOption: false,
      rememberOffer: undefined,
    };
  }

  switch (rememberOffer.kind) {
    case "model-disclosure":
      return {
        ...base,
        alwaysChoiceLabel: "",
        showPermissionChoice: false,
        secondaryAlwaysButtonLabel: t("disclosure.allowBackground"),
        hasRememberOption: true,
        rememberOffer,
      };
    case "sensitive":
      return {
        ...base,
        alwaysChoiceLabel: words.always || t("sensitive.always"),
        showPermissionChoice: true,
        secondaryAlwaysButtonLabel: t("sensitive.always"),
        hasRememberOption: true,
        rememberOffer,
      };
    case "disclosure-trust":
    case "account-read-auto":
    case "attachment-storage":
    case "health-read-auto":
    case "plugin-read-auto":
    case "browser-site":
    case "web-scope":
    case "folder-write":
    case "other-app-chat":
      return {
        ...base,
        alwaysChoiceLabel: words.always,
        showPermissionChoice: true,
        secondaryAlwaysButtonLabel: null,
        hasRememberOption: true,
        rememberOffer,
      };
    case "standing":
      return {
        ...base,
        alwaysChoiceLabel: words.always,
        showPermissionChoice: words.always !== "",
        secondaryAlwaysButtonLabel: null,
        hasRememberOption: words.always !== "",
        rememberOffer,
      };
    default: {
      const _exhaustive: never = rememberOffer;
      return _exhaustive;
    }
  }
}

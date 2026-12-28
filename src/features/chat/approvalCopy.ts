// Shared approval labels and service naming for text chat (`Parts.tsx`) and voice mode (`VoiceCards.tsx`).

import { lookupTrustLabels } from "@/features/connections/consentControls";
import type { MessageKey } from "@/lib/i18n";
import { webApprovalWords } from "@/lib/webApproval";
import { deriveRememberOffer, isLookupDisclosurePlugin, type PLUGIN_READ_POLICIES, type PluginReadTarget, type ReadPolicyPlugin, type RememberOffer } from "@shared/consent-registry";
import { APP_IDS, type AppId, type ApprovalPart, type Connection, type ScheduleApproval, type SourceId } from "@shared/types";
import { shownPath } from "@shared/windows-paths";
import { approvalSpec, isBrowserModelSwitch } from "../voice/voiceApproval";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;
type NonConnectionSourceId = Exclude<SourceId, AppId>;

type ReadLabels = { title: MessageKey; always: MessageKey };
// Every new private read policy needs its own matching settings and approval copy.
const PLUGIN_READ_LABELS: Record<ReadPolicyPlugin, Record<string, ReadLabels>> = {
  telegram: { readPolicy: { title: "messaging.reads", always: "messaging.remember" } },
  telebee: { readPolicy: { title: "messaging.reads", always: "messaging.remember" } },
  openbudget: {
    readPolicy: { title: "openbudget.bankReads", always: "openbudget.rememberBank" },
    investmentReadPolicy: { title: "openbudget.investmentReads", always: "openbudget.rememberInvestments" },
  },
} satisfies { [P in ReadPolicyPlugin]: Record<(typeof PLUGIN_READ_POLICIES)[P][number], ReadLabels> };

export function pluginReadLabels(target: PluginReadTarget): ReadLabels {
  return PLUGIN_READ_LABELS[target.pluginId][target.policyKey];
}

function isAppId(app: SourceId): app is AppId {
  return (APP_IDS as readonly string[]).includes(app);
}

const NON_CONNECTION_SERVICE_KEYS = {
  "model-provider": "disclosure.modelPermissions",
  "local-files": "parts.approval.thisFolder",
  notes: "nav.notes",
  canvas: "nav.canvas",
  tiles: "start.tiles",
  schedules: "nav.schedules",
  today: "nav.today",
  desktop: "fastforward.desktopSource",
  browser: "schedules.connector.browser",
  web: "parts.approval.service.web",
  mcp: "parts.approval.service.mcp",
  memory: "nav.memory",
  garmin: "schedules.connector.garmin",
  openbudget: "schedules.connector.openbudget",
  telegram: "schedules.connector.telegram",
  "slack-channel": "schedules.connector.slack-channel",
  telebee: "schedules.connector.telebee",
  shop: "schedules.connector.shop",
  oura: "schedules.connector.oura",
  podcast: "schedules.connector.podcast",
  standup: "schedules.connector.standup",
  music: "schedules.connector.music",
  composio: "parts.approval.service.composio",
} as const satisfies Record<NonConnectionSourceId, MessageKey>;

/** The name of anything that is not a connected account, such as Notes or a plugin. */
export function sourceName(app: string | undefined, t: Translate): string | undefined {
  const key = Object.entries(NON_CONNECTION_SERVICE_KEYS).find(([id]) => id === app)?.[1];
  return key && t(key);
}

export function isLocalComputerApproval(part: ApprovalPart): boolean {
  if (part.reason === "desktop-inference") return false;
  return part.app === "local-files" || part.app === "desktop" || part.app === "notes" || part.app === "canvas" || part.app === "tiles" || part.app === "schedules" || part.app === "today";
}

export function approvalAccountLabel(part: ApprovalPart, t: Translate): string | undefined {
  if (!part.account) return undefined;
  return t(
    part.app === "model-provider" || part.reason === "desktop-inference"
      ? "parts.approval.toAccount"
      : "parts.approval.fromAccount",
    { account: part.account },
  );
}

export function approvalServiceName(part: ApprovalPart, connection: Connection | undefined, t: Translate): string {
  if (connection?.name) return connection.name;
  if (isAppId(part.app)) return t("parts.approval.thisApp");
  // Older chats can refer to integrations that are no longer available.
  return t(NON_CONNECTION_SERVICE_KEYS[part.app] ?? "parts.approval.thisApp");
}

/** Shared by live decisions and the separate permission offered after a scheduled stop. */
export function rememberLabel(
  offer: RememberOffer | undefined,
  part: Pick<ScheduleApproval, "app" | "account" | "kind" | "reason">,
  name: string,
  t: Translate,
): string {
  switch (offer?.kind) {
    case "disclosure-trust": {
      const { target } = offer;
      const key = target.kind === "plugin" && isLookupDisclosurePlugin(target.pluginId)
        ? lookupTrustLabels(target.pluginId).always
        : target.kind === "composio" && target.scheduled ? "disclosure.trustServiceScheduledAlways" : "disclosure.trustServiceAlways";
      return t(key, { name: target.label });
    }
    case "account-read-auto":
    case "attachment-storage":
      return t(offer.kind === "attachment-storage" ? "parts.approval.alwaysDownload" : "parts.approval.alwaysRead", {
        account: part.account || name,
      });
    case "plugin-read-auto":
      return t(pluginReadLabels(offer.target).always, { name: offer.target.label });
    case "health-read-auto":
      return t(offer.target.scheduled ? "health.readPolicy.rememberScheduled" : "health.readPolicy.remember", { name: offer.target.label });
    case "folder-write":
      return t(offer.scheduled ? "folders.rememberScheduled" : "folders.remember", { path: shownPath(offer.path) });
    case "sensitive":
      return t("sensitive.remember", { account: part.account || name });
    case "model-disclosure":
      return t("disclosure.allowBackground");
    case "browser-site": {
      const labels = {
        access: "browser.site.alwaysAccess",
        links: "browser.site.linksHint",
        resources: "browser.site.resourcesHint",
        typing: "browser.site.alwaysType",
        actions: "browser.site.actionsHint",
        uploads: "browser.site.uploadsHint",
      } as const satisfies Record<typeof offer.site.permission, MessageKey>;
      return t(labels[offer.site.permission], { site: offer.site.origin });
    }
    case "other-app-chat":
      return offer.target.account
        ? t("parts.approval.allowOtherAppAccountChat", { name: offer.target.label, account: offer.target.account })
        : t("parts.approval.allowOtherAppChat", { name: offer.target.label });
    case "web-scope":
      return webApprovalWords(offer.primary, t).always;
    case "standing":
    case undefined:
      break;
    default:
      return offer satisfies never;
  }
  const inApp = part.app !== "local-files" && part.app !== "notes";
  if (part.reason === "read-disclosure" || part.reason === "unverified-tool") return "";
  switch (part.kind) {
    case undefined:
    case "read":
      return "";
    case "send":
      return t("parts.approval.sendAlways", { name });
    case "share":
      return t("parts.approval.shareAlways", { name });
    case "invite":
      return t("parts.approval.inviteAlways", { name });
    case "delete":
      return part.app === "memory" ? "" : t("parts.approval.deleteAlways", { name });
    case "write":
      return part.app === "memory"
        ? ""
        : inApp
          ? t("parts.approval.otherAlways", { name })
          : t("parts.approval.saveAlways", { name });
    default: {
      const _exhaustive: never = part.kind;
      return _exhaustive;
    }
  }
}

/** The words on the buttons. Derived from the shared `approvalSpec` table and `deriveRememberOffer`. */
export function approvalWords(
  part: ApprovalPart,
  name: string,
  t: Translate,
): { yes: string; no: string; always: string } {
  const offer: RememberOffer | undefined = deriveRememberOffer(part) ??
    (part.disclosureTrustTarget ? { kind: "disclosure-trust", target: part.disclosureTrustTarget } :
      part.healthReadTarget ? { kind: "health-read-auto", target: part.healthReadTarget } :
        part.chatGrantTarget ? { kind: "other-app-chat", target: part.chatGrantTarget } : undefined);
  if (offer?.kind === "web-scope") return webApprovalWords(offer.primary, t);
  if (part.webPermission) return webApprovalWords(part.webPermission, t);
  const { chatYesKey } = approvalSpec(part);
  const yes = t(chatYesKey);
  if (isBrowserModelSwitch(part)) return { yes, no: t("browser.modelSwitch.keep"), always: "" };
  const always = rememberLabel(offer, part, name, t);
  const inApp = part.app !== "local-files" && part.app !== "notes";
  if (part.app === "browser") {
    return { yes, no: t("common.cancel"), always: offer?.kind === "browser-site" ? always : "" };
  }
  if (offer?.kind === "disclosure-trust" || offer?.kind === "other-app-chat") {
    const no = part.reason === "read-disclosure"
      ? t("common.cancel")
      : offer.target.kind === "web" || part.reason === "unverified-tool"
        ? t("parts.approval.readNo")
        : part.kind === "send" || part.kind === "invite"
          ? t("parts.approval.sendNo")
          : part.kind === "share"
            ? t("parts.approval.shareNo")
            : t("parts.approval.otherNo");
    return { yes, no, always };
  }
  if (offer?.kind === "account-read-auto" || offer?.kind === "attachment-storage" || offer?.kind === "plugin-read-auto") {
    return { yes, no: t("parts.approval.readNo"), always };
  }
  if (offer?.kind === "health-read-auto") {
    return { yes, no: t("parts.approval.shareNo"), always };
  }
  if (offer?.kind === "folder-write") {
    return { yes, no: t("parts.approval.saveNo"), always };
  }
  if (part.reason === "read-disclosure") return { yes, no: t("common.cancel"), always: "" };
  if (part.reason === "unverified-tool") return { yes, no: t("parts.approval.readNo"), always: "" };
  switch (part.kind) {
    case "read":
      return { yes, no: t("parts.approval.readNo"), always: "" };
    case "send":
    case "invite":
      return { yes, no: t("parts.approval.sendNo"), always };
    case "share":
      return { yes, no: t("parts.approval.shareNo"), always };
    case "delete":
      return { yes, no: t("common.keepIt"), always };
    case "write":
      return part.app === "memory"
        ? { yes, no: t("parts.approval.rememberNo"), always: "" }
        : inApp
          ? { yes, no: t("parts.approval.otherNo"), always }
          : { yes, no: t("parts.approval.saveNo"), always };
    default: {
      const _exhaustive: never = part.kind;
      return _exhaustive;
    }
  }
}

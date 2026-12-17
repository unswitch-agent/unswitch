// Shared approval labels and service naming for text chat (`Parts.tsx`) and voice mode (`VoiceCards.tsx`).

import { lookupTrustLabels } from "@/features/connections/consentControls";
import type { MessageKey } from "@/lib/i18n";
import { webApprovalWords } from "@/lib/webApproval";
import { deriveRememberOffer, isLookupDisclosurePlugin, type PLUGIN_READ_POLICIES, type PluginReadTarget, type ReadPolicyPlugin } from "@shared/consent-registry";
import { APP_IDS, type AppId, type ApprovalPart, type Connection, type SourceId } from "@shared/types";
import { approvalSpec } from "../voice/voiceApproval";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;
type NonConnectionSourceId = Exclude<SourceId, AppId>;

type ReadLabels = { title: MessageKey; always: MessageKey };
const messaging = { title: "messaging.reads", always: "messaging.remember" } as const;
// Every new private read policy needs its own matching settings and approval copy.
const PLUGIN_READ_LABELS: Record<ReadPolicyPlugin, Record<string, ReadLabels>> = {
  signal: { readPolicy: messaging },
  telegram: { readPolicy: messaging },
  uber: { readPolicy: { title: "uber.reads", always: "uber.remember" } },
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
  schedules: "nav.schedules",
  today: "nav.today",
  desktop: "fastforward.desktopSource",
  browser: "schedules.connector.browser",
  web: "parts.approval.service.web",
  mcp: "parts.approval.service.mcp",
  memory: "nav.memory",
  garmin: "schedules.connector.garmin",
  openbudget: "schedules.connector.openbudget",
  uber: "schedules.connector.uber",
  signal: "schedules.connector.signal",
  telegram: "schedules.connector.telegram",
  oura: "schedules.connector.oura",
  podcast: "schedules.connector.podcast",
  standup: "schedules.connector.standup",
  music: "schedules.connector.music",
  composio: "parts.approval.service.composio",
} as const satisfies Record<NonConnectionSourceId, MessageKey>;

export function isLocalComputerApproval(part: ApprovalPart): boolean {
  if (part.reason === "desktop-inference") return false;
  return part.app === "local-files" || part.app === "desktop" || part.app === "notes" || part.app === "schedules" || part.app === "today";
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
  return t(NON_CONNECTION_SERVICE_KEYS[part.app]);
}

function defaultAlwaysLabel(part: ApprovalPart, name: string, t: Translate): string {
  const inApp = part.app !== "local-files" && part.app !== "notes";
  if (part.reason === "read-disclosure" || part.reason === "unverified-tool") return "";
  switch (part.kind) {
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
  const offer = deriveRememberOffer(part);
  if (offer?.kind === "web-scope") return webApprovalWords(offer.primary, t);
  if (part.webPermission) return webApprovalWords(part.webPermission, t);
  const { chatYesKey } = approvalSpec(part);
  const yes = t(chatYesKey);
  const inApp = part.app !== "local-files" && part.app !== "notes";
  if (offer?.kind === "browser-site") {
    const labels = {
      access: "browser.site.alwaysAccess",
      resources: "browser.site.resourcesHint",
      typing: "browser.site.alwaysType",
      actions: "browser.site.actionsHint",
    } as const satisfies Record<typeof offer.site.permission, MessageKey>;
    return { yes, no: t("common.cancel"), always: t(labels[offer.site.permission], { site: offer.site.origin }) };
  }
  if (part.app === "browser") return { yes, no: t("common.cancel"), always: "" };
  if (offer?.kind === "disclosure-trust" || part.disclosureTrustTarget) {
    const target = offer?.kind === "disclosure-trust" ? offer.target : part.disclosureTrustTarget!;
    const no = part.reason === "read-disclosure"
      ? t("common.cancel")
      : target.kind === "web" || part.reason === "unverified-tool"
        ? t("parts.approval.readNo")
        : part.kind === "send" || part.kind === "invite"
          ? t("parts.approval.sendNo")
          : part.kind === "share"
            ? t("parts.approval.shareNo")
            : t("parts.approval.otherNo");
    const always = target.kind === "plugin" && isLookupDisclosurePlugin(target.pluginId)
      ? lookupTrustLabels(target.pluginId).always
      : target.kind === "composio" && target.scheduled ? "disclosure.trustServiceScheduledAlways" : "disclosure.trustServiceAlways";
    return { yes, no, always: t(always, { name: target.label }) };
  }
  if (offer?.kind === "account-read-auto" || offer?.kind === "attachment-storage") {
    return {
      yes, no: t("parts.approval.readNo"),
      always: t(offer.kind === "attachment-storage" ? "parts.approval.alwaysDownload" : "parts.approval.alwaysRead", {
        account: part.account || name,
      }),
    };
  }
  if (offer?.kind === "plugin-read-auto") {
    return {
      yes, no: t("parts.approval.readNo"),
      always: t(pluginReadLabels(offer.target).always, { name }),
    };
  }
  if (offer?.kind === "health-read-auto" || part.healthReadTarget) {
    const target = offer?.kind === "health-read-auto" ? offer.target : part.healthReadTarget!;
    return {
      yes,
      no: t("parts.approval.shareNo"),
      always: t(target.scheduled ? "health.readPolicy.rememberScheduled" : "health.readPolicy.remember", { name: target.label }),
    };
  }
  if (offer?.kind === "other-app-chat" || part.chatGrantTarget) {
    const target = offer?.kind === "other-app-chat" ? offer.target : part.chatGrantTarget!;
    const no = part.reason === "read-disclosure"
      ? t("common.cancel")
      : part.reason === "unverified-tool"
        ? t("parts.approval.readNo")
        : part.kind === "send" || part.kind === "invite"
          ? t("parts.approval.sendNo")
          : part.kind === "share"
            ? t("parts.approval.shareNo")
            : t("parts.approval.otherNo");
    const always = target.account
      ? t("parts.approval.allowOtherAppAccountChat", { name: target.label, account: target.account })
      : t("parts.approval.allowOtherAppChat", { name: target.label });
    return { yes, no, always };
  }
  if (offer?.kind === "folder-write") {
    return {
      yes,
      no: t("parts.approval.saveNo"),
      always: t(offer.scheduled ? "folders.rememberScheduled" : "folders.remember", { path: offer.path }),
    };
  }
  if (part.reason === "read-disclosure") return { yes, no: t("common.cancel"), always: "" };
  if (part.reason === "unverified-tool") return { yes, no: t("parts.approval.readNo"), always: "" };
  if (part.app === "uber" && (part.kind === "write" || part.kind === "delete")) {
    return { yes, no: t(part.kind === "delete" ? "parts.approval.uberKeep" : "common.no"), always: "" };
  }
  const always = defaultAlwaysLabel(part, name, t);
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

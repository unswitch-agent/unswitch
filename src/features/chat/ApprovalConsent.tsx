import { Link, useInRouterContext } from "react-router";
import { consentControlId, lookupTrustLabels, offerControlId } from "@/features/connections/consentControls";
import { useT } from "@/lib/i18n";
import { webApprovalWords } from "@/lib/webApproval";
import { useApp } from "@/lib/store";
import { CONSENT_REGISTRY, deriveRememberOffer, isLookupDisclosurePlugin, offerTrust, ONE_TIME_ONLY_REASONS, type RememberOffer } from "@shared/consent-registry";
import { ownsWebPermission, type ApprovalPart, type ScheduleApproval } from "@shared/types";
import { pluginReadLabels } from "./approvalCopy";

type Approval = ApprovalPart | ScheduleApproval;
type Translate = ReturnType<typeof useT>;

function chatLocation(health: boolean, t: Translate) {
  return {
    to: health ? "/connections?chatPermissions=health" : "/connections?chatPermissions=reads",
    path: [t("nav.connections"), t(health ? "connections.healthChats" : "connections.chatReads")],
  };
}

/** Use the actual grant owner. The service receiving data can differ from the tool on the card. */
function permissionLocation(offer: RememberOffer, name: string, account: string | undefined, t: Translate) {
  const connections = t("nav.connections");
  const settings = t("nav.settings");
  const sensitive = t("disclosure.sensitiveCheck");
  const details = (app: string, label: string) => ({
    to: "/connections?details=" + encodeURIComponent(app),
    path: [connections, name, t("connections.details"), label],
  });
  const plugin = (id: string, label: string) => ({
    to: "/skills?plugin=" + encodeURIComponent(id),
    path: [t("nav.skills"), name, label],
  });
  const scheduled = (label: string) => ({
    to: "/connections?scheduledAccess=1",
    path: [connections, t("schedules.access.title"), label],
  });

  switch (offer.kind) {
    case "account-read-auto":
      return details(offer.app, t("connections.readPolicy.title"));
    case "attachment-storage":
      return details(offer.app, t("connections.attachmentStorage.title", { name: account || name }));
    case "standing":
    case "sensitive":
      return details(offer.app, t("connections.exceptions"));
    case "disclosure-trust": {
      const { target } = offer;
      switch (target.kind) {
        case "connection":
          return details(target.app, sensitive);
        case "other-app":
          return { to: "/connections?otherApp=" + encodeURIComponent(target.id), path: [connections, target.label, sensitive] };
        case "mcp":
          return { to: "/settings?section=advanced", path: [settings, t("settings.nav.advanced"), t("mcp.title"), target.label, sensitive] };
        case "web":
          return { to: "/connections?builtin=" + target.connector, path: [connections, t(`web.connectors.${target.connector}`), sensitive] };
        case "plugin":
          return plugin(target.pluginId, sensitive);
        case "composio":
          return target.scheduled ? scheduled(target.label) : { to: "/connections", path: [connections, t("composio.lookup.title")] };
        default:
          return target satisfies never;
      }
    }
    case "other-app-chat":
      return chatLocation(false, t);
    case "model-disclosure": {
      const scope = offer.scope === "sensitive" ? sensitive : offer.scope === "images" ? t("disclosure.category.images") : offer.scope.map(category => t(`disclosure.category.${category}`)).join(" · ");
      return { to: "/connections?modelPermissions=1", path: [connections, t("disclosure.modelPermissions"), scope] };
    }
    case "plugin-read-auto":
      return plugin(offer.target.pluginId, t(pluginReadLabels(offer.target).title, { name }));
    case "health-read-auto":
      return offer.target.scheduled ? scheduled(offer.target.label) : plugin(offer.target.provider, t("health.readPolicy.title"));
    case "web-scope": {
      const id = ownsWebPermission("web_search", offer.primary.kind) ? "web_search" : "web_fetch";
      return { to: "/connections?builtin=" + id, path: [connections, t(`web.connectors.${id}`)] };
    }
    case "browser-site":
      return { to: "/settings?section=browser", path: [settings, t("browser.site.title"), t("browser.site.permissions")] };
    case "folder-write":
      return offer.scheduled ? scheduled(t("schedules.access.folders")) : {
        to: "/settings?section=privacy", path: [settings, t("settings.nav.privacy"), t("settings.privacy.foldersTitle")],
      };
    default:
      return offer satisfies never;
  }
}

/** A scheduled permission receipt records a setting change, not approval of the stopped action. */
export function ApprovalConsent({ approval, today = false }: { approval: Approval; today?: boolean }) {
  const t = useT();
  const inRouter = useInRouterContext();
  const part = "status" in approval ? approval : undefined;
  const offer = part ? deriveRememberOffer(part) : approval.remember;
  const refused = "refused" in approval ? approval.refused : undefined;
  const target = offer?.kind === "disclosure-trust" ? offer.target : undefined;
  const owner = target?.kind === "plugin" ? target.pluginId : target?.kind === "connection" ? target.app : approval.app;
  const name = useApp(s => s.connections.find(c => c.app === owner)?.name ?? s.plugins.find(p => p.id === owner)?.name);
  const receipt = part?.status === "approved";
  const savedSchedule = !part && approval.savedConsent;
  const chatTyping = receipt && part.app === "browser" && part.savedBrowserChatTyping;
  const browserSession = receipt && part.app === "browser" ? part.requestedBrowserSession : undefined;
  const desktopSession = receipt && part.app === "desktop" && part.savedDesktopSession;
  if (receipt && !chatTyping && !browserSession && !desktopSession && part.savedConsent === undefined) return null; // Older receipts did not record this distinction.
  const reason = approval.oneTimeReason;
  const scheduled = !today && (!part || part.scheduled);
  // A plain Yes can grant access to this chat while leaving the permanent setting untouched.
  const chatRead = receipt && !part.savedConsent && part.readDuration === "chat";
  const health = offer?.kind === "health-read-auto";
  const location = chatTyping ? {
    to: "/settings?section=browser", path: [t("nav.settings"), t("browser.site.title"), t("browser.chatTyping.title")],
  } : chatRead ? chatLocation(health, t)
    : refused ? { to: "/settings?section=privacy", path: [t("nav.settings"), t("settings.nav.privacy"), t("dispatch.title")] }
    : offer && permissionLocation(offer, name || owner || t("parts.approval.thisApp"), approval.account, t);
  const trust = offerTrust(offer);
  const trustLocation = trust && !chatTyping && !chatRead
    ? permissionLocation({ kind: "disclosure-trust", target: trust }, trust.label, undefined, t) : undefined;
  const locations = [location, trustLocation].filter(item => !!item);
  let text: string;
  if (chatTyping) {
    text = t(part.savedConsent ? "browser.chatTyping.savedBoth" : "browser.chatTyping.saved");
  } else if (desktopSession) {
    text = t("desktop.session.saved", { app: part.desktopSession?.app || t("parts.approval.thisApp") });
  } else if (receipt) {
    const chatOnly = part.savedConsent ? offer && CONSENT_REGISTRY[offer.kind].scope === "chat" : part.readDuration === "chat";
    text = browserSession && !part.savedConsent ? "" :
      t(chatOnly ? "parts.permission.chat" : part.savedConsent ? "parts.permission.saved" : "parts.permission.unsaved");
    if (part.savedConsent && offer?.kind === "browser-site") {
      text += " " + t(`browser.site.${offer.site.permission}`) + " · " + offer.site.origin;
    }
    // The signed decision replaces the original alternatives with the saved scope.
    if (part.savedConsent && offer?.kind === "web-scope" && !offer.alternatives.length) {
      text += " " + webApprovalWords(offer.primary, t).always;
    }
  } else if (savedSchedule) {
    text = t("parts.permission.saved");
  } else if (refused) {
    text = approval.reason ?? "";
  } else if (target?.kind === "plugin") {
    text = isLookupDisclosurePlugin(target.pluginId)
      ? t(lookupTrustLabels(target.pluginId).hint, { name: target.label })
      : t("parts.permission.pluginTrust", { name: target.label, plugin: name ?? target.pluginId });
  } else if (offer) {
    text = t(`parts.permission.${offer.kind}`, { name: target?.label ?? name ?? owner ?? "" });
    if (trust) text += " " + t("parts.permission.disclosure-trust", { name: trust.label });
  } else {
    text = reason && Object.hasOwn(ONE_TIME_ONLY_REASONS, reason) ? t(`parts.oneTime.${reason}`) : t("parts.permission.once");
  }

  return (
    <div className="min-w-0 text-xs leading-relaxed text-ink-2 [overflow-wrap:anywhere]"
      data-approval-consent={chatTyping ? "browser-typing-chat" : desktopSession ? "desktop-session" : offer?.kind ?? (refused ? "refused" : reason ?? "once")}
      data-approval-owner={chatTyping ? consentControlId("browser-typing-chat")
        : chatRead ? consentControlId(health ? "health-chat" : "account-read-chat") : offer && offerControlId(offer)}>
      {text && <p>{text}{scheduled && !receipt && !savedSchedule && !refused && <> {t("parts.permission.schedule")}</>}</p>}
      {browserSession?.actions && <p>{t("browser.session.actionsRequested")}</p>}
      {browserSession?.resources && part?.browserSession && <p>{t("browser.session.resourcesRequested", { site: part.browserSession.origin })}</p>}
      {locations.map(({ to, path }) => part?.status !== "pending" && inRouter
        ? <Link key={path.join()} to={to} className="block w-fit max-w-full py-1 font-medium text-accent underline underline-offset-2">{path.join(" → ")}</Link>
        : <p key={path.join()} className="font-medium text-ink-2">{path.join(" → ")}</p>)}
    </div>
  );
}

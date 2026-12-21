import { isDeepStrictEqual } from "node:util";
import { browserAddress, browserConsent, browserSessionChoice, isBrowserSitePermissionKind, type BrowserSitePermission } from "../../shared/browser-navigation.ts";
import { canRememberBrowserResources } from "../../shared/consent-registry.ts";
import type { ApprovalPart, DecisionBody } from "../../shared/types/chat.ts";
import { installedWebTargets } from "../../shared/web-policy.ts";
import { getBrokerClient } from "../broker/client.ts";
import { canRememberBrowserLink } from "../disclosure/precheck.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { assertPublicHostLiteral } from "../security/ssrf.ts";
import { evaluateWebRules } from "../security/web-policy-eval.ts";
import { emit, user } from "./db.ts";
import { commitPermission } from "./permission-commit.ts";

/** Browser checkboxes are click-only and bounded by the final displayed card. */
export function validBrowserDecision(card: ApprovalPart | undefined, body: DecisionBody): boolean {
  // The broker saves what this field names, so it must be the site on the card.
  if (body.browserConsent !== undefined && (card?.app !== "browser" || card.scheduled || body.decision !== "approve" ||
      !isDeepStrictEqual(body.browserConsent, browserConsent(card)))) return false;
  if (!(card?.app === "browser" && body.always) && body.browserChatTyping === undefined &&
      body.rememberBrowserResources === undefined && body.browserSession === undefined) return true;
  if (card?.app !== "browser" || card.scheduled || body.decision !== "approve" || body.via !== "click") return false;
  if (body.always && (!card.canAlways || card.remember?.kind !== "browser-site")) return false;
  if (body.browserChatTyping !== undefined && (body.browserChatTyping !== true || !card.browserChatTyping)) return false;
  if (body.rememberBrowserResources !== undefined && (body.rememberBrowserResources !== true ||
      !body.browserSession?.resources || !canRememberBrowserResources(card))) return false;
  if (body.browserSession === undefined) return true;
  const choice = browserSessionChoice(body.browserSession);
  return !!choice && !!card.browserSession &&
    (!choice.actions || !!card.browserSession.actions) && (!choice.resources || !!card.browserSession.resources);
}

// A chat can outlive many browser VMs. Keep this revision separate from
// the chat's project binding, so granting permission doesn't cancel the run.
export function browserChatTyping(userId: string, chatId: string) {
  const chat = user(userId).chats.find(row => row.id === chatId);
  return { allowed: chat?.browserTypingAllowed === true, revision: chat?.browserTypingRevision ?? 0 };
}

export function changeBrowserChatTyping(userId: string, chatId: string, enabled: boolean) {
  const chat = user(userId).chats.find(row => row.id === chatId);
  if (!chat) throw new Error("Chat unavailable.");
  const change = { browserTypingAllowed: enabled, browserTypingRevision: (chat.browserTypingRevision ?? 0) + 1 };
  try {
    commitPermission(chat, change, enabled ? {} : change);
  } finally {
    emit(userId, { type: "chat.upsert", chat: { ...chat } });
  }
}

export function browserSiteGrants(userId: string): BrowserSitePermission[] {
  const rows = user(userId).settings.browserSitePermissions;
  if (!Array.isArray(rows)) return [];
  return rows.filter(row => row && isBrowserSitePermissionKind(row.permission) &&
    typeof row.origin === "string" && browserAddress(row.origin)?.origin === row.origin);
}

export function savedBrowserOrigins(userId: string, kind: "access" | "resources" = "access") {
  return browserSiteGrants(userId).filter(row => row.permission === kind).map(row => row.origin);
}

export function browserSiteGranted(userId: string, origin: string, permission: BrowserSitePermission["permission"]) {
  return browserSiteGrants(userId).some(row => row.origin === origin && row.permission === permission);
}

export async function changeBrowserSite(userId: string, site: BrowserSitePermission, enabled: boolean) {
  const { settings, connections } = user(userId);
  const { origin, permission } = site;
  const url = browserAddress(origin);
  if (!url || url.origin !== origin || !isBrowserSitePermissionKind(permission)) throw new Error("Invalid browser site.");
  const rows = browserSiteGrants(userId).filter(row => row.origin !== origin || row.permission !== permission);
  if (enabled) {
    assertPublicHostLiteral(url);
    if (permission === "links" && !canRememberBrowserLink(url)) throw new Error("This site cannot have a private link permission.");
    const policy = evaluateWebRules(url.href, "GET", settings.webRules ?? [], installedWebTargets(connections), settings.removedConnectorWebRules ?? []);
    if (policy.decision === "deny") throw new Error(policy.reason);
    if (rows.length >= 256) throw new Error("Remove an existing site permission first.");
    rows.push({ origin, permission });
  }
  invalidatePendingSends(settings);
  const patch = { browserSitePermissions: rows };
  try {
    commitPermission(settings, patch, enabled ? {} : patch);
  } finally {
    emit(userId, { type: "settings", settings });
    // Revoke in the live VM even after a disk failure.
    if (permission === "resources" && !enabled) await getBrokerClient().call("browser.updateResources", { origin, enabled });
    if (permission === "access" && !enabled) await getBrokerClient().call("browser.revokeOrigin", { origin });
  }
  if (permission === "resources" && enabled) await getBrokerClient().call("browser.updateResources", { origin, enabled });
  if (permission === "access" && enabled) await getBrokerClient().call("browser.rememberOrigin", { origin });
}

import { browserAddress, type BrowserSitePermission } from "../../shared/browser-navigation.ts";
import { installedWebTargets } from "../../shared/web-policy.ts";
import { getBrokerClient } from "../broker/client.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { assertPublicHostLiteral } from "../security/ssrf.ts";
import { evaluateWebRules } from "../security/web-policy-eval.ts";
import { emit, user } from "./db.ts";
import { commitPermission } from "./permission-commit.ts";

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
  return rows.filter(row => row && (row.permission === "access" || row.permission === "typing" || row.permission === "resources") &&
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
  if (!url || url.origin !== origin || !["access", "typing", "resources"].includes(permission)) throw new Error("Invalid browser site.");
  const rows = browserSiteGrants(userId).filter(row => row.origin !== origin || row.permission !== permission);
  if (enabled) {
    assertPublicHostLiteral(url);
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

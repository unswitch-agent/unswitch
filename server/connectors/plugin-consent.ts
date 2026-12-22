import { randomUUID } from "node:crypto";
import { CHAT_READ_PLUGINS, validPluginReadScope, type ChatReadPlugin, type PluginReadPolicyKey, type ReadPolicyPlugin } from "../../shared/consent-registry.ts";
import { translator } from "../../shared/messages.ts";
import type { ReadPolicy } from "../../shared/types/connections.ts";
import { commitPluginSettings, extensionEnrollment, publishExtensions } from "../core/plugins.ts";
import type { ApprovalRequest, Review, ToolContext } from "../core/tools.ts";
import { scheduledReadChoice } from "../schedules/connectors.ts";
import { user } from "../store/db.ts";
import { commitPermission } from "../store/permission-commit.ts";

const labels = { telegram: "Telegram", openbudget: "OpenBudget", clawcall: "ClawCall" } as const satisfies Record<ReadPolicyPlugin, string>;

// An open Settings panel can outlive the device or account it displayed. Rotate
// its opaque version on every permission change, account replacement or restart.
const versions = new WeakMap<object, { revision: number; value: string }>();
export function readPolicyVersion(uid: string, id: ReadPolicyPlugin): string {
  const owner = user(uid).pluginSettings[id];
  if (!owner) throw new Error("Connect the account first.");
  const revision = extensionEnrollment(uid, id);
  const current = versions.get(owner);
  if (current?.revision === revision) return current.value;
  const value = randomUUID();
  versions.set(owner, { revision, value });
  return value;
}

/** A revocation can omit the version. Never widen access from an old view. */
export function matchesReadVersion(uid: string, id: ReadPolicyPlugin, policy: ReadPolicy, version: unknown) {
  if (policy === "each" && version === undefined) return true;
  return typeof version === "string" && !!user(uid).pluginSettings[id] && version === readPolicyVersion(uid, id);
}

// A new account or collection period cannot inherit a saved choice.
// OpenBudget already binds both scopes to its verified vault enrollment.
function chatReadIdentity(uid: string, id: ChatReadPlugin) {
  const s = user(uid).pluginSettings[id];
  if (typeof s?.enrollment === "string" && s.enrollment && typeof s.readSince === "number" && Number.isSafeInteger(s.readSince) && s.readSince > 0) {
    return JSON.stringify([id, s.enrollment, s.readSince]);
  }
  return undefined;
}

export function pluginReadPolicy(uid: string, id: ReadPolicyPlugin, key: PluginReadPolicyKey = "readPolicy"): ReadPolicy {
  const s = user(uid).pluginSettings[id];
  if (!s || !validPluginReadScope(id, key)) return "each";
  if (id !== "openbudget") {
    if (!s.readIdentity || s.readIdentity !== chatReadIdentity(uid, id)) return "each";
    if (s[key] === "chat" && typeof s.readGrantId === "string" && s.readGrantId) return "chat";
  }
  return s[key] === "allow" ? "allow" : "each";
}

/** What a run may read: the chat permission, unless Scheduled task access sets another one for schedules. */
export function effectivePluginRead(uid: string, id: ReadPolicyPlugin, key: PluginReadPolicyKey, scheduled = false): ReadPolicy {
  const choice = scheduled ? scheduledReadChoice(user(uid), id) : "inherit";
  return choice === "inherit" ? pluginReadPolicy(uid, id, key) : choice === "allow" ? "allow" : "each";
}

// The Settings API exposes this key. Keep the account identity and vault enrollment private.
const grantPrefix = (id: ChatReadPlugin) => `plugin-read:${id}:`;
function grantKey(uid: string, id: ChatReadPlugin) {
  if (pluginReadPolicy(uid, id) === "chat") return grantPrefix(id) + user(uid).pluginSettings[id]?.readGrantId;
}

export function pluginChatGrant(uid: string, key: string) {
  for (const id of CHAT_READ_PLUGINS) {
    if (key.startsWith(grantPrefix(id)) && grantKey(uid, id) === key) return { app: id, appName: labels[id] };
  }
  return undefined;
}

function clearGrants(uid: string, id: ChatReadPlugin) {
  const prefix = grantPrefix(id);
  for (const chat of user(uid).chats) {
    if (!chat.readGrants?.some(k => k.startsWith(prefix))) continue;
    const change = { readGrants: chat.readGrants.filter(k => !k.startsWith(prefix)) };
    commitPermission(chat, change, change);
  }
}

const reset = { readPolicy: "each", readIdentity: undefined, readGrantId: undefined };
export function revokePluginReads(uid: string, id: ChatReadPlugin) {
  commitPluginSettings(uid, id, reset, reset);
  clearGrants(uid, id);
  publishExtensions(uid);
}

export function setPluginReadPolicy(uid: string, id: ReadPolicyPlugin, policy: ReadPolicy, key: PluginReadPolicyKey = "readPolicy") {
  if (!validPluginReadScope(id, key)) throw new Error("Unknown plugin read scope.");
  if (id === "openbudget") {
    if (policy === "chat") throw new Error("Unsupported OpenBudget read policy.");
    const next = { [key]: policy };
    commitPluginSettings(uid, id, next, policy === "each" ? next : {});
  } else {
    if (policy === "each") return revokePluginReads(uid, id);
    const readIdentity = chatReadIdentity(uid, id);
    if (!readIdentity) throw new Error("Connect the account first.");
    if (pluginReadPolicy(uid, id) === policy) return;
    commitPluginSettings(uid, id, {
      readPolicy: policy, readIdentity, readGrantId: policy === "chat" ? randomUUID() : undefined,
    }, reset);
    clearGrants(uid, id);
  }
  publishExtensions(uid);
}

/** Called only after validating the linked identity, operation and arguments. */
export function reviewPluginRead(ctx: ToolContext, id: ReadPolicyPlugin,
  request: Pick<ApprovalRequest, "title" | "account" | "fields" | "details" | "detailsFormat" | "partial">,
  policyKey: PluginReadPolicyKey = "readPolicy"): Review {
  const uid = ctx.userId;
  const policy = effectivePluginRead(uid, id, policyKey, ctx.scheduled);
  if (policy === "allow") return { outcome: "allow", readOnly: true };
  const chatGrant = policy === "chat" && !ctx.scheduled && id !== "openbudget" ? grantKey(uid, id) : undefined;
  const state = user(uid);
  if (chatGrant && state.chats.find(c => c.id === ctx.chatId)?.readGrants?.includes(chatGrant)) {
    return { outcome: "allow", readOnly: true };
  }
  const t = translator(state.settings.locale);
  const label = labels[id];
  return {
    outcome: "ask", chatGrant,
    request: {
      ...request, kind: "read", app: id, readDuration: chatGrant ? "chat" : "once",
      pluginReadTarget: { pluginId: id, policyKey, label },
      ...(chatGrant ? {
        title: t("connector.read.allowChat", { app: label }),
        fields: [...request.fields, { label: t("connector.read.permission"), value: t("connector.read.chatScope"), source: "server" }],
      } : {}),
    },
  };
}

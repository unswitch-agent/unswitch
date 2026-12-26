// Permanent permissions shared by live approvals and explicit saves after a scheduled stop.
// Each reusable offer pairs the write that saves it with the check that honours it on the next call.
import { createHash } from "node:crypto";
import { isRoutineEdit, type AccountChanges } from "../../shared/account-changes.ts";
import { isLookupDisclosurePlugin, type ConnectionTrustTarget, type RememberOffer } from "../../shared/consent-registry.ts";
import { changeAllowedWithoutReview, hasStandingGrant, sameStandingGrant, sensitiveDecision, standingGrant } from "../../shared/standing-grants.ts";
import type { AppId, DisclosureTrustTarget, StandingGrant, WebPermission } from "../../shared/types.ts";
import { setOtherApp } from "../connectors/access.ts";
import { isComposioDisclosureTrusted, setComposioDisclosurePolicies } from "../connectors/composio/policy.ts";
import { commitConnectionPolicy } from "../connectors/connection-permissions.ts";
import { effectiveHealthReadPolicy, setHealthReadPolicies } from "../connectors/health-consent.ts";
import { isMcpDisclosureTrusted, parseMcpTargetCredential, setMcpDisclosureTrust } from "../connectors/mcp.ts";
import { effectivePluginRead, setPluginReadPolicy } from "../connectors/plugin-consent.ts";
import { accountConsentSaved, saveAccountConsent, saveOtherAppChatGrant, type ReadReview } from "../connectors/read-policy.ts";
import { getPlugin, hasActiveExtension, lookupDisclosureGranted, setLookupDisclosure } from "../core/plugins.ts";
import type { ApprovalRequest } from "../core/tools.ts";
import { folderWriteAllowed, rememberFolderWrite } from "../files/grants.ts";
import { canScheduleConnector, setScheduledReadChoice } from "../schedules/connectors.ts";
import { sameWebPermission } from "../security/web-policy-ops.ts";
import { browserSiteGranted, changeBrowserSite } from "../store/browser-sites.ts";
import { emit, user, type UserState } from "../store/db.ts";
import { modelDisclosureRules, setModelDisclosureCategories, setModelDisclosureImages, setModelDisclosureSensitive } from "../store/model-context.ts";

export function saveStandingGrants(userId: string, offered: (StandingGrant & { app: AppId })[], trust?: ConnectionTrustTarget): boolean {
  const { connections } = user(userId);
  const target = connections.find(c => c.app === offered[0]?.app);
  if (!target || (trust && trust.app !== target.app) || !offered.every(g => {
    const current = standingGrant(target, g.kind, g.accountId, g.sensitive);
    return g.app === target.app && current && sameStandingGrant(current, g);
  })) return false;
  const standing = [...target.standing];
  for (const { app: _app, ...g } of offered) if (!hasStandingGrant({ ...target, standing }, g)) standing.push(g);
  // One write, so a failed save can never leave only half of a combined choice.
  commitConnectionPolicy(target, { standing, ...(trust ? { disclosurePolicy: "trust" as const } : {}) });
  emit(userId, { type: "connections", connections });
  return true;
}

/** The changes a card can save, in the form the broker checks. One card always names one account.
 * `schedules` is for the card of a scheduled task. A routine edit always covers those too, and either card says so. */
export function changeAccess(grants: readonly (StandingGrant & { app: AppId })[], schedules = false): AccountChanges | undefined {
  const [first] = grants;
  if (!first || !grants.every(g => g.app === first.app && g.accountId === first.accountId && g.connectedAt === first.connectedAt)) return;
  return { app: first.app, fingerprint: accountFingerprint(first.accountId), connectedAt: first.connectedAt,
    changes: grants.map(({ kind, sensitive }) => ({ kind, ...(sensitive ? { sensitive: { effect: sensitive.effect, target: sensitive.target } } : {}) })),
    ...(schedules || grants.every(isRoutineEdit) ? { schedules: true } : {}) };
}

const accountFingerprint = (id: string) => createHash("sha256").update(JSON.stringify(id)).digest("hex");

/** Mirror a choice the broker saved or removed, only for the one signed-in account it names. */
export function applyChangeReceipt(userId: string, receipt: AccountChanges, allow: boolean): void {
  const conn = user(userId).connections.find(c => c.app === receipt.app);
  const matches = conn?.accounts?.flatMap(a => {
    const accountId = conn.connector === "direct" ? a.id : a.composioId;
    return a.status === "active" && accountId && a.connectedAt && accountFingerprint(accountId) === receipt.fingerprint &&
      (receipt.connectedAt === undefined || receipt.connectedAt === a.connectedAt) ? [{ accountId, connectedAt: a.connectedAt }] : [];
  });
  const [account] = matches ?? [];
  if (!conn || !account || matches?.length !== 1) return;
  const grants = receipt.changes.map(change => ({ app: conn.app, ...account, ...change }));
  if (allow) {
    // A choice that the access mode already covers has nothing to add here.
    const missing = grants.filter(g => g.sensitive || !changeAllowedWithoutReview(conn, g.kind, g.accountId));
    if (missing.length) saveStandingGrants(userId, missing);
    return;
  }
  commitConnectionPolicy(conn, { standing: conn.standing.filter(saved => !grants.some(g => sameStandingGrant(saved, g))) });
  emit(userId, { type: "connections", connections: user(userId).connections });
}

export async function applyDisclosureTrust(userId: string, target: DisclosureTrustTarget, reviewedTarget: string | undefined, current?: () => boolean): Promise<boolean> {
  const state = user(userId);
  if (target.kind === "connection") {
    const conn = state.connections.find(c => c.app === target.app);
    if (!conn || conn.disclosurePolicy === "trust") return false;
    commitConnectionPolicy(conn, { disclosurePolicy: "trust" });
    emit(userId, { type: "connections", connections: state.connections });
    return true;
  }
  if (target.kind === "other-app") {
    if (!state.otherApps.some(a => a.id === target.id)) return false;
    setOtherApp(userId, target.id, undefined, "trust");
    return true;
  }
  if (target.kind === "web") return state.settings.webDisclosure?.[target.connector] === "trust";
  if (target.kind === "mcp") {
    return setMcpDisclosureTrust(userId, target.serverId, current);
  }
  if (target.kind === "composio") {
    if (target.scheduled) {
      if (!canScheduleConnector(state, "composio")) return false;
      setComposioDisclosurePolicies(userId, { scheduledPolicy: "trust" });
    } else {
      setComposioDisclosurePolicies(userId, { policy: "trust" });
    }
    return true;
  }
  if (target.kind === "plugin") {
    if (isLookupDisclosurePlugin(target.pluginId)) {
      if (!reviewedTarget) throw new Error("Missing lookup identity.");
      setLookupDisclosure(userId, target.pluginId, reviewedTarget);
      return lookupDisclosureGranted(state, target.pluginId, reviewedTarget);
    }
    const hooks = getPlugin(target.pluginId)?.disclosure;
    if (!hooks) throw new Error("Missing plugin permission owner.");
    await hooks.applyTrust(userId, reviewedTarget, current);
    return hooks.isTrusted(state, reviewedTarget);
  }
  return target satisfies never;
}

/** Whether a destination is trusted now. The dispatch gate and the saved receipt share this answer. */
export function disclosureTrusted(state: UserState, target: DisclosureTrustTarget, reviewedTarget?: string, scheduled = false): boolean {
  switch (target.kind) {
    case "connection": return state.connections.find(c => c.app === target.app)?.disclosurePolicy === "trust";
    case "other-app": return state.otherApps.find(a => a.id === target.id)?.disclosurePolicy === "trust";
    case "web": return state.settings.webDisclosure?.[target.connector] === "trust";
    case "mcp": {
      const server = state.mcpServers.find(s => s.id === target.serverId);
      return !!server && isMcpDisclosureTrusted(server, parseMcpTargetCredential(reviewedTarget));
    }
    case "composio": return isComposioDisclosureTrusted(state, { scheduled });
    case "plugin": return isLookupDisclosurePlugin(target.pluginId)
      ? lookupDisclosureGranted(state, target.pluginId, reviewedTarget)
      : getPlugin(target.pluginId)?.disclosure?.isTrusted(state, reviewedTarget) ?? false;
    default: return target satisfies never;
  }
}

/** Server-held facts from the review. Nothing here comes from the browser's decision body, except the
 * index of an already offered web scope. */
export interface ConsentEvidence {
  scheduled: boolean;
  grants?: (StandingGrant & { app: AppId })[];
  account?: ReadReview["accountConsent"];
  /** Replaced with the new revision after a save, so the reviewed write can continue. */
  folder?: ApprovalRequest["folderPermission"];
  /** Provider identity shown at review, for plugins and MCP servers. */
  target?: string;
  modelProvider?: string;
  web?: WebPermission;
  chatGrant?: { chatId: string; key: string; revision: number };
  /** The call's own guarded writer. It rechecks the live request, then saves the same permission. */
  save?: () => void;
  current?: () => boolean;
}

type Offers = { [Offer in RememberOffer as Offer["kind"]]: Offer };
interface SavedConsent<Offer> {
  commit: (uid: string, offer: Offer, evidence: ConsentEvidence) => boolean | Promise<boolean>;
  /** Must use the same predicate as the gate that would otherwise ask again. */
  isCovered: (uid: string, offer: Offer, evidence: ConsentEvidence) => boolean;
}

const grantsConsent: SavedConsent<Offers["standing"] | Offers["sensitive"]> = {
  commit: (uid, { trust }, { grants }) => saveStandingGrants(uid, grants ?? [], trust),
  isCovered: (uid, { trust }, { grants, target, scheduled }) => {
    // A mixed batch is shown under "composio", so the grants name the owner.
    const conn = user(uid).connections.find(c => c.app === grants?.[0]?.app);
    return !!conn && !!grants?.length && (!trust || disclosureTrusted(user(uid), trust, target, scheduled)) && grants.every(g => g.app === conn.app && (g.sensitive
      ? sensitiveDecision(conn, g.accountId, [g.sensitive]).allowed
      : changeAllowedWithoutReview(conn, g.kind, g.accountId)));
  },
};

const accountConsent: SavedConsent<Offers["account-read-auto"] | Offers["attachment-storage"]> = {
  commit: (uid, offer, { account, save, scheduled }) => {
    const { connections } = user(uid);
    const conn = connections.find(c => c.app === offer.app);
    if (!conn || !account) return false;
    if (save) save();
    else {
      saveAccountConsent(conn, account);
      if (scheduled && offer.kind === "account-read-auto") setScheduledReadChoice(user(uid), conn.app, "inherit", false);
      emit(uid, { type: "connections", connections });
    }
    return true;
  },
  isCovered: (uid, offer, { account }) => {
    const conn = user(uid).connections.find(c => c.app === offer.app);
    return !!conn && !!account && accountConsentSaved(conn, account);
  },
};

/** One entry per reusable offer. A new offer kind does not compile without both halves. */
export const SAVED_CONSENTS: { readonly [Kind in keyof Offers]: SavedConsent<Offers[Kind]> } = {
  standing: grantsConsent,
  sensitive: grantsConsent,
  "account-read-auto": accountConsent,
  "attachment-storage": accountConsent,
  "disclosure-trust": {
    commit: (uid, { target }, evidence) => applyDisclosureTrust(uid, target, evidence.target, evidence.current),
    isCovered: (uid, { target }, evidence) => disclosureTrusted(user(uid), target, evidence.target, evidence.scheduled),
  },
  "plugin-read-auto": {
    commit: (uid, { target }, { scheduled }) => {
      setPluginReadPolicy(uid, target.pluginId, "allow", target.policyKey);
      if (scheduled) setScheduledReadChoice(user(uid), target.pluginId, "inherit", false);
      return true;
    },
    isCovered: (uid, { target }, { scheduled }) => effectivePluginRead(uid, target.pluginId, target.policyKey, scheduled) === "allow",
  },
  "health-read-auto": {
    commit: (uid, { target }) => {
      if (!hasActiveExtension(uid, target.provider) || (target.scheduled && !canScheduleConnector(user(uid), target.provider))) return false;
      setHealthReadPolicies(uid, target.provider, target.scheduled ? { scheduledReadPolicy: "allow" } : { readPolicy: "allow" });
      return true;
    },
    isCovered: (uid, { target }) => effectiveHealthReadPolicy(uid, target.provider, { scheduled: target.scheduled }) === "allow",
  },
  "folder-write": {
    commit: (uid, _offer, evidence) => {
      if (!evidence.folder) return false;
      evidence.folder = rememberFolderWrite(uid, evidence.folder, evidence.scheduled);
      return true;
    },
    isCovered: (uid, _offer, { folder, scheduled }) => !!folder && folderWriteAllowed(uid, folder, scheduled),
  },
  "model-disclosure": {
    commit: (uid, { scope }, { modelProvider, save }) => {
      if (!modelProvider) return false;
      if (save) save();
      else if (scope === "sensitive") setModelDisclosureSensitive(uid, "trust", modelProvider);
      else if (scope === "images") setModelDisclosureImages(uid, "allow", modelProvider);
      else setModelDisclosureCategories(uid, scope, "allow", modelProvider);
      return true;
    },
    isCovered: (uid, { scope }, { modelProvider }) => {
      const rules = modelDisclosureRules(user(uid), modelProvider);
      if (scope === "images") return rules.images === "allow";
      return scope === "sensitive" ? rules.sensitive === "trust" : scope.length > 0 && scope.every(c => rules[c] === "allow");
    },
  },
  "browser-site": {
    commit: async (uid, { site }) => {
      await changeBrowserSite(uid, site, true);
      return true;
    },
    isCovered: (uid, { site }) => browserSiteGranted(uid, site.origin, site.permission),
  },
  "web-scope": {
    // The broker commits the signed choice before releasing the waiter. Only confirm it here.
    commit: (_uid, { primary, alternatives }, { web }) => !!web && [primary, ...alternatives].some(p => sameWebPermission(p, web)),
    isCovered: (uid, _offer, { web }) => !!web && !!user(uid).settings.webPermissions?.some(p => sameWebPermission(p, web)),
  },
  "other-app-chat": {
    commit: (uid, { target }, { chatGrant }) => !!chatGrant && saveOtherAppChatGrant(uid, target.id, chatGrant),
    isCovered: (uid, _offer, { chatGrant }) => !!chatGrant &&
      !!user(uid).chats.find(c => c.id === chatGrant.chatId)?.readGrants?.includes(chatGrant.key),
  },
};

export function consentCovered<Kind extends keyof Offers>(uid: string, kind: Kind, offer: Offers[Kind], evidence: ConsentEvidence): boolean {
  return SAVED_CONSENTS[kind].isCovered(uid, offer, evidence);
}

/** The only path from an "always" choice to a saved permission. True means the next matching call will not
 * ask for this permission again. A write its own gate would not honour is never reported as saved. */
export async function commitConsent<Kind extends keyof Offers>(uid: string, kind: Kind, offer: Offers[Kind], evidence: ConsentEvidence): Promise<boolean> {
  return await SAVED_CONSENTS[kind].commit(uid, offer, evidence) && consentCovered(uid, kind, offer, evidence);
}

// Disclosure trust settings for the anonymous Shopify Shop MCP plugin.
// No account credentials are stored; trust is bound strictly to `https://mcp.shop.com`.
import { commitPluginSettings, publishExtensions, type PluginDisclosureHooks } from "../../server/core/plugins.ts";
import { permissionRevision } from "../../server/security/permission-revision.ts";
import { emit, user } from "../../server/store/db.ts";
import type { DisclosurePolicy } from "../../shared/types.ts";
import type { ShopStatus } from "./types.ts";

export const SHOP_TARGET = "https://mcp.shop.com";

export function currentShopDisclosurePolicy(userId: string): DisclosurePolicy {
  const bucket = user(userId).pluginSettings.shop;
  return bucket?.disclosurePolicy === "trust" && bucket.disclosureTrustEnrollment === SHOP_TARGET ? "trust" : "ask";
}

export function shopDispatchPolicy(userId: string): string {
  const bucket = user(userId).pluginSettings.shop;
  return JSON.stringify([
    currentShopDisclosurePolicy(userId),
    bucket?.disclosureTrustEnrollment ?? null,
    bucket ? permissionRevision(bucket) : 0,
  ]);
}

export function shopStatus(userId: string): ShopStatus {
  return {
    disclosurePolicy: currentShopDisclosurePolicy(userId),
  };
}

export function setShopDisclosurePolicy(userId: string, policy: DisclosurePolicy): ShopStatus {
  const bucket = user(userId).pluginSettings.shop;
  const nextEnrollment = policy === "trust" ? SHOP_TARGET : undefined;
  const prevPolicy = currentShopDisclosurePolicy(userId);
  const changed = prevPolicy !== policy || bucket?.disclosureTrustEnrollment !== nextEnrollment;
  const next = policy === "trust"
    ? { disclosurePolicy: "trust", disclosureTrustEnrollment: SHOP_TARGET }
    : { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined };
  commitPluginSettings(
    userId,
    "shop",
    next,
    policy === "ask" ? next : {},
    { invalidate: changed },
  );
  emit(userId, { type: "settings", settings: user(userId).settings });
  publishExtensions(userId);
  return shopStatus(userId);
}

export const shopDisclosureHooks: PluginDisclosureHooks = {
  isTrusted: (state, reviewedTarget) =>
    state.pluginSettings.shop?.disclosurePolicy === "trust" &&
    state.pluginSettings.shop?.disclosureTrustEnrollment === SHOP_TARGET &&
    (!reviewedTarget || reviewedTarget === SHOP_TARGET),
  applyTrust: async (userId, reviewedTarget, current) => {
    if ((current && !current()) || (reviewedTarget && reviewedTarget !== SHOP_TARGET)) return;
    setShopDisclosurePolicy(userId, "trust");
  },
};

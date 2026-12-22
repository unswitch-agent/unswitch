// The vault decides what a saved permission covers. The runtime keeps a copy for its own, narrower checks.
import type { ReadReceipt } from "../../shared/dispatch-permissions.ts";
import { applyChangeReceipt } from "../engine/remember.ts";
import { widenPermission } from "../security/permission-revision.ts";
import { changeBrowserSite } from "../store/browser-sites.ts";
import { emit, user } from "../store/db.ts";
import { setHealthReadPolicies } from "./health-consent.ts";
import { setPluginReadPolicy } from "./plugin-consent.ts";
import { applyReadReceipt } from "./read-policy.ts";

/** Bring the runtime's copy in line with a choice the vault has just saved or removed. */
export async function applyPermissionReceipt(uid: string, receipt: ReadReceipt, allow: boolean): Promise<void> {
  const state = user(uid);
  const apply = <T>(save: () => T) => allow ? widenPermission(save) : save();
  if ("changes" in receipt) {
    apply(() => applyChangeReceipt(uid, receipt, allow));
  } else if ("fingerprint" in receipt) {
    const conn = state.connections.find(c => c.app === receipt.app);
    if (conn && apply(() => applyReadReceipt(conn, receipt, allow))) emit(uid, { type: "connections", connections: state.connections });
  } else if (receipt.app === "browser") {
    await apply(() => changeBrowserSite(uid, { origin: receipt.origin, permission: receipt.permission }, allow));
  } else if (receipt.app === "openbudget") {
    if (state.pluginSettings.openbudget?.enrollment === receipt.enrollment) {
      apply(() => setPluginReadPolicy(uid, "openbudget", allow ? "allow" : "each", receipt.policyKey));
    }
  } else if (state.pluginSettings[receipt.app]) {
    const { app } = receipt;
    apply(() => setHealthReadPolicies(uid, app, { readPolicy: allow ? "allow" : "chat" }));
  }
}

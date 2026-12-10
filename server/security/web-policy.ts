// Evaluated in the trusted controller before DNS, immediately before dispatch,
// and independently for every proposed redirect.
import { installedWebTargets } from "../../shared/web-policy.ts";
import { user } from "../store/db.ts";
import { evaluateWebRules, matchingWebRules, webRuleURL } from "./web-policy-eval.ts";
export { evaluateWebRules, matchingWebRules, webRuleURL };

export function decideWebDestination(userId: string, rawUrl: string, method: string):
  { decision: "allow" | "review" } | { decision: "deny"; reason: string; source: "connector" | "user-rule" } {
  const { settings, connections } = user(userId);
  return evaluateWebRules(rawUrl, method, settings.webRules ?? [], installedWebTargets(connections), settings.removedConnectorWebRules ?? []);
}

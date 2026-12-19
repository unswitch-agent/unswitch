// Pure Web Policy rule evaluation shared by broker and runtime without importing `server/store/db.ts`.
import type { WebRule } from "../../shared/web-policy.ts";
import type { Connection } from "../../shared/types.ts";
import { httpTarget } from "../../shared/http-target.ts";
import { wasmEvaluateWebRules } from "./policy-kernel.mjs";

export function webRuleURL(value: string): URL {
  const url = httpTarget(value);
  if (!url) throw new Error("Expected an HTTP or HTTPS address without credentials.");
  return url;
}

export function matchingWebRules(url: URL, method: string, rules: readonly WebRule[]): WebRule[] {
  const access = method === "GET" || method === "HEAD" ? "read" : "write";
  return rules.filter(rule => rule.access === access && rule.target === (rule.scope === "site" ? url.origin : url.href));
}

export function evaluateWebRules(
  rawUrl: string,
  method: string,
  rules: readonly WebRule[],
  services: readonly { app: Connection["app"]; target: string; name: string }[],
  removed: readonly string[],
): { decision: "allow" | "review" } | { decision: "deny"; reason: string; source: "connector" | "user-rule" } {
  const url = webRuleURL(rawUrl);
  return wasmEvaluateWebRules({
    origin: url.origin,
    href: url.href,
    hostname: url.hostname,
    pathname: url.pathname,
    method,
    rules: rules.map(({ target, scope, access, decision }) => ({ target, scope, access, decision })),
    services: services.map(({ app, target, name }) => ({ app, target, name })),
    removed,
  });
}

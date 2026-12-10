// Pure Web Policy rule evaluation shared by broker and runtime without importing `server/store/db.ts`.
import type { WebRule } from "../../shared/web-policy.ts";
import type { Connection } from "../../shared/types.ts";
import { httpTarget } from "../../shared/http-target.ts";

export function webRuleURL(value: string): URL {
  const url = httpTarget(value);
  if (!url) throw new Error("Expected an HTTP or HTTPS address without credentials.");
  return url;
}

function matchesHostPattern(hostname: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    return hostname === pattern.slice(2) || hostname.endsWith(pattern.slice(1));
  }
  if (pattern.includes("*")) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[a-z0-9-]*");
    return new RegExp(`^${escaped}$`, "i").test(hostname);
  }
  return hostname === pattern;
}

function matchesService(url: URL, target: string): boolean {
  const [host = "", ...parts] = target.split("/");
  if (!matchesHostPattern(url.hostname, host)) return false;
  if (!parts.length) return true;
  if (/%(?:25|2e|2f|3f|5c)|;|\/\//i.test(url.pathname)) return true;
  let segments: string[];
  try { segments = decodeURIComponent(url.pathname).toLowerCase().split("/").filter(Boolean); }
  catch { return true; }
  if (parts[0] === "**") {
    const targetSeg = (parts[1] ?? "").toLowerCase();
    return segments.some(segment => (segment.split("(")[0] ?? "").split(".").at(-1) === targetSeg);
  }
  const matchesPrefix = (segs: string[]) => parts.every((part, i) => segs[i] === part.toLowerCase());
  if (matchesPrefix(segments)) return true;
  let stripped = segments;
  if (stripped[0] === "a" && stripped[1]) stripped = stripped.slice(2);
  if (stripped[0] === "u" && /^\d+$/.test(stripped[1] ?? "")) stripped = stripped.slice(2);
  return stripped !== segments && matchesPrefix(stripped);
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
  for (const service of services) {
    if (removed.includes(service.app + ":" + service.target)) continue;
    if (matchesService(url, service.target)) {
      return { decision: "deny", reason: "Use the " + service.name + " connector for this destination.", source: "connector" };
    }
  }
  const applied = matchingWebRules(url, method, rules);
  if (applied.some(r => r.decision === "deny")) return { decision: "deny", reason: "Web Policies blocks this destination.", source: "user-rule" };
  return { decision: applied.length ? "allow" : "review" };
}

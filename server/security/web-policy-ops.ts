// Single source of truth for Web Policy and Web Permission validation, mutation, and authorization.
// Shared identically by the Vault Broker supervisor and runtime HTTP routes/tools.
import { createHash } from "node:crypto";
import { httpTarget } from "../../shared/http-target.ts";
import {
  DISCLOSURE_POLICIES,
  ownsWebPermission,
  isBuiltInConnector,
  type Settings,
  type AppId,
  type BuiltInConnectorId,
  type DisclosurePolicy,
  type WebPermission,
} from "../../shared/types.ts";
import { connectorWebTargets, type WebRule } from "../../shared/web-policy.ts";
import { showInvisible } from "../connectors/review-card.ts";
import type { WebAction } from "../egress/request.ts";
import { evaluateWebRules, webRuleURL } from "./web-policy-eval.ts";

export const MAX_WEB_PERMISSION_ENTRIES = 512;

export function exactWebPermission(
  kind: "query" | "page",
  target: string,
): Extract<WebPermission, { kind: "page" | "query" }> {
  return { kind, value: createHash("sha256").update(target).digest("hex") };
}

export function sameWebPermission(a: WebPermission, b: WebPermission): boolean {
  return a.kind === b.kind && ("value" in b ? "value" in a && a.value === b.value : !("value" in a));
}

export function webScopes(action: WebAction): WebPermission[] {
  const url = action.requests[0]?.url;
  if (!url) return [];
  if (action.operation === "web_fetch") {
    return [exactWebPermission("page", url), { kind: "domain", value: new URL(url).origin }];
  }
  if (action.operation === "web_search") {
    return [exactWebPermission("query", action.query!), { kind: "searches" }];
  }
  return [];
}

export function allowsWebScopes(action: WebAction, scopes: readonly WebPermission[]): boolean {
  return webScopes(action).some(scope => scopes.some(saved => sameWebPermission(saved, scope)));
}

export function evaluateWebAction(
  action: WebAction,
  rules: readonly WebRule[],
  services: readonly { app: AppId; target: string; name: string }[],
  removed: readonly string[],
  scopes: readonly WebPermission[],
): { outcome: "deny"; reason: string } | { outcome: "allow" | "review" } {
  let allAllowed = true;
  for (const request of action.requests) {
    const decision = evaluateWebRules(request.url, request.method, rules, services, removed);
    if (decision.decision === "deny") return { outcome: "deny", reason: decision.reason };
    if (decision.decision !== "allow") allAllowed = false;
  }
  // Custom HTTP requests (`web_request`) are always one-time reviewed.
  if (action.operation === "web_request") return { outcome: "review" };
  return { outcome: allAllowed || allowsWebScopes(action, scopes) ? "allow" : "review" };
}

export function applyWebScopeChange(
  currentScopes: readonly WebPermission[],
  permission: WebPermission,
  allow: boolean,
): { ok: true; nextScopes: WebPermission[]; changed: boolean } | { ok: false; error: string } {
  const existing = currentScopes.some(saved => sameWebPermission(saved, permission));
  if (allow && !existing && currentScopes.length >= MAX_WEB_PERMISSION_ENTRIES) {
    return {
      ok: false,
      error: `You can save at most ${MAX_WEB_PERMISSION_ENTRIES} web permissions. Remove an older one first.`,
    };
  }
  if (existing === allow) return { ok: true, nextScopes: [...currentScopes], changed: false };
  const nextScopes = allow
    ? [...currentScopes, permission]
    : currentScopes.filter(saved => !sameWebPermission(saved, permission));
  return { ok: true, nextScopes, changed: true };
}

export function applyWebDisclosureChange(
  current: Partial<Record<BuiltInConnectorId, DisclosurePolicy>> | undefined,
  connector: BuiltInConnectorId,
  policy: DisclosurePolicy,
): { next: Partial<Record<BuiltInConnectorId, DisclosurePolicy>> | undefined; changed: boolean } {
  const prev: DisclosurePolicy = current?.[connector] === "trust" ? "trust" : "ask";
  const next: Partial<Record<BuiltInConnectorId, DisclosurePolicy>> = { ...current };
  if (policy === "trust") next[connector] = "trust";
  else delete next[connector];
  const compacted = Object.keys(next).length > 0 ? next : undefined;
  return { next: compacted, changed: prev !== policy };
}

export function parseWebDisclosureChange(
  body: Record<string, unknown>,
): { ok: true; policy: DisclosurePolicy } | { ok: false; error: string } | null {
  if (!("disclosurePolicy" in body)) return null;
  if (Object.keys(body).some((k) => k !== "disclosurePolicy")) {
    return { ok: false, error: "Update sensitive data trust separately from web scopes." };
  }
  const value = body.disclosurePolicy;
  if (typeof value !== "string" || !(DISCLOSURE_POLICIES as readonly string[]).includes(value)) {
    return { ok: false, error: "Choose ask or trust for sensitive data checks." };
  }
  return { ok: true, policy: value as DisclosurePolicy };
}

export type ParsedWebPermissionChange =
  | { ok: true; nextScopes: WebPermission[]; permission?: WebPermission; allow: boolean; display?: string; changed: boolean }
  | { ok: false; error: string };

export function parseWebPermissionChange(
  connector: BuiltInConnectorId,
  body: Record<string, unknown>,
  currentScopes: readonly WebPermission[],
): ParsedWebPermissionChange {
  if (typeof body.kind !== "string" || !ownsWebPermission(connector, body.kind) || typeof body.allow !== "boolean") {
    return { ok: false, error: "Choose a permission offered by this connector." };
  }
  const kind = body.kind as WebPermission["kind"];
  let permission: WebPermission;
  let display: string | undefined;

  if (kind === "searches") {
    permission = { kind };
  } else if (!body.allow) {
    const saved = currentScopes.find(p => p.kind === kind && "value" in p && p.value === body.value);
    if (!saved) return { ok: true, nextScopes: [...currentScopes], allow: false, changed: false };
    permission = saved;
  } else {
    const input = typeof body.value === "string" ? body.value.trim() : "";
    if (!input || input.length > 8192) {
      return { ok: false, error: "Enter a search or address up to 8192 characters." };
    }
    if (kind === "query") {
      permission = exactWebPermission("query", input);
      display = showInvisible(input);
    } else {
      const url = httpTarget(input.includes("://") ? input : "https://" + input);
      if (!url) return { ok: false, error: "Enter an HTTP or HTTPS address without credentials." };
      if (kind === "page") {
        permission = exactWebPermission("page", url.href);
        display = url.href;
      } else if (kind === "domain" && url.pathname === "/" && !url.search) {
        permission = { kind: "domain", value: url.origin };
      } else {
        return { ok: false, error: "Enter the site origin without a path or query string." };
      }
    }
  }

  const applied = applyWebScopeChange(currentScopes, permission, body.allow);
  if (!applied.ok) return applied;
  return { ok: true, nextScopes: applied.nextScopes, permission, allow: body.allow, display, changed: applied.changed };
}

export type ParsedWebPolicyChange =
  | { ok: true; kind: "connector"; nextRemoved: string[] }
  | { ok: true; kind: "rule"; nextRules: WebRule[] }
  | { ok: false; error: string };

export function parseWebPolicyChange(
  body: Record<string, unknown>,
  currentRules: readonly WebRule[],
  installedApps: ReadonlySet<AppId>,
  currentRemoved: readonly string[],
): ParsedWebPolicyChange {
  if (typeof body.remove !== "boolean" || typeof body.target !== "string" || body.target.length > 8192) {
    return { ok: false, error: "Invalid web policy." };
  }
  if (body.app !== undefined) {
    if (typeof body.app !== "string" || !Object.hasOwn(connectorWebTargets, body.app)) {
      return { ok: false, error: "Unknown connector policy." };
    }
    const app = body.app as AppId;
    if (!installedApps.has(app) || !(connectorWebTargets[app] as readonly string[]).includes(body.target)) {
      return { ok: false, error: "Unknown connector policy." };
    }
    const id = app + ":" + body.target;
    const removed = new Set(currentRemoved);
    if (body.remove) removed.add(id);
    else removed.delete(id);
    return { ok: true, kind: "connector", nextRemoved: [...removed] };
  }

  const { access, scope, decision } = body;
  if (
    (access !== "read" && access !== "write") ||
    (scope !== "url" && scope !== "site") ||
    (decision !== "allow" && decision !== "deny")
  ) {
    return { ok: false, error: "Choose a destination, access and decision." };
  }
  let url: URL;
  try {
    url = webRuleURL(body.target);
  } catch {
    return { ok: false, error: "Enter a valid HTTP or HTTPS address." };
  }
  if (scope === "site" && (url.pathname !== "/" || url.search)) {
    return { ok: false, error: "Enter the site origin without a path or query." };
  }
  const target = scope === "site" ? url.origin : url.href;
  const rules = currentRules.filter(r => !(r.access === access && r.scope === scope && r.target === target));
  if (!body.remove) {
    if (rules.length >= MAX_WEB_PERMISSION_ENTRIES) {
      return {
        ok: false,
        error: `You can save at most ${MAX_WEB_PERMISSION_ENTRIES} web policy rules. Remove an older one first.`,
      };
    }
    rules.push({ access, scope, target, decision });
  }
  return { ok: true, kind: "rule", nextRules: rules };
}

export type WebPolicyState = Pick<Settings, "webRules" | "webPermissions" | "webDisclosure" | "removedConnectorWebRules">;
export type WebPolicyCommit = { state: WebPolicyState; revision: number; display?: { key: string; text: string } };
type PolicyEdit = { ok: true; changes: WebPolicyState; display?: WebPolicyCommit["display"] } | { ok: false; error: string };

/** Interprets the exact signed settings request against the policy owner's current state. */
export function webPolicyEdit(method: string, pathname: string, raw: string, state: WebPolicyState, installed: ReadonlySet<AppId>): PolicyEdit | undefined {
  const prefix = "/api/connections/built-in/";
  if (!pathname.startsWith(prefix)) return;
  const path = pathname.slice(prefix.length);
  if (method === "DELETE" && path === "saved") return raw === ""
    ? { ok: true, changes: { webPermissions: (state.webPermissions ?? []).filter(p => !("value" in p)) } }
    : { ok: false, error: "Expected an empty request body." };
  if (method !== "PATCH") return;
  let body;
  try { body = JSON.parse(raw); } catch { /* rejected below */ }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Expected a JSON object." };
  if (path === "web_fetch/policies") {
    const edit = parseWebPolicyChange(body, state.webRules ?? [], installed, state.removedConnectorWebRules ?? []);
    if (!edit.ok) return edit;
    return { ok: true, changes: edit.kind === "connector" ? { removedConnectorWebRules: edit.nextRemoved } : { webRules: edit.nextRules } };
  }
  const [id = "", kind] = path.split("/");
  if (!isBuiltInConnector(id) || kind !== "permissions" || path !== id + "/permissions") return;
  const disclosure = parseWebDisclosureChange(body);
  if (disclosure) {
    if (!disclosure.ok) return disclosure;
    return { ok: true, changes: { webDisclosure: applyWebDisclosureChange(state.webDisclosure, id, disclosure.policy).next } };
  }
  const edit = parseWebPermissionChange(id, body, state.webPermissions ?? []);
  if (!edit.ok) return edit;
  const p = edit.permission;
  return { ok: true, changes: { webPermissions: edit.nextScopes },
    display: edit.display && p && "value" in p ? { key: p.kind + ":" + p.value, text: edit.display } : undefined };
}

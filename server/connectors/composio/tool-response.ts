import type { Tool } from "@earendil-works/pi-mcp";
import type { AppId, SourceId } from "../../../shared/types.ts";
import { cleanAlias } from "../../../shared/format.ts";
import { asRecord } from "../../../shared/record.ts";
import { humanise, parseJson } from "../review-card.ts";
import { isComposioSignInUrl, matchDirectProviderOAuth } from "../../../shared/composio-signin.ts";
import { builtInToolkitApp, TOOLKIT, validToolkit } from "./toolkits.ts";

export { cleanAlias };
export { GOOGLE_OAUTH_APPS } from "../../../shared/composio-signin.ts";

export const STATUS_WORDS = /^(active|connected|enabled|success|already_active|already_connected|authorized|authenticated|ready|completed|no_?auth(_?required)?|not_?required|inactive|disconnected|not_connected|disabled|pending|initiated|expired|failed|error|revoked|needs?_?reauth|attention|invalid|ok)$/i;
export const PROFILE_KEYS = new Set(["current_user_info", "user_info", "userInfo", "user", "profile", "currentUserInfo"]);

export type SchemaProps = Record<string, { enum?: unknown[]; const?: unknown; anyOf?: { enum?: unknown[]; const?: unknown }[] }>;

export interface ConnectAppOptions {
  addAnother?: boolean;
  alias?: string;
  sessionId?: string;
}

export const cleanString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
};

export function extractJsonPayload(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const direct = parseJson(value);
  if (direct !== undefined) return direct;
  const first = value.indexOf("{");
  const last = value.lastIndexOf("}");
  if (first !== -1 && last > first) return parseJson(value.slice(first, last + 1));
  return undefined;
}

export function normalizeToolkitKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

export const propsOf = (tool: Tool): SchemaProps =>
  ((tool.inputSchema as { properties?: SchemaProps } | undefined)?.properties ?? {}) as SchemaProps;

/** Current Connect puts the action inside each toolkit. Its default is ADD, so
 * a status probe must explicitly request LIST and never guess an action. */
function toolkitItem(tool: Tool) {
  const items = asRecord(asRecord(propsOf(tool).toolkits)?.items);
  return items?.type === "object" ? asRecord(items.properties) as SchemaProps | undefined : undefined;
}

export function supportsToolkitAction(tool: Tool, action: "list" | "add"): boolean {
  const fields = toolkitItem(tool);
  return !!fields?.name && choices(fields.action).includes(action);
}

export function manageArgs(tool: Tool, toolkits: string[], options?: ConnectAppOptions): Record<string, unknown> {
  const properties = propsOf(tool);
  const args: Record<string, unknown> = {};
  if (options?.sessionId && "session_id" in properties && /^[\w-]{1,180}$/.test(options.sessionId)) args.session_id = options.sessionId;
  const alias = cleanAlias(options?.alias);
  const item = toolkitItem(tool);
  if (item) {
    if (!supportsToolkitAction(tool, "add")) return {};
    args.toolkits = toolkits.map(name => ({ name, action: "add", ...(alias && item.alias ? { alias } : {}) }));
    return args;
  }
  if ("toolkits" in properties) args.toolkits = toolkits;
  else if ("toolkit" in properties) args.toolkit = toolkits[0];
  else if ("apps" in properties) args.apps = toolkits;

  if (alias) {
    if ("alias" in properties) args.alias = alias;
    else if ("account_alias" in properties) args.account_alias = alias;
    else if ("connection_alias" in properties) args.connection_alias = alias;
    else if ("account" in properties) args.account = alias;
  }

  if (options?.addAnother) {
    // An app can still have working accounts. If no additive option exists,
    // let startConnectApp offer the provider dashboard instead of replacing them.
    if ("allow_multiple" in properties) args.allow_multiple = true;
    if ("allow_multiple_connections" in properties) args.allow_multiple_connections = true;
    if ("add_account" in properties) args.add_account = true;
    if ("force_new" in properties) args.force_new = true;
  }
  return args;
}

function choices(prop: SchemaProps[string] | undefined): string[] {
  if (!prop) return [];
  const all = [...(prop.enum ?? []), prop.const, ...(prop.anyOf ?? []).flatMap((x) => [...(x.enum ?? []), x.const])];
  return all.filter((v): v is string => typeof v === "string");
}

export function listArgsFor(tool: Tool, toolkits: string[]): Record<string, unknown> | null {
  const props = propsOf(tool);
  if (toolkitItem(tool)) {
    return supportsToolkitAction(tool, "list") ? { toolkits: toolkits.map(name => ({ name, action: "list" })) } : null;
  }
  // Reject actions like get_connect_link, which may initiate a new enrollment.
  const list = choices(props.action ?? props.operation ?? props.mode).find(v =>
    /^(?:list|status|get|check)(?:_?(?:connected_?accounts?|accounts?|connections?|connection_?status|status))?$/i.test(v));
  if (!list) return null;
  const key = props.action ? "action" : props.operation ? "operation" : "mode";
  return { [key]: list, ...manageArgs(tool, toolkits) };
}

const REDIRECT_URL_KEYS = new Set([
  "redirect_url",
  "redirectUrl",
  "auth_url",
  "authUrl",
  "oauth_url",
  "oauthUrl",
  "authorization_url",
  "authorizationUrl",
  "connect_url",
  "connectUrl",
  "connection_url",
  "connectionUrl",
  "sign_in_url",
  "signInUrl",
  "login_url",
  "loginUrl",
]);

export function connectionFlags(record: Record<string, unknown>): boolean[] {
  return [
    record.has_active_connection,
    record.hasActiveConnection,
    record.is_active,
    record.isActive,
    record.active,
    record.connected,
    record.is_connected,
    record.isConnected,
  ].filter((v): v is boolean => typeof v === "boolean");
}

function canonicalToolkit(raw: string) {
  const key = normalizeToolkitKey(raw);
  const app = builtInToolkitApp(raw) ?? builtInToolkitApp(key) ?? builtInToolkitApp(key.replaceAll("_", "-"));
  return app ? TOOLKIT[app]! : key;
}

const TOOLKIT_MAPS = new Set(["results", "toolkits", "toolkit_connection_statuses", "toolkitConnectionStatuses", "connection_statuses"]);
const STALE_CONSENT_STATUS = /^(?:already_)?(?:active|connected|authorized|authenticated|completed|expired|revoked|invalid|failed|error|inactive|disconnected|disabled)$/i;

/** Sign-in links inside a Composio result. Only Composio sign-in URLs or verified built-in OAuth authorize URLs calling back to Composio are offered. */
export function consentLinks(value: unknown, appNames: Map<AppId, string>, requested?: readonly string[]): { title: string; url: string; note?: string; app?: SourceId }[] {
  const found = new Map<string, { title: string; url: string; note?: string; app?: SourceId }>();
  const targets = requested && [...new Set(requested.map(canonicalToolkit))];
  const owners = new Map<string, string>();
  const visit = (node: unknown, hint?: string, fromRedirectKey = false, depth = 0, toolkitMap = false) => {
    if (depth > 12) return;
    // A requested sign-in requires a complete URL in the named result's own
    // redirect field. Neither a prose link nor a URL parameter proves ownership.
    if (targets && fromRedirectKey && (!hint || typeof node !== "string")) return;
    if (typeof node === "string") {
      if (!fromRedirectKey && (node.includes("{") || node.includes("["))) {
        const parsed = targets ? parseJson(node) : extractJsonPayload(node);
        if (parsed && typeof parsed === "object") {
          visit(parsed, hint, false, depth + 1, toolkitMap);
          return;
        }
      }
      if (targets && !fromRedirectKey) return;
      const normalized = node.replace(/\\\//g, "/");
      for (const match of normalized.matchAll(/https:\/\/[^\s"'<>)\]]+/g)) {
        const rawUrl = match[0].replace(/[.,;:!?]+$/, "");
        if (targets && rawUrl !== normalized.trim()) continue;
        let url: URL;
        try {
          url = new URL(rawUrl);
        } catch {
          continue;
        }
        const names = new Set([hint, ...url.searchParams.getAll("toolkit"), ...url.searchParams.getAll("toolkit_slug"), ...url.searchParams.getAll("toolkitSlug")]
          .filter((v): v is string => Boolean(v)).map(canonicalToolkit));
        if (names.size > 1) continue;
        const [owner] = names;
        const hintedApp = builtInToolkitApp(owner ?? "");
        let resolvedApp = hintedApp;
        if (!isComposioSignInUrl(url, fromRedirectKey, owner)) {
          // A Google or Microsoft authorize endpoint is shared by several apps.
          // Require a toolkit binding for it instead of inferring from the request.
          const direct = matchDirectProviderOAuth(url, owner ? hintedApp : undefined);
          if (!direct || (targets && (!hintedApp || direct.app !== hintedApp))) continue;
          resolvedApp = direct.app ?? hintedApp;
        }
        // Duplicate URLs in text cannot undo the binding supplied by a result row.
        const previous = owners.get(url.href);
        if (owner) owners.set(url.href, previous === undefined || previous === owner ? owner : "");
        const existing = found.get(url.href);
        const nextApp: SourceId = resolvedApp ?? "composio";
        if (!existing || (existing.app === "composio" && nextApp !== "composio")) {
          const name = resolvedApp ? appNames.get(resolvedApp) : hint ? humanise(hint) : undefined;
          found.set(url.href, {
            url: url.href,
            app: nextApp,
            title: name ? `Connect ${name}` : "Connect this app",
            note: "Opens the provider's own sign-in page. Come back here when you are done.",
          });
        }
      }
      return;
    }
    if (Array.isArray(node)) return node.forEach((n) => visit(n, hint, fromRedirectKey, depth + 1));
    if (node && typeof node === "object") {
      const record = node as Record<string, unknown>;
      const toolkitObj = asRecord(record.toolkit);
      const names = new Set([hint, record.toolkit, toolkitObj?.slug ?? toolkitObj?.name, record.toolkit_slug, record.toolkitSlug,
        record.app, record.app_name, record.appName, record.slug]
        .map(cleanString).filter((v): v is string => !!v).map(canonicalToolkit));
      if (names.size > 1) return;
      const statuses = [record.status, record.connection_status, record.connectionStatus, record.state].map(cleanString);
      if (targets && (record.successful === false || hasRealError(record.error) || connectionFlags(record).includes(true) ||
        statuses.some(status => status && STALE_CONSENT_STATUS.test(status)))) {
        return;
      }
      const [own] = names;
      for (const [key, child] of Object.entries(record)) {
        const redirect = REDIRECT_URL_KEYS.has(key);
        const bound = !redirect && ((toolkitMap && validToolkit(key.toLowerCase())) || builtInToolkitApp(key) || targets?.includes(canonicalToolkit(key)));
        // Only descend through provider envelopes and toolkit result maps.
        // Never inherit a toolkit into a profile, message or nested account.
        if (targets && !redirect && (own || (!bound && key !== "data" && !TOOLKIT_MAPS.has(key)))) continue;
        const next = bound ? canonicalToolkit(key) : own;
        if (bound && own && next !== own) continue;
        visit(child, next, redirect, depth + 1, TOOLKIT_MAPS.has(key));
      }
    }
  };
  visit(value);
  const links = [...found.values()];
  if (!targets) return links.slice(0, 4);
  return targets.flatMap(id => {
    const matches = links.filter(link => owners.get(link.url) === id);
    return matches.length === 1 ? matches : [];
  }).slice(0, 4);
}

export function hasRealError(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((item) => hasRealError(item));
  if (typeof value === "object") {
    const entries = Object.values(value as Record<string, unknown>);
    return entries.some((item) => hasRealError(item));
  }
  return true;
}

function extractRecordError(rec: Record<string, unknown> | undefined): string | undefined {
  if (!rec) return undefined;
  const errObj = asRecord(rec.error);
  const dataObj = asRecord(rec.data);
  const nestedDataErr = hasRealError(dataObj?.error) ? asRecord(dataObj?.error) : undefined;
  const msg = [
    typeof rec.error === "string" && rec.error.trim() ? rec.error : undefined,
    typeof errObj?.message === "string" && errObj.message.trim() ? errObj.message : undefined,
    typeof dataObj?.error === "string" && dataObj.error.trim() ? dataObj.error : undefined,
    typeof nestedDataErr?.message === "string" && nestedDataErr.message.trim() ? nestedDataErr.message : undefined,
    rec.successful === false && typeof rec.message === "string" && rec.message.trim() ? rec.message : undefined,
  ].find((s): s is string => typeof s === "string" && s.trim().length > 0);
  if (msg) return msg.trim().slice(0, 300);
  if (rec.successful === false || hasRealError(rec.error)) return "Composio could not connect that app.";
  return undefined;
}

export function extractResponseError(value: unknown): string | undefined {
  const rec = asRecord(extractJsonPayload(value));
  if (!rec) return undefined;
  const topErr = extractRecordError(rec);
  if (topErr) return topErr;
  const nestedContainers = [rec.results, asRecord(rec.data)?.results];
  for (const container of nestedContainers) {
    const items = Array.isArray(container) ? container : asRecord(container) ? Object.values(container as Record<string, unknown>) : [];
    for (const item of items) {
      const itemErr = extractRecordError(asRecord(item));
      if (itemErr) return itemErr;
    }
  }
  return undefined;
}

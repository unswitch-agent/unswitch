import type { Tool } from "@earendil-works/pi-mcp";
import type { AppId, SourceId } from "../../../shared/types.ts";
import { cleanAlias } from "../../../shared/format.ts";
import { asRecord } from "../../../shared/record.ts";
import { humanise, parseJson } from "../review-card.ts";
import { appForSlug } from "./toolkits.ts";

export { cleanAlias };

export const STATUS_WORDS = /^(active|connected|enabled|success|already_active|already_connected|authorized|authenticated|ready|completed|no_?auth(_?required)?|not_?required|inactive|disconnected|not_connected|disabled|pending|initiated|expired|failed|error|revoked|needs?_?reauth|attention|invalid|ok)$/i;
export const PROFILE_KEYS = new Set(["current_user_info", "user_info", "userInfo", "user", "profile", "currentUserInfo"]);

export type SchemaProps = Record<string, { enum?: unknown[]; const?: unknown; anyOf?: { enum?: unknown[]; const?: unknown }[] }>;

export interface ConnectAppOptions {
  addAnother?: boolean;
  reinitiate?: boolean;
  alias?: string;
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

export function manageArgs(tool: Tool, toolkits: string[], options?: ConnectAppOptions): Record<string, unknown> {
  const properties = propsOf(tool);
  const args: Record<string, unknown> = {};
  if ("toolkits" in properties) args.toolkits = toolkits;
  else if ("toolkit" in properties) args.toolkit = toolkits[0];
  else if ("apps" in properties) args.apps = toolkits;

  const alias = cleanAlias(options?.alias);
  if (alias) {
    if ("alias" in properties) args.alias = alias;
    else if ("account_alias" in properties) args.account_alias = alias;
    else if ("connection_alias" in properties) args.connection_alias = alias;
    else if ("account" in properties) args.account = alias;
  }

  if (options?.addAnother) {
    if ("allow_multiple" in properties) args.allow_multiple = true;
    if ("allow_multiple_connections" in properties) args.allow_multiple_connections = true;
    if ("add_account" in properties) args.add_account = true;
    if ("force_new" in properties) args.force_new = true;
    if ("reinitiate_all" in properties) args.reinitiate_all = true;
    else if ("reinitiate" in properties) args.reinitiate = true;
    else if ("force" in properties) args.force = true;
  } else if (options?.reinitiate) {
    if ("reinitiate_all" in properties) args.reinitiate_all = true;
    else if ("reinitiate" in properties) args.reinitiate = true;
    else if ("force" in properties) args.force = true;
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
  const list = choices(props.action ?? props.operation ?? props.mode).find((v) => /^(list|status|get|check)/i.test(v));
  if (!list) return null;
  const key = props.action ? "action" : props.operation ? "operation" : "mode";
  return { [key]: list, ...("toolkits" in props ? { toolkits } : "toolkit" in props && toolkits.length === 1 ? { toolkit: toolkits[0] } : {}) };
}

/** Sign-in links inside a Composio result. Only Composio's own domains are ever offered as buttons. */
export function consentLinks(value: unknown, appNames: Map<AppId, string>): { title: string; url: string; note?: string; app?: SourceId }[] {
  const found = new Map<string, { title: string; url: string; note?: string; app?: SourceId }>();
  const visit = (node: unknown, hint?: string) => {
    if (typeof node === "string") {
      for (const match of node.matchAll(/https:\/\/[^\s"'<>)\]]+/g)) {
        let url: URL;
        try {
          url = new URL(match[0]);
        } catch {
          continue;
        }
        if (url.hostname !== "composio.dev" && !url.hostname.endsWith(".composio.dev")) continue;
        if (!/link|auth|connect|redirect|oauth/i.test(url.pathname + url.search) && !/^\/(?:api\/v\d+\/)?s\/[a-zA-Z0-9_-]+/i.test(url.pathname)) continue;
        const app = hint ? appForSlug(hint, [hint.toLowerCase()]) : undefined;
        const name = app ? appNames.get(app) : hint ? humanise(hint) : undefined;
        found.set(url.href, {
          url: url.href,
          app: app ?? "composio",
          title: name ? `Connect ${name}` : "Connect this app",
          note: "Opens the provider's own sign-in page. Come back here when you are done.",
        });
      }
      return;
    }
    if (Array.isArray(node)) return node.forEach((n) => visit(n, hint));
    if (node && typeof node === "object") {
      const record = node as Record<string, unknown>;
      const toolkitObj = asRecord(record.toolkit);
      const own =
        cleanString(record.toolkit) ??
        cleanString(toolkitObj?.slug) ??
        cleanString(record.toolkit_slug) ??
        hint;
      for (const [key, child] of Object.entries(record)) {
        visit(child, child && typeof child === "object" && !Array.isArray(child) && /^[a-z_]+$/.test(key) && appForSlug(key, [key]) ? key : own);
      }
    }
  };
  visit(value);
  return [...found.values()].slice(0, 4);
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

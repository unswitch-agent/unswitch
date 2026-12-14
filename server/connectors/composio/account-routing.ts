import { message } from "../../../shared/messages.ts";
import { isRecord } from "../../../shared/record.ts";
import type { ConnectedAccount, Connection } from "../../../shared/types.ts";
import { COMPOSIO_ACCOUNT_ID_RE } from "../../../shared/attachment-storage.ts";

export type AccountSelector = "account" | "connected_account_id";
export { COMPOSIO_ACCOUNT_ID_RE };
export const OTHER_APP_ACCOUNT_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

type JsonRecord = Record<string, unknown>;

const MAX_SCHEMA_DEPTH = 8;

function resolveJsonPointer(root: unknown, ref: string): unknown {
  if (!ref.startsWith("#/") || !isRecord(root)) return undefined;
  const parts = ref.slice(2).split("/");
  if (!parts.length || (parts[0] !== "$defs" && parts[0] !== "definitions")) return undefined;
  let current: unknown = root;
  for (const rawPart of parts) {
    const part = rawPart.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!part || part === "__proto__" || part === "constructor" || part === "prototype") return undefined;
    if (!isRecord(current) || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

function resolveSchemaNode(root: unknown, raw: unknown, depth = 0, seen = new Set<string>()): JsonRecord | undefined {
  if (!isRecord(raw) || depth > MAX_SCHEMA_DEPTH) return undefined;
  const ref = raw.$ref;
  if (typeof ref === "string") {
    if (seen.has(ref)) return undefined;
    const target = resolveJsonPointer(root, ref);
    if (!target) return undefined;
    const nextSeen = new Set(seen);
    nextSeen.add(ref);
    return resolveSchemaNode(root, target, depth + 1, nextSeen);
  }
  return raw;
}

function collectCompositeSchemas(root: unknown, raw: unknown, depth = 0, seen = new Set<string>()): JsonRecord[] {
  const node = resolveSchemaNode(root, raw, depth, seen);
  if (!node || depth > MAX_SCHEMA_DEPTH) return [];
  const results: JsonRecord[] = [node];
  for (const key of ["allOf", "anyOf", "oneOf"] as const) {
    const list = node[key];
    if (!Array.isArray(list)) continue;
    for (const branch of list) {
      results.push(...collectCompositeSchemas(root, branch, depth + 1, seen));
    }
  }
  return results;
}

function isStringFieldSchema(root: unknown, raw: unknown, depth = 0, seen = new Set<string>()): boolean {
  if (!isRecord(raw) || depth > MAX_SCHEMA_DEPTH) return false;
  if (typeof raw.$ref === "string") {
    if (seen.has(raw.$ref)) return false;
    const target = resolveJsonPointer(root, raw.$ref);
    if (!target) return false;
    const nextSeen = new Set(seen);
    nextSeen.add(raw.$ref);
    return isStringFieldSchema(root, target, depth + 1, nextSeen);
  }
  if (raw.type === "string" || (Array.isArray(raw.type) && raw.type.includes("string"))) return true;
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = raw[key];
    if (Array.isArray(branches) && branches.some((branch) => isStringFieldSchema(root, branch, depth + 1, seen))) {
      return true;
    }
  }
  return false;
}

function itemPropertyMaps(inputSchema: unknown): Record<string, unknown>[] {
  const maps: Record<string, unknown>[] = [];
  for (const rootSchema of collectCompositeSchemas(inputSchema, inputSchema)) {
    const props = rootSchema.properties;
    if (!isRecord(props) || !props.tools) continue;
    for (const toolsBranch of collectCompositeSchemas(inputSchema, props.tools)) {
      const itemsRaw = toolsBranch.items;
      const candidates = Array.isArray(itemsRaw) ? itemsRaw : itemsRaw ? [itemsRaw] : [];
      for (const itemCandidate of candidates) {
        for (const itemBranch of collectCompositeSchemas(inputSchema, itemCandidate)) {
          if (isRecord(itemBranch.properties)) maps.push(itemBranch.properties);
        }
      }
    }
  }
  return maps;
}

/** The advertised per-operation selector must accept an account ID as a string. */
export function providerAccountSelector(inputSchema: unknown): AccountSelector | undefined {
  const propertyMaps = itemPropertyMaps(inputSchema);
  for (const selector of ["connected_account_id", "account"] as const) {
    if (propertyMaps.some((fields) => isStringFieldSchema(inputSchema, fields[selector]))) return selector;
  }
  return undefined;
}

/** An unavailable sibling must not turn the remaining account into an implicit default. */
export function hasMixedAccountStatus(conn?: Connection): boolean {
  return Boolean(conn?.connector !== "direct" && conn?.accounts?.some(a => a.status === "active") &&
    conn.accounts.some(a => a.status !== "active"));
}

export function activeAccounts(conn?: Connection, requested?: string) {
  const active = conn?.accounts?.filter(a => a.status === "active") ?? [];
  if (requested === undefined) return active;
  const ref = requested.trim().toLowerCase();
  if (!ref) return [];
  const matches = (a: ConnectedAccount) =>
    [a.id, a.composioId, a.alias, a.label, ...(a.providerAliases ?? [])].some(v => v?.toLowerCase() === ref);
  // A shared label or alias can still refer to the unavailable account.
  if (hasMixedAccountStatus(conn) && conn?.accounts?.some(a => a.status !== "active" && matches(a))) return [];
  return active.filter(matches);
}

/** Formats actionable, PII-free account ID guidance when a model omits or mismatches a built-in account selector. */
export function accountSelectorRefusal(
  kind: "missing" | "unmatched" | "ambiguous",
  conn: Connection | undefined,
  matches?: readonly { composioId?: string }[],
): { reason: string; retryable: boolean } {
  const appName = conn?.name ?? "this app";
  const active = activeAccounts(conn);
  const ids = (kind === "ambiguous" && matches ? matches : active)
    .map((a) => a.composioId)
    .filter((v): v is string => Boolean(v));
  const idList = ids.length ? ids.slice(0, 10).join(", ") : "";
  if (kind === "missing") {
    if (hasMixedAccountStatus(conn)) {
      return {
        retryable: ids.length > 0,
        reason: `Some ${appName} accounts are unavailable. Specify the intended active account explicitly. If unsure, refresh Connections and confirm the account with the user.${idList ? ` Active account IDs: ${idList}.` : ""}`,
      };
    }
    return {
      retryable: true,
      reason: `Multiple ${appName} accounts are connected. Specify which account to use.${idList ? ` Active account IDs: ${idList}.` : ""}`,
    };
  }
  if (kind === "ambiguous") {
    return {
      retryable: true,
      reason: `Multiple connected accounts matched. Specify the exact account ID.${idList ? ` Matching account IDs: ${idList}.` : ""}`,
    };
  }
  const listChoices = ids.length > 1 && !hasMixedAccountStatus(conn);
  return {
    retryable: listChoices,
    reason: `No active connected account matched. Refresh Connections to sync your ${appName} account ID. Do not switch accounts or drop the selector.${listChoices ? ` Active account IDs: ${idList}.` : ""}`,
  };
}

function routingError(locale: string): Error {
  return new Error(message(locale, "connector.account.notRoutable"));
}

/** Only the provider can bind delivery. A cached account count is never a routing capability. */
export function providerAccountRoute(
  conn: Connection | undefined,
  requested: string | undefined,
  selector: AccountSelector | null | undefined,
  locale = "en",
  otherAccountMap?: ReadonlyMap<string, string>,
) {
  if (!conn) {
    if (requested === undefined) return undefined;
    if (!requested || requested !== requested.trim()) throw routingError(locale);
    if (!selector) throw routingError(locale);
    if (selector === "connected_account_id") {
      const resolvedId = COMPOSIO_ACCOUNT_ID_RE.test(requested)
        ? requested
        : otherAccountMap?.get(requested.toLowerCase());
      if (resolvedId && COMPOSIO_ACCOUNT_ID_RE.test(resolvedId)) {
        return { selector, id: resolvedId, account: undefined };
      }
      throw routingError(locale);
    }
    if (COMPOSIO_ACCOUNT_ID_RE.test(requested) || OTHER_APP_ACCOUNT_ALIAS_RE.test(requested)) {
      return { selector, id: requested, account: undefined };
    }
    throw routingError(locale);
  }

  if (requested !== undefined && !requested.trim()) throw routingError(locale);
  if (!requested && hasMixedAccountStatus(conn)) throw new Error(message(locale, "connector.account.multiple"));
  const matches = activeAccounts(conn, requested);
  if (matches.length > 1) throw new Error(message(locale, "connector.account.multiple"));
  const account = matches[0];
  const id = account?.composioId;
  if (id && selector) return { selector, id, account };
  const namedAccount = account && !account.id.startsWith("default:");
  const missingActiveAccount = !account && conn.accounts?.length;
  if (id || requested || namedAccount || missingActiveAccount) {
    throw routingError(locale);
  }
  return undefined;
}

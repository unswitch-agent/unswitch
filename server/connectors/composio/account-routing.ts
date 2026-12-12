import { isRecord } from "../../../shared/record.ts";
import type { Connection } from "../../../shared/types.ts";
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

export function activeAccounts(conn?: Connection, requested?: string) {
  const active = conn?.accounts?.filter(a => a.status === "active") ?? [];
  const ref = requested?.trim().toLowerCase();
  return ref
    ? active.filter(a =>
        [a.id, a.composioId, a.alias, a.label, ...(a.providerAliases ?? [])].some(v => v?.toLowerCase() === ref),
      )
    : active;
}

/** Formats actionable, PII-free account ID guidance when a model omits or mismatches a built-in account selector. */
export function accountSelectorRefusal(
  kind: "missing" | "unmatched" | "ambiguous",
  conn: Connection | undefined,
  requested?: string,
  matches?: readonly { composioId?: string }[],
): { reason: string; retryable: boolean } {
  const appName = conn?.name ?? "this app";
  const active = activeAccounts(conn);
  const ids = (kind === "ambiguous" && matches ? matches : active)
    .map((a) => a.composioId)
    .filter((v): v is string => Boolean(v));
  const idList = ids.length ? ids.slice(0, 10).join(", ") : "";
  if (kind === "missing") {
    return {
      retryable: true,
      reason: `Multiple ${appName} accounts are connected. Specify which account to use.${idList ? ` Active account IDs: ${idList}.` : ""}`,
    };
  }
  if (kind === "ambiguous") {
    return {
      retryable: true,
      reason: `Multiple connected accounts matched “${requested ?? ""}”. Specify the exact account ID.${idList ? ` Matching account IDs: ${idList}.` : ""}`,
    };
  }
  if (active.length === 1 && ids.length === 1) {
    return {
      retryable: true,
      reason: `No active connected account matched “${requested ?? ""}”. Retry with account="${ids[0]}" or omit account, or refresh Connections.`,
    };
  }
  if (active.length === 1 && ids.length === 0 && active[0]?.id.startsWith("default:")) {
    return {
      retryable: true,
      reason: `No active connected account matched “${requested ?? ""}”. Omit the account parameter to use the default connected ${appName} account, or refresh Connections.`,
    };
  }
  if (ids.length > 0) {
    return {
      retryable: true,
      reason: `No active connected account matched “${requested ?? ""}”. Active account IDs: ${idList}. Refresh Connections if another account is missing.`,
    };
  }
  return {
    retryable: false,
    reason: `No active connected account matched “${requested ?? ""}”. Refresh Connections to sync your ${appName} account ID.`,
  };
}

function routingError(locale: string): Error {
  const pt = locale === "pt-BR";
  return new Error(
    pt
      ? "Esta conexão não pode selecionar a conta indicada. Use uma conexão que permita selecionar a conta ou abra o aplicativo do provedor."
      : "This connection cannot route the request to the named account. Use a connection with account selection or open the provider app.",
  );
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

  const matches = activeAccounts(conn, requested);
  const pt = locale === "pt-BR";
  if (matches.length > 1) throw new Error(pt ? "Há várias contas. Escolha uma conta conectada específica."
    : "Multiple accounts match. Choose a specific connected account.");
  const account = matches[0];
  const id = account?.composioId;
  if (id && selector) return { selector, id, account };
  const namedAccount = account && !account.id.startsWith("default:");
  const missingActiveAccount = !account && conn?.accounts?.some(a => a.composioId);
  if (id || requested || namedAccount || missingActiveAccount) {
    throw routingError(locale);
  }
  return undefined;
}

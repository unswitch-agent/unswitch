import { message, translator } from "../../../shared/messages.ts";
import type { AppId, ComposioAppCandidate, ComposioAppLookupResult, OtherApp } from "../../../shared/types.ts";
import { asRecord } from "../../../shared/record.ts";
import type { ToolSpec } from "../../core/tools.ts";
import { wrapUntrusted } from "../../security/untrusted-text.ts";
import { LOCAL_USER, save, user } from "../../store/db.ts";
import { appearsAsUserPhrase, TOOLKIT } from "../access.ts";
import { buildReadDisclosure, humanise } from "../review-card.ts";
import { callComposioTool } from "./client.ts";
import { connectSignedIn } from "./oauth.ts";
import { isComposioDisclosureTrusted } from "./policy.ts";
import { capComposioText } from "./payload.ts";
import { extractJsonPayload, hasRealError, observeOtherAppConnections, parseOtherAppRecordStatus } from "./status.ts";
import { formatOtherAppName } from "../../../shared/format.ts";
import { appForSlug, isBuiltInToolkit, toolkitForAction, toolkitPermissionScopes, validToolkit } from "./toolkits.ts";

function formatToolkitDisplayName(slug: string): string {
  return formatOtherAppName(slug) || humanise(slug);
}

const BUILT_IN_EXACT_ALIASES: Partial<Record<AppId, string[]>> = {
  gmail: ["gmail", "google mail"],
  "google-calendar": ["google-calendar", "googlecalendar", "google calendar", "gcal", "google cal"],
  "google-docs": ["google-docs", "googledocs", "google docs", "google doc", "gdocs"],
  "google-sheets": ["google-sheets", "googlesheets", "google sheets", "google sheet", "gsheets"],
  "google-slides": ["google-slides", "googleslides", "google slides", "google slide", "gslides"],
  "google-drive": ["google-drive", "googledrive", "google drive", "gdrive"],
  onedrive: ["onedrive", "one_drive", "one drive", "microsoft onedrive"],
  outlook: ["outlook", "microsoft outlook", "hotmail"],
  "icloud-mail": ["icloud-mail", "icloud mail", "apple mail"],
  "icloud-calendar": ["icloud-calendar", "icloud calendar"],
  "icloud-drive": ["icloud-drive", "icloud drive"],
  "proton-mail": ["proton-mail", "proton mail", "protonmail", "proton"],
  "imap-mail": ["imap-mail", "imap", "smtp", "imap smtp", "imap/smtp", "imap mail", "mail server"],
  dropbox: ["dropbox", "drop box"],
  "mac-calendar": ["mac-calendar", "mac calendar", "apple calendar", "calendar on my mac", "macos calendar", "eventkit"],
  "caldav-calendar": ["caldav-calendar", "caldav", "caldav calendar", "webdav", "webdav calendar", "calendar server", "fastmail calendar", "yahoo calendar", "nextcloud calendar"],
  "yahoo-mail": ["yahoo-mail", "yahoo mail", "yahoo"],
  slack: ["slack"],
  "google-meet": ["meet", "gmeet"],
  "microsoft-teams": ["teams", "ms teams"],
  zoom: ["zoom meetings"],
  notion: ["notion"],
};

const CORE_FILLER_TOKENS = new Set(["app", "api", "integration", "integrations", "connector", "connectors", "mcp", "tool", "tools", "com", "io", "ai", "co", "hq", "dev", "net", "org"]);

const cleanText = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
  return trimmed || undefined;
};

/** Validates and normalizes an app name or toolkit query before any local check or Composio lookup. */
export function normalizeAppLookupQuery(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (/[\r\n\t\u0000-\u001F\u007F]/.test(raw)) return null;
  const cleaned = raw.trim().replace(/ +/g, " ");
  if (!cleaned || cleaned.length > 40) return null;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,39}$/.test(cleaned)) return null;
  if (/\d{5,}/.test(cleaned)) return null;
  return cleaned;
}

function queryKeys(cleanQuery: string) {
  const lower = cleanQuery.toLowerCase();
  const underscored = lower.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const compact = underscored.replace(/_/g, "");
  const tokens = underscored.split("_").filter(Boolean);
  const core = tokens.filter((t) => !CORE_FILLER_TOKENS.has(t));
  const coreTokens = core.length > 0 ? core : tokens;
  return { lower, underscored, compact, tokens, coreTokens };
}

function isExactBuiltInQuery(cleanQuery: string, app: AppId, name: string): boolean {
  const { lower, compact, underscored } = queryKeys(cleanQuery);
  const aliases = BUILT_IN_EXACT_ALIASES[app] ?? [];
  const candidates = new Set<string>([
    app.toLowerCase(),
    name.toLowerCase(),
    ...(TOOLKIT[app] ? [TOOLKIT[app]!] : []),
    ...aliases,
  ]);
  for (const item of candidates) {
    const itemCompact = item.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const itemUnderscored = item.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    if (lower === item.toLowerCase() || (compact && compact === itemCompact) || (underscored && underscored === itemUnderscored)) {
      return true;
    }
  }
  return false;
}

/** Matches built-in Unswitch connectors locally with zero network calls. */
export function matchBuiltInConnectors(userId: string, cleanQuery: string): ComposioAppCandidate[] {
  const state = user(userId);
  const { lower, compact, underscored, coreTokens } = queryKeys(cleanQuery);
  const matches: ComposioAppCandidate[] = [];
  for (const conn of state.connections) {
    if (conn.uninstalled) continue;
    const aliases = [conn.app, conn.name, TOOLKIT[conn.app], ...(BUILT_IN_EXACT_ALIASES[conn.app] ?? [])]
      .filter((v): v is string => typeof v === "string");
    const exact = isExactBuiltInQuery(cleanQuery, conn.app, conn.name);
    const partial = exact || aliases.some((alias) => {
      const aLower = alias.toLowerCase();
      const aCompact = aLower.replace(/[^a-z0-9]+/g, "");
      const aTokens = aLower.split(/[^a-z0-9]+/).filter(Boolean);
      if (lower.length >= 3 && (aLower === lower || aCompact === compact)) return true;
      if (underscored.length >= 3 && aTokens.includes(underscored)) return true;
      return coreTokens.length > 0 && coreTokens.every((tok) => tok.length >= 2 && aTokens.includes(tok));
    });
    if (partial) {
      matches.push({
        id: conn.app,
        name: conn.name,
        builtInApp: conn.app,
        connected: conn.state === "ready",
      });
    }
  }
  return matches.sort((a, b) => Number(isExactBuiltInQuery(cleanQuery, b.builtInApp!, b.name)) - Number(isExactBuiltInQuery(cleanQuery, a.builtInApp!, a.name)));
}

function hasExactBuiltInMatch(cleanQuery: string, candidates: readonly ComposioAppCandidate[]): boolean {
  return candidates.some((c) => c.builtInApp && isExactBuiltInQuery(cleanQuery, c.builtInApp, c.name));
}

/** Checks preconfigured `off` restrictions in Other apps BEFORE any remote lookup. */
export function findTurnedOffOtherApp(userId: string, cleanQuery: string): OtherApp | undefined {
  const state = user(userId);
  const { lower, underscored, compact } = queryKeys(cleanQuery);
  const syntheticSlug = underscored ? `${underscored.toUpperCase()}_CHECK` : "";
  const scopes = syntheticSlug ? toolkitPermissionScopes(syntheticSlug, state.knownComposioToolkits, state.otherApps) : [];
  for (const entry of state.otherApps) {
    if (entry.access !== "off") continue;
    const entryCompact = entry.id.replace(/_/g, "");
    if (
      entry.id === underscored ||
      (compact && entryCompact === compact) ||
      entry.name.toLowerCase() === lower ||
      (underscored && (entry.id.startsWith(`${underscored}_`) || underscored.startsWith(`${entry.id}_`))) ||
      scopes.includes(`other:${entry.id}`)
    ) {
      return entry;
    }
  }
  return undefined;
}

function isOtherAppTurnedOff(otherApps: readonly OtherApp[], toolkitId: string): boolean {
  const lower = toolkitId.toLowerCase();
  return otherApps.some((entry) => entry.access === "off" && (entry.id === lower || lower.startsWith(`${entry.id}_`) || entry.id.startsWith(`${lower}_`)));
}

interface ParsedToolkitBucket {
  id: string;
  name: string;
  connected?: boolean;
  builtInApp?: AppId;
  tools: Set<string>;
}

function isStrongMatch(cleanQuery: string, id: string, name: string): { score: number } | null {
  const { lower, underscored, compact, coreTokens } = queryKeys(cleanQuery);
  const slug = id.toLowerCase();
  const slugCompact = slug.replace(/_/g, "");
  const slugTokens = slug.split("_").filter(Boolean);
  const nameLower = name.toLowerCase();
  const nameTokens = nameLower.split(/[^a-z0-9]+/).filter(Boolean);

  if (slug === underscored || slugCompact === compact || nameLower === lower) return { score: 4 };
  if (underscored.length >= 2 && (slug.startsWith(`${underscored}_`) || slug.endsWith(`_${underscored}`))) return { score: 3 };
  if (coreTokens.length > 0 && coreTokens.every((tok) => slugTokens.includes(tok) || nameTokens.includes(tok))) return { score: 2 };
  if (compact.length >= 3 && (slugCompact.startsWith(compact) || nameTokens.some((tok) => tok === compact || tok.startsWith(compact)))) {
    return { score: 1 };
  }
  return null;
}

function parseBoolStatus(rec: Record<string, unknown>): boolean | undefined {
  const own = parseOtherAppRecordStatus(rec);
  if (own === "active") return true;
  if (own === "inactive" || own === "needs-attention") return false;
  return undefined;
}

/** Parses Composio `COMPOSIO_SEARCH_TOOLS` output using only structured toolkit/schema fields. */
export function parseComposioAppSearch(
  cleanQuery: string,
  payload: unknown,
  userId: string,
): { matches: ComposioAppCandidate[]; related: ComposioAppCandidate[] } {
  const parsed = extractJsonPayload(payload);
  const root = asRecord(parsed);
  if (!root) return { matches: [], related: [] };
  if (root.successful === false && !root.data && !root.toolkit_connection_statuses && !root.tool_schemas && !root.results) {
    return { matches: [], related: [] };
  }

  const state = user(userId);
  const buckets = new Map<string, ParsedToolkitBucket>();
  let recordedNewToolkit = false;

  const ensureBucket = (rawSlug: string, displayName?: string, connected?: boolean): ParsedToolkitBucket | undefined => {
    const slug = rawSlug.trim().toLowerCase();
    if (!validToolkit(slug) || slug === "unknown" || slug === "composio") return undefined;
    if (slug === "composio_search") {
      const { lower } = queryKeys(cleanQuery);
      if (!lower.includes("composio") && !lower.includes("search")) return undefined;
    }

    const builtInApp = isBuiltInToolkit(slug) ? appForSlug(slug) : undefined;
    if (isBuiltInToolkit(slug) && !builtInApp) return undefined;

    if (!builtInApp && slug !== "composio_search") {
      const known = (state.knownComposioToolkits ??= []);
      if (known.length < 1024 && !known.includes(slug)) {
        known.push(slug);
        recordedNewToolkit = true;
      }
    }

    const key = builtInApp ?? slug;
    const conn = builtInApp ? state.connections.find((c) => c.app === builtInApp) : undefined;
    const existing = buckets.get(key);
    const resolvedName =
      conn?.name ??
      (displayName && displayName.toLowerCase() !== slug ? displayName : undefined) ??
      existing?.name ??
      formatToolkitDisplayName(slug);
    const bucket = existing ?? {
      id: key,
      name: resolvedName,
      connected: builtInApp ? conn?.state === "ready" : connected,
      ...(builtInApp ? { builtInApp } : {}),
      tools: new Set<string>(),
    };
    if (!builtInApp && connected !== undefined) {
      bucket.connected = bucket.connected === true || connected;
    }
    if (resolvedName && existing && existing.name === formatToolkitDisplayName(slug) && resolvedName !== existing.name) {
      bucket.name = resolvedName;
    }
    buckets.set(key, bucket);
    return bucket;
  };

  const inspectStatusItem = (item: unknown, keyHint?: string) => {
    if (typeof item === "string") {
      ensureBucket(item);
      return;
    }
    const rec = asRecord(item);
    if (!rec) return;
    if (rec.successful === false || hasRealError(rec.error)) return;
    const toolkitObj = asRecord(rec.toolkit);
    const slug = [
      rec.toolkit,
      toolkitObj?.slug,
      rec.toolkit_slug,
      rec.toolkitSlug,
      rec.slug,
      rec.app_name,
      rec.appName,
      rec.app,
      keyHint,
    ].find((v): v is string => typeof v === "string" && validToolkit(v.trim().toLowerCase()));
    if (!slug) return;
    const displayName = [
      toolkitObj?.name,
      rec.display_name,
      rec.displayName,
      rec.app_name,
      rec.appName,
      rec.name,
    ].map(cleanText).find((v): v is string => Boolean(v));
    ensureBucket(slug, displayName, parseBoolStatus(rec));
  };

  const inspectToolItem = (entryKey: string | undefined, rawVal: unknown) => {
    const rec = asRecord(rawVal);
    const toolkitObj = asRecord(rec?.toolkit);
    const explicitSlug = [
      rec?.toolkit,
      toolkitObj?.slug,
      rec?.toolkit_slug,
      rec?.toolkitSlug,
      rec?.app_name,
      rec?.appName,
    ].find((v): v is string => typeof v === "string" && validToolkit(v.trim().toLowerCase()));
    const namedSlug = cleanText(rec?.name);
    const toolSlug =
      cleanText(rec?.tool_slug) ??
      cleanText(rec?.toolSlug) ??
      cleanText(rec?.slug) ??
      (namedSlug && /^[A-Z0-9]+(?:[_-][A-Z0-9]+)+$/i.test(namedSlug) ? namedSlug : undefined) ??
      cleanText(entryKey);
    const resolvedSlug =
      explicitSlug ??
      (toolSlug
        ? toolkitForAction(toolSlug, [...(state.knownComposioToolkits ?? []), ...buckets.keys()])?.id
        : undefined);
    if (!resolvedSlug) return;
    const displayName = [toolkitObj?.name, rec?.display_name, rec?.displayName].map(cleanText).find(Boolean);
    const bucket = ensureBucket(resolvedSlug, displayName, rec ? parseBoolStatus(rec) : undefined);
    if (bucket && toolSlug && /^[A-Z0-9][A-Z0-9_-]{1,119}$/i.test(toolSlug)) {
      bucket.tools.add(toolSlug.toUpperCase());
    }
  };

  const inspectToolSchemas = (rawSchemas: unknown) => {
    if (Array.isArray(rawSchemas)) {
      for (const rawVal of rawSchemas) inspectToolItem(undefined, rawVal);
      return;
    }
    const schemas = asRecord(rawSchemas);
    if (!schemas) return;
    for (const [entryKey, rawVal] of Object.entries(schemas)) {
      inspectToolItem(entryKey, rawVal);
    }
  };

  const inspectEnvelope = (node: unknown) => {
    const rec = asRecord(node);
    if (!rec) return;
    for (const listKey of [
      "toolkit_connection_statuses",
      "toolkitConnectionStatuses",
      "connection_statuses",
      "connectionStatuses",
      "toolkit_statuses",
      "toolkitStatuses",
      "toolkits",
      "connected_toolkits",
      "active_toolkits",
      "activeToolkits",
    ]) {
      const val = rec[listKey];
      if (listKey === "connected_toolkits" || listKey === "active_toolkits" || listKey === "activeToolkits") {
        if (Array.isArray(val)) {
          for (const item of val) {
            if (typeof item === "string") ensureBucket(item, undefined, true);
            else inspectStatusItem(item);
          }
        } else if (asRecord(val)) {
          for (const [k, item] of Object.entries(val as Record<string, unknown>)) inspectStatusItem(item, k);
        }
        continue;
      }
      if (Array.isArray(val)) {
        for (const item of val) inspectStatusItem(item);
      } else if (asRecord(val)) {
        for (const [k, item] of Object.entries(val as Record<string, unknown>)) inspectStatusItem(item, k);
      }
    }
    inspectToolSchemas(rec.tool_schemas ?? rec.toolSchemas ?? rec.tools);

    const results = rec.results;
    const inspectResultItem = (r: unknown, keyHint?: string) => {
      inspectEnvelope(r);
      const rRec = asRecord(r);
      if (!rRec) return;
      if (
        keyHint &&
        validToolkit(keyHint.trim().toLowerCase()) &&
        (parseBoolStatus(rRec) !== undefined ||
          Array.isArray(rRec.primary_tool_slugs) ||
          Array.isArray(rRec.related_tool_slugs) ||
          Array.isArray(rRec.tool_slugs) ||
          Array.isArray(rRec.tools) ||
          asRecord(rRec.tool_schemas) ||
          asRecord(rRec.toolSchemas) ||
          typeof rRec.toolkit === "string" ||
          typeof rRec.slug === "string")
      ) {
        inspectStatusItem(rRec, keyHint);
      }
      for (const toolListKey of ["primary_tool_slugs", "related_tool_slugs", "tool_slugs"]) {
        const list = rRec[toolListKey];
        if (!Array.isArray(list)) continue;
        for (const slugItem of list) {
          if (typeof slugItem !== "string") continue;
          const toolkit = toolkitForAction(slugItem, [...(state.knownComposioToolkits ?? []), ...buckets.keys()]);
          if (!toolkit) continue;
          const bucket = ensureBucket(toolkit.id);
          if (bucket && /^[A-Z0-9][A-Z0-9_-]{1,119}$/i.test(slugItem)) bucket.tools.add(slugItem.toUpperCase());
        }
      }
    };
    if (Array.isArray(results)) {
      for (const r of results) inspectResultItem(r);
    } else if (asRecord(results)) {
      for (const [k, r] of Object.entries(results as Record<string, unknown>)) inspectResultItem(r, k);
    }
  };

  inspectEnvelope(root);
  inspectEnvelope(root.data);
  if (recordedNewToolkit) save();

  const strong: { score: number; candidate: ComposioAppCandidate }[] = [];
  const related: ComposioAppCandidate[] = [];

  for (const bucket of buckets.values()) {
    const sampleTools = [...bucket.tools].slice(0, 5);
    const candidate: ComposioAppCandidate = {
      id: bucket.id,
      name: bucket.name,
      ...(bucket.builtInApp ? { builtInApp: bucket.builtInApp } : {}),
      ...(bucket.connected !== undefined ? { connected: bucket.connected } : {}),
      ...(bucket.tools.size > 0 ? { toolCount: bucket.tools.size, sampleTools } : {}),
    };
    const matched = isStrongMatch(cleanQuery, bucket.id, bucket.name);
    if (matched) {
      strong.push({ score: matched.score, candidate });
    } else if (!bucket.builtInApp && bucket.tools.size > 0) {
      related.push(candidate);
    }
  }

  strong.sort(
    (a, b) =>
      b.score - a.score ||
      Number(Boolean(b.candidate.connected)) - Number(Boolean(a.candidate.connected)) ||
      (b.candidate.toolCount ?? 0) - (a.candidate.toolCount ?? 0) ||
      a.candidate.name.localeCompare(b.candidate.name),
  );
  related.sort((a, b) => (b.toolCount ?? 0) - (a.toolCount ?? 0) || a.name.localeCompare(b.name));

  return {
    matches: strong.slice(0, 8).map((m) => m.candidate),
    related: related.slice(0, 5),
  };
}

function mergeLookupCandidates(
  primary: ComposioAppCandidate[],
  secondary: ComposioAppCandidate[],
): ComposioAppCandidate[] {
  const byId = new Map<string, ComposioAppCandidate>();
  for (const item of [...primary, ...secondary]) {
    const existing = byId.get(item.id);
    if (!existing) {
      byId.set(item.id, { ...item, ...(item.sampleTools ? { sampleTools: [...item.sampleTools] } : {}) });
      continue;
    }
    const sampleTools = [...new Set([...(existing.sampleTools ?? []), ...(item.sampleTools ?? [])])].slice(0, 5);
    const toolCount = Math.max(existing.toolCount ?? 0, item.toolCount ?? 0) || undefined;
    const connected = existing.connected !== undefined || item.connected !== undefined
      ? Boolean(existing.connected || item.connected)
      : undefined;
    byId.set(item.id, {
      ...existing,
      name: existing.name || item.name,
      ...(connected !== undefined ? { connected } : {}),
      ...(toolCount !== undefined ? { toolCount } : {}),
      ...(sampleTools.length ? { sampleTools } : {}),
    });
  }
  return [...byId.values()];
}

/**
 * Checks whether an app/toolkit is supported (locally among built-in apps or via Composio's catalog).
 * Builds remote lookups from a fixed template using only the sanitized short app query.
 */
export async function lookupComposioApp(
  userId: string,
  rawQuery: string,
  call: typeof callComposioTool = callComposioTool,
  signal?: AbortSignal,
): Promise<ComposioAppLookupResult> {
  const cleanQuery = normalizeAppLookupQuery(rawQuery);
  if (!cleanQuery) {
    throw new Error("Enter a short app name to search (letters, numbers, spaces, dots, hyphens, or underscores).");
  }
  const builtIn = matchBuiltInConnectors(userId, cleanQuery);
  const signedIn = connectSignedIn();
  if (hasExactBuiltInMatch(cleanQuery, builtIn)) {
    return { query: cleanQuery, composioSignedIn: signedIn, matches: builtIn };
  }
  if (!signedIn && call === callComposioTool) {
    return { query: cleanQuery, composioSignedIn: false, matches: builtIn };
  }
  const res = await call(
    "COMPOSIO_SEARCH_TOOLS",
    { queries: [{ use_case: `Find tools for ${cleanQuery}` }], session: { generate_id: true } },
    signal,
  );
  observeOtherAppConnections(userId, res.structured, res.text);
  const fromStructured = res.structured !== undefined ? parseComposioAppSearch(cleanQuery, res.structured, userId) : { matches: [], related: [] };
  const fromText = res.text ? parseComposioAppSearch(cleanQuery, res.text, userId) : { matches: [], related: [] };
  const mergedMatches = mergeLookupCandidates(fromStructured.matches, fromText.matches);
  const mergedRelated = mergeLookupCandidates(fromStructured.related, fromText.related)
    .filter((rel) => !mergedMatches.some((m) => m.id === rel.id));
  const seenIds = new Set(mergedMatches.map((m) => m.id));
  const combined = [...mergedMatches, ...builtIn.filter((b) => !seenIds.has(b.id))];
  return {
    query: cleanQuery,
    composioSignedIn: signedIn || call !== callComposioTool,
    matches: combined.slice(0, 8),
    ...(mergedRelated.length ? { related: mergedRelated.slice(0, 5) } : {}),
  };
}

function builtInStatusLine(userId: string, app: AppId): string {
  const conn = user(userId).connections.find((c) => c.app === app);
  if (!conn) return "not available";
  if (conn.userDisabled || conn.state === "disabled") return "turned off in Connections";
  if (conn.state === "ready") return "connected and ready";
  if (conn.state === "needs-attention") return "needs reconnection in Connections";
  return "built-in connector, not connected yet in Connections";
}

function otherAppStatusLine(otherApps: readonly OtherApp[], id: string, locale: string): string {
  const entry = otherApps.find((a) => a.id === id);
  if (!entry) return "not added yet in Connections → Other apps";
  const accessText = entry.access === "read" ? "Read only" : message(locale, entry.access === "off" ? "label.off" : "label.askFirst");
  const trust = entry.disclosurePolicy === "trust" ? `, ${message(locale, "label.alwaysTrust")} sensitive data` : "";
  return `already in Other apps (${accessText}${trust})`;
}

/** Tool exposed when Composio is signed in so the assistant can check whether an unlisted app is supported and show a setup card. */
export function composioFindApp(call: typeof callComposioTool = callComposioTool): ToolSpec {
  return {
    name: "composio_find_app",
    app: "composio",
    scheduledConnector: "composio",
    live: true,
    readsPrivateData: true,
    readsUntrustedExternal: true,
    label: "Check if Composio supports an app",
    description:
      "Checks whether Composio supports an unlisted app (for example Mercury, Linear, GitHub, HubSpot) or whether it is a built-in connector, and displays an interactive setup card where the user can configure permissions and connect their account.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "Short app name or toolkit slug (e.g. 'Mercury', 'Linear', 'github')." },
      },
    },
    scheduledScopes: (args) => {
      const clean = normalizeAppLookupQuery(args?.query);
      if (!clean) return ["unknown"];
      const { underscored, compact } = queryKeys(clean);
      const current = user(LOCAL_USER);
      const scopes = new Set<string>();
      for (const b of matchBuiltInConnectors(LOCAL_USER, clean)) {
        if (b.builtInApp) scopes.add(b.builtInApp);
      }
      if (underscored) {
        for (const s of toolkitPermissionScopes(`${underscored.toUpperCase()}_CHECK`, current.knownComposioToolkits, current.otherApps)) {
          if (s !== "unknown") scopes.add(s);
        }
      }
      for (const entry of current.otherApps) {
        if (entry.id === underscored || (compact && entry.id.replace(/_/g, "") === compact) || entry.name.toLowerCase() === clean.toLowerCase()) {
          scopes.add(`other:${entry.id}`);
        }
      }
      return scopes.size ? [...scopes] : [];
    },
    disclosurePayload: (args) => ({ query: normalizeAppLookupQuery(args?.query) ?? cleanText(args?.query) ?? "" }),
    running: (args) => {
      const clean = normalizeAppLookupQuery(args?.query);
      return clean ? `Checking Composio for ${clean}` : "Checking Composio apps";
    },
    review: (args, ctx) => {
      const clean = normalizeAppLookupQuery(args?.query);
      if (!clean) {
        return { outcome: "refuse", reason: "Provide a short app name to check (letters, numbers, spaces, dots, hyphens, or underscores)." };
      }
      const builtIn = matchBuiltInConnectors(ctx.userId, clean);
      if (hasExactBuiltInMatch(clean, builtIn)) {
        return { outcome: "allow", localOnly: true };
      }
      const off = findTurnedOffOtherApp(ctx.userId, clean);
      if (off) {
        return {
          outcome: "refuse",
          reason: `${off.name} is turned off in Connections. The user can turn it back on under Connections → Other apps.`,
        };
      }
      if (!ctx.externalUntrustedRead && appearsAsUserPhrase(clean, ctx.userRequestText)) {
        return { outcome: "allow", readOnly: true };
      }
      if (isComposioDisclosureTrusted(user(ctx.userId), { scheduled: ctx.scheduled })) {
        return { outcome: "allow", readOnly: true };
      }
      const locale = user(ctx.userId).settings.locale;
      return {
        outcome: "ask",
        request: {
          ...buildReadDisclosure(
            {
              app: "composio",
              targetName: "Composio",
              actionLabel: message(locale, "connector.lookup.check"),
              args: { query: clean },
            },
            locale,
          ),
          noAlways: false,
          disclosureTrustTarget: { kind: "composio", label: "Composio" },
        },
      };
    },
    run: async (args, ctx, signal) => {
      const clean = normalizeAppLookupQuery(args?.query);
      if (!clean) {
        throw new Error("Provide a short app name to check.");
      }
      const off = findTurnedOffOtherApp(ctx.userId, clean);
      if (off) {
        throw new Error(`${off.name} is turned off in Connections. The user can turn it back on under Connections → Other apps.`);
      }
      const state = user(ctx.userId);
      const t = translator(state.settings.locale);
      const builtIn = matchBuiltInConnectors(ctx.userId, clean);
      if (hasExactBuiltInMatch(clean, builtIn)) {
        const lines = builtIn.map((b) => `- ${b.name} (${b.builtInApp}): ${builtInStatusLine(ctx.userId, b.builtInApp!)}`);
        const reconnectToolkits = builtIn
          .map((b) => b.builtInApp)
          .filter((app): app is AppId => {
            if (!app || !TOOLKIT[app]) return false;
            const c = state.connections.find((item) => item.app === app);
            return Boolean(c && (c.state === "needs-setup" || c.state === "needs-attention") && !c.userDisabled && !c.uninstalled);
          })
          .map((app) => TOOLKIT[app]!);
        const guide =
          reconnectToolkits.length && connectSignedIn()
            ? `Recommend connecting or reconnecting this built-in integration first (call COMPOSIO_MANAGE_CONNECTIONS with toolkits=${JSON.stringify(reconnectToolkits)} to show a one-click Connect button, or guide them to Connections) rather than using desktop_* Computer Use.`
            : "Guide the user to manage or connect this app directly under Connections (no manual API setup needed, and recommend this before falling back to desktop_* Computer Use).";
        return {
          text: [
            `Built-in Unswitch connector(s) matching "${clean}":`,
            ...lines,
            guide,
          ].join("\n"),
          summary: t("connector.lookup.builtIn", { app: builtIn[0].name }),
        };
      }

      const result = await lookupComposioApp(ctx.userId, clean, call, signal);
      const visibleMatches = result.matches.filter((m) => m.builtInApp || !isOtherAppTurnedOff(state.otherApps, m.id));
      const blockedMatches = result.matches.filter((m) => !m.builtInApp && isOtherAppTurnedOff(state.otherApps, m.id));

      if (!visibleMatches.length && blockedMatches.length) {
        throw new Error(`${blockedMatches[0].name} is turned off in Connections. The user can turn it back on under Connections → Other apps.`);
      }

      const otherMatches = visibleMatches.filter((m) => !m.builtInApp);
      const links = otherMatches.slice(0, 3).map((m) => {
        const connected = Boolean(m.connected);
        return {
          app: "composio" as const,
          title: t(connected ? "connector.lookup.configureTitle" : "connector.lookup.connectTitle", { app: m.name }),
          note: t("connector.lookup.note"),
          url: `/connections?otherApp=${encodeURIComponent(m.id)}`,
          otherApp: { id: m.id, name: m.name, ...(connected ? { connected: true } : {}) },
          actionLabel: t(connected ? "connector.lookup.configure" : "connector.lookup.connect"),
        };
      });

      if (visibleMatches.length > 0) {
        const lines = visibleMatches.map((m) => {
          if (m.builtInApp) {
            return `- ${m.name} [built-in connector: ${m.builtInApp}]: ${builtInStatusLine(ctx.userId, m.builtInApp)}`;
          }
          const status = m.connected ? "connected in Composio" : "not connected yet in Composio";
          const samples = m.sampleTools?.length ? ` · tools include ${m.sampleTools.slice(0, 3).join(", ")}` : "";
          const count = m.toolCount ? ` · ${m.toolCount} tools returned` : "";
          return `- ${m.name} (toolkit slug: \`${m.id}\`) — ${status}${count}${samples} · Unswitch: ${otherAppStatusLine(state.otherApps, m.id, state.settings.locale)}`;
        });
        const instructions = links.length
          ? `The user has been shown an interactive setup card where they can choose permissions (${t("label.askFirst")} or ${t("label.off")}, Sensitive data check, Scheduled task access) and connect their account through Composio. Guide them to tap that card or open Connections → Other apps and search for the app. Do not suggest manual API scripts or paste raw links.`
          : "Guide the user to open Connections to manage or connect this built-in connector.";
        return {
          text: wrapUntrusted(
            "composio",
            capComposioText([`Matching Composio integrations for "${clean}":`, ...lines, "", instructions].join("\n")),
            "Composio catalog",
          ),
          summary: t("connector.lookup.found", { app: visibleMatches[0].name }),
          ...(links.length ? { links } : {}),
        };
      }

      const relatedLine = result.related?.length
        ? `\nRelated Composio toolkits returned (not exact matches for "${clean}"): ${result.related.map((r) => `${r.name} (\`${r.id}\`)`).join(", ")}.`
        : "";
      return {
        text: wrapUntrusted(
          "composio",
          capComposioText(
            `No exact Composio integration matched "${clean}".${relatedLine}\nTell the user Composio did not return an integration matching "${clean}", and note they can check connect.composio.dev or add a custom MCP server under Settings → Advanced if the provider offers one.`,
          ),
          "Composio catalog",
        ),
        summary: t("connector.lookup.none", { query: clean }),
      };
    },
  };
}

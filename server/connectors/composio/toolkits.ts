import type { AppId, ComposioAppId, OtherApp } from "../../../shared/types.ts";
import { shadowsCatalogOperation } from "./operations.ts";

/** Exhaustive Composio toolkit slug mapping for every non-direct `AppId`. */
const TOOLKIT_BY_COMPOSIO_APP = {
  gmail: "gmail",
  "google-calendar": "googlecalendar",
  "google-docs": "googledocs",
  "google-sheets": "googlesheets",
  "google-slides": "googleslides",
  "google-drive": "googledrive",
  onedrive: "one_drive",
  outlook: "outlook",
  slack: "slack",
  notion: "notion",
} as const satisfies Record<ComposioAppId, string>;

/** Composio's toolkit slug for each built-in Composio-backed app page. */
export const TOOLKIT: Partial<Record<AppId, string>> = TOOLKIT_BY_COMPOSIO_APP;

const BUILTIN_TOOLKIT_NAMES = new Set<string>(
  Object.values(TOOLKIT).flatMap((id) => (id ? [id, id.replaceAll("_", "")] : [])),
);
const BUILTIN_EXACT_NAMES = new Set<string>([
  ...BUILTIN_TOOLKIT_NAMES,
  ...Object.keys(TOOLKIT),
  "composio_search",
]);
const ALL_CAPS_SLUG_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const HANDLE_SHAPE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

/** True only when `value` equals a bare built-in toolkit/app slug (never a `<toolkit>_<handle>` account ID). */
export function isExactBuiltInToolkitName(value: string): boolean {
  return BUILTIN_EXACT_NAMES.has(value.trim().toLowerCase());
}

/** True when `value` looks like an opaque provider-issued built-in account handle (e.g. `gmail_work-handle`). */
export function isBuiltInToolkitHandle(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("@") || !HANDLE_SHAPE_RE.test(trimmed) || ALL_CAPS_SLUG_RE.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (BUILTIN_EXACT_NAMES.has(lower)) return false;
  return [...BUILTIN_TOOLKIT_NAMES].some((name) => lower.startsWith(name + "_") && lower.length > name.length + 1);
}

/** Toolkit identifiers originate in the catalog or structured provider connection metadata. */
export function validToolkit(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(value) && value.length <= 80;
}

/** True when `id` matches a built-in toolkit or would shadow any declared built-in catalog operation. */
export function isBuiltInToolkit(id: string): boolean {
  const lower = id.toLowerCase();
  return [...BUILTIN_TOOLKIT_NAMES, "composio_search"].some(name => lower === name || lower.startsWith(name + "_")) || shadowsCatalogOperation(lower);
}

export function toolkitForAction(slug: string, known: readonly string[] = []) {
  const lower = slug.toLowerCase();
  const normalized = lower.replace(/-/g, "_");
  let best: { id: string; app?: AppId; prefix: number; length: number } | undefined;
  function match(name: string, id: string, app?: AppId, allowHyphen = false) {
    const matched =
      lower === name ||
      lower.startsWith(name + "_") ||
      (allowHyphen && (normalized === name || normalized.startsWith(name + "_")));
    if (matched && name.length > (best?.length ?? 0)) {
      best = { id, app, prefix: name.split("_").length, length: name.length };
    }
  }
  for (const [app, id] of Object.entries(TOOLKIT)) {
    match(id, id, app as AppId);
    match(id.replaceAll("_", ""), id, app as AppId);
  }
  match("composio_search", "composio_search");
  // Declared built-in catalog operations are owned exclusively by their built-in app.
  if (best) return best;
  for (const id of known) {
    if (validToolkit(id) && !isBuiltInToolkit(id)) match(id, id, undefined, true);
  }
  return best;
}

export function appForSlug(slug: string, known?: readonly string[]) {
  return toolkitForAction(slug, known)?.app;
}

export function otherAppId(slug: string, known?: readonly string[]) {
  return toolkitForAction(slug, known)?.id ?? "unknown";
}

/** User-entered toolkit names may restrict an as-yet unverified app, never authorize it.
 * A longer provider-confirmed owner disambiguates a shorter name with the same prefix. */
export function toolkitPermissionScopes(slug: string, known: readonly string[] | undefined, entries: readonly OtherApp[]): string[] {
  const owner = toolkitForAction(slug, known);
  if (owner?.app) return [owner.app];
  const scopes = new Set([owner ? "other:" + owner.id : "unknown"]);
  const lower = slug.toLowerCase();
  const normalized = lower.replace(/-/g, "_");
  for (const { id } of entries) {
    if (
      id.length > (owner?.length ?? 0) &&
      (lower === id || lower.startsWith(id + "_") || normalized === id || normalized.startsWith(id + "_"))
    ) {
      scopes.add("other:" + id);
    }
  }
  return [...scopes];
}

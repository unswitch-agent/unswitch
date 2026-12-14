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
  "google-meet": "googlemeet",
  "microsoft-teams": "microsoft_teams",
  zoom: "zoom",
} as const satisfies Record<ComposioAppId, string>;

/** Composio's toolkit slug for each built-in Composio-backed app page. */
export const TOOLKIT: Partial<Record<AppId, string>> = TOOLKIT_BY_COMPOSIO_APP;

const builtInNames = new Map<string, AppId>();
for (const [app, toolkit] of Object.entries(TOOLKIT)) {
  builtInNames.set(toolkit, app as AppId);
  builtInNames.set(toolkit.replaceAll("_", ""), app as AppId);
}
// A person could enter the underscored name in Other apps before Meet was built in.
builtInNames.set("google_meet", "google-meet");
const ALL_CAPS_SLUG_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const HANDLE_SHAPE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

// Separate Composio products with independent accounts and permissions. Their
// slugs share Zoom's prefix but are never part of the Zoom Meetings toolkit.
const separateZoomToolkit = /^zoom_(?:chat|phone|contact_center)(?:_|$)/;

/** Matches a whole toolkit name for policy migration, never an action or account handle. */
export function builtInToolkitApp(value: string): AppId | undefined {
  const lower = value.trim().toLowerCase();
  return Object.hasOwn(TOOLKIT, lower) ? lower as AppId : builtInNames.get(lower);
}

/** True only when `value` equals a bare built-in toolkit/app slug (never a `<toolkit>_<handle>` account ID). */
export function isExactBuiltInToolkitName(value: string): boolean {
  return value.trim().toLowerCase() === "composio_search" || Boolean(builtInToolkitApp(value));
}

/** True when `value` looks like an opaque provider-issued built-in account handle (e.g. `gmail_work-handle`). */
export function isBuiltInToolkitHandle(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("@") || !HANDLE_SHAPE_RE.test(trimmed) || ALL_CAPS_SLUG_RE.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (isExactBuiltInToolkitName(lower) || separateZoomToolkit.test(lower)) return false;
  return [...builtInNames.keys()].some((name) => lower.startsWith(name + "_") && lower.length > name.length + 1);
}

/** Toolkit identifiers originate in the catalog or structured provider connection metadata. */
export function validToolkit(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(value) && value.length <= 80;
}

/** True when `id` matches a built-in toolkit or would shadow any declared built-in catalog operation. */
export function isBuiltInToolkit(id: string): boolean {
  const lower = id.toLowerCase();
  if (separateZoomToolkit.test(lower)) return false;
  return [...builtInNames.keys(), "composio_search"].some(name => lower === name || lower.startsWith(name + "_")) || shadowsCatalogOperation(lower);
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
  for (const [name, app] of builtInNames) {
    if (app === "zoom" && separateZoomToolkit.test(normalized)) continue;
    match(name, TOOLKIT[app]!, app);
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

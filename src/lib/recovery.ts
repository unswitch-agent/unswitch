import { storageKey } from "../../shared/brand.ts";
import { clearRecoverableUiStorage, type RemovableStorage } from "./storage.ts";

export const RECOVERY_WINDOW_MS = 60_000;
export const RELOAD_IN_FLIGHT_WINDOW_MS = 4_000;
export const RECOVERY_STORAGE_KEY = storageKey("ui.recovery");

export type RecoveryLocation = Pick<Location, "pathname" | "search" | "reload" | "assign"> & {
  hash?: string;
  replace?: (url: string) => void;
};
export type RecoveryStorage = Partial<Pick<Storage, "length" | "key">> & Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface RecoveryDeps {
  location?: RecoveryLocation;
  storage?: RecoveryStorage;
  localStorage?: RemovableStorage;
  now?: () => number;
}

export type RecoveryStage = "auto-chunk" | "manual-reload" | "manual-home" | "manual-reset";

interface RecoveryRecord {
  path: string;
  at: number;
  stage: RecoveryStage;
}

const CHUNK_ERROR_PATTERNS = [
  /Failed to fetch dynamically imported module/i,
  /Importing a module script failed/i,
  /error loading dynamically imported module/i,
  /Failed to load module script/i,
  /Expected a JavaScript(?:-or-Wasm)? module script/i,
  /Unable to preload CSS/i,
  /Loading (?:CSS )?chunk [\w-]+ failed/i,
  /dynamically imported module/i,
  /Received a promise that resolves to:\s*undefined/i,
];

const reloadTriggeredAt = new WeakMap<object, number>();

function resolveLocation(loc?: RecoveryLocation): RecoveryLocation | undefined {
  if (loc) return loc;
  return typeof window !== "undefined" ? window.location : undefined;
}

function resolveStorage(storage?: RecoveryStorage): RecoveryStorage | undefined {
  if (storage) return storage;
  try {
    return typeof window !== "undefined" ? window.sessionStorage : undefined;
  } catch {
    return undefined;
  }
}

function resolveLocalStorage(storage?: RemovableStorage): RemovableStorage | undefined {
  if (storage) return storage;
  try {
    return typeof window !== "undefined" ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

const SENSITIVE_QUERY_KEYS = new Set(["k", "key", "token", "ticket", "code", "state", "secret", "auth"]);

function currentRoutePath(loc?: Pick<RecoveryLocation, "pathname" | "search" | "hash">): string {
  const pathname = loc?.pathname || "/";
  const rawSearch = loc?.search || "";
  if (!rawSearch) return pathname;
  try {
    const params = new URLSearchParams(rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch);
    for (const key of Array.from(params.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) params.delete(key);
    }
    const clean = params.toString();
    return clean ? `${pathname}?${clean}` : pathname;
  } catch {
    return pathname;
  }
}

/** True when the current URL is cleanly on `/` with no query string or hash fragment. */
export function isCleanHome(loc?: Pick<RecoveryLocation, "pathname" | "search" | "hash">): boolean {
  const resolved = loc ?? (typeof window !== "undefined" ? window.location : undefined);
  const pathname = resolved?.pathname || "/";
  return pathname === "/" && !resolved?.search && !resolved?.hash;
}

function normalizeStage(parsed: Record<string, unknown>): RecoveryStage | null {
  if (
    parsed.stage === "auto-chunk" ||
    parsed.stage === "manual-reload" ||
    parsed.stage === "manual-home" ||
    parsed.stage === "manual-reset"
  ) {
    return parsed.stage;
  }
  if (parsed.kind === "auto") return "auto-chunk";
  if (parsed.kind === "manual") return "manual-reload";
  return null;
}

function readRecord(storage?: RecoveryStorage): RecoveryRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(RECOVERY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const stage = normalizeStage(parsed);
    if (typeof parsed.path === "string" && typeof parsed.at === "number" && Number.isFinite(parsed.at) && stage) {
      return { path: parsed.path, at: parsed.at, stage };
    }
  } catch {
    // Corrupted or restricted sessionStorage.
  }
  return null;
}

function writeRecord(storage: RecoveryStorage | undefined, record: RecoveryRecord): void {
  if (!storage) return;
  try {
    storage.setItem(RECOVERY_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Ignore storage failures in private/restricted browsing contexts.
  }
}

/** Removes any stored recovery progression state from sessionStorage. */
export function clearRecoveryRecord(storage?: RecoveryStorage): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.removeItem(RECOVERY_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

/** True when a recent recovery record is stored for this tab session. */
export function hasActiveRecoveryRecord(storage?: RecoveryStorage): boolean {
  return readRecord(resolveStorage(storage)) !== null;
}

function markReloadInFlight(loc: RecoveryLocation | undefined, now: number): void {
  if (!loc) return;
  reloadTriggeredAt.set(loc, now);
}

/** True when this location recently initiated a navigation/reload within this JS realm. */
export function isReloadInFlight(deps?: RecoveryDeps): boolean {
  const loc = resolveLocation(deps?.location);
  if (!loc) return false;
  const now = deps?.now?.() ?? Date.now();
  const at = reloadTriggeredAt.get(loc);
  return at !== undefined && now - at < RELOAD_IN_FLIGHT_WINDOW_MS;
}

function navigateHome(loc: RecoveryLocation | undefined): void {
  if (!loc) return;
  if (typeof loc.replace === "function") loc.replace("/");
  else loc.assign("/");
}

function resetUiAndReload(loc: RecoveryLocation | undefined, storage: RecoveryStorage | undefined, local: RemovableStorage | undefined, now: number): void {
  clearRecoverableUiStorage(local, storage, new Set([RECOVERY_STORAGE_KEY]));
  writeRecord(storage, { path: "/", at: now, stage: "manual-reset" });
  markReloadInFlight(loc, now);
  loc?.reload();
}

/** True when an error reflects a stale or unreachable lazy-loaded bundle or CSS chunk. */
export function isChunkLoadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; message?: unknown };
  if (err.name === "ChunkLoadError") return true;
  if (typeof err.message !== "string") return false;
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(err.message as string));
}

/** Automatically reloads once within a short window when a stale lazy chunk fails to load. */
export function tryAutoChunkReload(deps?: RecoveryDeps): boolean {
  const loc = resolveLocation(deps?.location);
  if (!loc) return false;
  const storage = resolveStorage(deps?.storage);
  const now = deps?.now?.() ?? Date.now();
  const path = currentRoutePath(loc);
  const previous = readRecord(storage);
  if (previous && previous.path === path && now - previous.at < RECOVERY_WINDOW_MS) {
    return false;
  }
  writeRecord(storage, { path, at: now, stage: "auto-chunk" });
  markReloadInFlight(loc, now);
  loc.reload();
  return true;
}

/** Whether the current view is away from clean `/` (a non-root path or a root URL with query/hash). */
export function canGoHome(loc?: Pick<RecoveryLocation, "pathname" | "search" | "hash">): boolean {
  return !isCleanHome(loc);
}

/** Navigates cleanly to `/` after clearing pending loop-detection recovery state. */
export function goHome(deps?: Pick<RecoveryDeps, "location" | "storage">): void {
  const loc = resolveLocation(deps?.location);
  clearRecoveryRecord(deps?.storage);
  loc?.assign("/");
}

/**
 * Escalates recovery when a boundary catches an error immediately after a reload or chunk failure:
 * - Following `manual-reload` on a non-clean-home URL -> replaces URL with `"/"` (`manual-home`).
 * - Following `manual-reload` on clean `"/"` (or `manual-home` on clean `"/"`) -> clears recoverable UI state and reloads (`manual-reset`).
 * - After `manual-reset` -> halts further automatic reloads to prevent infinite loops.
 */
export function handleBoundaryError(error: unknown, deps?: RecoveryDeps): "none" | "auto-chunk" | "home" | "reset" {
  const loc = resolveLocation(deps?.location);
  const storage = resolveStorage(deps?.storage);
  const local = resolveLocalStorage(deps?.localStorage);
  const now = deps?.now?.() ?? Date.now();
  const path = currentRoutePath(loc);
  const previous = readRecord(storage);

  if (previous && now - previous.at < RECOVERY_WINDOW_MS) {
    if (previous.stage === "manual-reload" && previous.path === path) {
      if (!isCleanHome(loc)) {
        writeRecord(storage, { path: "/", at: now, stage: "manual-home" });
        markReloadInFlight(loc, now);
        navigateHome(loc);
        return "home";
      }
      resetUiAndReload(loc, storage, local, now);
      return "reset";
    }
    if (previous.stage === "manual-home" && isCleanHome(loc)) {
      resetUiAndReload(loc, storage, local, now);
      return "reset";
    }
    if (previous.stage === "manual-reset") {
      return "none";
    }
  }

  if (isChunkLoadError(error) && tryAutoChunkReload(deps)) {
    return "auto-chunk";
  }
  return "none";
}

/**
 * Reloads the current route to recover from transient errors or stale lazy imports,
 * escalating to `/` (or resetting corrupted UI storage on clean `/`) if a prior
 * auto-chunk or manual recovery did not resolve the error.
 */
export function recoverView(deps?: RecoveryDeps): "reload" | "home" | "reset" {
  const loc = resolveLocation(deps?.location);
  const storage = resolveStorage(deps?.storage);
  const local = resolveLocalStorage(deps?.localStorage);
  const now = deps?.now?.() ?? Date.now();
  const path = currentRoutePath(loc);
  const previous = readRecord(storage);

  if (previous && previous.path === path && now - previous.at < RECOVERY_WINDOW_MS) {
    if (!isCleanHome(loc) && (previous.stage === "manual-reload" || previous.stage === "auto-chunk")) {
      writeRecord(storage, { path: "/", at: now, stage: "manual-home" });
      markReloadInFlight(loc, now);
      navigateHome(loc);
      return "home";
    }
    if (
      isCleanHome(loc) &&
      (previous.stage === "manual-reload" || previous.stage === "manual-home" || previous.stage === "auto-chunk")
    ) {
      resetUiAndReload(loc, storage, local, now);
      return "reset";
    }
  }

  writeRecord(storage, { path, at: now, stage: "manual-reload" });
  markReloadInFlight(loc, now);
  loc?.reload();
  return "reload";
}

/**
 * Resolves a dynamic module import for `React.lazy(...)` safely against Vite 8's
 * `vite:preloadError` `preventDefault()` behavior (where failed imports resolve to `undefined`
 * instead of rejecting). Keeps Suspense pending while a page reload is in flight.
 */
export async function resolveLazyModule<M, T>(
  loader: () => Promise<M>,
  pick: (mod: M) => T,
  deps?: RecoveryDeps,
): Promise<{ default: T }> {
  try {
    const mod = await loader();
    const resolved = mod != null ? pick(mod) : undefined;
    if (resolved != null) {
      return { default: resolved };
    }
    if (isReloadInFlight(deps) || tryAutoChunkReload(deps)) {
      return await new Promise<{ default: T }>(() => {});
    }
    const err = new Error("Failed to load dynamically imported module.");
    err.name = "ChunkLoadError";
    throw err;
  } catch (err) {
    if (isChunkLoadError(err) && (isReloadInFlight(deps) || tryAutoChunkReload(deps))) {
      return await new Promise<{ default: T }>(() => {});
    }
    throw err;
  }
}

/** Subscribes to Vite preload failures so stale chunk imports trigger a single guarded reload. */
export function installPreloadRecovery(
  target: Pick<Window, "addEventListener" | "removeEventListener"> | undefined = typeof window !== "undefined" ? window : undefined,
  deps?: RecoveryDeps,
): () => void {
  if (!target) return () => {};
  const handler = (event: Event) => {
    if (tryAutoChunkReload(deps)) event.preventDefault();
  };
  target.addEventListener("vite:preloadError", handler);
  return () => target.removeEventListener("vite:preloadError", handler);
}

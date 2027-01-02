import { BROWSER_TAB_CRASHED, MAX_BROWSER_FILES, MAX_BROWSER_UPLOAD, type BrowserFile, type BrowserFilePicker } from "../../shared/browser-navigation.ts";
import { encodeJsonLine } from "../workers/framing.mjs";
import { httpTarget } from "../../shared/http-target.ts";
import { matchConsentPhrase, matchDestructivePhrase } from "../desktop/guardrails.ts";
import {
  BROWSER_MAX_BLOCKED_ORIGINS, deliverBrowserFrame, normalizeOrigin, scrubText,
  snapshotOfScope, type ActiveScope, type BrowserPauseReason, type FrameSubscriber, type BrowserMetrics,
} from "./browser-egress-gate.ts";
import type { BrowserElementRef } from "../security/browser-use.ts";

export interface BrowserPopupScroll {
  ref?: string;
  canScrollUp: boolean;
  canScrollDown: boolean;
  canScrollLeft: boolean;
  canScrollRight: boolean;
  bounds?: { x: number; y: number; w: number; h: number };
}

interface BrowserScrollAction {
  op: "scroll";
  dx?: number;
  dy?: number;
  ref?: string;
  x?: number;
  y?: number;
  origin?: string;
  docEpoch?: number;
}

const REF_RE = /^@e[1-9]\d{0,8}$/;

export function sanitizeSnapshotElements(rawEls: unknown): BrowserElementRef[] {
  if (!Array.isArray(rawEls)) return [];
  const safeElements: BrowserElementRef[] = [];
  const seen = new Set<string>();
  for (const item of rawEls.slice(0, 120)) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    if (typeof e.ref !== "string" || !REF_RE.test(e.ref)) continue;
    if (seen.has(e.ref)) throw new Error("Ambiguous control reference. Take a fresh browser_snapshot.");
    seen.add(e.ref);
    const b = e.bounds && typeof e.bounds === "object" ? (e.bounds as Record<string, unknown>) : null;
    const bounds = b && Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.w) && Number.isFinite(b.h) && Number(b.w) >= 1 && Number(b.h) >= 1
      ? { x: Math.round(Number(b.x)), y: Math.round(Number(b.y)), w: Math.round(Number(b.w)), h: Math.round(Number(b.h)) }
      : undefined;
    const value = typeof e.value === "string" && e.value ? scrubText(e.value, 80) : "";
    const optionCount = Number.isInteger(e.optionCount) && Number(e.optionCount) >= 0 && Number(e.optionCount) <= 100_000
      ? Number(e.optionCount) : undefined;
    const options = Array.isArray(e.options)
      ? e.options.slice(0, 24).filter((v): v is string => typeof v === "string").map(v => scrubText(v, 60))
      : undefined;
    safeElements.push({
      ref: e.ref,
      ...(e.inPopup === true ? { inPopup: true } : {}),
      ...(e.inDialog === true ? { inDialog: true } : {}),
      tag: scrubText(e.tag, 32),
      role: scrubText(e.role, 32),
      name: scrubText(e.name, 140),
      inputType: scrubText(e.inputType, 32),
      isPassword: e.isPassword === true,
      isSubmit: e.isSubmit === true,
      isFileInput: e.isFileInput === true,
      isDownloadLink: e.isDownloadLink === true,
      formActionOrigin: typeof e.formActionOrigin === "string" ? e.formActionOrigin.slice(0, 200) : "",
      disabled: e.disabled === true,
      readonly: e.readonly === true,
      href: typeof e.href === "string" ? scrubText(e.href, 300) : "",
      ...(value ? { value } : {}),
      ...(optionCount !== undefined ? { optionCount } : {}),
      ...(options && options.length ? { options } : {}),
      ...(e.checked === true ? { checked: true } : {}),
      ...(e.selected === true ? { selected: true } : {}),
      ...(e.expanded === true ? { expanded: true } : {}),
      ...(bounds ? { bounds } : {}),
    });
  }
  return safeElements;
}

function sanitizePopupScroll(raw: unknown, emittedRefs: Set<string>): BrowserPopupScroll | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const p = raw as Record<string, unknown>;
  const canScrollUp = p.canScrollUp === true;
  const canScrollDown = p.canScrollDown === true;
  const canScrollLeft = p.canScrollLeft === true;
  const canScrollRight = p.canScrollRight === true;
  if (!canScrollUp && !canScrollDown && !canScrollLeft && !canScrollRight) return undefined;
  const ref = typeof p.ref === "string" && REF_RE.test(p.ref) && emittedRefs.has(p.ref) ? p.ref : undefined;
  const b = p.bounds && typeof p.bounds === "object" ? (p.bounds as Record<string, unknown>) : null;
  const bounds = b && Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.w) && Number.isFinite(b.h) && Number(b.w) >= 1 && Number(b.h) >= 1
    ? { x: Math.round(Number(b.x)), y: Math.round(Number(b.y)), w: Math.round(Number(b.w)), h: Math.round(Number(b.h)) }
    : undefined;
  if (!ref && !bounds) return undefined;
  return {
    ...(ref ? { ref } : {}),
    canScrollUp,
    canScrollDown,
    canScrollLeft,
    canScrollRight,
    ...(bounds ? { bounds } : {}),
  };
}

export function sanitizeSelectResult(result: Record<string, unknown>) {
  const cleanList = (raw: unknown) => Array.isArray(raw)
    ? raw.slice(0, 24).filter((v): v is string => typeof v === "string" || typeof v === "number").map(v => scrubText(String(v), 80))
    : undefined;
  const selected = cleanList(result.selected);
  const selectedLabels = cleanList(result.selectedLabels);
  return {
    ...(selected ? { selected } : {}),
    ...(selectedLabels ? { selectedLabels } : {}),
  };
}

export interface BrowserLayoutItem {
  kind: "grid" | "canvas" | "widget" | "label";
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  cols?: number;
  rows?: number;
  cellW?: number;
  cellH?: number;
}

type BrowserSnapshotAction = { op: "snapshot"; offset?: number; query?: string; includeScreenshot?: boolean; includeLayout?: boolean };

export function snapshotCommand({ offset = 0, query = "", includeScreenshot = false, includeLayout = false }: BrowserSnapshotAction) {
  if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) throw new Error("Invalid browser snapshot offset.");
  if (typeof query !== "string" || query.trim().length > 128) throw new Error("Invalid browser snapshot query.");
  if (typeof includeScreenshot !== "boolean") throw new Error("Invalid browser snapshot screenshot option.");
  if (typeof includeLayout !== "boolean") throw new Error("Invalid browser snapshot layout option.");
  return { op: "snapshot" as const, offset, query: query.trim(), includeScreenshot, ...(includeLayout ? { includeLayout: true } : {}) };
}

function sanitizeSnapshotLayout(raw: unknown): BrowserLayoutItem[] {
  if (!Array.isArray(raw)) return [];
  const items: BrowserLayoutItem[] = [];
  for (const entry of raw.slice(0, 160)) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const kind = item.kind;
    if (kind !== "grid" && kind !== "canvas" && kind !== "widget" && kind !== "label") continue;
    if (!Number.isFinite(item.x) || !Number.isFinite(item.y) || !Number.isFinite(item.w) || !Number.isFinite(item.h)) continue;
    const w = Math.round(Number(item.w)), h = Math.round(Number(item.h));
    if (w < 1 || h < 1) continue;
    items.push({
      kind,
      text: scrubText(item.text, 80),
      x: Math.round(Number(item.x)),
      y: Math.round(Number(item.y)),
      w,
      h,
      ...(Number.isInteger(item.cols) && Number(item.cols) > 0 ? { cols: Number(item.cols) } : {}),
      ...(Number.isInteger(item.rows) && Number(item.rows) > 0 ? { rows: Number(item.rows) } : {}),
      ...(Number.isInteger(item.cellW) && Number(item.cellW) > 0 ? { cellW: Number(item.cellW) } : {}),
      ...(Number.isInteger(item.cellH) && Number(item.cellH) > 0 ? { cellH: Number(item.cellH) } : {}),
    });
  }
  return items;
}

export function snapshotResult(scope: ActiveScope, action: ReturnType<typeof snapshotCommand>, result: Record<string, unknown>) {
  const elements = sanitizeSnapshotElements(result.elements);
  const dialogText = scrubText(result.dialogText, 4_000);
  const { nextOffset, screenshotBase64 } = result;
  for (const element of elements) scope.refs.set(element.ref, element);
  const emittedRefs = new Set(elements.map(e => e.ref));
  const popupScroll = sanitizePopupScroll(result.popupScroll, emittedRefs);
  const layout = action.includeLayout ? sanitizeSnapshotLayout(result.layout) : undefined;
  return {
    url: scope.currentUrl,
    title: scope.currentTitle,
    docEpoch: scope.docEpoch,
    modeEpoch: scope.modeEpoch,
    viewport: { ...scope.viewport },
    readyState: scrubText(result.readyState, 32) || "complete",
    hasPasswordField: result.hasPasswordField === true || elements.some(element => element.isPassword),
    hasCaptchaSignal: result.hasCaptchaSignal === true,
    elements,
    ...(popupScroll ? { popupScroll } : {}),
    ...(layout ? { layout } : {}),
    filePicker: scope.filePicker,
    text: scrubText(result.text, 16_000),
    ...(dialogText ? { dialogText } : {}),
    ...(typeof nextOffset === "number" && Number.isInteger(nextOffset) && nextOffset > action.offset && nextOffset <= 100_000
      ? { nextOffset } : {}),
    ...(action.includeScreenshot && typeof screenshotBase64 === "string" && screenshotBase64.length <= 4 * 1024 * 1024 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(screenshotBase64) ? { screenshotBase64 } : {}),
  };
}

interface BrowserPointerAction {
  op: "pointer";
  action: "click" | "drag";
  origin: string;
  docEpoch: number;
  fromRef?: string;
  toRef?: string;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  steps?: number;
}

export function scrollCommand(scope: ActiveScope, action: BrowserScrollAction) {
  const dx = action.dx === undefined ? 0 : action.dx;
  const dy = action.dy === undefined ? 0 : action.dy;
  if (!Number.isInteger(dx) || dx < -2000 || dx > 2000 || !Number.isInteger(dy) || dy < -2000 || dy > 2000) {
    throw new Error("Scroll deltas must be integers between -2000 and 2000.");
  }
  const hasRef = action.ref !== undefined;
  const hasCoord = action.x !== undefined || action.y !== undefined;
  if (hasRef && hasCoord) {
    throw new Error("Provide either ref or (x, y) coordinates when scrolling, not both.");
  }
  if (hasRef) {
    if (typeof action.ref !== "string" || !REF_RE.test(action.ref)) {
      throw new Error("Invalid element reference for scroll.");
    }
    if (!scope.refs.has(action.ref)) {
      throw new Error("Element reference is missing or invalidated. Take a fresh browser_snapshot first.");
    }
    return { op: "scroll" as const, dx, dy, ref: action.ref, expectedDocEpoch: scope.docEpoch };
  }
  if (hasCoord) {
    const pt = checkViewportCoord(scope, action.x, action.y);
    return { op: "scroll" as const, dx, dy, x: pt.x, y: pt.y, expectedDocEpoch: scope.docEpoch };
  }
  return { op: "scroll" as const, dx, dy };
}

function checkViewportCoord(scope: ActiveScope, x: unknown, y: unknown) {
  if (!Number.isInteger(x) || !Number.isInteger(y)) throw new Error("Pointer coordinates must be integers.");
  const nx = x as number, ny = y as number;
  if (nx < 0 || ny < 0 || nx >= scope.viewport.width || ny >= scope.viewport.height) {
    throw new Error(`Pointer coordinates (${nx}, ${ny}) are outside the ${scope.viewport.width}x${scope.viewport.height} viewport.`);
  }
  return { x: nx, y: ny };
}

function assertSafeDragRef(meta: BrowserElementRef, currentOrigin: string) {
  if (meta.isPassword) throw new Error("Password fields require manual control. Call browser_request_takeover instead.");
  if (meta.isFileInput) throw new Error("Use browser_upload for file inputs.");
  if (meta.isDownloadLink) throw new Error("File downloads are disabled in Hosted Browser.");
  if (meta.disabled) throw new Error("Target control is disabled.");
  if (meta.formActionOrigin && currentOrigin && meta.formActionOrigin !== currentOrigin) {
    throw new Error("Cross-origin form controls cannot be dragged.");
  }
  if (meta.href) {
    try {
      if (new URL(meta.href).origin !== currentOrigin) throw new Error("Cross-origin links cannot be dragged.");
    } catch (err) {
      if (err instanceof Error && err.message.includes("Cross-origin")) throw err;
    }
  }
  const destructive = matchDestructivePhrase(meta.name || meta.role || meta.tag);
  if (destructive) throw new Error(`Sensitive control (“${destructive}”) cannot be dragged.`);
}

export function samplePointerPoints(from: { x: number; y: number }, to?: { x: number; y: number }): Array<{ x: number; y: number }> {
  if (!to) return [from];
  const seen = new Set<string>();
  const points: Array<{ x: number; y: number }> = [];
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    const x = Math.round(from.x + (to.x - from.x) * t);
    const y = Math.round(from.y + (to.y - from.y) * t);
    const key = `${x},${y}`;
    if (!seen.has(key)) {
      seen.add(key);
      points.push({ x, y });
    }
  }
  return points;
}

export function validatePointerHits(rawPoints: unknown, expectedCount: number, currentOrigin: string): void {
  if (!Array.isArray(rawPoints) || rawPoints.length !== expectedCount) {
    throw new Error("Could not verify target elements at those coordinates. Take a fresh browser_snapshot.");
  }
  for (const raw of rawPoints) {
    if (!raw || typeof raw !== "object") throw new Error("Invalid pointer inspection result.");
    const hit = raw as Record<string, unknown>;
    if (hit.isPassword === true) throw new Error("Password fields require manual control. Call browser_request_takeover instead.");
    if (hit.isFileInput === true) throw new Error("File inputs cannot be clicked by coordinates. Use browser_upload or browser_request_takeover.");
    if (hit.isDownloadLink === true) throw new Error("File downloads are disabled in Hosted Browser.");
    if (hit.isCaptchaFrame === true) throw new Error("CAPTCHA challenges require manual control. Call browser_request_takeover instead.");
    if (hit.isCrossOriginFrame === true) {
      throw new Error("Cross-origin embedded frames cannot be operated by coordinates. Call browser_request_takeover if needed.");
    }
    if (hit.disabled === true) throw new Error("Target control at those coordinates is disabled.");
    if (hit.isSubmit === true) {
      throw new Error("Target at those coordinates submits a form. Call browser_snapshot and use browser_click with its @eN ref.");
    }
    const formOrigin = typeof hit.formActionOrigin === "string" ? hit.formActionOrigin : "";
    if (formOrigin && currentOrigin && formOrigin !== currentOrigin) {
      throw new Error("Target at those coordinates belongs to a cross-origin form. Call browser_snapshot and use browser_click with its @eN ref.");
    }
    const href = typeof hit.href === "string" ? hit.href : "";
    if (href) {
      try {
        if (currentOrigin && new URL(href).origin !== currentOrigin) {
          throw new Error("Target at those coordinates links to another origin. Call browser_snapshot and use browser_click with its @eN ref.");
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes("another origin")) throw err;
      }
    }
    const label = scrubText(hit.name, 140);
    const destructive = matchDestructivePhrase(label);
    if (destructive) {
      throw new Error(`Target at those coordinates looks sensitive (“${destructive}”). Call browser_snapshot and use browser_click with its @eN ref.`);
    }
    if (hit.isStandardControl === true) {
      const consent = matchConsentPhrase(label);
      if (consent) {
        throw new Error(`Target at those coordinates is a confirmation control (“${consent}”). Call browser_snapshot and use browser_click with its @eN ref.`);
      }
    }
  }
}

export async function executePointerAction(
  scope: ActiveScope,
  action: BrowserPointerAction,
  expectedDocEpoch: number,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const currentOrigin = normalizeOrigin(scope.currentUrl);
  if (action.origin !== currentOrigin || scope.docEpoch !== expectedDocEpoch || !scope.approvedOrigins.has(currentOrigin)) {
    throw new Error("The page changed before this pointer action.");
  }
  const steps = action.steps === undefined ? undefined :
    Number.isInteger(action.steps) && action.steps >= 1 && action.steps <= 60 ? action.steps : (() => { throw new Error("Pointer drag steps must be an integer between 1 and 60."); })();
  if (action.action === "drag" && (action.fromRef !== undefined || action.toRef !== undefined)) {
    if (typeof action.fromRef !== "string" || typeof action.toRef !== "string") {
      throw new Error("Provide both fromRef and toRef for a ref-based drag.");
    }
    const fromMeta = scope.refs.get(action.fromRef);
    const toMeta = scope.refs.get(action.toRef);
    if (!fromMeta || !toMeta) throw new Error("Element reference is missing or invalidated. Take a fresh browser_snapshot first.");
    assertSafeDragRef(fromMeta, currentOrigin);
    assertSafeDragRef(toMeta, currentOrigin);
    return await sendGuestCommand<Record<string, unknown>>(
      scope,
      { op: "pointer", action: "drag", fromRef: action.fromRef, toRef: action.toRef, ...(steps ? { steps } : {}), expectedDocEpoch },
      { timeoutMs: 30_000, isAgent: true, signal },
    );
  }
  if (action.action !== "click" && action.action !== "drag") throw new Error("Invalid browser pointer action.");
  const from = checkViewportCoord(scope, action.x, action.y);
  const to = action.action === "drag" ? checkViewportCoord(scope, action.toX, action.toY) : undefined;
  const points = samplePointerPoints(from, to);
  const inspection = await sendGuestCommand<Record<string, unknown>>(
    scope,
    { op: "inspect_points", points, expectedDocEpoch },
    { timeoutMs: 10_000, isAgent: true, signal },
  );
  if (scope.docEpoch !== expectedDocEpoch || normalizeOrigin(scope.currentUrl) !== currentOrigin) {
    throw new Error("The page changed before executing the pointer action.");
  }
  validatePointerHits(inspection.points, points.length, currentOrigin);
  return await sendGuestCommand<Record<string, unknown>>(
    scope,
    {
      op: "pointer",
      action: action.action,
      x: from.x,
      y: from.y,
      ...(to ? { toX: to.x, toY: to.y } : {}),
      ...(steps ? { steps } : {}),
      expectedDocEpoch,
    },
    { timeoutMs: 30_000, isAgent: true, signal },
  );
}

export type BrowserAgentAction =
  | { op: "open"; url: string }
  | { op: "navigate"; direction: "back" | "forward" | "reload" }
  | BrowserSnapshotAction
  | { op: "click"; ref: string; origin?: string; docEpoch?: number }
  | BrowserPointerAction
  | ({ op: "upload" } & BrowserUpload)
  | { op: "type"; ref: string; text: string; clear?: boolean; pressEnter?: boolean; origin?: string; docEpoch?: number }
  | { op: "select"; ref: string; values: string[]; origin?: string; docEpoch?: number }
  | { op: "press"; key: string; origin?: string; docEpoch?: number }
  | BrowserScrollAction;

export async function reviewBrowserAction(scope: ActiveScope, action: BrowserAgentAction,
  transactions: import("./transaction.ts").TransactionReview, signal: AbortSignal) {
  const revision = scope.permissions.revision;
  const url = scope.currentUrl;
  const epoch = scope.docEpoch;
  await transactions.browser(url, action, signal, { scopeId: scope.scopeId, sessionActions: scope.permissions.actions, refs: scope.refs });
  signal.throwIfAborted();
  if (scope.mode !== "agent" || scope.permissions.revision !== revision || scope.currentUrl !== url ||
      scope.docEpoch !== epoch) throw new Error("Browser state changed during review.");
}

export interface BrowserUpload {
  origin: string;
  docEpoch: number;
  pickerId?: number;
  ref?: string;
  files: BrowserFile[];
}

export function uploadCommand(scope: ActiveScope, action: BrowserUpload) {
  const { files, origin, docEpoch, pickerId, ref } = action;
  if (scope.docEpoch !== docEpoch || normalizeOrigin(scope.currentUrl) !== origin || !scope.approvedOrigins.has(origin)) {
    throw new Error("The upload destination changed.");
  }
  if (!Array.isArray(files) || !files.length || files.length > MAX_BROWSER_FILES) throw new Error("Invalid file count.");
  if (pickerId !== undefined) {
    if (!scope.filePicker || scope.filePicker.id !== pickerId || (!scope.filePicker.multiple && files.length > 1)) {
      throw new Error("Choose the file control again.");
    }
  } else {
    const field = ref && scope.refs.get(ref);
    if (!field || !field.isFileInput || field.disabled) throw new Error("Choose a file input in the current snapshot.");
  }
  let bytes = 0;
  for (const file of files) {
    if (!file || typeof file.name !== "string" || !file.name || file.name.length > 255 ||
        /[\\/\p{C}]/u.test(file.name) || /^\.{1,2}$/.test(file.name) ||
        typeof file.mime !== "string" || !/^[\w.+-]{1,100}\/[\w.+-]{1,160}$/.test(file.mime) ||
        typeof file.data !== "string" || !file.data || file.data.length % 4 || file.data.length > MAX_BROWSER_UPLOAD * 4 / 3 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(file.data)) throw new Error("Invalid browser upload.");
    bytes += Buffer.byteLength(file.data, "base64");
    if (bytes > MAX_BROWSER_UPLOAD) throw new Error("This upload exceeds the size limit.");
  }
  return { op: "upload", files: files.map(({ name, mime, data }) => ({ name, mime, data })),
    origin, expectedDocEpoch: docEpoch, ...(pickerId ? { pickerId } : { ref }) };
}

export function sendGuestCommand<T = Record<string, unknown>>(
  scope: ActiveScope,
  cmd: Record<string, unknown>,
  opts: { timeoutMs?: number; isAgent?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  if ((scope.stopped || scope.closing) && cmd.op !== "cookie_checkpoint") return Promise.reject(new Error("Hosted browser session is closed."));
  const id = scope.nextCmdId++;
  const timeoutMs = (opts.timeoutMs ?? 30_000) * (scope.pace ?? 1);
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      scope.pendingCommands.delete(id);
    };
    const onAbort = () => { cleanup(); reject(new Error("Browser action was cancelled.")); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("Browser action timed out.")); }, timeoutMs);
    timer.unref();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    scope.pendingCommands.set(id, {
      resolve: (val) => { cleanup(); resolve(val as T); },
      reject: (err) => { cleanup(); reject(err); },
      timer,
      isAgent: opts.isAgent === true,
    });
    try {
      scope.guest.child.stdin.write(encodeJsonLine({ ...cmd, id }));
    } catch {
      cleanup();
      reject(new Error("Browser VM channel is closed."));
    }
  });
}

// Fetch metadata is an untrusted display hint. It must never grant access to an origin.
export function noteBlockedOrigin(
  scope: ActiveScope,
  origin: string,
  reason: string,
  hardDenied: boolean,
  destination?: string,
) {
  const blocked = scope.blockedOrigins;
  const parent = destination && destination !== "document" ? httpTarget(scope.currentUrl)?.origin : undefined;
  // A frame-owned fetch on a trusted page already passed the broker. Chromium's
  // own background fetches have no matching frame. Keep denying those without
  // inviting the user to grant the background host permanent page access.
  if (!hardDenied && destination === "empty" && parent && scope.approvedOrigins.has(parent) &&
      scope.permissions.resources.has(parent)) return;
  const previous = blocked.get(origin);
  if (!previous && blocked.size >= BROWSER_MAX_BLOCKED_ORIGINS) {
    // Keep blocked destinations visible through a burst of asset failures.
    // When all slots are destinations, only a new destination can displace one.
    const asset = [...blocked.values()].find(row => !row.navigation);
    if (!asset && destination !== "document") return;
    const oldest = asset?.origin ?? blocked.keys().next().value;
    if (oldest !== undefined) blocked.delete(oldest);
  }
  const resources = [...(previous?.resources ?? [])];
  if (destination === "style" || destination === "script" || destination === "font" || destination === "image") {
    if (!resources.includes(destination)) resources.push(destination);
  }
  blocked.set(origin, {
    origin, resources,
    ...(destination === "document" || previous?.navigation ? { navigation: true } : {}),
    resourceParent: previous && previous.resourceParent !== parent ? undefined : parent,
    reason: previous?.hardDenied && !hardDenied ? previous.reason : reason,
    hardDenied: previous?.hardDenied || hardDenied,
    count: (previous?.count ?? 0) + 1,
    lastSeenAt: Date.now(),
  });
}

// Old dependency failures need a reload. Leave navigation, unknown and Web
// Policy denials visible without requesting a separate grant for each asset.
export function clearResourceNotices(scope: ActiveScope, parent: string) {
  for (const [origin, row] of scope.blockedOrigins) {
    if (!row.hardDenied && row.resourceParent === parent) scope.blockedOrigins.delete(origin);
  }
}

// Even a same-URL reload needs fresh request attribution and blocked-site notices.
export function beginBrowserNavigation(scope: ActiveScope) {
  scope.blockedOrigins.clear();
  scope.refs.clear();
  scope.permissions.resetRequests();
}

/** Chromium never recovers a crashed tab, so every later command would fail. Close the session. */
export async function closeCrashedBrowser(error: unknown, stop: () => Promise<unknown>): Promise<never> {
  if (!(error instanceof Error) || !/\b(?:Target|Page) crashed\b/.test(error.message.split("\n", 1)[0] ?? "")) throw error;
  await stop();
  throw new Error(BROWSER_TAB_CRASHED);
}

export function handleGuestFrame(scope: ActiveScope, msg: Record<string, unknown>, maxBandwidthBps: number, broadcast: () => void, stop: () => void) {
  // Stop rejects every earlier waiter. Only the final cookie checkpoint can still reply.
  if (msg.op === "reply" && Number.isSafeInteger(msg.id)) {
    const waiter = scope.pendingCommands.get(msg.id as number);
    if (!waiter) return;
    if (msg.ok === true) waiter.resolve(msg.result);
    else waiter.reject(new Error(typeof msg.error === "string" ? msg.error : "Browser command failed."));
    return;
  }
  if (scope.stopped) return;
  if (msg.op === "page_navigation") {
    scope.navigationEpoch++;
    scope.permissions.beginDocument(scope, msg.origin);
    // A link or sign-in redirect can start a new document without an agent action.
    if (typeof msg.origin === "string" && scope.approvedOrigins.has(msg.origin)) scope.blockedOrigins.clear();
    return;
  }
  if (msg.op === "page_resource") return scope.permissions.note(scope, msg);
  if (msg.op === "page_resource_end") return scope.permissions.endRequest(msg.requestId);
  if (msg.op === "state") {
    if (Number.isInteger(msg.docEpoch) && (msg.docEpoch as number) !== scope.docEpoch) {
      scope.docEpoch = msg.docEpoch as number;
      scope.refs.clear();
    }
    const picker = msg.filePicker as Partial<BrowserFilePicker> | undefined;
    scope.filePicker = picker && typeof picker.id === "number" && Number.isSafeInteger(picker.id) && picker.id > 0
      ? { id: picker.id, multiple: picker.multiple === true } : undefined;
    if (typeof msg.url === "string") scope.permissions.updateUrl(scope, msg.url);
    if (msg.viewport && typeof msg.viewport === "object") {
      const v = msg.viewport as { width?: unknown; height?: unknown };
      if (Number.isFinite(v.width) && Number.isFinite(v.height)) {
        scope.viewport = { width: Number(v.width), height: Number(v.height) };
      }
    }
    broadcast();
    return;
  }
  if (msg.op === "frame" && typeof msg.jpegBase64 === "string") {
    deliverBrowserFrame(scope, msg, msg.jpegBase64, maxBandwidthBps);
    return;
  }
  if (msg.op === "fatal") stop();
}

// Revoke supervision, outbound traffic and all commands before taking the
// bounded, local-only cookie checkpoint. No page action may delay Stop.
export function revokeBrowserScope(scope: ActiveScope) {
  scope.stopped = true;
  scope.permissions.resetRequests();
  scope.closing = true;
  scope.mode = "paused";
  scope.modeEpoch++;
  clearInterval(scope.watchdog);
  clearTimeout(scope.frameRetry);
  scope.refs.clear();
  scope.latestFrame = null;
  scope.agentAbort?.abort();
  scope.abort.abort();

  for (const waiter of scope.pendingCommands.values()) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error("Hosted browser was stopped."));
  }
  scope.pendingCommands.clear();
  for (const sub of Array.from(scope.subscribers)) {
    try { sub.send({ type: "stopped", scopeId: scope.scopeId }); } catch { /* Closing. */ }
    sub.close();
  }
}

export function initialBrowserMetrics(coldStartMs: number, ready: Pick<BrowserMetrics, "sandboxVerified" | "chromiumVersion">): BrowserMetrics {
  return {
    coldStartMs, sandboxVerified: ready.sandboxVerified, chromiumVersion: ready.chromiumVersion,
    requestsAllowed: 0, requestsDenied: 0, requestsFailed: 0, peakActiveWorkers: 0,
    framesReceived: 0, framesDropped: 0, lastFrameAgeMs: 0, lastInputLatencyMs: 0, stopDurationMs: null,
  };
}

export function pauseBrowserScope(scope: ActiveScope, reason: BrowserPauseReason, broadcast: () => void) {
  if (scope.stopped || (scope.mode === "paused" && scope.pauseReason === reason)) return;
  if (scope.mode !== "paused") scope.resumeTakeover = scope.mode === "takeover";
  scope.mode = "paused";
  scope.pauseReason = reason;
  scope.modeEpoch++;
  scope.permissions.resetRequests();
  scope.refs.clear();
  scope.latestFrame = null;
  scope.agentAbort?.abort();
  broadcast();
}

export function canAutoResumeAgent(scope: ActiveScope): boolean {
  return (
    scope.mode === "paused" &&
    !scope.resumeTakeover &&
    scope.pauseReason !== "user-paused" &&
    scope.pauseReason !== "takeover-requested"
  );
}

// Recover from non-user, non-takeover supervision pauses when the user returns or the agent acts.
export function resumeAgentScope(scope: ActiveScope, presenceTtlMs: number, broadcast: () => void, now = Date.now()): boolean {
  if (!canAutoResumeAgent(scope)) return false;
  scope.mode = "agent";
  scope.pauseReason = null;
  scope.resumeTakeover = false;
  scope.modeEpoch++;
  scope.lastInputSeq = 0;
  scope.latestFrame = null;
  scope.presenceExpiresAt = now + presenceTtlMs;
  scope.lastActivityAt = now;
  broadcast();
  requestBrowserFrame(scope);
  return true;
}

// A live SSE connection can remain healthy while a one-off screenshot times
// out. Only a visible subscriber can request another viewport, never a reload.
export function requestBrowserFrame(scope: ActiveScope) {
  if (scope.stopped || !scope.supervisorVisible || !scope.subscribers.size || scope.capturingFrame) return;
  scope.capturingFrame = true;
  void sendGuestCommand(scope, { op: "capture_frame" }, { timeoutMs: 5_000 })
    .catch(() => { /* The next visible heartbeat can retry a missing frame. */ })
    .finally(() => { scope.capturingFrame = false; });
}

export function subscribeToFrames(scope: ActiveScope,
  params: { controllerSessionId: string; signal: AbortSignal; send: FrameSubscriber["send"] }, disconnected: () => void) {
  return new Promise<void>((resolve) => {
    let finished = false;
    const sub: FrameSubscriber = {
      sessionId: params.controllerSessionId,
      send: params.send,
      signal: params.signal,
      close: () => {
        if (finished) return;
        finished = true;
        params.signal.removeEventListener("abort", onAbort);
        scope.subscribers.delete(sub);
        if (scope.subscribers.size === 0 && !scope.stopped) disconnected();
        resolve();
      },
    };
    const onAbort = () => sub.close();
    params.signal.addEventListener("abort", onAbort, { once: true });
    scope.subscribers.add(sub);
    sub.send({ type: "state", state: snapshotOfScope(scope) });
    const frame = scope.latestFrame;
    if (frame && frame.docEpoch === scope.docEpoch && frame.modeEpoch === scope.modeEpoch) {
      sub.send({ type: "frame", frame });
    } else if (!params.signal.aborted) {
      requestBrowserFrame(scope);
    }
    if (params.signal.aborted) sub.close();
  });
}

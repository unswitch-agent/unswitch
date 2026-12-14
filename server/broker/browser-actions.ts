import { MAX_BROWSER_FILES, MAX_BROWSER_UPLOAD, type BrowserFile, type BrowserFilePicker } from "../../shared/browser-navigation.ts";
import { encodeJsonLine } from "../workers/framing.mjs";
import { httpTarget } from "../../shared/http-target.ts";
import {
  BROWSER_MAX_BLOCKED_ORIGINS, deliverBrowserFrame, normalizeOrigin, sanitizeSnapshotElements, scrubText,
  snapshotOfScope, type ActiveScope, type FrameSubscriber, type BrowserMetrics,
} from "./browser-egress-gate.ts";

export type BrowserSnapshotAction = { op: "snapshot"; offset?: number; query?: string; includeScreenshot?: boolean };

export function snapshotCommand({ offset = 0, query = "", includeScreenshot = false }: BrowserSnapshotAction) {
  if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) throw new Error("Invalid browser snapshot offset.");
  if (typeof query !== "string" || query.trim().length > 128) throw new Error("Invalid browser snapshot query.");
  if (typeof includeScreenshot !== "boolean") throw new Error("Invalid browser snapshot screenshot option.");
  return { op: "snapshot" as const, offset, query: query.trim(), includeScreenshot };
}

export function snapshotResult(scope: ActiveScope, action: ReturnType<typeof snapshotCommand>, result: Record<string, unknown>) {
  const elements = sanitizeSnapshotElements(result.elements);
  const dialogText = scrubText(result.dialogText, 4_000);
  const { nextOffset, screenshotBase64 } = result;
  for (const element of elements) scope.refs.set(element.ref, element);
  return {
    url: scope.currentUrl,
    title: scope.currentTitle,
    docEpoch: scope.docEpoch,
    readyState: scrubText(result.readyState, 32) || "complete",
    hasPasswordField: result.hasPasswordField === true || elements.some(element => element.isPassword),
    hasCaptchaSignal: result.hasCaptchaSignal === true,
    elements,
    filePicker: scope.filePicker,
    text: scrubText(result.text, 16_000),
    ...(dialogText ? { dialogText } : {}),
    ...(typeof nextOffset === "number" && Number.isInteger(nextOffset) && nextOffset > action.offset && nextOffset <= 100_000
      ? { nextOffset } : {}),
    ...(action.includeScreenshot && typeof screenshotBase64 === "string" && screenshotBase64.length <= 4 * 1024 * 1024 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(screenshotBase64) ? { screenshotBase64 } : {}),
  };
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
  const timeoutMs = opts.timeoutMs ?? 30_000;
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
    const oldest = blocked.keys().next().value;
    if (oldest !== undefined) blocked.delete(oldest);
  }
  const resources = [...(previous?.resources ?? [])];
  if (destination === "style" || destination === "script" || destination === "font" || destination === "image") {
    if (!resources.includes(destination)) resources.push(destination);
  }
  blocked.set(origin, {
    origin, resources,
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
    scope.permissions.beginDocument(scope, msg.origin);
    // A link or sign-in redirect can start a new document without an agent action.
    if (typeof msg.origin === "string" && scope.approvedOrigins.has(msg.origin)) scope.blockedOrigins.clear();
    return;
  }
  if (msg.op === "page_resource") return scope.permissions.note(scope, msg);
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

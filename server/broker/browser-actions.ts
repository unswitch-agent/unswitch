import { MAX_BROWSER_FILES, MAX_BROWSER_UPLOAD, type BrowserFile, type BrowserFilePicker } from "../../shared/browser-navigation.ts";
import { encodeJsonLine } from "../workers/framing.mjs";
import { deliverBrowserFrame, normalizeOrigin, snapshotOfScope, type ActiveScope, type FrameSubscriber, type BrowserMetrics } from "./browser-egress-gate.ts";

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
  if (msg.op === "page_resource") return scope.permissions.note(scope, msg);
  if (msg.op === "state") {
    if (Number.isInteger(msg.docEpoch) && (msg.docEpoch as number) !== scope.docEpoch) {
      scope.docEpoch = msg.docEpoch as number;
      scope.refs.clear();
    }
    const picker = msg.filePicker as Partial<BrowserFilePicker> | undefined;
    scope.filePicker = picker && typeof picker.id === "number" && Number.isSafeInteger(picker.id) && picker.id > 0
      ? { id: picker.id, multiple: picker.multiple === true } : undefined;
    if (typeof msg.url === "string") {
      if (scope.currentUrl !== msg.url) scope.permissions.resetRequests();
      scope.currentUrl = msg.url;
    }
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
    if (scope.latestFrame) sub.send({ type: "frame", frame: scope.latestFrame });
    else if (scope.mode !== "paused" && !params.signal.aborted) {
      void sendGuestCommand(scope, { op: "capture_frame" }, { timeoutMs: 5_000 }).catch(() => {});
    }
    if (params.signal.aborted) sub.close();
  });
}

import { httpTarget } from "../../shared/http-target.ts";
import { browserAddress, type BrowserSessionGrant } from "../../shared/browser-navigation.ts";

interface Page {
  currentUrl: string;
  approvedOrigins: Set<string>;
  stopped: boolean;
  mode?: string;
}

interface FrameRequest {
  requestId?: number;
  key: string;
  source: string;
  preflighted: boolean;
  until: number;
}

const FRAME_REQUEST_TTL_MS = 2_500;
const QUEUED_REQUEST_TTL_MS = 20_000;
const MAX_FRAME_REQUESTS = 512;

function matchDeadline(requestId?: number) {
  return Date.now() + (requestId === undefined ? FRAME_REQUEST_TTL_MS : QUEUED_REQUEST_TTL_MS);
}

// Match Playwright's frame-owned requests on the VM control pipe with the
// corresponding proxy request. Either pipe can arrive first. Matches are
// short-lived, confined to one approved parent in one VM, and limited to
// one request with its optional CORS preflight.
export class BrowserPermissions {
  actions = false;
  revision = 0;
  readonly resources = new Set<string>();
  private epoch = 0;
  private nextParent?: string;
  private readonly seen: FrameRequest[] = [];
  private readonly liveIds = new Set<number>();
  private lastRequestId = 0;
  private readonly waiting = new Set<{ accepts: (row: FrameRequest) => boolean; done: (row?: FrameRequest) => void }>();

  constructor(saved: string[] = []) {
    for (const site of saved.slice(0, 256)) {
      if (browserAddress(site)?.origin === site) this.resources.add(site);
    }
  }

  update(kind: "actions" | "resources", origin: string, enabled: boolean) {
    if (kind === "actions") this.actions = enabled;
    else if (enabled) this.resources.add(origin);
    else this.resources.delete(origin);
    this.revision++;
    if (kind === "resources" && !enabled) this.resetRequests();
  }

  grant(scopeId: string | null, origin: string, grant?: BrowserSessionGrant) {
    if (!grant) return;
    if (scopeId !== grant.scopeId || origin !== grant.origin || this.revision !== grant.revision) {
      throw new Error("The browser session changed. Review the permissions again.");
    }
    if (grant.choice.actions === true) this.update("actions", origin, true);
    if (grant.choice.resources === true) this.update("resources", origin, true);
  }

  resetRequests() {
    this.epoch++;
    this.nextParent = undefined;
    this.seen.length = 0;
    this.liveIds.clear();
    for (const item of this.waiting) item.done();
  }

  get requestEpoch() {
    return this.epoch;
  }

  // The proxy may see early assets before the guest announces the committed
  // URL. This queues a possible match but never authorizes an uncommitted page.
  beginDocument(page: Page, origin: unknown) {
    this.resetRequests();
    if (!page.stopped && page.mode !== "paused" && typeof origin === "string" && page.approvedOrigins.has(origin) && this.resources.has(origin)) {
      this.nextParent = origin;
    }
  }

  updateUrl(page: Page, url: string) {
    const next = httpTarget(url)?.origin;
    // The guest announces document requests separately. Hash routes and
    // history.replaceState can change the entire path during a pending fetch.
    if (next && this.nextParent === next) this.nextParent = undefined;
    else if (page.currentUrl !== url && (!next || next !== httpTarget(page.currentUrl)?.origin)) this.resetRequests();
    page.currentUrl = url;
  }

  private parent(page: Page) {
    const origin = httpTarget(page.currentUrl)?.origin;
    return !page.stopped && page.mode !== "paused" && origin && page.approvedOrigins.has(origin) && this.resources.has(origin) ? origin : undefined;
  }

  note(page: Page, msg: Record<string, unknown>) {
    if (this.nextParent || typeof msg.parent !== "string" || msg.parent !== this.parent(page) || typeof msg.method !== "string" ||
        typeof msg.url !== "string" || msg.url.length > 8192 || msg.method.length > 10) return;
    const key = JSON.stringify([msg.parent, msg.method, msg.url]);
    const source = msg.source ?? msg.parent;
    if (typeof source !== "string" || httpTarget(source)?.origin !== source) return;
    // Chromium can queue a dependency behind other connections long before
    // it reaches the proxy. Extend the window only for requests whose end
    // the guest tracks. IDs increase across documents for the life of the VM.
    const { requestId } = msg;
    if (requestId !== undefined) {
      if (typeof requestId !== "number" || !Number.isSafeInteger(requestId) || requestId <= this.lastRequestId) return;
      this.lastRequestId = requestId;
      if (this.liveIds.size >= MAX_FRAME_REQUESTS) this.endRequest(this.liveIds.values().next().value);
      this.liveIds.add(requestId);
    }
    const row = { requestId, key, source, preflighted: false, until: matchDeadline(requestId) };
    for (const item of this.waiting) {
      if (item.accepts(row)) return item.done(row);
    }
    this.remember(row);
  }

  endRequest(requestId: unknown) {
    if (typeof requestId !== "number" || !this.liveIds.delete(requestId)) return;
    const index = this.seen.findIndex(row => row.requestId === requestId);
    if (index !== -1) this.seen.splice(index, 1);
  }

  private remember(row: FrameRequest) {
    const now = Date.now();
    while (this.seen.length >= MAX_FRAME_REQUESTS || (this.seen.length && this.seen[0]!.until <= now)) this.seen.shift();
    this.seen.push(row);
  }

  // Return a live authorization check, never a reusable destination grant.
  async match(page: Page, req: { method: string; url: string; headers: Record<string, string> }) {
    const parent = this.nextParent ?? this.parent(page);
    const dest = req.headers["sec-fetch-dest"];
    if (!parent || dest === "document" || (req.headers["sec-fetch-mode"] === "navigate" && dest !== "iframe" && dest !== "frame")) return;
    const epoch = this.epoch;
    // Chromium sends an OPTIONS preflight before some cross-origin requests.
    // It must match the actual frame request, and can only use that signal once.
    const requested = req.method === "OPTIONS" && req.headers["access-control-request-method"];
    const key = JSON.stringify([parent, requested || req.method, req.url]);
    const now = Date.now();
    const accepts = (row: FrameRequest) => {
      if (row.key !== key || (requested && row.preflighted)) return false;
      const source = req.headers.origin;
      if (requested || row.preflighted) return source === row.source;
      return !source || source === "null" || source === row.source;
    };
    const index = this.seen.findIndex(row => row.until > now && accepts(row));
    let signal = index === -1 ? undefined : this.seen.splice(index, 1)[0];
    if (!signal) {
      if (this.waiting.size >= 256) return;
      signal = await new Promise<FrameRequest | undefined>(resolve => {
        // Chromium's preflight may reach the proxy well before the VM reports
        // the underlying fetch. An unmatched proxy request has no guest ID.
        const waitMs = requested ? FRAME_REQUEST_TTL_MS : 1_000;
        const entry = {
          accepts: (row: FrameRequest) => accepts(row) && Date.now() < now + waitMs,
          done: (row?: FrameRequest) => {
            clearTimeout(timeout);
            this.waiting.delete(entry);
            resolve(row);
          },
        };
        const timeout = setTimeout(() => entry.done(), waitMs);
        this.waiting.add(entry);
      });
      if (!signal) return;
    }
    const { source, requestId } = signal;
    const live = () => this.epoch === epoch && this.parent(page) === parent &&
      (requestId === undefined || this.liveIds.has(requestId));
    // A slow OPTIONS response should not consume the POST's matching window.
    // Only a successful preflight can release that single follow-up request.
    let released = false;
    return { live, preflightSucceeded: requested ? () => {
      if (released || !live()) return;
      released = true;
      this.remember({ requestId, key, source, preflighted: true, until: matchDeadline(requestId) });
    } : undefined };
  }
}

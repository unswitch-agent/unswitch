import { httpTarget } from "../../shared/http-target.ts";
import { browserAddress, type BrowserSessionGrant } from "../../shared/browser-navigation.ts";

interface Page {
  currentUrl: string;
  approvedOrigins: Set<string>;
  stopped: boolean;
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
  private readonly seen: { key: string; until: number; preflight: boolean }[] = [];
  private readonly waiting = new Set<{ key: string; preflight: boolean; done: (matched: boolean) => void }>();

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
    if (kind === "resources") this.resetRequests();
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
    this.seen.length = 0;
    for (const item of this.waiting) item.done(false);
  }

  private parent(page: Page) {
    const origin = httpTarget(page.currentUrl)?.origin;
    return !page.stopped && origin && page.approvedOrigins.has(origin) && this.resources.has(origin) ? origin : undefined;
  }

  note(page: Page, msg: Record<string, unknown>) {
    if (!msg.parent || msg.parent !== this.parent(page) || typeof msg.method !== "string" ||
        typeof msg.url !== "string" || msg.url.length > 8192 || msg.method.length > 10) return;
    const key = JSON.stringify([msg.parent, msg.method, msg.url]);
    let preflight = false;
    for (const item of this.waiting) {
      if (item.key !== key || (preflight && item.preflight)) continue;
      item.done(true);
      if (!item.preflight) return;
      preflight = true;
    }
    const now = Date.now();
    while (this.seen.length >= 512 || (this.seen.length && this.seen[0]!.until <= now)) this.seen.shift();
    this.seen.push({ key, preflight, until: now + 2500 });
  }

  // Return a live authorization check, never a reusable destination grant.
  async match(page: Page, req: { method: string; url: string; headers: Record<string, string> }) {
    const parent = this.parent(page);
    const dest = req.headers["sec-fetch-dest"];
    if (!parent || dest === "document" || (req.headers["sec-fetch-mode"] === "navigate" && dest !== "iframe" && dest !== "frame")) return;
    const epoch = this.epoch;
    // Chromium sends an OPTIONS preflight before some cross-origin requests.
    // It must match the actual frame request, and can only use that signal once.
    const requested = req.method === "OPTIONS" && req.headers["access-control-request-method"];
    const preflight = !!requested;
    if (preflight && req.headers.origin !== parent) return;
    const key = JSON.stringify([parent, requested || req.method, req.url]);
    const now = Date.now();
    const index = this.seen.findIndex(row => row.until > now && row.key === key && (!preflight || !row.preflight));
    if (index !== -1) {
      if (preflight) this.seen[index]!.preflight = true;
      else this.seen.splice(index, 1);
    } else {
      if (this.waiting.size >= 256) return;
      const matched = await new Promise<boolean>(resolve => {
        const entry = { key, preflight, done: (ok: boolean) => {
          clearTimeout(timeout);
          this.waiting.delete(entry);
          resolve(ok);
        } };
        const timeout = setTimeout(() => entry.done(false), 350);
        this.waiting.add(entry);
      });
      if (!matched) return;
    }
    return () => this.epoch === epoch && this.parent(page) === parent;
  }
}

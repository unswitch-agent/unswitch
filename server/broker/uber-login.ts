// Interactive sign-in uses a new, non-persistent browser context. Neither the
// runtime nor the CLI can navigate the window, inspect the page or send input.
import { createCipheriv, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Browser, BrowserContext, Page, Request } from "playwright-core";
import { BRAND } from "../../shared/brand.ts";
import { detectHostPlatform } from "../../shared/host-platform.ts";
import type { UberSignInError } from "../../shared/uber.ts";
import type { UberConnection } from "../connectors/uber-review.ts";
import { UberCliError } from "../connectors/uber-operations.ts";
import { checkProviderPolicy } from "../egress/dispatch.ts";
import { detectProcessSandboxEngine } from "../security/sandbox-platform.ts";
import { assertPublicHostLiteral } from "../security/ssrf.ts";
import { APP_VERSION } from "../version.ts";
import { pickEnv } from "./child-env.ts";
import { ensureUberBrowser } from "./uber-browser-install.ts";
import { verifyUberRuntime } from "./uber-worker.ts";

const riders = "https://riders.uber.com";
const trips = riders + "/trips";
const riderApi = riders + "/graphql";
const endpoints = [riderApi, "https://m.uber.com/go/graphql"];
const loginEnv = new Set(["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LANGUAGE", "TZ",
  "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XAUTHORITY"]);

export interface UberSession {
  key: string;
  session: string;
}

type Cookie = Awaited<ReturnType<BrowserContext["cookies"]>>[number];

// Match the pinned CLI's AES-GCM session format. The encrypted app vault
// keeps the key and sealed session together, never in a host CLI profile.
export function sealUberSession(rows: Cookie[]): UberSession {
  const cookies = rows.filter(row => [".uber.com", "riders.uber.com", ".riders.uber.com", "m.uber.com", ".m.uber.com"].includes(row.domain) &&
    !row.partitionKey && (row.expires === -1 || row.expires > Date.now() / 1000));
  if (!cookies.length || cookies.length > 512) throw new UberCliError("auth");
  const value = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), cookies });
  if (Buffer.byteLength(value) > 512 * 1024) throw new UberCliError("auth");
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return {
    key: key.toString("hex"),
    session: JSON.stringify({ v: 1, iv: iv.toString("base64"), data: data.toString("base64"), tag: cipher.getAuthTag().toString("base64") }),
  };
}

const auth = "https://auth.uber.com";
const providers = new Set(["https://accounts.google.com", "https://appleid.apple.com", "https://account.apple.com"]);

// Popups can issue their first navigation before Playwright has a frame.
// Treat an unknown frame as top-level so the origin checks still apply.
function topLevel(request: Request) {
  if (!request.isNavigationRequest()) return false;
  try { return !request.frame().parentFrame(); }
  catch { return true; }
}

export type EnrollUberSession = (session: UberSession) => Promise<UberConnection>;

async function authenticate(browser: Browser, signal: AbortSignal, enroll: EnrollUberSession) {
  const abort = () => { void browser.close().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  let stage: UberSignInError = "launch";
  let blocked: UberSignInError | undefined;
  let challenge = false;
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block", permissions: [] });
    const navigated = new WeakMap<Page, number>();
    let sawLogin = false;
    let riderAppLoaded = false;
    // Start observing before navigation. A cancelled redirect, interim OAuth
    // callback or a sign-in popup is not the end of an interactive sign-in.
    context.on("page", page => {
      page.on("framenavigated", frame => {
        if (frame !== page.mainFrame()) return;
        navigated.set(page, Date.now());
        if (frame.url().startsWith(auth + "/")) sawLogin = true;
      });
    });
    context.on("response", response => {
      // A direct return to the rider app can complete without an observable
      // auth page. Network metadata is only a readiness hint. The broker
      // still has to verify the identity with the sealed session.
      if (response.url() === riderApi && response.request().method() === "POST" && response.ok()) {
        riderAppLoaded = true;
      }
      if (!topLevel(response.request())) return;
      const url = new URL(response.url());
      if (url.origin !== riders && url.origin !== auth) return;
      if (response.status() === 403 || response.status() === 429) challenge = true;
      else if (response.ok()) challenge = false;
    });
    await context.route("**/*", async route => {
      const request = route.request();
      const main = topLevel(request);
      try {
        signal.throwIfAborted();
        const url = new URL(request.url());
        assertPublicHostLiteral(url);
        if (url.protocol !== "https:" || url.port ||
            (main && !/(^|\.)uber\.com$/.test(url.hostname) && !(sawLogin && providers.has(url.origin)))) {
          if (main) blocked = "provider";
          return await route.abort();
        }
        try { checkProviderPolicy(url, request.method()); }
        catch {
          if (main) blocked = "policy";
          return await route.abort();
        }
        const headers = request.headers();
        headers["user-agent"] += " " + BRAND.id + "-Agent/" + APP_VERSION;
        await route.continue({ headers });
      } catch {
        await route.abort().catch(() => undefined);
      }
    });

    async function waitForRider(page: Page) {
      try {
        await page.goto(trips, { waitUntil: "commit" });
      } catch (error) {
        // A client-side redirect may supersede the navigation in flight.
        if (!(error instanceof Error && error.message.includes("net::ERR_ABORTED"))) throw error;
      }
      let candidate: Page | undefined;
      let since = 0;
      while (true) {
        signal.throwIfAborted();
        if (blocked) throw new UberCliError(blocked);
        const pages = context.pages();
        if (!pages.length) throw new UberCliError("closed");
        const ready = pages.find(p => {
          if (challenge || !p.url().startsWith(riders + "/")) return false;
          const path = new URL(p.url()).pathname;
          return (sawLogin || riderAppLoaded) && (/\/trips\/?$/.test(path) || (riderAppLoaded && path === "/"));
        });
        if (ready !== candidate) {
          candidate = ready;
          since = Date.now();
        }
        // Give the site time to finish its own session exchange. A redirect
        // back to the login form must reset the wait, not close the window.
        if (ready && Date.now() - Math.max(since, navigated.get(ready) ?? 0) >= 1500) {
          const committed = navigated.get(ready);
          // A same-document route change does not fire DOMContentLoaded again.
          const loaded = await ready.waitForLoadState("domcontentloaded", { timeout: 1000 }).then(() => true, () => false);
          if (loaded && !ready.isClosed() && committed === navigated.get(ready) && !blocked && !challenge) return;
        }
        await delay(150, undefined, { signal });
      }
    }

    const page = await context.newPage();
    stage = "login-page";
    await waitForRider(page);
    signal.throwIfAborted();
    stage = "verify";
    // Capture the first login before navigating anywhere else. Asking the
    // browser for both URL scopes makes no requests and preserves the cookie
    // boundaries Uber chose. Booking access is checked on the first ride read.
    const session = sealUberSession(await context.cookies(endpoints));
    // Only the broker's authenticated rider lookup can complete enrollment.
    // Keep the window until that lookup finishes, including cookie rotation.
    return await enroll(session);
  } catch (error) {
    // Never return third-party messages, user input or URLs to the client.
    if (blocked) throw new UberCliError(blocked);
    if (challenge) throw new UberCliError("challenge");
    if (signal.aborted) throw new UberCliError("timeout");
    if (error instanceof UberCliError && error.code === "closed") throw error;
    if (!browser.isConnected()) throw new UberCliError("closed");
    throw new UberCliError(stage);
  } finally {
    signal.removeEventListener("abort", abort);
    await browser.close().catch(() => undefined);
  }
}

export const uberRuntime = {
  async prepare(dataDir: string, signal: AbortSignal, progress: (percent: number) => void) {
    signal.throwIfAborted();
    verifyUberRuntime();
    if (detectHostPlatform() === "win32" || detectProcessSandboxEngine() === "none" ||
        (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) {
      throw new UberCliError("unsupported");
    }
    return ensureUberBrowser(dataDir, signal, progress);
  },

  async login(executablePath: string, signal: AbortSignal, enroll: EnrollUberSession) {
    const { chromium } = await import("playwright-core");
    signal.throwIfAborted();
    const browser = await chromium.launch({
      executablePath, headless: false, chromiumSandbox: true,
      env: { ...pickEnv(loginEnv), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      args: ["--disable-extensions", "--disable-sync", "--no-first-run"],
    }).catch(() => { throw new UberCliError("launch"); });
    return authenticate(browser, signal, enroll);
  },
};

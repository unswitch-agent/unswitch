// Interactive sign-in uses a new, non-persistent browser context. Neither the
// runtime nor the CLI can navigate the window, inspect the page or send input.
import { createCipheriv, randomBytes } from "node:crypto";
import type { Browser, BrowserContext } from "playwright-core";
import { BRAND } from "../../shared/brand.ts";
import { detectHostPlatform } from "../../shared/host-platform.ts";
import { UberCliError } from "../connectors/uber-operations.ts";
import { checkProviderPolicy } from "../egress/dispatch.ts";
import { detectProcessSandboxEngine } from "../security/sandbox-platform.ts";
import { assertPublicHostLiteral } from "../security/ssrf.ts";
import { APP_VERSION } from "../version.ts";
import { pickEnv } from "./child-env.ts";
import { ensureUberBrowser } from "./uber-browser-install.ts";
import { verifyUberRuntime } from "./uber-worker.ts";

const riders = "https://riders.uber.com";
const rides = "https://m.uber.com";
const trips = riders + "/trips";
const rideLogin = rides + "/go/login-redirect?previousPathname=%2Fgo%2Fhome";
const endpoints = [riders + "/graphql", rides + "/go/graphql"];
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

async function authenticate(browser: Browser, signal: AbortSignal) {
  const abort = () => { void browser.close().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block", permissions: [] });
    const page = await context.newPage();
    await context.route("**/*", async route => {
      const request = route.request();
      try {
        signal.throwIfAborted();
        const url = new URL(request.url());
        assertPublicHostLiteral(url);
        if (url.protocol !== "https:" || url.port ||
            (request.isNavigationRequest() && request.frame() === page.mainFrame() && !/(^|\.)uber\.com$/.test(url.hostname))) {
          return await route.abort();
        }
        checkProviderPolicy(url, request.method());
        const headers = request.headers();
        headers["user-agent"] += " " + BRAND.id + "-Agent/" + APP_VERSION;
        await route.continue({ headers });
      } catch {
        await route.abort().catch(() => undefined);
      }
    });
    // A new context has no existing rider. Wait for the actual login redirect
    // and return, not a transient visit to /trips before sign-in.
    await page.goto(trips, { waitUntil: "commit" });
    await page.waitForURL(url => url.origin === "https://auth.uber.com", { waitUntil: "commit", timeout: 60_000 });
    await page.waitForURL(url => url.origin === riders, { waitUntil: "domcontentloaded", timeout: 300_000 });
    await page.goto(rideLogin, { waitUntil: "commit" });
    await page.waitForURL(url => url.origin === rides && /^\/go\/(?!login)/.test(url.pathname),
      { waitUntil: "domcontentloaded", timeout: 300_000 });
    signal.throwIfAborted();
    return sealUberSession(await context.cookies(endpoints));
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

  async login(executablePath: string, signal: AbortSignal): Promise<UberSession> {
    const { chromium } = await import("playwright-core");
    signal.throwIfAborted();
    const browser = await chromium.launch({
      executablePath, headless: false, chromiumSandbox: true,
      env: { ...pickEnv(loginEnv), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      args: ["--disable-extensions", "--disable-sync", "--no-first-run"],
    }).catch(() => { throw new UberCliError("unavailable"); });
    try {
      return await authenticate(browser, signal);
    } catch {
      // Browser diagnostics may contain private URLs or submitted data.
      throw new UberCliError("auth");
    }
  },
};

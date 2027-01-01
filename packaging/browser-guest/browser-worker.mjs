// In-guest unprivileged (uid 1003) Playwright + Headless Chromium driver.
// Speaks newline-delimited JSON frames over stdin/stdout to `browser-controller.mjs`.
// Security invariants:
// - `chromiumSandbox: true` explicitly enabled and kernel-verified via `/proc` at startup.
// - Normal TLS verification against the guest-confined NSS CA store (no SPKI/cert bypasses).
// - Uses `launchPersistentContext("/work/profile", ...)` instead of forbidden `--user-data-dir`.
// - Downloads are cancelled. Uploads receive bounded in-memory payloads only, never host paths.
// - Password inputs (`isPassword: true`) are never read or typed into by agent tools.
// - Agent clicks use validated `@eN` refs; coordinate click/drag requires broker-enforced hit-test inspection.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { collectBrowserSnapshot, inspectBrowserPoints } from "./browser-snapshot.mjs";
import { browserStorage } from "./browser-storage.mjs";

const CHROMIUM_EXECUTABLE = "/usr/bin/chromium-browser";
const PROFILE_DIR = "/work/profile";
const PROXY_SERVER = "http://127.0.0.1:18800";
const VIEWPORT = { width: 1280, height: 800 };
let nextRefId = 1;
let mainDocumentResponse;
/** An emulated processor is several times slower, so everything may take longer there. */
const PACE = process.env.UNSWITCH_BROWSER_EMULATED === "1" ? 4 : 1;
const patience = ms => ms * PACE;
const MAX_SNAPSHOT_TEXT = 16_000;
const MAX_LINE_BYTES = 17 * 1024 * 1024;
const BLOCKED_SCHEMES = /^(?:file|chrome|chrome-extension|javascript|data|blob|about|view-source|ftp):/i;

function send(frame) {
  try {
    process.stdout.write(JSON.stringify(frame) + "\n");
  } catch {
    process.exit(1);
  }
}

/**
 * Verifies against Linux `/proc` that Chromium is actively running with its own sandbox:
 * 1. Zero Chromium processes were launched with `--no-sandbox`.
 * 2. At least one renderer process has `Seccomp: 2` (BPF filter) and `NoNewPrivs: 1`.
 */
function verifyRunningChromiumSandbox() {
  let entries;
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return { ok: false, reason: "Unable to inspect /proc inside browser VM." };
  }
  let sawChromium = false;
  let rendererSeccompOk = false;
  let rendererCount = 0;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let cmdRaw;
    try {
      cmdRaw = fs.readFileSync(path.join("/proc", name, "cmdline"), "utf8");
    } catch {
      continue;
    }
    if (!cmdRaw.includes("chrom")) continue;
    sawChromium = true;
    // Chromium zygote children rewrite argv[0] with spaces instead of NUL separators.
    const args = cmdRaw.split(/[\0\s]+/).filter(Boolean);
    if (args.includes("--no-sandbox") || args.includes("--disable-setuid-sandbox") || args.includes("--disable-seccomp-filter-sandbox")) {
      return { ok: false, reason: "Chromium launched with sandbox-disabling flag." };
    }
    const isRenderer = args.some((a) => a === "--type=renderer" || a.startsWith("--type=renderer"));
    if (isRenderer) {
      rendererCount++;
      try {
        const status = fs.readFileSync(path.join("/proc", name, "status"), "utf8");
        const seccomp = /^Seccomp:\s*(\d+)/m.exec(status)?.[1];
        const noNewPrivs = /^NoNewPrivs:\s*(\d+)/m.exec(status)?.[1];
        if (seccomp === "2" && noNewPrivs === "1") {
          rendererSeccompOk = true;
        }
      } catch {
        // Process exited between reads.
      }
    }
  }
  if (!sawChromium) return { ok: false, reason: "Chromium process not detected." };
  if (rendererCount === 0 || !rendererSeccompOk) {
    return { ok: false, reason: "Chromium renderer sandbox (Seccomp filter + NoNewPrivs) is not active." };
  }
  return { ok: true, rendererCount };
}

function parseChromiumMajor(versionString) {
  const m = /(\d+)\./.exec(String(versionString ?? ""));
  return m ? Number(m[1]) : 0;
}

function detectStandardUserAgent() {
  let major = 149;
  try {
    const out = execFileSync(CHROMIUM_EXECUTABLE, ["--version"], { encoding: "utf8", timeout: patience(3_000) });
    const parsed = parseChromiumMajor(out);
    if (parsed >= 100) major = parsed;
  } catch {
    // Fall back to default Chromium major.
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

let context = null;
let page = null;
let cdp = null;
let storage;
let picker;
let pendingPicker;
let nextPickerId = 1;
function clearPicker() {
  const previous = picker;
  picker = undefined;
  if (previous) void previous.input.dispose().catch(() => {});
}
const pickerInfo = () => picker ? { id: picker.id, multiple: picker.multiple } : null;
let docEpoch = 1;
let screencastQuality = 60;
let screencastRunning = false;
let shuttingDown = false;
let activeViewport = { ...VIEWPORT };

function emitState(reason) {
  if (!page || shuttingDown) return;
  send({ op: "state", reason, filePicker: pickerInfo(), url: page.url(), docEpoch, viewport: activeViewport });
}

async function restartScreencast(quality) {
  if (!cdp || shuttingDown) return;
  screencastQuality = Math.max(25, Math.min(80, Math.trunc(quality)));
  if (screencastRunning) {
    try {
      await cdp.send("Page.stopScreencast");
    } catch {
      // Ignore stop errors.
    }
    screencastRunning = false;
  }
  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: screencastQuality,
    maxWidth: activeViewport.width,
    maxHeight: activeViewport.height,
    everyNthFrame: 1,
  });
  screencastRunning = true;
}

async function boot() {
  const userAgent = detectStandardUserAgent();
  context = await chromium.launchPersistentContext(PROFILE_DIR, {
    executablePath: CHROMIUM_EXECUTABLE,
    timeout: patience(30_000),
    headless: true,
    chromiumSandbox: true,
    ignoreDefaultArgs: ["--disable-dev-shm-usage", "--enable-automation"],
    acceptDownloads: false,
    ignoreHTTPSErrors: false,
    userAgent,
    locale: "en-US",
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
    proxy: { server: PROXY_SERVER },
    args: [
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
      "--disable-gpu",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-extensions",
      "--disable-translate",
      "--disable-client-side-phishing-detection",
      "--disable-domain-reliability",
      "--disable-breakpad",
      "--no-pings",
      "--password-store=basic",
      "--metrics-recording-only",
      "--mute-audio",
      "--no-first-run",
      "--disable-default-apps",
      "--disable-component-update",
      "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,CalculateNativeWinOcclusion,AutofillServerCommunication,CertificateTransparencyComponentUpdater,InterestFeedContentSuggestions",
    ],
  });

  page = context.pages()[0] || (await context.newPage());
  await page.setContent("<!doctype html><html><body></body></html>");
  await page.evaluate(() => document.readyState);

  const browserVersion = context.browser()?.version() ?? "";
  const chromiumMajor = parseChromiumMajor(browserVersion);
  let sandboxCheck = verifyRunningChromiumSandbox();
  for (let attempt = 0; !sandboxCheck.ok && attempt < patience(15); attempt++) {
    await new Promise((r) => setTimeout(r, 100));
    sandboxCheck = verifyRunningChromiumSandbox();
  }
  if (!sandboxCheck.ok) {
    throw new Error(`Chromium sandbox check failed: ${sandboxCheck.reason}`);
  }

  // Attribute dependencies to the main page through the private control pipe.
  // No proxy header, page-provided Referer or DOM value can grant site access.
  const resourceIds = new WeakMap();
  let nextResourceId = 1;
  const endResource = request => {
    const requestId = resourceIds.get(request);
    if (requestId === undefined) return;
    resourceIds.delete(request);
    send({ op: "page_resource_end", requestId });
  };
  page.on("requestfinished", endResource);
  page.on("requestfailed", endResource);
  page.on("request", request => {
    try {
      const frame = request.frame();
      if (frame.page() !== page) return;
      if (request.isNavigationRequest() && frame === page.mainFrame()) {
        mainDocumentResponse = undefined;
        // Unlike framenavigated, a document request excludes hash changes
        // and history.replaceState while the current page redeems a login.
        send({ op: "page_navigation", origin: new URL(request.url()).origin });
        return;
      }
      const parent = new URL(page.mainFrame().url()).origin;
      const url = new URL(request.url());
      if (!/^https?:/.test(parent) || !/^https?:$/.test(url.protocol) || url.href.length > 8192) return;
      url.hash = "";
      // A CORS preflight uses the requesting frame's origin, which can differ
      // from the top-level site whose resource permission is being checked.
      const source = /^https?:/.test(frame.url()) ? new URL(frame.url()).origin : undefined;
      const requestId = nextResourceId++;
      resourceIds.set(request, requestId);
      send({ op: "page_resource", requestId, parent, source, url: url.href, method: request.method() });
    } catch {
      // Browser background requests without a frame never inherit a page grant.
    }
  });

  // page.goto gives the initial document's response. A subsequent script
  // or meta refresh can settle on a different page (including a gateway error).
  page.on("response", response => {
    const request = response.request();
    if (!request.isNavigationRequest()) return;
    try {
      if (request.frame() === page.mainFrame()) mainDocumentResponse = response;
    } catch {
      // Requests without a frame cannot describe the visible document.
    }
  });

  // A chooser only exposes a pending target. The site receives nothing until the user approves.
  page.on("download", (dl) => {
    void dl.cancel().catch(() => {});
  });
  page.on("filechooser", (chooser) => {
    const input = chooser.element();
    const epoch = docEpoch;
    const id = nextPickerId++;
    clearPicker();
    pendingPicker = input.ownerFrame().catch(() => null).then((frame) => {
      if (frame !== page.mainFrame() || epoch !== docEpoch || id !== nextPickerId - 1) {
        void input.dispose().catch(() => {});
        return;
      }
      picker = { id, input, multiple: chooser.isMultiple() };
      emitState("filechooser");
    });
  });
  // Block extra popups from escaping single-page supervision; keep navigation inside the active page.
  context.on("page", (extra) => {
    if (extra !== page) {
      void extra.close().catch(() => {});
    }
  });

  const bumpDoc = (reason) => {
    clearPicker();
    docEpoch++;
    emitState(reason);
  };
  page.on("framenavigated", () => bumpDoc("framenavigated"));
  page.on("frameattached", () => bumpDoc("frameattached"));
  page.on("framedetached", () => bumpDoc("framedetached"));
  page.on("domcontentloaded", () => bumpDoc("domcontentloaded"));

  cdp = await context.newCDPSession(page);
  storage = await browserStorage(page, cdp);
  cdp.on("Page.screencastFrame", (evt) => {
    void cdp.send("Page.screencastFrameAck", { sessionId: evt.sessionId }).catch(() => {});
    if (shuttingDown) return;
    send({
      op: "frame",
      docEpoch,
      capturedAt: Date.now(),
      width: evt.metadata?.deviceWidth ?? activeViewport.width,
      height: evt.metadata?.deviceHeight ?? activeViewport.height,
      quality: screencastQuality,
      jpegBase64: evt.data,
    });
  });
  await restartScreencast(60);

  send({
    op: "ready",
    chromiumVersion: browserVersion,
    chromiumMajor,
    sandboxVerified: true,
    rendererCount: sandboxCheck.rendererCount,
    docEpoch,
    viewport: activeViewport,
  });
}

async function resolveRefLocator(ref) {
  if (typeof ref !== "string" || !/^@e[1-9]\d{0,8}$/.test(ref)) {
    throw new Error("Invalid element reference.");
  }
  const locator = page.locator(`[data-unswitch-ref="${ref}"]`);
  if ((await locator.count()) !== 1) {
    throw new Error("Element reference is stale. Take a fresh browser_snapshot first.");
  }
  return locator;
}

function documentStatus(initialResponse) {
  const response = mainDocumentResponse ?? initialResponse;
  if (!response || response.url().split("#")[0] !== page.url().split("#")[0]) return null;
  return response.status();
}

async function settleNavigation(initialUrl, deadline) {
  const remaining = ms => Math.max(1, Math.min(ms, deadline - Date.now()));
  const beforeUrl = page.url() || initialUrl;
  await page.waitForLoadState("load", { timeout: remaining(patience(2_500)) }).catch(() => {});
  // Give a deferred redirect or an app's loading screen a chance to appear.
  await page.waitForURL(u => u.href !== beforeUrl, {
    timeout: remaining(patience(250)), waitUntil: "commit",
  }).catch(() => {});
  // Some invitation pages redeem a link asynchronously and replace the
  // message in place. Others change the URL before the form is ready.
  // Observe both without re-opening the link or waiting on unrelated traffic.
  await page.waitForFunction(() => {
    if (document.readyState === "loading" || document.querySelector('meta[http-equiv="refresh" i]')) return false;
    const text = (document.body?.innerText || "").slice(0, 800).trim();
    return !/verifying (?:your )?browser|forwarded automatically|redirecting|please wait while we verify|\bconnecting\s+you\s+now\b|^(?:connecting|loading)[.…\s]*$/i.test(text);
  }, undefined, { polling: 100, timeout: remaining(patience(6_000)) }).then(handle => handle.dispose()).catch(() => {});
  if (page.url() !== beforeUrl || page.url() !== initialUrl) {
    await page.waitForLoadState("load", { timeout: remaining(patience(5_000)) }).catch(() => {});
  }
  // A sign-in SPA can remove its token before its XHR finishes.
  if (/[?&#](?:loginToken|access_token|id_token|token|code)=/i.test(initialUrl))
    await page.waitForLoadState("networkidle", { timeout: remaining(patience(4_000)) }).catch(() => {});
}

const waitFrames = async (count = 2) => {
  await page.evaluate(n => new Promise(resolve => {
    let i = 0;
    const step = () => (++i >= n ? resolve() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  }), count).catch(() => {});
};

async function emitFreshFrame(required = false) {
  try {
    const buf = await page.screenshot({ type: "jpeg", quality: screencastQuality, fullPage: false });
    send({
      op: "frame",
      docEpoch,
      capturedAt: Date.now(),
      width: activeViewport.width,
      height: activeViewport.height,
      quality: screencastQuality,
      jpegBase64: buf.toString("base64"),
    });
  } catch (error) {
    if (required) throw error;
    // Screencast remains active if screenshot races a navigation.
  }
}

// Chromium treats goto(currentURL + fragment) as an in-page jump, even
// when the fragment is unchanged. Replace this history entry twice so the
// site sees a fresh GET with the original route from the first script.
// Native reload could resend a POST. Never give the site the target URL
// as script input, or leave an intermediate blank page in Back history.
async function reopenFragment(url, deadline) {
  let response;
  for (const target of ["about:blank", url]) {
    [response] = await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: Math.max(1, deadline - Date.now()) }),
      page.evaluate(next => {
        if (next !== "about:blank" && location.href !== "about:blank") throw new Error("The page changed before reload.");
        location.replace(next);
      }, target),
    ]);
    if (target === "about:blank" && page.url() !== target) throw new Error("The page changed before reload.");
  }
  return response;
}

async function handleCommand(cmd) {
  if (!page || !cdp) throw new Error("Browser not ready.");
  const op = cmd.op;
  const deadline = Date.now() + patience(27_000); // Reserve time for the frame and reply.

  // Broker-only control messages. Keep Playwright errors (which may quote values)
  // out of the control stream, and never mix site data into an action result.
  if (op === "restore_cookies") {
    try {
      if (cmd.cookies.length) await context.addCookies(cmd.cookies);
      await storage.restore(cmd.storage);
      return true;
    } catch {
      throw new Error("Could not restore saved browser data.");
    }
  }

  if (op === "open") {
    const rawUrl = String(cmd.url ?? "");
    if (!/^https?:\/\//i.test(rawUrl) || BLOCKED_SCHEMES.test(rawUrl)) {
      throw new Error("Only HTTP and HTTPS URLs are permitted.");
    }
    clearPicker();
    docEpoch++;
    if (cmd.reload && page.url() !== rawUrl) throw new Error("The page changed before reload.");
    const response = cmd.reload && rawUrl.includes("#")
      ? await reopenFragment(rawUrl, Date.now() + patience(25_000))
      : await page.goto(rawUrl, { waitUntil: "domcontentloaded", timeout: patience(25_000) });
    await settleNavigation(rawUrl, deadline);
    clearPicker();
    docEpoch++;
    // A pause can cancel the command waiter while Chromium still finishes
    // navigating. Publish the final document independently of the reply.
    emitState("settled");
    const title = await page.title().catch(() => "");
    await emitFreshFrame();
    return {
      url: page.url(),
      title,
      status: documentStatus(response),
      docEpoch,
    };
  }

  if (op === "navigate") {
    const dir = cmd.direction;
    clearPicker();
    docEpoch++;
    let response;
    if (dir === "back") response = await page.goBack({ waitUntil: "domcontentloaded", timeout: patience(15_000) });
    else if (dir === "forward") response = await page.goForward({ waitUntil: "domcontentloaded", timeout: patience(15_000) });
    else throw new Error("Unsupported navigation action.");
    await settleNavigation(page.url(), deadline);
    clearPicker();
    docEpoch++;
    emitState("settled");
    await emitFreshFrame();
    return { url: page.url(), title: await page.title().catch(() => ""), status: documentStatus(response), docEpoch };
  }

  if (op === "snapshot") {
    // Never reuse a ref for a different control when paging or filtering.
    const snap = await page.evaluate(collectBrowserSnapshot, {
      offset: cmd.offset, query: cmd.query, firstRef: nextRefId, includeLayout: cmd.includeLayout === true,
    });
    nextRefId += snap.elements.length;
    // A click can finish while Playwright is still checking which frame opened the chooser.
    await pendingPicker;
    const truncatedText = snap.text.length > MAX_SNAPSHOT_TEXT ? snap.text.slice(0, MAX_SNAPSHOT_TEXT) + "\n[Truncated]" : snap.text;
    let screenshotBase64;
    if (cmd.includeScreenshot === true) {
      const buf = await page.screenshot({ type: "jpeg", quality: 55, fullPage: false });
      screenshotBase64 = buf.toString("base64");
    }
    return {
      ...snap,
      filePicker: pickerInfo(),
      text: truncatedText,
      docEpoch,
      ...(screenshotBase64 ? { screenshotBase64 } : {}),
    };
  }

  if (op === "fill_login" || op === "upload") {
    const current = () => cmd.expectedDocEpoch === docEpoch && new URL(page.url()).origin === cmd.origin;
    if (!current()) throw new Error("Page changed. Try again.");
    if (op === "fill_login") {
      // Use a handle bound to this document. A locator that retries after navigation could leak a secret.
      const selector = cmd.field === "password" ? "input[type=password]:focus" :
        "input:is([type=email],[type=text],[type=tel],:not([type])):focus";
      const input = await page.$(selector);
      try {
        if (!input || !current() || !cmd.origin.startsWith("https://")) throw new Error();
        await input.fill(cmd.value, { timeout: patience(3000) });
      } catch {
        // Playwright exceptions can include the value. Never forward them.
        throw new Error("Focus the matching sign-in field on this page first.");
      } finally {
        await input?.dispose().catch(() => {});
      }
    } else {
      const input = cmd.pickerId ? (picker?.id === cmd.pickerId ? picker.input : null)
        : await (await resolveRefLocator(cmd.ref)).elementHandle({ timeout: patience(3000) });
      if (!input) throw new Error("Choose the upload control again.");
      try {
        const valid = await input.evaluate((el) => el.matches("input[type=file]:enabled:not([webkitdirectory])"));
        if (!valid || !current() || (cmd.pickerId && picker?.id !== cmd.pickerId)) throw new Error();
        const payloads = cmd.files.map((f) => ({ name: f.name, mimeType: f.mime, buffer: Buffer.from(f.data, "base64") }));
        await input.setInputFiles(payloads, { timeout: patience(10000) });
        if (picker?.input === input || !cmd.pickerId) {
          clearPicker();
          emitState("uploaded");
        }
      } catch {
        throw new Error("The file control changed or rejected the selection. Check the file count and try again.");
      } finally {
        if (!cmd.pickerId) await input.dispose().catch(() => {});
      }
    }
    await emitFreshFrame();
    return { ok: true, url: page.url(), docEpoch };
  }

  if (op === "click") {
    if (Number.isInteger(cmd.expectedDocEpoch) && cmd.expectedDocEpoch !== docEpoch) {
      throw new Error("The page changed before clicking. Take a fresh browser_snapshot.");
    }
    const loc = await resolveRefLocator(cmd.ref);
    await loc.click({ timeout: patience(10_000) });
    await page.waitForLoadState("domcontentloaded", { timeout: patience(3_000) }).catch(() => {});
    return { url: page.url(), title: await page.title().catch(() => ""), docEpoch };
  }

  if (op === "type") {
    if (Number.isInteger(cmd.expectedDocEpoch) && cmd.expectedDocEpoch !== docEpoch) {
      throw new Error("The page changed before typing. Take a fresh browser_snapshot.");
    }
    const loc = await (await resolveRefLocator(cmd.ref)).elementHandle({ timeout: patience(3000) });
    try {
      const info = await loc.evaluate((el) => {
        const tag = el.tagName.toLowerCase();
        const t = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
        const ac = tag === "input" ? (el.getAttribute("autocomplete") || "").toLowerCase() : "";
        const isPwd = tag === "input" && (t === "password" || /\b(current-password|new-password|one-time-code)\b/.test(ac));
        return { tag, inputType: t, isPwd };
      });
      if (info.isPwd) {
        throw new Error("Agent typing into password fields is disabled. Hand control to the user instead.");
      }
      const text = String(cmd.text ?? "");
      const specialTypes = new Set(["time", "date", "datetime-local", "month", "week", "range", "color"]);
      if (info.tag === "input" && specialTypes.has(info.inputType)) {
        if (cmd.expectedDocEpoch !== docEpoch || !await loc.evaluate((el) =>
          el.matches("input") && !el.matches("input[type=password],input[type=file],[autocomplete~=one-time-code]") && !el.disabled && !el.readOnly)) {
          throw new Error("The target field changed.");
        }
        let fillVal = text.trim();
        if (info.inputType === "time") {
          const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m\.?)?$/i.exec(fillVal);
          if (m) {
            let hh = Number(m[1]);
            const mm = Number(m[2]);
            const ss = m[3];
            const mer = (m[4] || "").replace(/\./g, "").toLowerCase();
            if (mer === "pm" && hh >= 1 && hh <= 11) hh += 12;
            else if (mer === "am" && hh === 12) hh = 0;
            if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
              fillVal = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}${ss ? `:${ss}` : ""}`;
            }
          }
        }
        await loc.fill(fillVal, { timeout: patience(10_000) });
        await emitFreshFrame();
      } else {
        if (cmd.clear === true) {
          await loc.fill("", { timeout: patience(10_000) });
        }
        await loc.focus();
        if (cmd.expectedDocEpoch !== docEpoch || !await loc.evaluate((el) =>
          el.matches(":focus") && !el.matches("input[type=password],input[type=file],[autocomplete~=one-time-code]") &&
          (el.matches("input, textarea") || el.isContentEditable))) {
          throw new Error("The target field changed.");
        }
        await page.keyboard.insertText(text);
      }
    } finally {
      await loc.dispose().catch(() => {});
    }
    if (cmd.pressEnter === true) {
      await page.keyboard.press("Enter");
      await page.waitForLoadState("domcontentloaded", { timeout: patience(3_000) }).catch(() => {});
    }
    return { url: page.url(), title: await page.title().catch(() => ""), docEpoch };
  }

  if (op === "select") {
    if (Number.isInteger(cmd.expectedDocEpoch) && cmd.expectedDocEpoch !== docEpoch) {
      throw new Error("The page changed before selecting. Take a fresh browser_snapshot.");
    }
    const loc = await resolveRefLocator(cmd.ref);
    const values = Array.isArray(cmd.values) ? cmd.values.map(String) : [String(cmd.value ?? "")];
    const resolved = await loc.evaluate((el, requested) => {
      if (el.tagName.toLowerCase() !== "select") {
        return { ok: false, error: "Target element is not a native <select>. Use browser_click to open it and browser_snapshot to inspect its options." };
      }
      if (el.disabled) {
        return { ok: false, error: "Target <select> control is disabled." };
      }
      const optLabel = o => (o.label || o.textContent || "").replace(/\s+/g, " ").trim();
      const loose = s => String(s || "").toLowerCase()
        .replace(/[\u2013\u2014\u2212]/g, "-")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/\b0(\d:\d{2})/g, "$1")
        .replace(/\s*([ap])\.?m\.?\b/g, "$1m");
      const toMinutes = s => {
        const m = /^(\d{1,2}):(\d{2})(?::00)?\s*([ap]\.?m\.?)?$/i.exec(String(s || "").trim());
        if (!m) return null;
        let hh = Number(m[1]);
        const mm = Number(m[2]);
        const mer = (m[3] || "").replace(/\./g, "").toLowerCase();
        if (mer === "pm" && hh >= 1 && hh <= 11) hh += 12;
        else if (mer === "am" && hh === 12) hh = 0;
        else if (mer && (hh < 1 || hh > 12)) return null;
        if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
        return hh * 60 + mm;
      };
      const all = Array.from(el.options || []).map((o, index) => ({
        index,
        disabled: Boolean(o.disabled),
        value: String(o.value ?? ""),
        label: optLabel(o),
      }));
      const enabled = all.filter(o => !o.disabled);
      const indices = [];
      const labels = [];
      const preview = () => {
        const list = enabled.length <= 16 ? enabled : [...enabled.slice(0, 8), { label: "…" }, ...enabled.slice(-4)];
        return list.map(o => o.label).filter(Boolean).join(", ").slice(0, 300);
      };
      for (const reqRaw of requested) {
        const req = String(reqRaw ?? "").trim();
        let match = enabled.find(o => o.value === reqRaw || o.label === req);
        if (!match) {
          const low = req.toLowerCase();
          const ci = enabled.filter(o => o.value.toLowerCase() === low || o.label.toLowerCase() === low);
          if (ci.length === 1) match = ci[0];
        }
        if (!match) {
          const lr = loose(req);
          const lm = enabled.filter(o => loose(o.value) === lr || loose(o.label) === lr);
          if (lm.length === 1) match = lm[0];
        }
        if (!match) {
          const targetMins = toMinutes(req);
          if (targetMins !== null) {
            const tm = enabled.filter(o => toMinutes(o.label) === targetMins || toMinutes(o.value) === targetMins);
            if (tm.length === 1) match = tm[0];
          }
        }
        if (!match) {
          const lr = loose(req);
          const near = lr ? enabled.filter(o => loose(o.label).includes(lr) || loose(o.value).includes(lr)).slice(0, 12).map(o => o.label) : [];
          const hint = near.length ? `Closest options: ${near.join(", ")}` : `Available options (${enabled.length}): ${preview()}`;
          return { ok: false, error: `Option "${req.slice(0, 60)}" not found in <select>. ${hint}`.slice(0, 420) };
        }
        if (!indices.includes(match.index)) {
          indices.push(match.index);
          labels.push(match.label);
        }
      }
      return { ok: true, indices, labels };
    }, values);
    if (!resolved.ok) throw new Error(resolved.error);
    const selected = await loc.selectOption(resolved.indices.map(index => ({ index })), { timeout: patience(10_000) });
    await emitFreshFrame();
    return { selected, selectedLabels: resolved.labels, url: page.url(), docEpoch };
  }

  if (op === "press") {
    if (cmd.expectedDocEpoch !== docEpoch) throw new Error("The page changed before the keypress.");
    const key = String(cmd.key ?? "");
    if (!key || key.length > 64) throw new Error("Invalid key.");
    await page.keyboard.press(key);
    await page.waitForLoadState("domcontentloaded", { timeout: patience(2_000) }).catch(() => {});
    return { url: page.url(), docEpoch };
  }

  if (op === "inspect_points") {
    if (Number.isInteger(cmd.expectedDocEpoch) && cmd.expectedDocEpoch !== docEpoch) {
      throw new Error("The page changed before inspecting target coordinates.");
    }
    const raw = Array.isArray(cmd.points) ? cmd.points : [];
    if (!raw.length || raw.length > 8) throw new Error("Invalid pointer inspection coordinates.");
    const points = raw.map((p) => {
      const x = Math.round(Number(p?.x));
      const y = Math.round(Number(p?.y));
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= activeViewport.width || y >= activeViewport.height) {
        throw new Error("Coordinates are outside the browser viewport.");
      }
      return { x, y };
    });
    const hits = await page.evaluate(inspectBrowserPoints, { points });
    return { points: hits, url: page.url(), docEpoch };
  }

  if (op === "pointer") {
    if (Number.isInteger(cmd.expectedDocEpoch) && cmd.expectedDocEpoch !== docEpoch) {
      throw new Error("The page changed before the pointer action.");
    }
    const checkCoord = (rawX, rawY) => {
      const x = Math.round(Number(rawX));
      const y = Math.round(Number(rawY));
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= activeViewport.width || y >= activeViewport.height) {
        throw new Error("Coordinates are outside the browser viewport.");
      }
      return { x, y };
    };
    if (cmd.action === "click") {
      const pt = checkCoord(cmd.x, cmd.y);
      await page.mouse.click(pt.x, pt.y);
    } else if (cmd.action === "drag") {
      let fromPt;
      let toPt;
      if (typeof cmd.fromRef === "string" && typeof cmd.toRef === "string") {
        const fromLoc = await resolveRefLocator(cmd.fromRef);
        const toLoc = await resolveRefLocator(cmd.toRef);
        await fromLoc.scrollIntoViewIfNeeded({ timeout: patience(5_000) }).catch(() => {});
        const fromBox = await fromLoc.boundingBox({ timeout: patience(5_000) });
        const toBox = await toLoc.boundingBox({ timeout: patience(5_000) });
        if (!fromBox || !toBox) throw new Error("Drag target elements are not visible on screen.");
        if (Number.isInteger(cmd.expectedDocEpoch) && cmd.expectedDocEpoch !== docEpoch) {
          throw new Error("The page changed before dragging.");
        }
        fromPt = checkCoord(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2);
        toPt = checkCoord(toBox.x + toBox.width / 2, toBox.y + toBox.height / 2);
      } else {
        fromPt = checkCoord(cmd.x, cmd.y);
        toPt = checkCoord(cmd.toX, cmd.toY);
      }
      const dist = Math.hypot(toPt.x - fromPt.x, toPt.y - fromPt.y);
      const rawSteps = Number.isInteger(cmd.steps) ? cmd.steps : Math.ceil(dist / 8);
      const steps = Math.max(4, Math.min(60, rawSteps));
      await page.mouse.move(fromPt.x, fromPt.y);
      await page.mouse.down();
      try {
        await page.mouse.move(toPt.x, toPt.y, { steps });
      } finally {
        await page.mouse.up().catch(() => {});
      }
    } else {
      throw new Error("Unsupported pointer action.");
    }
    await page.waitForLoadState("domcontentloaded", { timeout: patience(1_500) }).catch(() => {});
    await emitFreshFrame();
    return { url: page.url(), title: await page.title().catch(() => ""), docEpoch };
  }

  if (op === "scroll") {
    const dx = Math.max(-2000, Math.min(2000, Number(cmd.dx) || 0));
    const dy = Math.max(-2000, Math.min(2000, Number(cmd.dy) || 0));
    const isTargetedRef = typeof cmd.ref === "string" && cmd.ref.length > 0;
    const isTargetedCoord = cmd.x !== undefined || cmd.y !== undefined;
    if (isTargetedRef || isTargetedCoord) {
      if (Number.isInteger(cmd.expectedDocEpoch) && cmd.expectedDocEpoch !== docEpoch) {
        throw new Error("The page changed before scrolling. Take a fresh browser_snapshot.");
      }
      let targetHandle = null;
      try {
        if (isTargetedRef) {
          const elHandle = await (await resolveRefLocator(cmd.ref)).elementHandle({ timeout: patience(3_000) });
          if (!elHandle) throw new Error("Element reference is stale. Take a fresh browser_snapshot first.");
          targetHandle = await elHandle.evaluateHandle((el) => {
            const isScrollable = node => {
              if (!node || node.nodeType !== 1) return false;
              const cs = getComputedStyle(node);
              const oy = cs.overflowY === "auto" || cs.overflowY === "scroll" || cs.overflowY === "overlay";
              const ox = cs.overflowX === "auto" || cs.overflowX === "scroll" || cs.overflowX === "overlay";
              return (oy && node.scrollHeight > node.clientHeight + 2) || (ox && node.scrollWidth > node.clientWidth + 2);
            };
            let cur = el;
            for (let depth = 0; cur && depth < 24; depth++) {
              if (cur.nodeType === 1 && isScrollable(cur)) return cur;
              if (cur.parentElement) cur = cur.parentElement;
              else {
                const root = cur.getRootNode?.();
                cur = root && root.host ? root.host : null;
              }
            }
            return document.scrollingElement || document.documentElement;
          });
          await elHandle.dispose().catch(() => {});
        } else {
          const x = Math.round(Number(cmd.x));
          const y = Math.round(Number(cmd.y));
          if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= activeViewport.width || y >= activeViewport.height) {
            throw new Error("Coordinates are outside the browser viewport.");
          }
          targetHandle = await page.evaluateHandle(({ px, py }) => {
            let cur = document.elementFromPoint(px, py);
            for (let depth = 0; cur?.shadowRoot && typeof cur.shadowRoot.elementFromPoint === "function" && depth < 8; depth++) {
              const next = cur.shadowRoot.elementFromPoint(px, py);
              if (!next || next === cur) break;
              cur = next;
            }
            const isScrollable = node => {
              if (!node || node.nodeType !== 1) return false;
              const cs = getComputedStyle(node);
              const oy = cs.overflowY === "auto" || cs.overflowY === "scroll" || cs.overflowY === "overlay";
              const ox = cs.overflowX === "auto" || cs.overflowX === "scroll" || cs.overflowX === "overlay";
              return (oy && node.scrollHeight > node.clientHeight + 2) || (ox && node.scrollWidth > node.clientWidth + 2);
            };
            for (let depth = 0; cur && depth < 24; depth++) {
              if (cur.nodeType === 1 && isScrollable(cur)) return cur;
              if (cur.parentElement) cur = cur.parentElement;
              else {
                const root = cur.getRootNode?.();
                cur = root && root.host ? root.host : null;
              }
            }
            return document.scrollingElement || document.documentElement;
          }, { px: x, py: y });
        }
        const before = await targetHandle.evaluate((el, vp) => {
          const r = el.getBoundingClientRect();
          const left = Math.max(0, r.left), right = Math.min(vp.width, r.right);
          const top = Math.max(0, r.top), bottom = Math.min(vp.height, r.bottom);
          const cx = left < right ? Math.round((left + right) / 2) : Math.round(vp.width / 2);
          const cy = top < bottom ? Math.round((top + bottom) / 2) : Math.round(vp.height / 2);
          return {
            cx: Math.max(0, Math.min(vp.width - 1, cx)),
            cy: Math.max(0, Math.min(vp.height - 1, cy)),
            scrollTop: el.scrollTop,
            scrollLeft: el.scrollLeft,
            maxTop: Math.max(0, el.scrollHeight - el.clientHeight),
            maxLeft: Math.max(0, el.scrollWidth - el.clientWidth),
          };
        }, activeViewport);
        await page.mouse.move(before.cx, before.cy);
        await page.mouse.wheel(dx, dy);
        await waitFrames(2);
        let after = await targetHandle.evaluate(el => ({
          scrollTop: el.scrollTop,
          scrollLeft: el.scrollLeft,
          maxTop: Math.max(0, el.scrollHeight - el.clientHeight),
          maxLeft: Math.max(0, el.scrollWidth - el.clientWidth),
        }));
        const canY = (dy > 0 && before.scrollTop < before.maxTop - 1) || (dy < 0 && before.scrollTop > 1);
        const canX = (dx > 0 && before.scrollLeft < before.maxLeft - 1) || (dx < 0 && before.scrollLeft > 1);
        const unchanged = after.scrollTop === before.scrollTop && after.scrollLeft === before.scrollLeft;
        if (unchanged && (canY || canX)) {
          await targetHandle.evaluate((el, delta) => el.scrollBy({ left: delta.dx, top: delta.dy }), { dx, dy });
          await waitFrames(1);
          after = await targetHandle.evaluate(el => ({
            scrollTop: el.scrollTop,
            scrollLeft: el.scrollLeft,
            maxTop: Math.max(0, el.scrollHeight - el.clientHeight),
            maxLeft: Math.max(0, el.scrollWidth - el.clientWidth),
          }));
        }
        const scrolled = after.scrollTop !== before.scrollTop || after.scrollLeft !== before.scrollLeft;
        const atTop = after.scrollTop <= 1;
        const atBottom = after.scrollTop >= after.maxTop - 1;
        await emitFreshFrame();
        return { scrolled, atTop, atBottom, url: page.url(), docEpoch };
      } finally {
        await targetHandle?.dispose?.().catch?.(() => {});
      }
    }
    await page.mouse.move(Math.round(activeViewport.width / 2), Math.round(activeViewport.height / 2));
    await page.mouse.wheel(dx, dy);
    await waitFrames(2);
    await emitFreshFrame();
    return { url: page.url(), docEpoch };
  }

  if (op === "takeover_input") {
    const events = Array.isArray(cmd.events) ? cmd.events : [];
    for (const ev of events.slice(0, 64)) {
      if (!ev || typeof ev !== "object") continue;
      if (ev.kind === "mouse") {
        const x = Math.max(0, Math.min(activeViewport.width, Math.round(Number(ev.nx) * activeViewport.width)));
        const y = Math.max(0, Math.min(activeViewport.height, Math.round(Number(ev.ny) * activeViewport.height)));
        const type = ev.action === "down" ? "mousePressed" : ev.action === "up" ? "mouseReleased" : "mouseMoved";
        const button = ev.button === "right" ? "right" : ev.button === "middle" ? "middle" : "left";
        const input = {
          type,
          x,
          y,
          button: type === "mouseMoved" ? "none" : button,
          clickCount: type === "mouseMoved" ? 0 : Math.max(1, Math.min(3, Number(ev.clickCount) || 1)),
          modifiers: Number(ev.modifiers) || 0,
        };
        if (type !== "mouseMoved") await cdp.send("Input.dispatchMouseEvent", input);
        // Chromium can refuse input to a page that has not drawn yet, which a slow processor makes likely. Only a move is
        // safe to send twice, and the next one makes up for a move that is lost.
        else await cdp.send("Input.dispatchMouseEvent", input).catch(async () => {
          await waitFrames(2);
          await cdp.send("Input.dispatchMouseEvent", input).catch(() => {});
        });
      } else if (ev.kind === "wheel") {
        const x = Math.max(0, Math.min(activeViewport.width, Math.round(Number(ev.nx) * activeViewport.width)));
        const y = Math.max(0, Math.min(activeViewport.height, Math.round(Number(ev.ny) * activeViewport.height)));
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x,
          y,
          deltaX: Math.max(-1200, Math.min(1200, Number(ev.dx) || 0)),
          deltaY: Math.max(-1200, Math.min(1200, Number(ev.dy) || 0)),
        });
      } else if (ev.kind === "text") {
        const text = String(ev.text ?? "").slice(0, 256);
        if (text) await cdp.send("Input.insertText", { text });
      } else if (ev.kind === "key") {
        const key = String(ev.key ?? "").slice(0, 40);
        if (!key) continue;
        if (ev.action === "press") {
          await page.keyboard.press(key);
        } else if (ev.action === "down") {
          await page.keyboard.down(key);
        } else if (ev.action === "up") {
          await page.keyboard.up(key);
        }
      } else if (ev.kind === "resize") {
        const width = Math.max(360, Math.min(1440, Math.round(Number(ev.width) || VIEWPORT.width)));
        const height = Math.max(480, Math.min(1000, Math.round(Number(ev.height) || VIEWPORT.height)));
        activeViewport = { width, height };
        await page.setViewportSize(activeViewport);
        await restartScreencast(screencastQuality);
      }
    }
    return { ok: true, docEpoch, url: page.url() };
  }

  if (op === "set_quality") {
    await restartScreencast(Number(cmd.quality) || 50);
    return { quality: screencastQuality };
  }

  if (op === "capture_frame") {
    // A failed navigation can also advance the document without a result.
    emitState("capture");
    await emitFreshFrame(true);
    return { ok: true, docEpoch };
  }

  if (op === "close") {
    await shutdown(0);
    return { ok: true };
  }

  throw new Error(`Unknown browser worker command: ${String(op)}`);
}

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await context?.close();
  } catch {
    // Ignore close errors during teardown.
  }
  process.exit(code);
}

// Read Chromium's accepted jar, including HttpOnly, session and partitioned cookies.
// This must also work during a slow navigation when Stop has already cut off egress.
async function checkpointCookies(id) {
  try {
    const cookies = await context.cookies();
    if (Buffer.byteLength(JSON.stringify(cookies)) <= 6 * 1024 * 1024) {
      send({ op: "reply", id, ok: true, result: { cookies, storage: storage.checkpoint() } });
      return;
    }
  } catch {
    // A failed read must never masquerade as logout (a successful empty jar).
  }
  send({ op: "reply", id, ok: false, error: "Could not read browser cookies." });
}

let queue = Promise.resolve();
let lineBuf = "";
let lineBytes = 0;

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  lineBuf += chunk;
  lineBytes += Buffer.byteLength(chunk);
  if (lineBytes > MAX_LINE_BYTES) {
    void shutdown(1);
    return;
  }
  let nl;
  while ((nl = lineBuf.indexOf("\n")) !== -1) {
    const line = lineBuf.slice(0, nl);
    lineBuf = lineBuf.slice(nl + 1);
    lineBytes = Buffer.byteLength(lineBuf);
    if (!line) continue;
    let cmd;
    try {
      cmd = JSON.parse(line);
    } catch {
      void shutdown(1);
      return;
    }
    if (cmd.op === "close") {
      void shutdown(0);
      return;
    }
    if (cmd.op === "cookie_checkpoint") {
      void checkpointCookies(cmd.id);
      continue;
    }
    queue = queue.then(async () => {
      if (shuttingDown) return;
      try {
        const result = await handleCommand(cmd);
        if (cmd.id !== undefined) send({ op: "reply", id: cmd.id, ok: true, result });
      } catch (err) {
        if (cmd.id !== undefined) {
          send({ op: "reply", id: cmd.id, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
    });
  }
});

process.stdin.on("end", () => void shutdown(0));
process.stdin.on("error", () => void shutdown(1));
process.on("SIGTERM", () => void shutdown(0));

boot().catch((err) => {
  send({ op: "fatal", error: err instanceof Error ? err.message : String(err) });
  void shutdown(1);
});

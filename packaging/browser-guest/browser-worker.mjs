// In-guest unprivileged (uid 1003) Playwright + Headless Chromium driver.
// Speaks newline-delimited JSON frames over stdin/stdout to `browser-controller.mjs`.
// Security invariants:
// - `chromiumSandbox: true` explicitly enabled and kernel-verified via `/proc` at startup.
// - Normal TLS verification against the guest-confined NSS CA store (no SPKI/cert bypasses).
// - Uses `launchPersistentContext("/work/profile", ...)` instead of forbidden `--user-data-dir`.
// - Downloads are cancelled. Uploads receive bounded in-memory payloads only, never host paths.
// - Password inputs (`isPassword: true`) are never read or typed into by agent tools.
// - Agent clicks use validated `@eN` refs only; raw coordinates exist exclusively on takeover input.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const CHROMIUM_EXECUTABLE = "/usr/bin/chromium-browser";
const PROFILE_DIR = "/work/profile";
const PROXY_SERVER = "http://127.0.0.1:18800";
const VIEWPORT = { width: 1280, height: 800 };
const MAX_REFS = 512;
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
    const out = execFileSync(CHROMIUM_EXECUTABLE, ["--version"], { encoding: "utf8", timeout: 3_000 });
    const parsed = parseChromiumMajor(out);
    if (parsed >= 100) major = parsed;
  } catch {
    // Fall back to default Chromium major.
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

const COLLECT_SNAPSHOT_FN = (maxRefs) => {
  const isVisible = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const style = window.getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity || "1") > 0;
  };
  const isPasswordInput = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag !== "input") return false;
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (type === "password") return true;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    return /\b(current-password|new-password|one-time-code)\b/.test(ac);
  };
  const labelFor = (el) => {
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return aria.trim().slice(0, 120);
    const id = el.getAttribute("id");
    if (id) {
      try {
        const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (lbl && lbl.textContent && lbl.textContent.trim()) return lbl.textContent.trim().slice(0, 120);
      } catch {
        // Ignore invalid CSS escape.
      }
    }
    const text = (el.innerText || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("value") || "").replace(/\s+/g, " ").trim();
    return text.slice(0, 120);
  };

  // Clear previous transient ref markers before stamping fresh ones.
  for (const prev of document.querySelectorAll("[data-unswitch-ref]")) {
    prev.removeAttribute("data-unswitch-ref");
  }

  const selector = [
    "a[href]",
    "button",
    "input",
    "textarea",
    "select",
    "summary",
    "[role='button']",
    "[role='link']",
    "[role='tab']",
    "[role='menuitem']",
    "[role='checkbox']",
    "[role='radio']",
    "[role='switch']",
    "[role='combobox']",
    "[role='textbox']",
    "[contenteditable='true']",
  ].join(",");

  const elements = [];
  let seq = 0;
  for (const el of document.querySelectorAll(selector)) {
    if (seq >= maxRefs) break;
    // Many sites keep the actual file control hidden behind a styled button.
    if (!isVisible(el) && !el.matches("input[type=file]")) continue;
    const tag = el.tagName.toLowerCase();
    const inputType = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    if (tag === "input" && inputType === "hidden") continue;
    const ref = `@e${++seq}`;
    el.setAttribute("data-unswitch-ref", ref);
    const pwd = isPasswordInput(el);
    const role = (el.getAttribute("role") || (tag === "a" ? "link" : tag === "button" ? "button" : tag === "select" ? "combobox" : tag === "textarea" ? "textbox" : inputType || tag)).toLowerCase();
    const form = el.closest("form");
    let formActionOrigin = "";
    if (form) {
      const actionAttr = el.getAttribute("formaction") || form.getAttribute("action") || window.location.href;
      try {
        formActionOrigin = new URL(actionAttr, window.location.href).origin;
      } catch {
        formActionOrigin = "";
      }
    }
    const isSubmit =
      (tag === "button" && ((el.getAttribute("type") || "submit").toLowerCase() === "submit")) ||
      (tag === "input" && (inputType === "submit" || inputType === "image"));
    const isFileInput = tag === "input" && inputType === "file";
    const isDownloadLink = tag === "a" && el.hasAttribute("download");
    const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
    const readonly = Boolean(el.readOnly || el.getAttribute("aria-readonly") === "true");
    const name = pwd ? (el.getAttribute("aria-label") || el.getAttribute("placeholder") || "Password") : labelFor(el);
    const href = tag === "a" ? (() => {
      try {
        return new URL(el.getAttribute("href") || "", window.location.href).href.slice(0, 300);
      } catch {
        return "";
      }
    })() : "";
    elements.push({
      ref,
      tag,
      role,
      name,
      inputType,
      isPassword: pwd,
      isSubmit,
      isFileInput,
      isDownloadLink,
      formActionOrigin,
      disabled,
      readonly,
      href,
    });
  }

  const bodyText = (document.body?.innerText || "").replace(/\s+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const hasPasswordField = elements.some((e) => e.isPassword);
  const htmlProbe = document.documentElement?.innerHTML?.slice(0, 40_000) || "";
  const hasCaptchaSignal =
    /g-recaptcha|h-captcha|cf-turnstile|arkoselabs|captcha|verify you are human/i.test(htmlProbe) ||
    Boolean(document.querySelector("iframe[src*='recaptcha'], iframe[src*='hcaptcha'], iframe[src*='turnstile']"));
  return {
    url: window.location.href,
    title: document.title || "",
    readyState: document.readyState,
    hasPasswordField,
    hasCaptchaSignal,
    elements,
    text: bodyText,
  };
};

let context = null;
let page = null;
let cdp = null;
let picker;
let pendingPicker;
let nextPickerId = 1;
function clearPicker() {
  const previous = picker;
  picker = undefined;
  if (previous) void previous.input.dispose().catch(() => {});
}
function pickerInfo() {
  return picker ? { id: picker.id, multiple: picker.multiple } : null;
}
let docEpoch = 1;
let screencastQuality = 60;
let screencastRunning = false;
let shuttingDown = false;
let activeViewport = { ...VIEWPORT };

function emitState(reason) {
  if (!page || shuttingDown) return;
  send({
    op: "state",
    reason,
    filePicker: pickerInfo(),
    url: page.url(),
    docEpoch,
    viewport: activeViewport,
  });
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
  for (let attempt = 0; !sandboxCheck.ok && attempt < 15; attempt++) {
    await new Promise((r) => setTimeout(r, 100));
    sandboxCheck = verifyRunningChromiumSandbox();
  }
  if (!sandboxCheck.ok) {
    throw new Error(`Chromium sandbox check failed: ${sandboxCheck.reason}`);
  }

  // Attribute dependencies to the main page through the private control pipe.
  // No proxy header, page-provided Referer or DOM value can grant site access.
  page.on("request", request => {
    try {
      const frame = request.frame();
      if (frame.page() !== page || (request.isNavigationRequest() && frame === page.mainFrame())) return;
      const parent = new URL(page.mainFrame().url()).origin;
      const url = new URL(request.url());
      if (!/^https?:/.test(parent) || !/^https?:$/.test(url.protocol) || url.href.length > 8192) return;
      url.hash = "";
      send({ op: "page_resource", parent, url: url.href, method: request.method() });
    } catch {
      // Browser background requests without a frame never inherit a page grant.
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
  if (typeof ref !== "string" || !/^@e\d{1,4}$/.test(ref)) {
    throw new Error("Invalid element reference.");
  }
  const locator = page.locator(`[data-unswitch-ref="${ref}"]`).first();
  if ((await locator.count()) === 0) {
    throw new Error("Element reference is stale. Take a fresh browser_snapshot first.");
  }
  return locator;
}

async function settleNavigation(initialUrl) {
  await page.waitForLoadState("load", { timeout: 2_500 }).catch(() => {});
  const needsRedirectWait = await page
    .evaluate(() => {
      if (document.querySelector('meta[http-equiv="refresh" i]')) return true;
      const text = (document.body?.innerText || "").slice(0, 800);
      return /verifying (?:your )?browser|forwarded automatically|redirecting|please wait while we verify/i.test(text);
    })
    .catch(() => false);
  const waitMs = needsRedirectWait ? 4_500 : 250;
  const beforeUrl = page.url() || initialUrl;
  const navigated = await page
    .waitForURL((u) => u.href !== beforeUrl, { timeout: waitMs, waitUntil: "domcontentloaded" })
    .then(() => true)
    .catch(() => false);
  if (navigated) {
    await page.waitForLoadState("load", { timeout: 2_500 }).catch(() => {});
  }
}

async function emitFreshFrame() {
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
  } catch {
    // Screencast remains active if screenshot races a navigation.
  }
}

async function handleCommand(cmd) {
  if (!page || !cdp) throw new Error("Browser not ready.");
  const op = cmd.op;

  // Broker-only control messages. Keep Playwright errors (which may quote values)
  // out of the control stream, and never mix cookies into a page or action result.
  if (op === "restore_cookies") {
    try {
      await context.addCookies(cmd.cookies);
      return true;
    } catch {
      throw new Error("Could not restore saved browser cookies.");
    }
  }

  if (op === "open") {
    const rawUrl = String(cmd.url ?? "");
    if (!/^https?:\/\//i.test(rawUrl) || BLOCKED_SCHEMES.test(rawUrl)) {
      throw new Error("Only HTTP and HTTPS URLs are permitted.");
    }
    clearPicker();
    docEpoch++;
    const response = await page.goto(rawUrl, { waitUntil: "domcontentloaded", timeout: 25_000 });
    await settleNavigation(rawUrl);
    clearPicker();
    docEpoch++;
    const title = await page.title().catch(() => "");
    await emitFreshFrame();
    return {
      url: page.url(),
      title,
      status: response?.status() ?? null,
      docEpoch,
    };
  }

  if (op === "navigate") {
    const dir = cmd.direction;
    clearPicker();
    docEpoch++;
    if (dir === "back") await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
    else if (dir === "forward") await page.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 });
    else if (dir === "reload") await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
    else throw new Error("Unsupported navigation action.");
    await settleNavigation(page.url());
    clearPicker();
    docEpoch++;
    await emitFreshFrame();
    return { url: page.url(), title: await page.title().catch(() => ""), docEpoch };
  }

  if (op === "snapshot") {
    const snap = await page.evaluate(COLLECT_SNAPSHOT_FN, MAX_REFS);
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
        await input.fill(cmd.value, { timeout: 3000 });
      } catch {
        // Playwright exceptions can include the value. Never forward them.
        throw new Error("Focus the matching sign-in field on this page first.");
      } finally {
        await input?.dispose().catch(() => {});
      }
    } else {
      const input = cmd.pickerId ? (picker?.id === cmd.pickerId ? picker.input : null)
        : await (await resolveRefLocator(cmd.ref)).elementHandle({ timeout: 3000 });
      if (!input) throw new Error("Choose the upload control again.");
      try {
        const valid = await input.evaluate((el) => el.matches("input[type=file]:enabled:not([webkitdirectory])"));
        if (!valid || !current() || (cmd.pickerId && picker?.id !== cmd.pickerId)) throw new Error();
        const payloads = cmd.files.map((f) => ({ name: f.name, mimeType: f.mime, buffer: Buffer.from(f.data, "base64") }));
        await input.setInputFiles(payloads, { timeout: 10000 });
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
    await loc.click({ timeout: 10_000 });
    await page.waitForLoadState("domcontentloaded", { timeout: 3_000 }).catch(() => {});
    return { url: page.url(), title: await page.title().catch(() => ""), docEpoch };
  }

  if (op === "type") {
    if (Number.isInteger(cmd.expectedDocEpoch) && cmd.expectedDocEpoch !== docEpoch) {
      throw new Error("The page changed before typing. Take a fresh browser_snapshot.");
    }
    const loc = await (await resolveRefLocator(cmd.ref)).elementHandle({ timeout: 3000 });
    const isPwd = await loc.evaluate((el) => {
      if (el.tagName.toLowerCase() !== "input") return false;
      const t = (el.getAttribute("type") || "").toLowerCase();
      const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
      return t === "password" || /\b(current-password|new-password|one-time-code)\b/.test(ac);
    });
    if (isPwd) {
      throw new Error("Agent typing into password fields is disabled. Hand control to the user instead.");
    }
    const text = String(cmd.text ?? "");
    if (cmd.clear === true) {
      await loc.fill("", { timeout: 10_000 });
    }
    await loc.focus();
    if (cmd.expectedDocEpoch !== docEpoch || !await loc.evaluate((el) =>
      el.matches(":focus") && !el.matches("input[type=password],input[type=file],[autocomplete~=one-time-code]") &&
      (el.matches("input, textarea") || el.isContentEditable))) {
      throw new Error("The target field changed.");
    }
    await page.keyboard.insertText(text);
    await loc.dispose();
    if (cmd.pressEnter === true) {
      await page.keyboard.press("Enter");
      await page.waitForLoadState("domcontentloaded", { timeout: 3_000 }).catch(() => {});
    }
    return { url: page.url(), title: await page.title().catch(() => ""), docEpoch };
  }

  if (op === "select") {
    if (Number.isInteger(cmd.expectedDocEpoch) && cmd.expectedDocEpoch !== docEpoch) {
      throw new Error("The page changed before selecting. Take a fresh browser_snapshot.");
    }
    const loc = await resolveRefLocator(cmd.ref);
    const values = Array.isArray(cmd.values) ? cmd.values.map(String) : [String(cmd.value ?? "")];
    const selected = await loc.selectOption(values, { timeout: 10_000 });
    return { selected, url: page.url(), docEpoch };
  }

  if (op === "press") {
    if (cmd.expectedDocEpoch !== docEpoch) throw new Error("The page changed before the keypress.");
    const key = String(cmd.key ?? "");
    if (!key || key.length > 64) throw new Error("Invalid key.");
    await page.keyboard.press(key);
    await page.waitForLoadState("domcontentloaded", { timeout: 2_000 }).catch(() => {});
    return { url: page.url(), docEpoch };
  }

  if (op === "scroll") {
    const dx = Math.max(-2000, Math.min(2000, Number(cmd.dx) || 0));
    const dy = Math.max(-2000, Math.min(2000, Number(cmd.dy) || 0));
    await page.mouse.wheel(dx, dy);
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
        await cdp.send("Input.dispatchMouseEvent", {
          type,
          x,
          y,
          button: type === "mouseMoved" ? "none" : button,
          clickCount: type === "mouseMoved" ? 0 : Math.max(1, Math.min(3, Number(ev.clickCount) || 1)),
          modifiers: Number(ev.modifiers) || 0,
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
      send({ op: "reply", id, ok: true, result: cookies });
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

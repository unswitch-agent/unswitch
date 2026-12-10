// Desktop (1280px) and mobile (360px), EN and pt-BR UI regression tests for PrivacySection Tailscale pairing:
// - Busy state label while preparing Tailscale HTTPS
// - Device AuthURL link vs local Tailscale app login guidance when actionUrl is absent
// - Correct Open Tailscale DNS label on both https_disabled and cert_failed
// - Live auto-polling (interval & window focus) advancing setup states and generating QR pairing link automatically
// - No interval hammering on cert_failed / operator_required (single focus retry after user action)

import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement", "HTMLInputElement",
    "HTMLAnchorElement", "HTMLButtonElement", "KeyboardEvent", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
    "localStorage", "sessionStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => {} },
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  return window;
}

const waitFor = async (predicate, timeout = 2500) => {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await act(async () => new Promise((r) => setTimeout(r, 15)));
  }
};

it("auto-polls Tailscale setup to QR pairing link and uses accurate setup actions across desktop/mobile and en/pt-BR", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { ApiError, api } = await import("../src/lib/api.ts");
  const { PrivacySection } = await import("../src/features/settings/sections/PrivacySection.tsx");

  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  // Hermetic fetch stub for child DisclosureModel status query on mount.
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify("ready"), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const intervalHandlers = [];
  const origSetInterval = window.setInterval.bind(window);
  const origClearInterval = window.clearInterval.bind(window);
  t.mock.method(window, "setInterval", (fn, ms) => {
    const id = origSetInterval(() => {}, 60_000);
    intervalHandlers.push({ id, fn, ms, cleared: false });
    return id;
  });
  t.mock.method(window, "clearInterval", (id) => {
    const rec = intervalHandlers.find((h) => h.id === id);
    if (rec) rec.cleared = true;
    return origClearInterval(id);
  });

  for (const [locale, width] of [["en", 1280], ["pt-BR", 360]]) {
    intervalHandlers.length = 0;
    resetUser(LOCAL_USER);
    const dict = locale === "en" ? en : ptBR;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

    let phase = "needs_login_app";
    let pairCalls = 0;
    let statusCalls = 0;
    let resolveDeferredPair = null;

    t.mock.method(api, "createPairingLink", async () => {
      pairCalls += 1;
      if (phase === "server_error") {
        throw new ApiError("Tailscale daemon timed out.", 500);
      }
      if (phase === "needs_login_app") {
        throw new ApiError("Open Tailscale app and sign in.", 409, "needs_login", { code: "needs_login" });
      }
      if (phase === "cert_failed") {
        throw new ApiError("Cert issuance failed.", 409, "cert_failed", {
          code: "cert_failed",
          actionUrl: "https://login.tailscale.com/admin/dns",
        });
      }
      if (phase === "operator_required") {
        throw new ApiError("Run operator command.", 409, "operator_required", {
          code: "operator_required",
          command: "sudo tailscale set --operator=$USER",
        });
      }
      if (phase === "deferred_ready") {
        return new Promise((resolve) => {
          resolveDeferredPair = () => resolve({
            url: `https://my-mac.tail1234.ts.net:8788/#k=${"a".repeat(64)}`,
            expiresInSeconds: 60,
            hostname: "my-mac.tail1234.ts.net",
          });
        });
      }
      return {
        url: `https://my-mac.tail1234.ts.net:8788/#k=${"b".repeat(64)}`,
        expiresInSeconds: 60,
        hostname: "my-mac.tail1234.ts.net",
      };
    });

    t.mock.method(api, "tailscaleStatus", async () => {
      statusCalls += 1;
      if (phase === "needs_login_app") {
        return { ready: false, code: "needs_login", error: "Sign in in the Tailscale app." };
      }
      if (phase === "needs_login_url") {
        return {
          ready: false,
          code: "needs_login",
          actionUrl: "https://login.tailscale.com/a/device-login",
          error: "Sign in to Tailscale.",
        };
      }
      if (phase === "https_disabled") {
        return {
          ready: false,
          code: "https_disabled",
          actionUrl: "https://login.tailscale.com/admin/dns",
          error: "Enable HTTPS in Tailscale DNS.",
        };
      }
      return { ready: true, origin: "https://my-mac.tail1234.ts.net:8788", hostname: "my-mac.tail1234.ts.net" };
    });

    await act(async () => {
      useApp.getState().set({
        connections: [],
        otherApps: [],
        folders: [],
        settings: { ...user(LOCAL_USER).settings, locale },
        runtime: { keyring: "macos-keychain", isolation: { engine: "seatbelt", state: "enforced", detail: "ok" } },
      });
      root.render(
        el(
          MemoryRouter,
          {},
          el(Tooltip.Provider, {}, el(PrivacySection)),
        ),
      );
    });

    const findPairBtn = () =>
      [...document.querySelectorAll("button")].find(
        (b) => b.textContent.includes(dict["settings.privacy.pairButton"]) || b.textContent.includes(dict["settings.privacy.pairButtonBusy"]),
      );

    // 1. Busy state while createPairingLink is in flight, then needs_login without actionUrl shows local app copy + auto-wait hint.
    phase = "deferred_ready";
    await act(async () => findPairBtn().click());
    await waitFor(() => findPairBtn()?.textContent.includes(dict["settings.privacy.pairButtonBusy"]));
    assert.equal(findPairBtn().disabled, true);
    await act(async () => resolveDeferredPair());
    await waitFor(() => Boolean(document.querySelector('svg[role="img"]')));
    assert.ok(document.body.textContent.includes(`https://my-mac.tail1234.ts.net:8788/#k=${"a".repeat(64)}`));

    // Trigger needs_login without actionUrl -> no link button, local app guidance, and polling started at 2500ms.
    phase = "needs_login_app";
    await act(async () => findPairBtn().click());
    await waitFor(() => document.body.textContent.includes(dict["settings.privacy.pairSetupNeedsLoginApp"]));
    assert.ok(document.body.textContent.includes(dict["settings.privacy.pairSetupWaiting"]));
    assert.equal(document.querySelector('a[href*="login.tailscale.com"]'), null);
    assert.equal(intervalHandlers.some((h) => !h.cleared && h.ms === 2500), true);

    // 2. Poll detects device auth URL -> renders Sign in link; then transitions to https_disabled -> Open Tailscale DNS; then ready -> auto-mints QR!
    phase = "needs_login_url";
    const activeHandler = () => intervalHandlers.findLast((h) => !h.cleared);
    await act(async () => activeHandler().fn());
    await waitFor(() => Boolean(document.querySelector('a[href="https://login.tailscale.com/a/device-login"]')));
    assert.ok(document.body.textContent.includes(dict["settings.privacy.pairSetupNeedsLogin"]));
    assert.ok(document.body.textContent.includes(dict["settings.privacy.pairSetupSignIn"]));

    phase = "https_disabled";
    await act(async () => window.dispatchEvent(new window.Event("focus")));
    await waitFor(() => Boolean(document.querySelector('a[href="https://login.tailscale.com/admin/dns"]')));
    assert.ok(document.body.textContent.includes(dict["settings.privacy.pairSetupHttpsDisabled"]));
    assert.ok(document.body.textContent.includes(dict["settings.privacy.pairSetupEnableHttps"]));

    phase = "ready";
    const pairsBeforeAutoReady = pairCalls;
    await act(async () => activeHandler().fn());
    await waitFor(() => pairCalls > pairsBeforeAutoReady && document.body.textContent.includes(`#k=${"b".repeat(64)}`));
    assert.ok(document.querySelector('svg[role="img"]'), "QR code SVG must render automatically when Tailscale becomes ready");
    assert.equal(intervalHandlers.every((h) => h.cleared), true, "polling interval must clear once pairing link is ready");

    // 3. cert_failed shows "Open Tailscale DNS" (NOT "Sign in to Tailscale"), does not poll on interval, and retries once on focus after clicking DNS link.
    intervalHandlers.length = 0;
    const statusCountBeforeCertFail = statusCalls;
    phase = "cert_failed";
    await act(async () => findPairBtn().click());
    await waitFor(() => Boolean(document.querySelector('a[href="https://login.tailscale.com/admin/dns"]')));
    const dnsLink = document.querySelector('a[href="https://login.tailscale.com/admin/dns"]');
    assert.ok(dnsLink.textContent.includes(dict["settings.privacy.pairSetupEnableHttps"]));
    assert.equal(dnsLink.textContent.includes(dict["settings.privacy.pairSetupSignIn"]), false);
    assert.equal(intervalHandlers.filter((h) => !h.cleared).length, 0, "cert_failed must not interval-poll");
    assert.equal(statusCalls, statusCountBeforeCertFail);

    // Focus before clicking action does not retry; clicking DNS link arms single focus retry.
    const pairsBeforeClick = pairCalls;
    await act(async () => window.dispatchEvent(new window.Event("focus")));
    assert.equal(pairCalls, pairsBeforeClick);

    await act(async () => dnsLink.click());
    await waitFor(() => document.body.textContent.includes(dict["settings.privacy.pairSetupWaiting"]));
    phase = "ready";
    await act(async () => window.dispatchEvent(new window.Event("focus")));
    await waitFor(() => pairCalls > pairsBeforeClick && document.body.textContent.includes(`#k=${"b".repeat(64)}`));

    // 4. operator_required renders command + copy, no interval loop, and retries once on focus after copying command.
    intervalHandlers.length = 0;
    phase = "operator_required";
    await act(async () => findPairBtn().click());
    await waitFor(() => document.body.textContent.includes("sudo tailscale set --operator=$USER"));
    assert.equal(intervalHandlers.filter((h) => !h.cleared).length, 0, "operator_required must not interval-poll");
    const copyCmdBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes(dict["common.copy"]));
    assert.ok(copyCmdBtn);
    await act(async () => copyCmdBtn.click());
    await waitFor(() => document.body.textContent.includes(dict["settings.privacy.pairSetupWaiting"]));
    const pairsBeforeOpFocus = pairCalls;
    phase = "ready";
    await act(async () => window.dispatchEvent(new window.Event("focus")));
    await waitFor(() => pairCalls > pairsBeforeOpFocus && document.body.textContent.includes(`#k=${"b".repeat(64)}`));

    // 5. Non-409 ApiError (e.g., 500) surfaces the real error message in toasts rather than hiding behind a generic fallback.
    phase = "server_error";
    useApp.setState({ toasts: [] });
    await act(async () => findPairBtn().click());
    await waitFor(() => useApp.getState().toasts.some((toastItem) => toastItem.text.includes("Tailscale daemon timed out.")));
  }
});

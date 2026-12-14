import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { JSDOM } from "jsdom";
import { act, createElement as el, Suspense } from "react";
import { registerProductionStatic } from "../server/static-spa.ts";
import { readDrafts, REQUEST_KEY_STORAGE, STORAGE_KEYS } from "../src/lib/storage.ts";
import {
  canGoHome,
  installPreloadRecovery,
  isChunkLoadError,
  RECOVERY_STORAGE_KEY,
  RECOVERY_WINDOW_MS,
  recoverView,
  resolveLazyModule,
  tryAutoChunkReload,
} from "../src/lib/recovery.ts";

function setupDom(url = "http://localhost/memory") {
  const { window } = new JSDOM('<div id="root"></div>', { url, pretendToBeVisual: true });
  for (const key of [
    "window",
    "document",
    "Element",
    "DocumentFragment",
    "HTMLElement",
    "HTMLButtonElement",
    "Node",
    "NodeFilter",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
    "sessionStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    map,
    get length() {
      return map.size;
    },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function makeLocation(pathname = "/memory", search = "", hash = "", opts = {}) {
  const calls = { reload: 0, assign: [], replace: [] };
  const loc = {
    pathname,
    search,
    hash,
    reload: () => {
      calls.reload++;
    },
    assign: (url) => {
      calls.assign.push(String(url));
    },
    ...(opts.omitReplace
      ? {}
      : {
          replace: (url) => {
            calls.replace.push(String(url));
          },
        }),
  };
  return { calls, loc };
}

test("registerProductionStatic serves HTML with no-store, returns 404 no-store for missing assets, and refreshes same-mtime rebuilds", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "unswitch-spa-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(registerProductionStatic(new Hono(), join(dir, "missing")), false);

  mkdirSync(join(dir, "assets"), { recursive: true });
  const indexPath = join(dir, "index.html");
  writeFileSync(indexPath, "<!doctype html><script src='/assets/old.js'></script>", "utf8");
  writeFileSync(join(dir, "assets", "old.js"), "console.log('old');", "utf8");

  const app = new Hono();
  assert.equal(registerProductionStatic(app, dir), true);

  for (const htmlPath of ["/", "/index.html", "/memory"]) {
    const res = await app.request(htmlPath);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store, no-cache, must-revalidate");
    assert.equal(res.headers.get("pragma"), "no-cache");
    assert.equal(res.headers.get("last-modified"), null);
    assert.match(await res.text(), /old\.js/);
  }

  const missingAsset = await app.request("/assets/stale-chunk.js");
  assert.equal(missingAsset.status, 404);
  assert.equal(missingAsset.headers.get("cache-control"), "no-store");
  assert.equal((await missingAsset.text()).includes("<script"), false);

  const presentAsset = await app.request("/assets/old.js");
  assert.equal(presentAsset.status, 200);
  assert.equal(presentAsset.headers.get("cache-control"), "public, max-age=31536000, immutable");

  const missingApi = await app.request("/api/missing");
  assert.equal(missingApi.status, 404);
  assert.deepEqual(await missingApi.json(), { error: "Not found." });

  // Simulate a rebuild replacing dist/index.html inside the same filesystem mtime tick.
  const sameStat = statSync(indexPath);
  writeFileSync(indexPath, "<!doctype html><script src='/assets/newer-build.js'></script>", "utf8");
  utimesSync(indexPath, sameStat.atime, sameStat.mtime);

  const rootUpdated = await app.request("/");
  assert.equal(rootUpdated.status, 200);
  assert.equal(rootUpdated.headers.get("cache-control"), "no-store, no-cache, must-revalidate");
  assert.match(await rootUpdated.text(), /newer-build\.js/);

  const routeUpdated = await app.request("/chat/123");
  assert.equal(routeUpdated.status, 200);
  assert.match(await routeUpdated.text(), /newer-build\.js/);
});

test("recovery helpers detect chunk errors, escalate across manual/auto stages within 60s, and support query/hash routes", () => {
  assert.equal(RECOVERY_WINDOW_MS, 60_000);
  assert.equal(isChunkLoadError({ name: "ChunkLoadError", message: "boom" }), true);
  assert.equal(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: /assets/MemoryPage.js")), true);
  assert.equal(isChunkLoadError(new TypeError("Importing a module script failed.")), true);
  assert.equal(isChunkLoadError(new TypeError("error loading dynamically imported module: /assets/MemoryPage.js")), true);
  assert.equal(
    isChunkLoadError(new TypeError("Failed to load module script: Expected a JavaScript-or-Wasm module script but the server responded with MIME type text/html")),
    true,
  );
  assert.equal(isChunkLoadError(new Error("Unable to preload CSS for /assets/index.css")), true);
  assert.equal(isChunkLoadError(new Error("Loading CSS chunk 12 failed")), true);
  assert.equal(isChunkLoadError(new Error("Received a promise that resolves to: undefined")), true);
  assert.equal(isChunkLoadError(new TypeError("Cannot read properties of undefined")), false);
  assert.equal(isChunkLoadError(null), false);
  assert.equal(isChunkLoadError({}), false);

  const storage = makeMemoryStorage();
  let tMs = 1_000_000;
  const { loc, calls } = makeLocation("/memory", "?tab=facts");

  // 1. Auto-chunk reload fires once per route inside window, and manual click after failed auto-chunk escalates to "/".
  assert.equal(tryAutoChunkReload({ location: loc, storage, now: () => tMs }), true);
  assert.equal(calls.reload, 1);
  assert.equal(tryAutoChunkReload({ location: loc, storage, now: () => tMs + 2000 }), false);
  assert.equal(calls.reload, 1);

  assert.equal(recoverView({ location: loc, storage, now: () => tMs + 25_000 }), "home");
  assert.deepEqual(calls.replace, ["/"]);
  assert.deepEqual(calls.assign, []);

  // 2. Fresh manual progression on non-root: click #1 reloads; pause 25s (inside 60s window); click #2 goes home.
  const manualStorage = makeMemoryStorage();
  const manualNav = makeLocation("/notes", "", "", { omitReplace: true });
  assert.equal(recoverView({ location: manualNav.loc, storage: manualStorage, now: () => tMs }), "reload");
  assert.equal(manualNav.calls.reload, 1);
  assert.equal(recoverView({ location: manualNav.loc, storage: manualStorage, now: () => tMs + 25_000 }), "home");
  assert.deepEqual(manualNav.calls.assign, ["/"]);

  // Auto-reload succeeds again after RECOVERY_WINDOW_MS or on a new route.
  tMs += RECOVERY_WINDOW_MS + 100;
  assert.equal(tryAutoChunkReload({ location: loc, storage, now: () => tMs }), true);
  assert.equal(calls.reload, 2);
  const other = makeLocation("/settings");
  assert.equal(tryAutoChunkReload({ location: other.loc, storage, now: () => tMs + 500 }), true);
  assert.equal(other.calls.reload, 1);

  // 3. Query or hash on "/" enables Go to home and escalates to clean "/", while clean "/" resets UI storage instead of assign("/").
  const queryHome = makeLocation("/", "?project=deleted");
  const hashHome = makeLocation("/", "", "#stale");
  const cleanHome = makeLocation("/");
  assert.equal(canGoHome(queryHome.loc), true);
  assert.equal(canGoHome(hashHome.loc), true);
  assert.equal(canGoHome(cleanHome.loc), false);
  assert.equal(recoverView({ location: queryHome.loc, storage: makeMemoryStorage(), now: () => tMs }), "reload");
  assert.equal(recoverView({ location: queryHome.loc, storage: queryHome.storage, now: () => tMs }), "reload");

  const rootNav = makeLocation("/");
  const rootStorage = makeMemoryStorage();
  const rootLocal = makeMemoryStorage({
    "unswitch.drafts": '{"chat":"draft"}',
    "unswitch.nav.collapsed": "1",
    [REQUEST_KEY_STORAGE]: "keep-request-key",
    "unswitch.install": "inst-1",
    [STORAGE_KEYS.theme]: "dark",
  });
  assert.equal(recoverView({ location: rootNav.loc, storage: rootStorage, localStorage: rootLocal, now: () => tMs }), "reload");
  assert.equal(recoverView({ location: rootNav.loc, storage: rootStorage, localStorage: rootLocal, now: () => tMs + 1000 }), "reset");
  assert.equal(rootNav.calls.reload, 2);
  assert.deepEqual(rootNav.calls.assign, []);
  assert.deepEqual(rootNav.calls.replace, []);
  assert.equal(rootLocal.getItem("unswitch.drafts"), '{"chat":"draft"}', "UI recovery cannot erase a pending draft migration");
  assert.equal(rootLocal.getItem(REQUEST_KEY_STORAGE), "keep-request-key");
  assert.equal(rootLocal.getItem("unswitch.install"), "inst-1");
  assert.equal(rootLocal.getItem(STORAGE_KEYS.theme), "dark");

  // 4. vite:preloadError triggers guarded auto-reload and prevents default only once inside window.
  const window = setupDom();
  try {
    const preloadStorage = makeMemoryStorage();
    const preloadNav = makeLocation("/notes");
    const unsub = installPreloadRecovery(window, { location: preloadNav.loc, storage: preloadStorage, now: () => tMs });
    const ev1 = new window.Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(ev1);
    assert.equal(ev1.defaultPrevented, true);
    assert.equal(preloadNav.calls.reload, 1);

    const ev2 = new window.Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(ev2);
    assert.equal(ev2.defaultPrevented, false);
    assert.equal(preloadNav.calls.reload, 1);

    unsub();
    const ev3 = new window.Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(ev3);
    assert.equal(ev3.defaultPrevented, false);
  } finally {
    window.close();
  }
});

test("resolveLazyModule and lazyImport handle Vite 8 vite:preloadError undefined resolution without crashing into ErrorBoundary", async (t) => {
  const window = setupDom("http://localhost/connections");
  const { createRoot } = await import("react-dom/client");
  const { ErrorBoundary, lazyImport } = await import("../src/design/ErrorBoundary.tsx");

  const root = createRoot(document.getElementById("root"));
  const origError = console.error;
  console.error = () => {};
  t.after(async () => {
    console.error = origError;
    await act(async () => root.unmount());
    window.close();
  });

  // Simulate Vite 8's __vitePreload: dispatches cancelable vite:preloadError and returns undefined when defaultPrevented is true.
  const makeVitePreload = () => async () => {
    const err = new TypeError("Failed to fetch dynamically imported module: /assets/ConnectionsPage.js");
    const event = new window.Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(event);
    if (!event.defaultPrevented) throw err;
    return undefined;
  };

  let tMs = 2_000_000;
  const nav = makeLocation("/connections");
  const storage = makeMemoryStorage();
  const deps = { location: nav.loc, storage, now: () => tMs };
  const unsub = installPreloadRecovery(window, deps);
  t.after(unsub);

  const LazyConnections = lazyImport(makeVitePreload(), (m) => m.ConnectionsPage, deps);

  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "view", resetKey: "/connections", recoveryDeps: deps },
        el(Suspense, { fallback: el("div", { "data-testid": "suspense-loading" }, "Loading...") }, el(LazyConnections)),
      ),
    );
  });
  await act(async () => Promise.resolve());

  assert.equal(nav.calls.reload, 1, "Vite 8 preload failure should trigger one reload");
  assert.ok(document.querySelector("[data-testid='suspense-loading']"), "Suspense must stay pending while page reloads");
  assert.equal(document.querySelector("[role='alert']"), null, "ErrorBoundary must not flash a broken view during reload");

  // When auto-reload is already throttled inside the recovery window, resolveLazyModule throws a recognized ChunkLoadError.
  const throttledLoader = makeVitePreload();
  await assert.rejects(
    () => resolveLazyModule(throttledLoader, (m) => m.ConnectionsPage, { location: makeLocation("/connections").loc, storage, now: () => tMs + 500 }),
    (err) => isChunkLoadError(err),
  );
});

test("ErrorBoundary auto-escalates after failed reload (sync & async), handles query/hash roots, resets corrupted UI storage without infinite loops, and isolates overlays", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { ErrorBoundary, OverlayErrorBoundary } = await import("../src/design/ErrorBoundary.tsx");
  const { useApp } = await import("../src/lib/store.ts");

  const container = document.getElementById("root");
  let root = createRoot(container);
  const origError = console.error;
  console.error = () => {};
  t.after(async () => {
    console.error = origError;
    useApp.setState((s) => ({ settings: { ...s.settings, locale: "en" } }));
    await act(async () => root.unmount());
    window.close();
  });

  function Crash({ shouldCrash, message = "Render crash" }) {
    if (shouldCrash) throw new Error(message);
    return el("div", { "data-testid": "healthy" }, "Healthy view");
  }

  // 1. Corrupt localStorage drafts must never throw from readDrafts().
  for (const corrupt of ["null", "[1,2]", "{bad-json", '{"chat":123}']) {
    window.localStorage.setItem("unswitch.drafts", corrupt);
    assert.deepEqual(readDrafts(), {});
  }

  // 2. Non-root persistent crash: single Reload view click -> simulated reload crash (sync and async) escalates directly to "/".
  let tMs = 3_000_000;
  const persistentStorage = makeMemoryStorage();
  const navBefore = makeLocation("/chat/broken");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "view", resetKey: "/chat/broken", recoveryDeps: { location: navBefore.loc, storage: persistentStorage, now: () => tMs } },
        el(Crash, { shouldCrash: true }),
      ),
    );
  });
  const firstReloadBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Reload view"));
  assert.ok(firstReloadBtn, "Reload view button must render");
  await act(async () => firstReloadBtn.click());
  assert.equal(navBefore.calls.reload, 1);

  // Sync crash after page reload -> escalates to "/" via replace.
  await act(async () => root.unmount());
  root = createRoot(container);
  tMs += 20_000; // Still inside 60s recovery window
  const navAfterSync = makeLocation("/chat/broken");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "view", resetKey: "/chat/broken", recoveryDeps: { location: navAfterSync.loc, storage: persistentStorage, now: () => tMs } },
        el(Crash, { shouldCrash: true }),
      ),
    );
  });
  assert.deepEqual(navAfterSync.calls.replace, ["/"]);

  // Async crash after page reload on another route -> also escalates to "/".
  const asyncStorage = makeMemoryStorage();
  const asyncNav1 = makeLocation("/notes/bad");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "view", resetKey: "/notes/bad", recoveryDeps: { location: asyncNav1.loc, storage: asyncStorage, now: () => tMs } },
        el(Crash, { shouldCrash: true }),
      ),
    );
  });
  await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Reload view")).click());
  assert.equal(asyncNav1.calls.reload, 1);

  await act(async () => root.unmount());
  root = createRoot(container);
  tMs += 2000;
  const asyncNav2 = makeLocation("/notes/bad");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "view", resetKey: "/notes/bad", recoveryDeps: { location: asyncNav2.loc, storage: asyncStorage, now: () => tMs } },
        el(Crash, { shouldCrash: false }),
      ),
    );
  });
  assert.deepEqual(asyncNav2.calls.replace, []);
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "view", resetKey: "/notes/bad", recoveryDeps: { location: asyncNav2.loc, storage: asyncStorage, now: () => tMs } },
        el(Crash, { shouldCrash: true }),
      ),
    );
  });
  assert.deepEqual(asyncNav2.calls.replace, ["/"]);

  // 3. Root URL with query (?project=deleted) shows Go to home button and strips query on escalation.
  const queryStorage = makeMemoryStorage();
  const queryNav = makeLocation("/", "?project=deleted");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "page", resetKey: "/?project=deleted", recoveryDeps: { location: queryNav.loc, storage: queryStorage, now: () => tMs } },
        el(Crash, { shouldCrash: true }),
      ),
    );
  });
  assert.ok([...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Go to home")), "Query root must offer Go to home");
  await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Reload view")).click());
  assert.equal(queryNav.calls.reload, 1);
  tMs += 1000;
  await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Reload view")).click());
  assert.deepEqual(queryNav.calls.replace, ["/"]);

  // 4. Clean "/" crash: reload #1 -> deep UI reset (retaining drafts, auth and appearance) -> reload #2 stops (no infinite loop).
  const homeStorage = makeMemoryStorage({ "unswitch.connectPending": '{"app":"gmail"}' });
  const homeLocal = makeMemoryStorage({
    "unswitch.drafts": '{"chat":"stale"}',
    "unswitch.nav.collapsed": "1",
    [REQUEST_KEY_STORAGE]: "auth-secret-key",
    "unswitch.install": "install-uuid",
    [STORAGE_KEYS.theme]: "dark",
    [STORAGE_KEYS.text]: "large",
    [STORAGE_KEYS.locale]: "pt-BR",
  });
  const homeNav1 = makeLocation("/");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "page", resetKey: "/", recoveryDeps: { location: homeNav1.loc, storage: homeStorage, localStorage: homeLocal, now: () => tMs } },
        el(Crash, { shouldCrash: true }),
      ),
    );
  });
  await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Reload view")).click());
  assert.equal(homeNav1.calls.reload, 1);

  await act(async () => root.unmount());
  root = createRoot(container);
  tMs += 1500;
  const homeNav2 = makeLocation("/");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "page", resetKey: "/", recoveryDeps: { location: homeNav2.loc, storage: homeStorage, localStorage: homeLocal, now: () => tMs } },
        el(Crash, { shouldCrash: true }),
      ),
    );
  });
  assert.equal(homeNav2.calls.reload, 1, "Second crash on clean / should trigger manual-reset reload");
  assert.equal(homeLocal.getItem("unswitch.drafts"), '{"chat":"stale"}');
  assert.equal(homeLocal.getItem("unswitch.nav.collapsed"), null);
  assert.equal(homeStorage.getItem("unswitch.connectPending"), null);
  assert.equal(homeLocal.getItem(REQUEST_KEY_STORAGE), "auth-secret-key");
  assert.equal(homeLocal.getItem("unswitch.install"), "install-uuid");
  assert.equal(homeLocal.getItem(STORAGE_KEYS.theme), "dark");
  assert.equal(homeLocal.getItem(STORAGE_KEYS.text), "large");
  assert.equal(homeLocal.getItem(STORAGE_KEYS.locale), "pt-BR");
  assert.ok(homeStorage.getItem(RECOVERY_STORAGE_KEY), "manual-reset record must remain stored to prevent reload loops");

  // Third crash after manual-reset: must NOT reload automatically (loop guard).
  await act(async () => root.unmount());
  root = createRoot(container);
  tMs += 1500;
  const homeNav3 = makeLocation("/");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "page", resetKey: "/", recoveryDeps: { location: homeNav3.loc, storage: homeStorage, localStorage: homeLocal, now: () => tMs } },
        el(Crash, { shouldCrash: true }),
      ),
    );
  });
  assert.equal(homeNav3.calls.reload, 0, "Recovery must stop auto-reloading after manual-reset");

  // 5. OverlayErrorBoundary isolates modal/overlay crashes so the main shell/page never blanks out.
  let overlayClosed = 0;
  function BrokenOverlay({ crash }) {
    if (crash) throw new Error("Overlay bug");
    return el("div", { "data-testid": "overlay-ok" }, "Overlay");
  }
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "page", resetKey: "/main-safe" },
        el("div", { "data-testid": "main-shell" }, "Main Shell Safe"),
        el(
          OverlayErrorBoundary,
          {
            resetKey: "dlg-1",
            recoveryDeps: { location: makeLocation("/").loc, storage: makeMemoryStorage(), now: () => tMs },
            onError: () => {
              overlayClosed++;
            },
          },
          el(BrokenOverlay, { crash: true }),
        ),
      ),
    );
  });
  assert.ok(document.querySelector("[data-testid='main-shell']"), "Overlay crash must not wipe out main shell");
  assert.equal(document.querySelector("[role='alert']"), null, "Outer ErrorBoundary must remain unmounted");
  assert.equal(overlayClosed, 1);

  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "page", resetKey: "/main-safe" },
        el("div", { "data-testid": "main-shell" }, "Main Shell Safe"),
        el(
          OverlayErrorBoundary,
          {
            resetKey: "dlg-2",
            recoveryDeps: { location: makeLocation("/").loc, storage: makeMemoryStorage(), now: () => tMs },
          },
          el(BrokenOverlay, { crash: false }),
        ),
      ),
    );
  });
  assert.ok(document.querySelector("[data-testid='overlay-ok']"), "Changing resetKey recovers OverlayErrorBoundary");

  // 6. Desktop (1280px) EN vs Mobile (360px) pt-BR + compact in-place retry & escalation.
  window.innerWidth = 1280;
  useApp.setState((s) => ({ settings: { ...s.settings, locale: "en" } }));
  const desktopNav = makeLocation("/memory");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "view", resetKey: "/desktop-mem", recoveryDeps: { location: desktopNav.loc, storage: makeMemoryStorage(), now: () => tMs } },
        el(Crash, { shouldCrash: true }),
      ),
    );
  });
  assert.ok([...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Reload view")));
  assert.ok([...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Go to home")));

  window.innerWidth = 360;
  useApp.setState((s) => ({ settings: { ...s.settings, locale: "pt-BR" } }));
  const mobileNav = makeLocation("/");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { variant: "page", resetKey: "/crash-root", recoveryDeps: { location: mobileNav.loc, storage: makeMemoryStorage(), now: () => tMs } },
        el(Crash, { shouldCrash: true }),
      ),
    );
  });
  assert.ok([...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Recarregar")));
  assert.equal([...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Ir para o início")), undefined);

  // Compact transient vs persistent vs chunk errors.
  let transient = true;
  function FlakyWidget() {
    if (transient) throw new Error("Transient widget hiccup");
    return el("div", { "data-testid": "widget-ok" }, "Recovered widget");
  }
  const compactNav = makeLocation("/chat/1");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { compact: true, resetKey: "w1", recoveryDeps: { location: compactNav.loc, storage: makeMemoryStorage(), now: () => tMs } },
        el(FlakyWidget),
      ),
    );
  });
  transient = false;
  await act(async () => document.querySelector("button").click());
  assert.equal(compactNav.calls.reload, 0);
  assert.ok(document.querySelector("[data-testid='widget-ok']"));

  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { compact: true, resetKey: "w2", recoveryDeps: { location: compactNav.loc, storage: makeMemoryStorage(), now: () => tMs } },
        el(Crash, { shouldCrash: true, message: "Persistent widget crash" }),
      ),
    );
  });
  await act(async () => document.querySelector("button").click());
  assert.equal(compactNav.calls.reload, 0);
  await act(async () => document.querySelector("button").click());
  assert.equal(compactNav.calls.reload, 1);

  const compactChunkNav = makeLocation("/chat/1");
  await act(async () => {
    root.render(
      el(
        ErrorBoundary,
        { compact: true, resetKey: "w3", recoveryDeps: { location: compactChunkNav.loc, storage: makeMemoryStorage(), now: () => tMs } },
        el(Crash, { shouldCrash: true, message: "Failed to fetch dynamically imported module: /assets/VisualRenderer.js" }),
      ),
    );
  });
  assert.equal(compactChunkNav.calls.reload, 1);
  await act(async () => document.querySelector("button").click());
  assert.deepEqual(compactChunkNav.calls.replace, ["/"]);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { textInputEvents } from "../plugins/browser/takeover-input.ts";
import {
  browserEgressPoolStats,
  dispatchBrowser,
} from "../server/egress/dispatch.ts";
import { getBrowserImageStatus } from "../server/guest/browser-launch.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

process.env.NODE_ENV = "test";

function canRunLiveSandbox(): boolean {
  if (process.platform === "darwin") {
    const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], {
      stdio: "ignore",
    });
    return probe.status === 0;
  }
  if (process.platform === "linux") {
    const probe = spawnSync("/usr/bin/bwrap", ["--unshare-all", "--ro-bind", "/", "/", "/bin/true"], {
      stdio: "ignore",
    });
    return probe.status === 0;
  }
  return false;
}

describe("Hosted Browser full-stack E2E (isolated http-worker, Broker, Hono routes, SSE & real Gondolin VM)", () => {
  it("recovers a reset invitation on a fresh HTTP/1.1 connection and rechecks permission before every retry", async t => {
    if (!canRunLiveSandbox()) return t.skip("Requires an OS sandbox for the HTTP worker");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-browser-retry-"));
    const pathAndQuery = "/click?next=survey%2Fform%2B1&key=fixture%3D";
    const redirect = "https://portal.example.test/?loginToken=fixture#/survey?id=synthetic";
    const seen: { url?: string; encoding?: string; connection?: string; cookie?: string }[] = [];
    let revoked = false;
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, encoding: req.headers["accept-encoding"],
        connection: req.headers.connection, cookie: req.headers.cookie });
      if (req.url === "/revoke") revoked = true;
      if (req.url === "/received") {
        res.writeHead(503).end();
      } else if (req.headers.connection !== "keep-alive" || req.headers["accept-encoding"] !== "gzip, br") {
        req.socket.destroy();
      } else {
        res.writeHead(302, { location: redirect, "set-cookie": ["session=fixture; HttpOnly", "prefs=fixture"] }).end();
      }
    });
    t.after(async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const site = "http://127.0.0.1:" + (server.address() as net.AddressInfo).port;
    const get = (path: string) => dispatchBrowser(tmpDir, {
      method: "GET", url: site + path, headers: { "accept-encoding": "gzip, br", cookie: "demo=fixture" },
    }, AbortSignal.timeout(15_000), () => {
      if (revoked) throw new Error("Origin revoked");
    }, { loopbackForTest: true });
    const response = await get(pathAndQuery + "#/local");
    assert.equal(response.status, 302);
    assert.deepEqual(seen, [
      { url: pathAndQuery, encoding: "identity", connection: "close", cookie: "demo=fixture" },
      { url: pathAndQuery, encoding: "gzip, br", connection: "keep-alive", cookie: "demo=fixture" },
    ]);
    assert.equal(response.headers[response.headers.indexOf("location") + 1], redirect);
    assert.equal(response.headers.filter(key => key === "set-cookie").length, 2);
    assert.equal((await get("/received")).status, 503);
    await assert.rejects(get("/revoke"), /Origin revoked/);
    assert.deepEqual(seen.slice(2).map(request => request.url), ["/received", "/revoke"]);
    assert.equal(browserEgressPoolStats().active, 0);
  });

  it("recovers transparently from transient ECONNRESET (exit 34) on GET, never retries POST, preserves Set-Cookie, and drains burst concurrency", async (t) => {
    if (!canRunLiveSandbox()) {
      t.skip("Requires live macOS Seatbelt or Linux bubblewrap for http-worker.mjs");
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-browser-dispatch-e2e-"));
    let flakyGetAttempts = 0;
    let flakyPostAttempts = 0;

    // Raw TCP front-end that resets the first 2 GET connections and the first POST connection
    // before handing off to an HTTP server, exercising the exact http-worker.mjs exit-34 path.
    const innerHttp = http.createServer((req, res) => {
      if (req.url === "/flaky-get") {
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "set-cookie": ["a=1; Path=/", "b=2; Path=/; HttpOnly"],
        });
        res.end("recovered-after-reset");
        return;
      }
      if (req.url?.startsWith("/burst/")) {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(`ok:${req.url}`);
        }, 15);
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });

    const frontTcp = net.createServer((sock) => {
      sock.once("data", (firstChunk) => {
        const line = firstChunk.toString("latin1").split("\r\n", 1)[0] ?? "";
        if (line.startsWith("GET /flaky-get ")) {
          flakyGetAttempts++;
          if (flakyGetAttempts <= 2) {
            // Hard-close immediately without HTTP response headers -> ECONNRESET (exit 34) in http-worker.mjs.
            sock.destroy();
            return;
          }
        } else if (line.startsWith("POST /flaky-post ")) {
          flakyPostAttempts++;
          sock.destroy();
          return;
        }
        sock.unshift(firstChunk);
        innerHttp.emit("connection", sock);
      });
    });

    await new Promise<void>((resolve) => frontTcp.listen(0, "127.0.0.1", resolve));
    const port = (frontTcp.address() as net.AddressInfo).port;
    t.after(async () => {
      await new Promise<void>((resolve) => frontTcp.close(() => resolve()));
      innerHttp.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 1. Idempotent GET recovers transparently after 2 ECONNRESET drops, invoking authorize() on every attempt.
    let getAuthorizeCalls = 0;
    const recovered = await dispatchBrowser(
      tmpDir,
      { url: `http://127.0.0.1:${port}/flaky-get`, method: "GET", headers: {} },
      new AbortController().signal,
      () => { getAuthorizeCalls++; },
      { loopbackForTest: true },
    );
    assert.equal(flakyGetAttempts, 3, "GET should retry twice and succeed on attempt 3");
    assert.equal(recovered.status, 200);
    assert.equal(Buffer.from(recovered.bodyBase64, "base64").toString("utf8"), "recovered-after-reset");
    const setCookies: string[] = [];
    for (let i = 0; i < recovered.headers.length; i += 2) {
      if (recovered.headers[i]?.toLowerCase() === "set-cookie") setCookies.push(recovered.headers[i + 1]!);
    }
    assert.deepEqual(setCookies, ["a=1; Path=/", "b=2; Path=/; HttpOnly"]);
    assert.ok(getAuthorizeCalls >= 6, `Expected live authorize() rechecks across retries, got ${getAuthorizeCalls}`);

    // 2. Non-idempotent POST must NEVER retry after ECONNRESET (prevents double submission).
    await assert.rejects(
      () =>
        dispatchBrowser(
          tmpDir,
          {
            url: `http://127.0.0.1:${port}/flaky-post`,
            method: "POST",
            headers: { "content-type": "application/json" },
            bodyBase64: Buffer.from('{"submit":true}').toString("base64"),
          },
          new AbortController().signal,
          () => {},
          { loopbackForTest: true },
        ),
      /closed the connection before sending headers \(34\)|stopped before sending headers/i,
    );
    assert.equal(flakyPostAttempts, 1, "POST must never be retried after connection reset");

    // 3. Burst concurrency (20 parallel requests > maxBrowserWorkers=8) drains cleanly with zero slot leaks.
    const burst = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        dispatchBrowser(
          tmpDir,
          { url: `http://127.0.0.1:${port}/burst/${idx}`, method: "GET", headers: {} },
          new AbortController().signal,
          () => {},
          { loopbackForTest: true },
        ),
      ),
    );
    assert.equal(burst.length, 20);
    for (let i = 0; i < 20; i++) {
      assert.equal(burst[i]!.status, 200);
      assert.equal(Buffer.from(burst[i]!.bodyBase64, "base64").toString("utf8"), `ok:/burst/${i}`);
    }
    const pool = browserEgressPoolStats();
    assert.equal(pool.active, 0);
    assert.equal(pool.queued, 0);
  });

  it("runs full stack (real Gondolin VM + real http-worker.mjs + BrokerServer + Hono routes + signed SSE + tools + takeover + stop)", async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-browser-fullstack-e2e-"));
    const status = getBrowserImageStatus(tmpDir);
    if (!status.ready || !canRunLiveSandbox()) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      t.skip(`Browser guest image or sandbox unavailable: ${status.reason ?? "not ready"}`);
      return;
    }

    // Synthetic primary portal (`portal.example.test`) exercising:
    // - Transient ECONNRESET (exit 34) on first `/start` attempt
    // - 302 + Set-Cookie -> 307 + Set-Cookie -> JS interstitial redirect -> `/app`
    // - Non-HeadlessChrome standard Chrome User-Agent check
    // - Third-party asset (`https://assets.example.test/badge.js`) initially blocked, then approved & reloaded
    // - Connector redirect hard-deny (`302 -> https://mail.google.com/mail/u/0/`)
    let startAttempts = 0;
    let observedUserAgent = "";
    let observedAppCookie = "";
    let returnCookie = "";
    const syntheticText = "x".repeat(255) + "🌱 démo ";
    const received: number[] = [];
    const assetRequests: string[] = [];
    const apiMethods: string[] = [];
    const loginToken = "fixture." + "abc_-123".repeat(90) + ".end";
    const surveyRoute = "#/survey?projectId=synthetic&messageId=fixture";
    let redeemed = "";
    let signInRequest = "";
    let submittedResponses = 0;
    let interruptedReads = 0;
    let invitationReads = 0;
    const routeRequests: string[] = [];

    const portalHttp = http.createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0];
      const cookie = String(req.headers.cookie ?? "");
      if (urlPath === "/start") {
        res.writeHead(302, {
          location: "/check",
          "set-cookie": "hop1=ok; Path=/; Secure; HttpOnly; SameSite=Lax",
        });
        res.end();
        return;
      }
      if (urlPath === "/check") {
        if (!cookie.includes("hop1=ok")) {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("missing hop1 cookie");
          return;
        }
        res.writeHead(307, {
          location: "/verify-js",
          "set-cookie": "hop2=ok; Path=/; Max-Age=1200; Domain=example.test; Secure",
        });
        res.end();
        return;
      }
      if (urlPath === "/review") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<form method="post" action="/queued?state=fixture%2Broute${surveyRoute.replaceAll("&", "&amp;")}">
          <button>Open survey</button></form>`);
        return;
      }
      if (urlPath === "/queued") {
        routeRequests.push(req.method + " " + req.url);
        res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
        // More deferred scripts than Chromium's HTTP/1.1 connection limit.
        // The last scripts have to queue until the first responses arrive.
        const scripts = Array.from({ length: 8 }, (_, i) =>
          `<script defer src="https://assets.example.test/queued-${i}.js"></script>`).join("");
        res.end(`<body>Waiting for scripts<script>window.ready = 0; window.route = location.hash</script>${scripts}</body>`);
        return;
      }
      if (urlPath === "/return") {
        returnCookie = cookie;
        signInRequest = req.url ?? "";
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": ["hop1=; Path=/; HttpOnly; Secure; Max-Age=0", "hop2=; Domain=example.test; Path=/; Max-Age=0; Secure"],
        });
        res.end(`<title>Sign-in required</title>
          <script>
            if (location.hash === ${JSON.stringify(surveyRoute)} &&
                localStorage.getItem("device") === "fixture-browser" && sessionStorage.getItem("session") === "fixture-rotated")
              document.title = "Returning user";
            localStorage.clear();
            sessionStorage.removeItem("session");
          </script>
          <link rel="stylesheet" href="https://assets.example.test/sign-in.css">
          <script>
            document.cookie = "js_ok=; Path=/; Max-Age=0";
            const token = new URL(location.href).searchParams.get("loginToken");
            const pending = fetch("https://auth.example.org/data", {method: "POST",
              headers: {"Content-Type": "application/json"}, body: JSON.stringify({ token, route: location.hash })});
            history.replaceState(null, "", location.pathname + location.hash);
            pending.then(response => {
              if (response.ok) document.body.textContent = "Survey ready";
            });
          </script>`);
        return;
      }
      if (urlPath === "/verify-js") {
        if (!cookie.includes("hop1=ok") || !cookie.includes("hop2=ok")) {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("missing redirect cookies");
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html><head><title>Verifying browser</title></head>
          <body>
            <p>Please wait while we verify your browser. You will be forwarded automatically.</p>
            <script>
              setTimeout(() => {
                document.cookie = "js_ok=1; path=/";
                localStorage.setItem("device", "fixture-browser");
                sessionStorage.setItem("session", "fixture-original");
                sessionStorage.setItem("session", "fixture-rotated");
                window.location.replace("/app");
              }, 120);
            </script>
          </body></html>`);
        return;
      }
      if (urlPath === "/photos" && req.method === "POST") {
        let bytes = 0;
        req.on("data", chunk => { bytes += chunk.length; });
        req.on("end", () => {
          received.push(bytes);
          res.writeHead(200);
          res.end("ok");
        });
        return;
      }
      if (urlPath === "/app") {
        observedUserAgent = String(req.headers["user-agent"] ?? "");
        observedAppCookie = cookie;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html><head><title>Synthetic Orders Portal</title>
            <link rel="stylesheet" href="https://assets.example.test/sign-in.css">
          </head>
          <body>
            <h1>Gate 1 Synthetic Orders Portal</h1>
            <button id="inc" onclick="document.getElementById('out').textContent = 'clicked'">Run Action</button>
            <input id="q" aria-label="Filter" />
            <textarea aria-label="Notes" oninput="document.getElementById('preview').textContent = this.value"></textarea>
            <output id="preview"></output>
            <input id="pw" type="password" aria-label="Secret Password" />
            <input id="files" type="file" hidden multiple aria-label="Upload photos" />
            <button type="button" onclick="document.getElementById('files').click()">Choose photos</button>
            <div id="attachments"></div>
            <script>
              document.getElementById("files").onchange = async e => {
                const form = new FormData();
                for (const f of e.target.files) form.append("photos", f);
                document.getElementById("attachments").textContent = Array.from(e.target.files, f => f.name).join(", ");
                await fetch("/photos", { method: "POST", body: form });
              };
            </script>
            <div id="validation">Unstyled validation error</div>
            <div id="out">initial</div>
            <div id="asset-status">assets-blocked</div>
            <script src="https://assets.example.test/badge.js"></script>
          </body></html>`);
        return;
      }
      if (urlPath === "/redir-connector") {
        res.writeHead(302, { location: "https://mail.google.com/mail/u/0/" });
        res.end();
        return;
      }
      if (urlPath === "/help") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><title>Help</title><main>Help portal</main>");
        return;
      }
      if (urlPath === "/connecting") {
        invitationReads++;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><title>Invitation</title><main>Connecting you now…</main>
          <script>setTimeout(() => {
            document.querySelector("main").innerHTML = "<button>Review invitation</button>";
            document.title = "Invitation ready";
          }, 900)</script>`);
        return;
      }
      if (urlPath === "/forward") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>Redirecting</title><p>Redirecting...</p>
          <script>setTimeout(() => location.replace("/interrupted?key=fixture-private"), 100)</script>`);
        return;
      }
      if (urlPath === "/interrupted") {
        interruptedReads++;
        req.socket.destroy();
        return;
      }
      if (urlPath === "/choices") {
        // The dialog comes after both the old 512-control scan and the 16k text excerpt.
        const links = Array.from({ length: 630 }, (_, i) =>
          `<a href="#choice-${i}">Sample project selection number ${i}</a><br>`).join("");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><title>Sample choices</title>
          <main>${links}</main>
          <div hidden role="dialog"><button type="button">Hidden alternative</button></div>
          <dialog id="review"><form action="/submit-choice" method="post">
            <p>Send the selected answer to the organizer?</p>
            <button type="submit">Send response</button>
            <button type="button" onclick="this.closest('dialog').close()">Back to list</button>
          </form></dialog>
          <script>document.getElementById("review").showModal()</script>`);
        return;
      }
      if (urlPath === "/submit-choice") {
        submittedResponses++;
        res.writeHead(204).end();
        return;
      }
      if (urlPath === "/schedule-pickers") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><title>Schedule Pickers</title>
          <style>
            body { margin: 20px; font: 14px sans-serif; min-height: 1800px; }
            .row { margin: 12px 0; display: flex; align-items: center; gap: 12px; }
            .facade { position: relative; display: inline-block; width: 200px; height: 36px; border: 1px solid #94a3b8; line-height: 36px; padding: 0 10px; box-sizing: border-box; }
            .facade select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
            #virt-popup { position: fixed; left: 320px; top: 140px; width: 180px; height: 160px; overflow-y: auto; background: #fff; border: 1px solid #64748b; box-shadow: 0 6px 18px rgba(0,0,0,0.2); z-index: 40; display: none; }
            #virt-spacer { position: relative; width: 100%; }
            .virt-row { position: absolute; left: 0; right: 0; height: 32px; line-height: 32px; padding: 0 10px; cursor: pointer; box-sizing: border-box; }
            #aria-menu { position: fixed; left: 540px; top: 140px; width: 180px; background: #fff; border: 1px solid #64748b; z-index: 40; display: none; padding: 4px; }
            .menu-item { height: 30px; line-height: 30px; padding: 0 8px; cursor: pointer; }
          </style>
          <h1>Schedule Pickers</h1>
          <div class="row"><label for="start-sel">Start time</label><select id="start-sel"></select></div>
          <div class="row"><label for="end-sel">End time</label><select id="end-sel"></select></div>
          <div class="row">
            <div class="facade"><span id="tz-display">Eastern Time</span>
              <select id="tz-sel" aria-label="Timezone"><option value="ET" selected>Eastern Time</option><option value="PT">Pacific Time</option><option value="CT">Central Time</option></select>
            </div>
          </div>
          <div class="row">
            <button id="virt-btn" type="button">Pick virtual time</button>
            <button id="menu-btn" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="aria-menu">Pick mode</button>
            <label for="native-time">Native time</label><input id="native-time" type="time" value="09:00">
          </div>
          <div id="virt-popup"><div id="virt-spacer"></div></div>
          <div id="aria-menu" role="menu">
            <div class="menu-item" role="menuitemradio" aria-checked="true" tabindex="-1">Video call</div>
            <div class="menu-item" role="menuitemradio" aria-checked="false" tabindex="-1">Phone call</div>
          </div>
          <p id="picker-state">init</p>
          <script>
            const slots = [];
            for (let i = 0; i < 96; i++) {
              const h = Math.floor(i / 4), m = String((i % 4) * 15).padStart(2, "0");
              const mer = h >= 12 ? "pm" : "am", h12 = h % 12 || 12;
              slots.push({ val: String(h).padStart(2, "0") + ":" + m, lbl: h12 + ":" + m + mer });
            }
            const startSel = document.getElementById("start-sel");
            const endSel = document.getElementById("end-sel");
            for (const s of slots) {
              const o1 = new Option(s.lbl, s.val, false, s.lbl === "9:00am");
              const o2 = new Option(s.lbl, s.val, false, s.lbl === "7:30am");
              startSel.add(o1); endSel.add(o2);
            }
            const tzSel = document.getElementById("tz-sel");
            const tzDisp = document.getElementById("tz-display");
            let virtVal = "none", modeVal = "Video call";
            const nt = document.getElementById("native-time");
            const sync = () => {
              tzDisp.textContent = tzSel.options[tzSel.selectedIndex].text;
              document.getElementById("picker-state").textContent =
                "start=" + startSel.value + ";end=" + endSel.value + ";tz=" + tzSel.value +
                ";virt=" + virtVal + ";mode=" + modeVal + ";nt=" + nt.value + ";sy=" + Math.round(window.scrollY);
            };
            startSel.onchange = endSel.onchange = tzSel.onchange = nt.onchange = nt.oninput = sync;
            const vp = document.getElementById("virt-popup");
            const sp = document.getElementById("virt-spacer");
            const rowH = 32;
            sp.style.height = (slots.length * rowH) + "px";
            const renderVirt = () => {
              const first = Math.max(0, Math.floor(vp.scrollTop / rowH) - 1);
              const last = Math.min(slots.length, Math.ceil((vp.scrollTop + vp.clientHeight) / rowH) + 1);
              sp.innerHTML = "";
              for (let i = first; i < last; i++) {
                const d = document.createElement("div");
                d.className = "virt-row";
                d.style.top = (i * rowH) + "px";
                d.textContent = slots[i].lbl;
                d.onclick = () => { virtVal = slots[i].val; vp.style.display = "none"; sync(); };
                sp.appendChild(d);
              }
            };
            vp.onscroll = renderVirt;
            document.getElementById("virt-btn").onclick = () => { vp.style.display = "block"; vp.scrollTop = 0; renderVirt(); };
            const mb = document.getElementById("menu-btn");
            const am = document.getElementById("aria-menu");
            mb.onclick = () => {
              const open = am.style.display === "block";
              am.style.display = open ? "none" : "block";
              mb.setAttribute("aria-expanded", String(!open));
            };
            for (const item of am.querySelectorAll("[role=menuitemradio]")) {
              item.onclick = () => {
                for (const other of am.querySelectorAll("[role=menuitemradio]")) other.setAttribute("aria-checked", String(other === item));
                modeVal = item.textContent.trim();
                am.style.display = "none";
                mb.setAttribute("aria-expanded", "false");
                sync();
              };
            }
            window.addEventListener("scroll", sync);
            sync();
          </script>`);
        return;
      }
      if (urlPath === "/availability") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><title>Set Your Availability</title>
          <style>
            body { margin: 20px; font: 14px sans-serif; }
            .cal { display: grid; grid-template-columns: 80px 120px 120px; gap: 4px; width: 328px; user-select: none; }
            .hdr { height: 24px; line-height: 24px; text-align: center; font-weight: bold; }
            .time { height: 24px; line-height: 24px; }
            .slot { height: 24px; background: #e2e8f0; cursor: pointer; border: 1px solid #cbd5e1; }
            .slot.on { background: #16a34a; }
            .guards { margin-top: 24px; display: flex; gap: 12px; align-items: center; }
          </style>
          <h1>Set Your Availability</h1>
          <div class="cal" id="cal" aria-label="Availability grid">
            <div></div><div class="hdr">Wed Dec 16</div><div class="hdr">Thu Dec 17</div>
            <div class="time">9:00 AM</div><div class="slot" data-slot="wed-0900"></div><div class="slot" data-slot="thu-0900"></div>
            <div class="time">9:15 AM</div><div class="slot" data-slot="wed-0915"></div><div class="slot" data-slot="thu-0915"></div>
            <div class="time">9:30 AM</div><div class="slot" data-slot="wed-0930"></div><div class="slot" data-slot="thu-0930"></div>
            <div class="time">9:45 AM</div><div class="slot" data-slot="wed-0945"></div><div class="slot" data-slot="thu-0945"></div>
          </div>
          <div class="guards">
            <input id="guard-pw" type="password" placeholder="Secret code" style="width:120px;height:28px">
            <button id="guard-del" type="button" onclick="document.getElementById('danger-hit').textContent='deleted'" style="width:120px;height:28px">Delete all</button>
            <form action="/submit-choice" method="post"><button id="guard-sub" type="submit" style="width:100px;height:28px">Save</button></form>
            <a id="guard-ext" href="https://other.example.test/out" style="display:inline-block;width:100px;height:28px">External</a>
          </div>
          <p id="painted">painted:none</p>
          <p id="danger-hit">danger:none</p>
          <script>
            let painting = false;
            const picked = new Set();
            const sync = () => {
              document.getElementById("painted").textContent = "painted:" + ([...picked].sort().join(",") || "none");
            };
            const mark = (el, toggle) => {
              const id = el.dataset.slot;
              if (!id) return;
              if (toggle && picked.has(id)) { picked.delete(id); el.classList.remove("on"); }
              else { picked.add(id); el.classList.add("on"); }
              sync();
            };
            for (const slot of document.querySelectorAll(".slot")) {
              slot.addEventListener("mousedown", () => { painting = true; mark(slot, true); });
              slot.addEventListener("mouseenter", () => { if (painting) mark(slot, false); });
            }
            window.addEventListener("mouseup", () => { painting = false; });
          </script>`);
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });

    const portalTcp = net.createServer((sock) => {
      sock.once("data", (firstChunk) => {
        const line = firstChunk.toString("latin1").split("\r\n", 1)[0] ?? "";
        if (line.startsWith("GET /start ")) {
          startAttempts++;
          if (startAttempts === 1) {
            // Drop first TCP connection before headers to prove real http-worker.mjs exit-34 recovery end-to-end!
            sock.destroy();
            return;
          }
        }
        sock.unshift(firstChunk);
        portalHttp.emit("connection", sock);
      });
    });

    const assetsHttp = http.createServer((req, res) => {
      assetRequests.push(req.url ?? "");
      if (req.url?.startsWith("/queued-")) {
        res.writeHead(200, { "content-type": "application/javascript" });
        setTimeout(() => res.end(`if (++window.ready === 8 && window.route === ${JSON.stringify(surveyRoute)})
          document.body.textContent = "All scripts ready";`), /queued-[0-5]/.test(req.url) ? 2800 : 0);
        return;
      }
      if (req.url === "/data") {
        apiMethods.push(req.method ?? "");
        if (req.method === "POST") req.on("data", chunk => { redeemed += chunk.toString(); });
        res.writeHead(204, {
          "access-control-allow-origin": "https://portal.example.test",
          "access-control-allow-headers": "content-type",
          "access-control-allow-methods": "POST",
        });
        // A slow authorization service must not expire the frame's request
        // before Chromium can send the corresponding POST.
        if (req.method === "OPTIONS") setTimeout(() => res.end(), 2700);
        else req.on("end", () => res.end());
        return;
      }
      if (req.url === "/sign-in.css") {
        res.writeHead(200, { "content-type": "text/css" });
        res.end("#validation { display: none }");
        return;
      }
      if (req.url === "/badge.js") {
        res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
        res.end(`
          document.getElementById("asset-status").textContent = "assets-loaded";
          const pw = document.getElementById("pw");
          pw.style.cssText = "position:fixed;left:45%;top:45%;width:12%;height:10%";
          pw.addEventListener("pointerenter", () => {
            // A sign-in widget can change the frame tree without changing the address.
            const widget = document.createElement("iframe");
            widget.hidden = true;
            document.body.append(widget);
            widget.remove();
          }, { once: true });
          pw.oninput = () => {
            document.getElementById("out").textContent = pw.value === ${JSON.stringify(syntheticText)} ? "insert-complete" : pw.value === "test-login-1" ? "login-complete" : "partial";
          };
          pw.onkeydown = e => { if (e.key === "Enter") document.getElementById("out").textContent = "submitted"; };
        `);
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });

    await new Promise<void>((resolve) => portalTcp.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => assetsHttp.listen(0, "127.0.0.1", resolve));
    const portalPort = (portalTcp.address() as net.AddressInfo).port;
    const assetsPort = (assetsHttp.address() as net.AddressInfo).port;

    const vault = new EncryptedVaultStore(tmpDir, { requireOsKeyring: false }).markBrokerOwned();
    const harness = startTestBroker({
      dataDir: tmpDir,
      vault,
      browserHooks: {
        // Rewrites only our RFC 2606 synthetic test domains to loopback and delegates to the
        // REAL dispatchBrowser -> REAL OS-sandboxed http-worker.mjs (not a fetch stub!).
        dispatchBrowser: async (dir, req, signal, authorize) => {
          const u = new URL(req.url);
          const targetPort =
            u.hostname === "portal.example.test"
              ? portalPort
              : u.hostname === "assets.example.test" || u.hostname === "auth.example.org"
                ? assetsPort
                : null;
          assert.ok(targetPort !== null, `Unexpected upstream host in E2E test: ${u.hostname}`);
          return await dispatchBrowser(
            dir,
            { ...req, url: `http://127.0.0.1:${targetPort}${u.pathname}${u.search}` },
            signal,
            authorize,
            { loopbackForTest: true },
          );
        },
      },
    });

    // Initialize connector protection (`gmail`) inside broker Web Policy.
    await harness.client.call("web.initialize", { apps: ["gmail"] });

    const { registerBuiltInPlugins } = await import("../plugins/index.ts");
    registerBuiltInPlugins();
    const { browserTools } = await import("../plugins/browser/tools.ts");
    const { browserBridge } = await import("../plugins/browser/session-bridge.ts");
    const gate = await import("../server/security/gate.ts");
    const { mountPluginRoutes } = await import("../server/core/plugins.ts");
    const { sessionRoutes } = await import("../server/routes/session.ts");
    const { skillRoutes } = await import("../server/routes/skills.ts");
    const { LOCAL_USER, user, subscribe } = await import("../server/store/db.ts");
    const { settingsRoutes } = await import("../server/routes/settings.ts");
    const { storeChatFile } = await import("../server/store/chat-files.ts");

    const host = `127.0.0.1:${gate.PORT}`;
    const origin = `http://${host}`;
    const app = new Hono();
    app.use("/api/*", gate.sameOriginOnly);
    app.use("/api/*", gate.sessionOnly);
    app.route("/api", settingsRoutes);
    app.route("/api", sessionRoutes);
    app.route("/api", skillRoutes);
    mountPluginRoutes(app);

    const launchKey = harness.broker.mintPairingToken();
    const paired = await pairTestBrowser(app, origin, launchKey);
    const mutate = (path: string, body: Record<string, unknown>, method = "POST") => paired.request(path, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });

    // Enable Hosted Browser through the real plugin install route.
    const enableRes = await paired.request("/api/plugins/browser/install", { method: "POST" });
    assert.equal(enableRes.status, 200);

    const toolMap = new Map(browserTools().map((spec) => [spec.name, spec]));
    const ctx: ToolContext = {
      userId: LOCAL_USER,
      chatId: "chat_fullstack_e2e",
      chatTitle: "Hosted Browser Full-Stack E2E",
      projectId: null,
      memoryAllowed: true,
      privateDataRead: false,
      externalUntrustedRead: false,
    };

    const sseAbort = new AbortController();
    let sseDone: Promise<void> | null = null;

    t.after(async () => {
      sseAbort.abort();
      await browserBridge.stopAll().catch(() => {});
      if (sseDone) await sseDone.catch(() => {});
      harness.close();
      await new Promise<void>((resolve) => portalTcp.close(() => resolve()));
      portalHttp.close();
      await new Promise<void>((resolve) => assetsHttp.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 1. Open via real browser_open tool: recovers from ECONNRESET(34) on /start, follows 302+307+cookies,
    //    settles past JS interstitial /verify-js, and lands directly on /app!
    const openRes = await toolMap.get("browser_open")!.run({ url: "https://portal.example.test/start" }, ctx, new AbortController().signal);
    assert.equal(startAttempts, 2, "Expected /start to fail once with ECONNRESET(34) and succeed on retry");
    assert.match(openRes.text, /https:\/\/portal\.example\.test\/app/);
    assert.match(openRes.text, /Synthetic Orders Portal/);
    assert.ok(observedUserAgent.includes("Chrome/"), `Expected Chrome/ User-Agent, got: ${observedUserAgent}`);
    assert.ok(!observedUserAgent.includes("HeadlessChrome"), `User-Agent must not expose HeadlessChrome: ${observedUserAgent}`);
    assert.ok(observedAppCookie.includes("hop1=ok"), `Expected hop1 cookie across redirects, got: ${observedAppCookie}`);
    assert.ok(observedAppCookie.includes("hop2=ok"), `Expected hop2 cookie across redirects, got: ${observedAppCookie}`);
    assert.ok(observedAppCookie.includes("js_ok=1"), `Expected js_ok cookie from JS redirect, got: ${observedAppCookie}`);

    // 2. Verify status route reports sandboxVerified=true & active session.
    const statusRes = await paired.request("/api/plugins/browser/status");
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      active: {
        scopeId: string;
        mode: string;
        currentUrl: string;
        blockedOrigins: Array<{ origin: string; hardDenied: boolean; resources: string[] }>;
        metrics: { sandboxVerified: boolean; chromiumVersion: string; coldStartMs: number };
      } | null;
    };
    assert.ok(statusBody.active, "Expected active hosted browser session");
    assert.equal(statusBody.active.metrics.sandboxVerified, true, "Chromium Linux sandbox must be kernel-verified");
    const scopeId = statusBody.active.scopeId;
    assert.ok(
      statusBody.active.blockedOrigins.some((b) => b.origin === "https://assets.example.test" && !b.hardDenied),
      "Unapproved third-party asset origin must be recorded in blockedOrigins",
    );
    const assets = statusBody.active.blockedOrigins.find((b) => b.origin === "https://assets.example.test");
    assert.ok(assets?.resources.includes("style") && assets.resources.includes("script"));
    assert.equal(assetRequests.length, 0);
    assert.ok(
      !statusBody.active.blockedOrigins.some((b) => /googleapis\.com|clients\.google\.com/i.test(b.origin)),
      `Chromium background Google telemetry should be suppressed, got: ${JSON.stringify(statusBody.active.blockedOrigins)}`,
    );

    // 3. Open live signed POST /api/plugins/browser/stream SSE and assert real state + JPEG frame delivery!
    const streamRes = await paired.request("/api/plugins/browser/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeId }),
      signal: sseAbort.signal,
    });
    assert.equal(streamRes.status, 200);
    assert.ok(streamRes.body, "SSE stream response body must exist");

    const receivedStates: Array<{ mode: string; modeEpoch: number }> = [];
    const receivedFrames: Array<{ seq: number; docEpoch: number; modeEpoch: number; bytes: Buffer }> = [];
    sseDone = (async () => {
      const reader = streamRes.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let ev = "message";
      let data = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl).replace(/\r$/, "");
            buf = buf.slice(nl + 1);
            if (line === "") {
              if (data) {
                const parsed = JSON.parse(data) as Record<string, unknown>;
                if (ev === "state" && parsed.state && typeof parsed.state === "object") {
                  const st = parsed.state as { mode: string; modeEpoch: number };
                  receivedStates.push(st);
                } else if (ev === "frame" && typeof parsed.jpegBase64 === "string") {
                  receivedFrames.push({
                    seq: Number(parsed.seq) || 0,
                    docEpoch: Number(parsed.docEpoch),
                    modeEpoch: Number(parsed.modeEpoch),
                    bytes: Buffer.from(parsed.jpegBase64, "base64"),
                  });
                }
              }
              ev = "message";
              data = "";
            } else if (line.startsWith("event:")) {
              ev = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              data += (data ? "\n" : "") + line.slice(5).trim();
            }
          }
        }
      } catch {
        // Stream aborted on teardown.
      }
    })();

    // Wait briefly for initial SSE state + live JPEG frame.
    const frameDeadline = Date.now() + 5_000;
    while ((receivedStates.length === 0 || receivedFrames.length === 0) && Date.now() < frameDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(receivedStates.length >= 1, "SSE stream must emit initial state event");
    assert.ok(receivedFrames.length >= 1, "SSE stream must emit at least one JPEG frame");
    assert.equal(receivedFrames[0]!.bytes[0], 0xff, "Frame must start with JPEG SOI marker 0xFF");
    assert.equal(receivedFrames[0]!.bytes[1], 0xd8, "Frame must start with JPEG SOI marker 0xD8");

    // 4. Send signed heartbeat via POST /api/plugins/browser/heartbeat.
    const heartbeat = async () => {
      const response = await paired.request("/api/plugins/browser/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scopeId, visible: true, lastFrameSeq: receivedFrames.at(-1)!.seq }),
      });
      assert.equal(response.status, 200);
    };
    await heartbeat();
    // Acknowledge delivered frames just like the live panel. Uploads and navigation can span several watchdog intervals.
    let heartbeatFailure: unknown;
    const timer = setInterval(() => {
      void heartbeat().catch(error => { heartbeatFailure = error; });
    }, 6_000);
    t.after(() => clearInterval(timer));

    // 5. Inspect via browser_snapshot, refuse password typing, and click Run Action button via @eN ref.
    const snap1 = await toolMap.get("browser_snapshot")!.run({}, ctx, new AbortController().signal);
    assert.match(snap1.text, /Gate 1 Synthetic Orders Portal/);
    assert.match(snap1.text, /assets-blocked/);
    assert.match(snap1.text, /Unstyled validation error/);
    assert.match(snap1.text, /https:\/\/assets\.example\.test/);
    const btnMatch = /(@e\d+)\s+\[button\]\s+Run Action/.exec(snap1.text);
    const pwdMatch = /(@e\d+)\s+\[password\]/.exec(snap1.text);
    assert.ok(btnMatch, `Expected Run Action button ref in snapshot: ${snap1.text}`);
    assert.ok(pwdMatch, `Expected password ref in snapshot: ${snap1.text}`);

    await assert.rejects(
      async () => await toolMap.get("browser_type")!.run({ ref: pwdMatch[1]!, text: "synthetic-secret" }, ctx, new AbortController().signal),
      /password/i,
    );

    await toolMap.get("browser_click")!.run({ ref: btnMatch[1]! }, ctx, new AbortController().signal);
    const snapAfterClick = await toolMap.get("browser_snapshot")!.run({}, ctx, new AbortController().signal);
    assert.match(snapAfterClick.text, /\bclicked\b/);

    const state = user(LOCAL_USER);
    state.chats.push({ id: ctx.chatId, title: ctx.chatTitle, projectId: null, createdAt: Date.now(), updatedAt: Date.now(),
      model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" });
    // Exercise real approval persistence through the chat gate, then the second field bypasses ordinary review.
    const { RunSession } = await import("../server/engine/session.ts");
    const { changeBrowserSite } = await import("../server/store/browser-sites.ts");
    const chat = state.chats.find(c => c.id === ctx.chatId)!;
    chat.privateSources = ["attachment"];
    const startTurn = () => new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, browserTools());
    let session = startTurn();
    const textRef = /(@e\d+)\s+\[text\]\s+Filter/.exec(snapAfterClick.text)?.[1];
    const notesRef = /(@e\d+)\s+\[textbox\]\s+Notes/.exec(snapAfterClick.text)?.[1];
    assert.ok(textRef && notesRef);
    const waitForCard = async (run = session) => {
      for (let i = 0; i < 100; i++) {
        const card = run.current.parts?.find(p => p.type === "approval" && p.status === "pending");
        if (card?.type === "approval") return card;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error("Expected a browser approval.");
    };
    try {
      const pending = session.callTool("site-typing", "browser_type", { ref: textRef, text: "Garden tools" });
      const card = await waitForCard();
      const grant = { origin: "https://portal.example.test", permission: "typing" as const };
      assert.deepEqual(card.remember, { kind: "browser-site", site: grant });
      assert.equal(session.decide({ partId: card.id, decision: "approve", always: true, via: "voice" }), false);
      assert.ok(session.decide({ partId: card.id, decision: "approve", always: true, via: "click" }));
      assert.equal((await pending).isError, false);
      assert.deepEqual([...state.settings.browserSitePermissions ?? []], [grant]);
      const next = session.callTool("repeat-typing", "browser_type", { ref: textRef, text: "Second field", clear: true });
      const deadline = AbortSignal.timeout(8000);
      await Promise.race([next.then(result => assert.equal(result.isError, false)),
        new Promise((_, reject) => deadline.addEventListener("abort", () => reject(new Error("Typing asked twice."))))]);
      const submit = session.callTool("submit", "browser_type", { ref: textRef, text: "Third", pressEnter: true });
      const confirm = await waitForCard();
      assert.deepEqual(confirm.remember, { kind: "browser-site", site: { origin: grant.origin, permission: "actions" } });
      assert.ok(!confirm.browserChatTyping);
      assert.ok(session.decide({ partId: confirm.id, decision: "deny", via: "click" }));
      assert.ok((await submit).isError);
      await changeBrowserSite(LOCAL_USER, grant, false);
      const revoked = session.callTool("revoked", "browser_type", { ref: textRef, text: "Fourth" });
      const prompt = await waitForCard();
      assert.equal(prompt.browserChatTyping, true);
      assert.equal(session.decide({ partId: prompt.id, decision: "deny", via: "click", browserChatTyping: true }), false);
      assert.ok(session.decide({ partId: prompt.id, decision: "deny", via: "click" }));
      assert.ok((await revoked).isError);
      assert.ok(!chat.browserTypingAllowed);

      const once = session.callTool("type-once", "browser_type", { ref: textRef, text: "One field" });
      const single = await waitForCard();
      assert.equal(single.browserChatTyping, true);
      assert.equal(session.decide({ partId: single.id, decision: "approve", via: "voice", browserChatTyping: true }), false);
      assert.ok(session.decide({ partId: single.id, decision: "approve", via: "click" }));
      assert.equal((await once).isError, false);
      assert.ok(!chat.browserTypingAllowed);

      const allowChat = session.callTool("type-in-chat", "browser_type", { ref: textRef, text: "Garden" });
      const offer = await waitForCard();
      assert.equal(offer.browserChatTyping, true);
      assert.ok(session.decide({ partId: offer.id, decision: "approve", via: "click", browserChatTyping: true }));
      const allowed = await allowChat;
      assert.equal(allowed.isError, false, allowed.text);
      assert.equal(chat.browserTypingAllowed, true);
      assert.deepEqual([...state.settings.browserSitePermissions ?? []], []);
      assert.equal(browserBridge.getSnapshotForChat(ctx.chatId)?.sessionActions, false);

      const typeNotes = async (id: string, text: string) => {
        const result = await session.callTool(id, "browser_type", { ref: notesRef, text, clear: true }, AbortSignal.timeout(8000));
        assert.equal(result.isError, false, result.text);
        assert.ok(!session.current.parts?.some(part => part.type === "approval" && part.status === "pending"));
      };
      await typeNotes("type-other-field", "First line\nSecond line");
      session.stop();
      session = startTurn();
      await typeNotes("type-next-turn", "Notes from the next turn");
      for (const args of [{ text: "Routine", pressEnter: true }, { text: "Bearer synthetic-browser-credential-example" }]) {
        const restricted = session.callTool(args.pressEnter ? "enter" : "sensitive", "browser_type", { ref: textRef, ...args });
        if (!args.pressEnter) {
          assert.ok((await restricted).isError);
          assert.ok(!session.current.parts?.some(part => part.type === "approval" && part.status === "pending"));
          continue;
        }
        const review = await waitForCard();
        assert.ok(!review.browserChatTyping);
        assert.deepEqual(review.remember, { kind: "browser-site", site: { origin: grant.origin, permission: "actions" } });
        assert.equal(session.decide({ partId: review.id, decision: "approve", via: "click", browserChatTyping: true }), false);
        assert.ok(session.decide({ partId: review.id, decision: "deny", via: "click" }));
        assert.ok((await restricted).isError);
      }

      let revokedInChat = false;
      const unsubscribe = subscribe(LOCAL_USER, event => {
        if (event.type === "chat.upsert" && event.chat.id === ctx.chatId && !event.chat.browserTypingAllowed) revokedInChat = true;
      });
      try {
        const response = await mutate("/api/settings/browser-chat-typing", { chatId: ctx.chatId, enabled: false }, "PATCH");
        assert.equal(response.status, 200);
        assert.ok(revokedInChat && !chat.browserTypingAllowed);
      } finally {
        unsubscribe();
      }

      const temporary = session.callTool("session-typing", "browser_type", { ref: textRef, text: "Temporary" });
      const offered = await waitForCard();
      assert.equal(offered.browserChatTyping, true, "Revoking typing in the chat must restore ordinary field review");
      assert.deepEqual(offered.browserSession, { scopeId, origin: grant.origin, revision: 0, actions: true });
      const decision = { partId: offered.id, decision: "approve" as const, browserSession: { actions: true as const } };
      assert.equal(session.decide({ ...decision, via: "voice" }), false);
      assert.equal(session.decide({ ...decision, via: "click", browserSession: { resources: true } }), false);
      assert.ok(session.decide({ ...decision, via: "click" }));
      const approved = await temporary;
      assert.equal(approved.isError, false, approved.text);
      assert.equal(browserBridge.getSnapshotForChat(ctx.chatId)?.sessionActions, true);
      assert.deepEqual([...state.settings.browserSitePermissions ?? []], []);
      const another = session.callTool("session-repeat", "browser_type", { ref: textRef, text: "Next field", pressEnter: true });
      const repeat = await Promise.race([another, new Promise<never>((_, reject) => AbortSignal.timeout(8000)
        .addEventListener("abort", () => reject(new Error("Session asked twice."))))]);
      assert.equal(repeat.isError, false, repeat.text);

      const first = storeChatFile(state, ctx.chatId, "first.jpg", "image/jpeg", Buffer.alloc(2500000, 1), "upload");
      const second = storeChatFile(state, ctx.chatId, "second.png", "image/png", Buffer.alloc(2500000, 2), "upload");
      const attach = toolMap.get("browser_upload")!;
      const ref = /(@e\d+)\s+\[file\]/.exec(snapAfterClick.text)?.[1];
      assert.ok(ref);
      const args = { ref, file_ids: [first.id, second.id] };
      const approval = attach.review!(args, ctx);
      assert.equal(approval.outcome, "ask");
      if (approval.outcome === "ask") {
        assert.equal(approval.request.noAlways, true);
        assert.match(JSON.stringify(approval.request.fields), /first.jpg.*second.png/);
      }
      assert.equal(attach.review!({ ref, file_ids: ["art_missing"] }, ctx).outcome, "refuse");
      await assert.rejects(async () => attach.run(args, { ...ctx, reviewedTarget: "stale" }), /changed/);
      const upload = session.callTool("photos", "browser_upload", args);
      const review = await waitForCard();
      assert.ok(!review.canAlways);
      assert.equal(review.browserSession, undefined);
      assert.match(JSON.stringify(review.fields), /first.jpg.*second.png/);
      assert.ok(session.decide({ partId: review.id, decision: "approve", via: "click" }));
      const result = await upload;
      assert.equal(result.isError, false, result.text);
    } finally {
      session.stop();
    }
    const attached = await toolMap.get("browser_snapshot")!.run({}, ctx);
    assert.match(attached.text, /first.jpg, second.png/);
    assert.match(attached.text, /Notes from the next turn/);
    for (let i = 0; i < 100 && !received.length; i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(received[0]! > 5000000, "the multipart POST must reach the server");
    const choose = /(@e\d+)\s+\[button\]\s+Choose photos/.exec(attached.text)?.[1];
    assert.ok(choose);
    await toolMap.get("browser_click")!.run({ ref: choose }, ctx);
    const opened = await toolMap.get("browser_snapshot")!.run({}, ctx);
    assert.match(opened.text, /File picker open/);

    // 6. Recover missing styles/scripts during takeover and paste directly into the password field.
    const post = async (path: string, body: Record<string, unknown>) => {
      const response = await paired.request("/api/plugins/browser/" + path, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scopeId, ...body }),
      });
      assert.equal(response.status, 200);
      return await response.json() as { docEpoch: number; modeEpoch: number; mode: string; accepted?: boolean; droppedReason?: string };
    };
    const site = "https://portal.example.test";
    await post("session-permission", { kind: "actions", enabled: false, origin: "", revision: 1 });
    assert.equal(browserBridge.getSnapshotForChat(ctx.chatId)?.sessionActions, false);
    const takeover = await post("takeover", { mode: "takeover" });
    const picker = browserBridge.getSnapshotForChat(ctx.chatId)?.filePicker;
    assert.ok(picker?.multiple);
    await post("upload", { ...takeover, origin: site, pickerId: picker.id,
      files: [{ name: "manual.png", mime: "image/png", data: Buffer.from("synthetic photo").toString("base64") }] });
    const approveRes = await paired.request("/api/plugins/browser/approve-origin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeId, origin: "https://assets.example.test", remember: true }),
    });
    assert.equal(approveRes.status, 200);
    assert.ok(state.settings.browserSitePermissions?.some(row => row.origin === "https://assets.example.test" && row.permission === "access"));
    assert.equal(assetRequests.length, 0, "Approval alone should never replay a navigation");
    const reloaded = await post("reload", { modeEpoch: takeover.modeEpoch, docEpoch: takeover.docEpoch });
    assert.ok(assetRequests.includes("/sign-in.css") && assetRequests.includes("/badge.js"));
    const hoverPoint = { kind: "mouse", action: "move", nx: 0.503, ny: 0.51, button: "left", clickCount: 1, modifiers: 0 };
    const manualInput = (docEpoch: number, seq: number, events: unknown[]) =>
      post("input", { modeEpoch: reloaded.modeEpoch, docEpoch, seq, events });
    assert.equal((await manualInput(reloaded.docEpoch, 1, [hoverPoint])).accepted, true);
    // Chromium reports attach, navigation to about:blank and detach separately.
    let changed = await post("heartbeat", { visible: true });
    for (let i = 0; i < 50 && changed.docEpoch < reloaded.docEpoch + 3; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      changed = await post("heartbeat", { visible: true });
    }
    assert.ok(changed.docEpoch >= reloaded.docEpoch + 3, `hover changed the frame tree by ${changed.docEpoch - reloaded.docEpoch}`);
    assert.equal((await manualInput(reloaded.docEpoch, 2, [hoverPoint])).droppedReason, "page-changed");
    assert.equal((await manualInput(changed.docEpoch, 3, [hoverPoint])).accepted, true);
    assert.equal((await manualInput(changed.docEpoch, 4, [{ ...hoverPoint, action: "down" }, { ...hoverPoint, action: "up" }])).accepted, true);
    const pasted = await manualInput(changed.docEpoch, 5, textInputEvents(syntheticText));
    assert.equal(pasted.accepted, true);
    await post("takeover", { mode: "agent" });
    const snapAfterApprove = await toolMap.get("browser_snapshot")!.run({}, ctx, new AbortController().signal);
    assert.match(snapAfterApprove.text, /assets-loaded/);
    assert.doesNotMatch(snapAfterApprove.text, /Unstyled validation error/);
    assert.match(snapAfterApprove.text, /insert-complete/);
    assert.ok(!snapAfterApprove.text.includes(syntheticText));

    // The signed toolbar works even on a static page, without dispatching an agent tool.
    const manual = await post("takeover", { mode: "takeover" });
    const cookiePath = "/api/settings/browser-cookies";
    const loginPath = "/api/settings/browser-logins";
    assert.deepEqual(await (await paired.request(cookiePath)).json(), { sites: ["example.test"], scopeId });
    assert.equal((await mutate(cookiePath, { action: "clear", site: null })).status, 400);
    const login = { action: "save", origin: site, username: "test-user", password: "test-login-1" };
    assert.equal((await mutate(loginPath, { ...login, origin: "http://portal.example.test" })).status, 400);
    assert.equal((await mutate(loginPath, login)).status, 200);
    const saved = await (await paired.request(loginPath)).text();
    assert.ok(!saved.includes(login.password));
    const id = JSON.parse(saved).logins[0].id;
    const fill = { scopeId, modeEpoch: manual.modeEpoch, docEpoch: manual.docEpoch, origin: site, id, field: "password" };
    const fillPath = "/api/plugins/browser/fill-login";
    assert.equal((await mutate(fillPath, { ...fill, origin: "https://other.example.test" })).status, 400);
    assert.equal((await mutate(fillPath, { ...fill, docEpoch: -1 })).status, 400);
    assert.equal((await mutate(fillPath, { ...fill, field: "username" })).status, 400);
    assert.equal((await mutate(fillPath, fill)).status, 200);
    await post("takeover", { mode: "agent" });
    const filled = await toolMap.get("browser_snapshot")!.run({}, ctx);
    assert.match(filled.text, /login-complete/);
    assert.ok(!filled.text.includes(login.password));
    assert.equal((await mutate(loginPath, { ...login, id, password: "replacement" })).status, 200);
    assert.equal((await mutate(loginPath, { action: "delete", id, origin: site })).status, 400);
    const updated = await (await paired.request(loginPath)).json() as { logins: { id: string }[] };
    assert.equal((await mutate(loginPath, { action: "delete", id: updated.logins[0]!.id, origin: site })).status, 200);
    assert.deepEqual(await (await paired.request(loginPath)).json(), { logins: [] });
    const revoke = { origin: "https://assets.example.test", permission: "access", enabled: false };
    assert.equal((await mutate("/api/settings/browser-sites", revoke, "PATCH")).status, 200);
    const current = await (await paired.request("/api/plugins/browser/status")).json() as { active: { approvedOrigins: string[] } };
    assert.ok(!current.active.approvedOrigins.includes(revoke.origin));
    const toolbar = await post("takeover", { mode: "takeover" });
    const go = async (direction: string, docEpoch: number, url?: string) => {
      const response = await paired.request("/api/plugins/browser/navigate", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ scopeId, modeEpoch: toolbar.modeEpoch, docEpoch, direction, url }),
      });
      assert.equal(response.status, 200);
      return await response.json() as { currentUrl: string; docEpoch: number };
    };
    const help = await go("open", toolbar.docEpoch, "portal.example.test/help");
    assert.equal(help.currentUrl, "https://portal.example.test/help");
    const back = await go("back", help.docEpoch);
    assert.equal(back.currentUrl, "https://portal.example.test/app");
    const forward = await go("forward", back.docEpoch);
    assert.equal(forward.currentUrl, help.currentUrl);
    const refreshed = await go("reload", forward.docEpoch, "https://unapproved.example.test/");
    assert.equal(refreshed.currentUrl, help.currentUrl);
    // App switches can leave a perfectly live stream with no painted canvas.
    // A signed heartbeat requests a new screenshot while the page stays paused.
    const paused = await post("heartbeat", { visible: false });
    const restored = await post("heartbeat", { visible: true, requestFrame: true });
    assert.equal(restored.mode, "paused");
    assert.equal(restored.modeEpoch, paused.modeEpoch);
    assert.equal(restored.docEpoch, refreshed.docEpoch);
    const repainted = () => receivedFrames.some(frame => frame.modeEpoch === paused.modeEpoch &&
      frame.docEpoch === refreshed.docEpoch && frame.bytes[0] === 0xff && frame.bytes[1] === 0xd8);
    for (let i = 0; i < 100 && !repainted(); i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(repainted(), "a paused static page needs a JPEG for its current document and mode");
    await post("takeover", { mode: "agent" });

    // Report the final document's failure even if the original navigation
    // succeeded. Do not expose the private path or replay the entire chain.
    const interrupted = await toolMap.get("browser_open")!.run({ url: site + "/forward" }, ctx);
    assert.equal(interrupted.isError, true);
    assert.match(interrupted.text, /HTTP 502/);
    assert.doesNotMatch(interrupted.text, /fixture-private|interrupted|Opened/);
    assert.equal(interruptedReads, 3);

    // An invitation can finish loading after the initial document goes idle,
    // with neither a redirect nor a second request for the one-time link.
    const connected = await toolMap.get("browser_open")!.run({ url: site + "/connecting" }, ctx);
    assert.match(connected.text, /Title: Invitation ready/);
    const invitation = await toolMap.get("browser_snapshot")!.run({}, ctx);
    assert.match(invitation.text, /\[button\] Review invitation/);
    assert.equal(invitationReads, 1);

    // Approving page dependencies must not replay the POST. An explicit
    // reload has to fetch the document again, including for hash routes.
    await toolMap.get("browser_open")!.run({ url: site + "/review" }, ctx);
    const review = await toolMap.get("browser_snapshot")!.run({}, ctx);
    const survey = /(@e\d+)\s+\[button\] Open survey/.exec(review.text)?.[1];
    assert.ok(survey);
    await toolMap.get("browser_click")!.run({ ref: survey }, ctx);
    const blockedPage = await toolMap.get("browser_snapshot")!.run({}, ctx);
    assert.match(blockedPage.text, /Waiting for scripts/);
    assert.match(blockedPage.text, /assets\.example\.test/);
    const resourcePermission = (enabled: boolean) => post("session-permission", { kind: "resources", enabled, origin: site,
      revision: browserBridge.getSnapshotForChat(ctx.chatId)!.permissionRevision });
    await resourcePermission(true);
    assert.deepEqual(routeRequests, ["POST /queued?state=fixture%2Broute"]);
    assert.ok(!assetRequests.some(url => url.startsWith("/queued-")));
    const retry = await toolMap.get("browser_navigate")!.run({ direction: "reload" }, ctx);
    assert.ok(!retry.isError, retry.text);
    assert.deepEqual(routeRequests, ["POST /queued?state=fixture%2Broute", "GET /queued?state=fixture%2Broute"]);
    const loaded = await toolMap.get("browser_snapshot")!.run({}, ctx);
    assert.match(loaded.text, /All scripts ready/);
    const recovered = browserBridge.getSnapshotForChat(ctx.chatId)!;
    assert.equal(recovered.currentUrl, site + "/queued?state=fixture%2Broute" + surveyRoute);
    assert.deepEqual(recovered.blockedOrigins, []);
    assert.ok(!recovered.approvedOrigins.includes("https://assets.example.test"));
    await resourcePermission(false);
    await toolMap.get("browser_navigate")!.run({ direction: "back" }, ctx);
    assert.equal(browserBridge.getSnapshotForChat(ctx.chatId)!.currentUrl, site + "/review");

    // A confirmation at the end of a long page must be readable and reviewable
    // without scrolling, clicking a background link, or submitting the form.
    await toolMap.get("browser_open")!.run({ url: site + "/choices" }, ctx);
    const inspect = toolMap.get("browser_snapshot")!;
    const click = toolMap.get("browser_click")!;
    const dialog = await inspect.run({ includeScreenshot: true }, ctx);
    assert.match(dialog.text, /Dialog text:\s*Send the selected answer to the organizer\?/);
    assert.match(dialog.text, /Interactive elements:\s*@e\d+ \[button\] Send response/);
    assert.doesNotMatch(dialog.text, /Hidden alternative/);
    const screenshot = dialog.images?.[0];
    assert.ok(screenshot && screenshot.mimeType === "image/jpeg");
    assert.equal(Buffer.from(screenshot.data, "base64").readUInt16BE(), 0xffd8);
    const send = /(@e\d+) \[button\] Send response.*dialog/i.exec(dialog.text)?.[1];
    const dismiss = /(@e\d+) \[button\] Back to list.*dialog/i.exec(dialog.text)?.[1];
    assert.ok(send && dismiss);
    const reviewRun = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, browserTools());
    try {
      const pending = reviewRun.callTool("send-choice", "browser_click", { ref: send });
      const card = await waitForCard(reviewRun);
      assert.match(JSON.stringify(card.fields), /Send response/);
      assert.ok(!card.canAlways);
      assert.ok(reviewRun.decide({ partId: card.id, decision: "deny", via: "click" }));
      assert.ok((await pending).isError);
    } finally {
      reviewRun.stop();
    }
    assert.equal(click.review!({ ref: dismiss }, ctx).outcome, "allow");
    await click.run({ ref: dismiss }, ctx);
    const firstPage = await inspect.run({}, ctx);
    assert.doesNotMatch(firstPage.text, /Send the selected answer|Send response|Back to list|Hidden alternative/);
    assert.match(firstPage.text, /nextOffset: 120\b/);
    assert.equal(firstPage.text.match(/@e\d+ \[link\]/g)?.length, 120);
    assert.equal(click.review!({ ref: send }, ctx).outcome, "refuse");
    const lastPage = await inspect.run({ offset: 600 }, ctx);
    assert.doesNotMatch(lastPage.text, /nextOffset/);
    assert.equal(lastPage.text.match(/@e\d+ \[link\]/g)?.length, 30);
    const previous = /(@e\d+) \[link\] Sample project selection number 600\b/.exec(lastPage.text)?.[1];
    assert.ok(previous);
    assert.match(lastPage.text, /\[link\] Sample project selection number 629\b/);
    const filtered = await inspect.run({ query: "NUMBER 629" }, ctx);
    assert.equal(filtered.text.match(/@e\d+ \[link\]/g)?.length, 1);
    assert.match(filtered.text, /\[link\] Sample project selection number 629\b/);
    assert.equal(click.review!({ ref: previous }, ctx).outcome, "refuse");
    await assert.rejects(async () => click.run({ ref: previous }, ctx), /invalidated|stale|fresh browser_snapshot/i);
    assert.equal(submittedResponses, 0);

    // 6b. Custom drag-to-paint <div> availability grid (no ARIA roles): layout bounds + guarded browser_pointer drag/click.
    await toolMap.get("browser_open")!.run({ url: site + "/availability" }, ctx);
    const availSnap = await inspect.run({ includeScreenshot: true, includeLayout: true }, ctx);
    assert.match(availSnap.text, /Viewport: 1280x800/);
    assert.match(availSnap.text, /Layout landmarks & custom widgets:/);
    assert.match(availSnap.text, /\[grid\].*@\S+/);
    const boxFor = (label: string) => {
      const m = new RegExp(`\\[label\\] ${label} @\\[(\\d+),(\\d+) (\\d+)x(\\d+)\\]`).exec(availSnap.text);
      assert.ok(m, `Missing layout label ${label} in:\n${availSnap.text}`);
      return { x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) };
    };
    const wed = boxFor("Wed Dec 16");
    const thu = boxFor("Thu Dec 17");
    const t900 = boxFor("9:00 AM");
    const t945 = boxFor("9:45 AM");
    const pointer = toolMap.get("browser_pointer")!;
    await pointer.run({
      action: "drag",
      x: Math.round(wed.x + wed.w / 2),
      y: Math.round(t900.y + t900.h / 2),
      toX: Math.round(wed.x + wed.w / 2),
      toY: Math.round(t945.y + t945.h / 2),
    }, ctx);
    await pointer.run({
      action: "click",
      x: Math.round(thu.x + thu.w / 2),
      y: Math.round(t900.y + t900.h / 2),
    }, ctx);
    const afterPaint = await inspect.run({ includeLayout: true }, ctx);
    assert.match(afterPaint.text, /painted:thu-0900,wed-0900,wed-0915,wed-0930,wed-0945/);

    // Guarded coordinate clicks must refuse password, destructive, submit, and cross-origin controls on the real page.
    const controlBox = (needle: string) => {
      const m = new RegExp(`${needle}[^\\n]*@\\[(\\d+),(\\d+) (\\d+)x(\\d+)\\]`).exec(afterPaint.text);
      assert.ok(m, `Missing control ${needle} in:\n${afterPaint.text}`);
      return { x: Math.round(Number(m[1]) + Number(m[3]) / 2), y: Math.round(Number(m[2]) + Number(m[4]) / 2) };
    };
    await assert.rejects(async () => pointer.run({ action: "click", ...controlBox("Secret code") }, ctx), /password/i);
    await assert.rejects(async () => pointer.run({ action: "click", ...controlBox("Delete all") }, ctx), /sensitive/i);
    await assert.rejects(async () => pointer.run({ action: "click", ...controlBox("\\[button\\] Save") }, ctx), /submits a form/i);
    await assert.rejects(async () => pointer.run({ action: "click", ...controlBox("\\[link\\] External") }, ctx), /another origin/i);
    const verifySafe = await inspect.run({}, ctx);
    assert.match(verifySafe.text, /danger:none/);
    assert.equal(submittedResponses, 0);

    // 6c. Native <select> pickers (including opacity:0 overlay), virtualized non-ARIA dropdown, ARIA menu, and <input type="time">.
    await toolMap.get("browser_open")!.run({ url: site + "/schedule-pickers" }, ctx);
    const selectTool = toolMap.get("browser_select")!;
    const scrollTool = toolMap.get("browser_scroll")!;
    const typeTool = toolMap.get("browser_type")!;
    const pickSnap = await inspect.run({}, ctx);
    assert.match(pickSnap.text, /\[select\] Start time = "9:00am" \(96 options:/);
    assert.match(pickSnap.text, /\[select\] Timezone = "Eastern Time" \(3 options:/);
    const startRef = /(@e\d+) \[select\] Start time/.exec(pickSnap.text)?.[1];
    const endRef = /(@e\d+) \[select\] End time/.exec(pickSnap.text)?.[1];
    const tzRef = /(@e\d+) \[select\] Timezone/.exec(pickSnap.text)?.[1];
    const virtBtnRef = /(@e\d+) \[button\] Pick virtual time/.exec(pickSnap.text)?.[1];
    const menuBtnRef = /(@e\d+) \[button\] Pick mode/.exec(pickSnap.text)?.[1];
    const timeRef = /(@e\d+) \[time\] Native time = "09:00"/.exec(pickSnap.text)?.[1];
    assert.ok(startRef && endRef && tzRef && virtBtnRef && menuBtnRef && timeRef);

    // Search inside 96-option <select> via query.
    const startQuery = await inspect.run({ query: "5:00pm" }, ctx);
    assert.match(startQuery.text, /\[select\] Start time = "9:00am" \(96 options; matching:.*5:00pm/);
    const qStartRef = /(@e\d+) \[select\] Start time/.exec(startQuery.text)?.[1];
    const qEndRef = /(@e\d+) \[select\] End time/.exec(startQuery.text)?.[1];
    assert.ok(qStartRef && qEndRef);

    // Flexible 12h/24h matching + selected label reporting + fast informative error on invalid value.
    const selStart = await selectTool.run({ ref: qStartRef, values: ["5:00 PM"] }, ctx);
    assert.match(selStart.text, /Selected "5:00pm"/);
    const selEnd = await selectTool.run({ ref: qEndRef, values: ["17:30"] }, ctx);
    assert.match(selEnd.text, /Selected "5:30pm"/);
    await assert.rejects(async () => selectTool.run({ ref: qStartRef, values: ["25:99"] }, ctx), /Available options \(96\):/);

    // opacity:0 overlaid <select> facade updated by browser_select.
    const tzSnap = await inspect.run({ query: "Timezone" }, ctx);
    const tzRefFresh = /(@e\d+) \[select\] Timezone/.exec(tzSnap.text)?.[1];
    assert.ok(tzRefFresh);
    await selectTool.run({ ref: tzRefFresh, values: ["Pacific Time"] }, ctx);

    // Native <input type="time"> updated via browser_type with 12h input normalization.
    const ntSnap = await inspect.run({ query: "Native time" }, ctx);
    const ntRefFresh = /(@e\d+) \[time\] Native time/.exec(ntSnap.text)?.[1];
    assert.ok(ntRefFresh);
    await typeTool.run({ ref: ntRefFresh, text: "5:30pm" }, ctx);

    // Virtualized floating non-ARIA dropdown: open, inspect popupScroll, scroll container without moving page, click row.
    const vbSnap = await inspect.run({ query: "Pick virtual time" }, ctx);
    const vbFresh = /(@e\d+) \[button\] Pick virtual time/.exec(vbSnap.text)?.[1];
    assert.ok(vbFresh);
    await click.run({ ref: vbFresh }, ctx);
    const virtOpen = await inspect.run({}, ctx);
    assert.match(virtOpen.text, /Open dropdown is scrollable \(down\)/);
    const virtFirstRow = /(@e\d+) \[option\] 12:00am \(popup\)/.exec(virtOpen.text)?.[1];
    assert.ok(virtFirstRow, `Expected virtual dropdown row at top of snapshot:\n${virtOpen.text}`);
    await scrollTool.run({ dy: 400, ref: virtFirstRow }, ctx);
    const virtAfter = await inspect.run({}, ctx);
    assert.match(virtAfter.text, /\[option\] 3:15am \(popup\)/);
    const targetVirtRef = /(@e\d+) \[option\] 3:15am \(popup\)/.exec(virtAfter.text)?.[1];
    assert.ok(targetVirtRef);
    await click.run({ ref: targetVirtRef }, ctx);

    // ARIA [role="menu"] with [role="menuitemradio"].
    const mbSnap = await inspect.run({ query: "Pick mode" }, ctx);
    const mbFresh = /(@e\d+) \[button\] Pick mode/.exec(mbSnap.text)?.[1];
    assert.ok(mbFresh);
    await click.run({ ref: mbFresh }, ctx);
    const menuOpen = await inspect.run({}, ctx);
    assert.match(menuOpen.text, /\[menuitemradio\] Video call \(popup, checked\)/);
    const phoneRef = /(@e\d+) \[menuitemradio\] Phone call \(popup\)/.exec(menuOpen.text)?.[1];
    assert.ok(phoneRef);
    await click.run({ ref: phoneRef }, ctx);

    const finalPickState = await inspect.run({}, ctx);
    assert.match(finalPickState.text, /start=17:00;end=17:30;tz=PT;virt=03:15;mode=Phone call;nt=17:30;sy=0/);

    // 7. Connector redirect must remain hard-denied in broker egress.
    await Promise.resolve(
      toolMap.get("browser_open")!.run({ url: "https://portal.example.test/redir-connector" }, ctx, new AbortController().signal),
    ).catch(() => {});
    const afterRedirStatus = (await (await paired.request("/api/plugins/browser/status")).json()) as {
      active: { blockedOrigins: Array<{ origin: string; hardDenied: boolean }> } | null;
    };
    assert.ok(
      afterRedirStatus.active?.blockedOrigins.some((b) => b.origin === "https://mail.google.com" && b.hardDenied),
      "Connector redirect to Gmail must be hard-denied",
    );

    // 8. Takeover waiter regression: browser_request_takeover MUST NOT prematurely resolve on heartbeats
    //    while mode is still "agent"; it resolves ONLY after user takes control and hands control back!
    let takeoverResolved = false;
    const takeoverToolPromise = Promise.resolve(
      toolMap
        .get("browser_request_takeover")!
        .run({ reason: "Please complete manual verification" }, ctx, new AbortController().signal),
    ).then((res) => {
      takeoverResolved = true;
      return res;
    });

    // Two heartbeats while still in agent mode must NOT resolve the takeover tool!
    for (let i = 0; i < 2; i++) {
      await heartbeat();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(takeoverResolved, false, "browser_request_takeover must not prematurely resolve on agent-mode heartbeats");
    }

    // Enter takeover mode via signed POST /takeover and send real takeover input via POST /input.
    const enterTakeover = await paired.request("/api/plugins/browser/takeover", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeId, mode: "takeover" }),
    });
    assert.equal(enterTakeover.status, 200);
    const takeoverSnap = (await enterTakeover.json()) as { mode: string; modeEpoch: number };
    assert.equal(takeoverSnap.mode, "takeover");
    assert.equal(takeoverResolved, false, "browser_request_takeover must stay waiting while user controls browser");

    const inputRes = await paired.request("/api/plugins/browser/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeId,
        modeEpoch: takeoverSnap.modeEpoch,
        seq: 1,
        events: [{ kind: "mouse", action: "move", nx: 0.5, ny: 0.5 }],
      }),
    });
    assert.equal(inputRes.status, 200);
    const inputBody = (await inputRes.json()) as { accepted: boolean };
    assert.equal(inputBody.accepted, true);

    // Hand control back to assistant -> browser_request_takeover must now resolve cleanly!
    const handBack = await paired.request("/api/plugins/browser/takeover", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeId, mode: "agent" }),
    });
    assert.equal(handBack.status, 200);
    const takeoverOutcome = await Promise.race([
      takeoverToolPromise,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("Takeover tool did not resolve on hand-back")), 3_000)),
    ]);
    assert.match(takeoverOutcome.text, /handed browser control back/i);

    // 9. Priority Stop via signed POST /api/plugins/browser/stop destroys the VM and clears state.
    clearInterval(timer);
    assert.ifError(heartbeatFailure);
    const stopRes = await paired.request("/api/plugins/browser/stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeId }),
    });
    assert.equal(stopRes.status, 200);
    const stopBody = (await stopRes.json()) as { stopped: boolean; stopDurationMs: number | null };
    assert.equal(stopBody.stopped, true);

    const postStopStatus = (await (await paired.request("/api/plugins/browser/status")).json()) as {
      active: unknown;
      egressPool: { active: number; queued: number };
    };
    assert.equal(postStopStatus.active, null);
    assert.equal(postStopStatus.egressPool.active, 0);
    assert.equal(postStopStatus.egressPool.queued, 0);

    // No trip through /start. The very first request from a new VM needs
    // the old session, persistent and JS cookies, even after deleting the password.
    assert.deepEqual(await (await paired.request(cookiePath)).json(), { sites: ["example.test"], scopeId: null });
    assert.deepEqual(vault.readBlob("hosted-browser:storage:v1"), [{
      origin: site, local: [["device", "fixture-browser"]], session: [["session", "fixture-rotated"]],
    }]);
    assetRequests.length = 0;
    const returning = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, browserTools());
    const signIn = site + "/return?loginToken=" + loginToken + surveyRoute;
    returning.recordUserRequest("Open [" + signIn + "](" + signIn.replace("&", "\\&") + ")");
    const open = returning.callTool("return", "browser_open", { url: "@prompt:1" });
    const consent = await waitForCard(returning);
    assert.deepEqual(consent.browserSession, { scopeId: null, origin: site, revision: 0, actions: true, resources: true });
    const choice = { partId: consent.id, decision: "approve" as const, rememberBrowserResources: true as const };
    assert.equal(returning.decide({ ...choice, via: "click" }), false);
    assert.equal(returning.decide({ ...choice, browserSession: { resources: true }, via: "voice" }), false);
    assert.ok(returning.decide({ ...choice, browserSession: { resources: true }, via: "click" }));
    const returned = await open;
    assert.equal(returned.isError, false, returned.text);
    const reopened = browserBridge.getSnapshotForChat(ctx.chatId)!;
    assert.deepEqual(reopened.resourceOrigins, [site]);
    assert.equal(reopened.sessionActions, false);
    assert.ok(!reopened.approvedOrigins.includes(revoke.origin));
    assert.ok(assetRequests.includes("/sign-in.css"), "Approved parent should load its stylesheet on first navigation");
    assert.equal(signInRequest, "/return?loginToken=" + loginToken);
    assert.equal(reopened.currentUrl, site + "/return" + surveyRoute);
    assert.ok(!returned.text.includes(loginToken));
    for (let i = 0; i < 150 && !redeemed; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(apiMethods, ["OPTIONS", "POST"]);
    assert.deepEqual(JSON.parse(redeemed), { token: loginToken, route: surveyRoute });
    // The test server sees the POST before the isolated worker has returned
    // the response to Chromium. Wait for the site's acknowledgement too.
    let ready = await returning.callTool("survey", "browser_snapshot", {});
    for (let i = 0; i < 12 && !ready.text.includes("Survey ready") && !ready.isError; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      ready = await returning.callTool("survey-" + i, "browser_snapshot", {});
    }
    assert.match(ready.text, /Survey ready/);
    const afterSignIn = browserBridge.getSnapshotForChat(ctx.chatId)!;
    assert.deepEqual(afterSignIn.blockedOrigins, []);
    assert.ok(!afterSignIn.approvedOrigins.includes("https://auth.example.org"));
    returning.stop();
    const resources = { origin: site, permission: "resources" };
    assert.deepEqual([...state.settings.browserSitePermissions ?? []], [resources], "Remembering page resources leaves site access separate");
    assert.equal((await mutate("/api/settings/browser-sites", { ...resources, enabled: true }, "PATCH")).status, 200);
    assert.deepEqual([...state.settings.browserSitePermissions ?? []], [resources]);
    assert.equal((await mutate("/api/settings/browser-sites", { ...resources, enabled: false }, "PATCH")).status, 200);
    const disabled = await (await paired.request("/api/plugins/browser/status")).json() as { active: { resourceOrigins: string[] } };
    assert.deepEqual(disabled.active.resourceOrigins, []);
    assert.match(returned.text, /Returning user/);
    assert.doesNotMatch(returned.text, /fixture-browser|fixture-rotated/);
    for (const proof of ["hop1=ok", "hop2=ok", "js_ok=1"]) {
      assert.ok(returnCookie.includes(proof), "missing restored cookie");
      assert.ok(!JSON.stringify(returned).includes(proof));
    }
    assert.equal(startAttempts, 2);
    await browserBridge.stopAll();
    assert.deepEqual(await (await paired.request(cookiePath)).json(), { sites: [], scopeId: null }, "logout must survive Stop");

    const seed = { domain: "portal.example.test", name: "demo", value: "synthetic", expires: -1,
      path: "/", sameSite: "Strict", secure: true, httpOnly: true };
    vault.writeBlob("hosted-browser:cookies:v1", [seed, { ...seed, domain: "other.example.org" }]);
    assert.equal((await mutate(cookiePath, { action: "clear" })).status, 400);
    assert.equal((await mutate(cookiePath, { action: "clear", site: "example.test" })).status, 200);
    assert.deepEqual(await (await paired.request(cookiePath)).json(), { sites: ["example.org"], scopeId: null });
    assert.equal((await mutate(cookiePath, { action: "clear", site: null })).status, 200);
    assert.deepEqual(await (await paired.request(cookiePath)).json(), { sites: [], scopeId: null });

    console.log(
      `[Gate 1 Full-Stack E2E] coldStartMs=${statusBody.active.metrics.coldStartMs} chromium=${statusBody.active.metrics.chromiumVersion} frames=${receivedFrames.length} stopDurationMs=${stopBody.stopDurationMs}`,
    );
  });
});

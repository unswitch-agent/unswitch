// Authenticated Hono routes for Gate 1 Hosted Browser (`/api/plugins/browser/*`).
// - `POST /stream`: signed `fetch()` SSE stream (zero query-string tickets; periodic 15s session revalidation).
// - `POST /stop`: fixed path listed in `allowDisabledPostPaths` with `{ scopeId? }` in its signed JSON body.
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { BrowserMode, BrowserSessionSnapshot } from "../../server/broker/browser-authority.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import { stopRun } from "../../server/engine/run.ts";
import { optionalJsonObject, parseJsonObject } from "../../server/routes/validation.ts";
import { changeBrowserSite } from "../../server/store/browser-sites.ts";
import { LOCAL_USER } from "../../server/store/db.ts";
import { commitSignedBrokerAction, hasSessionAsync, registerStream, verifiedSessionId } from "../../server/security/gate.ts";
import { browserBridge } from "./session-bridge.ts";

export function browserRoutes(): Hono {
  const app = new Hono();

  app.get("/status", async (c) => {
    const status = await getBrokerClient().call<{
      image: unknown;
      install: unknown;
      active: BrowserSessionSnapshot | null;
      egressPool: unknown;
      lastStopDurationMs: number | null;
      maxSessions: number;
    }>("browser.status", {});
    const pending = status.active ? browserBridge.pendingTakeoverInfo(status.active.scopeId) : null;
    return c.json({ ...status, takeoverPending: pending });
  });

  app.post("/install", async (c) => {
    const install = await getBrokerClient().call("browser.installImage", {});
    return c.json({ install });
  });

  app.post("/install/cancel", async (c) => {
    const install = await getBrokerClient().call("browser.cancelInstall", {});
    return c.json({ install });
  });

  app.delete("/image", async (c) => {
    const install = await getBrokerClient().call("browser.removeImage", {});
    browserBridge.updateSnapshot(null);
    return c.json({ install });
  });

  // Signed `fetch()` SSE stream — protected by full `sessionOnly` v2 HMAC + HttpOnly cookie.
  app.post("/stream", async (c) => {
    const body = await parseJsonObject(c);
    if (!body || typeof body.scopeId !== "string" || !body.scopeId) {
      return c.json({ error: "Expected scopeId." }, 400);
    }
    const sessionId = verifiedSessionId(c);
    if (!sessionId) {
      return c.json({ error: "A paired browser session is required." }, 401);
    }
    const scopeId = body.scopeId;
    c.header("Cache-Control", "no-store");
    c.header("X-Accel-Buffering", "no");

    return streamSSE(c, async (stream) => {
      const abort = new AbortController();
      stream.onAbort(() => abort.abort());
      const unregister = registerStream(c, () => abort.abort());

      const revalidate = setInterval(async () => {
        if (abort.signal.aborted) return;
        const ok = await hasSessionAsync(c, true).catch(() => false);
        if (!ok) {
          abort.abort();
          return;
        }
        try {
          await stream.writeSSE({ event: "ping", data: "{}" });
        } catch {
          abort.abort();
        }
      }, 15_000);
      revalidate.unref();

      let writeChain = Promise.resolve();
      let pendingFrame: Record<string, unknown> | null = null;
      let drainingFrame = false;

      const enqueue = (event: string, data: Record<string, unknown>) => {
        if (abort.signal.aborted) return;
        if (event === "frame") {
          // Single-slot newest-frame coalescing on SSE writer too so slow mobile links never build lag.
          pendingFrame = data;
          if (drainingFrame) return;
          drainingFrame = true;
          writeChain = writeChain.then(async () => {
            try {
              while (pendingFrame && !abort.signal.aborted) {
                const next = pendingFrame;
                pendingFrame = null;
                await stream.writeSSE({ event: "frame", data: JSON.stringify(next) });
              }
            } catch {
              abort.abort();
            } finally {
              drainingFrame = false;
            }
          });
          return;
        }
        writeChain = writeChain.then(async () => {
          if (abort.signal.aborted) return;
          try {
            await stream.writeSSE({ event, data: JSON.stringify(data) });
          } catch {
            abort.abort();
          }
        });
      };

      try {
        await getBrokerClient().call(
          "browser.subscribe",
          { scopeId, controllerSessionId: sessionId },
          {
            signal: abort.signal,
            onEvent: (raw) => {
              if (!raw || typeof raw !== "object") return;
              const evt = raw as { type?: unknown; state?: BrowserSessionSnapshot; frame?: Record<string, unknown> };
              if (evt.type === "state" && evt.state) {
                browserBridge.updateSnapshot(evt.state);
                enqueue("state", { state: evt.state, takeoverPending: browserBridge.pendingTakeoverInfo(scopeId) });
              } else if (evt.type === "frame" && evt.frame) {
                enqueue("frame", evt.frame);
              } else if (evt.type === "stopped") {
                // The broker ends this subscription next. The stream closes once this is written.
                browserBridge.updateSnapshot(null, scopeId);
                enqueue("stopped", { scopeId });
              }
            },
          },
        );
      } catch (err) {
        if (!abort.signal.aborted) {
          enqueue("error", { error: err instanceof Error ? err.message : "Browser stream disconnected." });
        }
      } finally {
        clearInterval(revalidate);
        unregister();
        await writeChain.catch(() => {});
      }
    });
  });

  app.post("/heartbeat", async (c) => {
    const body = await parseJsonObject(c);
    if (!body || typeof body.scopeId !== "string" || typeof body.visible !== "boolean") {
      return c.json({ error: "Expected scopeId and visible boolean." }, 400);
    }
    const sessionId = verifiedSessionId(c);
    if (!sessionId) return c.json({ error: "A paired browser session is required." }, 401);
    const snap = await getBrokerClient().call<BrowserSessionSnapshot>("browser.heartbeat", {
      scopeId: body.scopeId,
      controllerSessionId: sessionId,
      visible: body.visible,
      requestFrame: body.requestFrame === true,
      ...(Number.isInteger(body.lastFrameSeq) ? { lastFrameSeq: body.lastFrameSeq } : {}),
    });
    browserBridge.updateSnapshot(snap);
    return c.json(snap);
  });

  app.post("/takeover", async (c) => {
    const body = await parseJsonObject(c);
    if (!body || typeof body.scopeId !== "string") {
      return c.json({ error: "Expected scopeId." }, 400);
    }
    const sessionId = verifiedSessionId(c);
    if (!sessionId) return c.json({ error: "A paired browser session is required." }, 401);
    const mode =
      body.mode === "agent" || body.mode === "takeover" || body.mode === "paused"
        ? (body.mode as BrowserMode)
        : body.active === true
          ? "takeover"
          : "agent";
    const snap = await getBrokerClient().call<BrowserSessionSnapshot>("browser.setMode", {
      scopeId: body.scopeId,
      controllerSessionId: sessionId,
      mode,
    });
    browserBridge.clearRefs(snap.scopeId);
    browserBridge.updateSnapshot(snap);
    return c.json(snap);
  });

  app.on("POST", ["/reload", "/navigate"], async (c) => {
    const body = await parseJsonObject(c);
    if (!body || typeof body.scopeId !== "string" || !Number.isInteger(body.modeEpoch) || !Number.isInteger(body.docEpoch)) {
      return c.json({ error: "Expected scopeId, modeEpoch, and docEpoch." }, 400);
    }
    const sessionId = verifiedSessionId(c);
    if (!sessionId) return c.json({ error: "A paired browser session is required." }, 401);
    const direction = c.req.path.endsWith("/reload") ? "reload" : body.direction;
    if (direction !== "back" && direction !== "forward" && direction !== "reload" && direction !== "open") {
      return c.json({ error: "Invalid navigation action." }, 400);
    }
    if (direction === "open" && (typeof body.url !== "string" || body.url.length > 8192)) {
      return c.json({ error: "Invalid address." }, 400);
    }
    const snap = await getBrokerClient().call<BrowserSessionSnapshot>("browser.navigate", {
      scopeId: body.scopeId,
      controllerSessionId: sessionId,
      modeEpoch: body.modeEpoch,
      docEpoch: body.docEpoch,
      direction,
      ...(direction === "open" ? { url: body.url, approvedOrigin: body.approvedOrigin } : {}),
    });
    browserBridge.clearRefs(snap.scopeId);
    browserBridge.updateSnapshot(snap);
    if (direction === "open" && body.remember === true && typeof body.url === "string" &&
        typeof body.approvedOrigin === "string" && new URL(body.url).origin === body.approvedOrigin) {
      await changeBrowserSite(LOCAL_USER, { origin: body.approvedOrigin, permission: "access" }, true);
    }
    return c.json(snap);
  });

  app.post("/fill-login", async c => {
    try {
      await commitSignedBrokerAction(c, true);
      return c.json({ ok: true });
    } catch {
      return c.json({ error: "Focus the matching field on the same sign-in page and try again." }, 400);
    }
  });

  app.post("/upload", async c => {
    const body = await parseJsonObject(c);
    const sessionId = verifiedSessionId(c);
    if (!body || !sessionId || !Array.isArray(body.files)) return c.json({ error: "Invalid upload." }, 400);
    try {
      await getBrokerClient().call("browser.upload", { ...body, controllerSessionId: sessionId });
      return c.json({ ok: true });
    } catch {
      return c.json({ error: "Could not attach files. Check the file picker and try again." }, 400);
    }
  });

  app.post("/input", async (c) => {
    const body = await parseJsonObject(c);
    if (
      !body ||
      typeof body.scopeId !== "string" ||
      !Number.isInteger(body.modeEpoch) ||
      (body.docEpoch !== undefined && !Number.isInteger(body.docEpoch)) ||
      !Number.isInteger(body.seq) ||
      !Array.isArray(body.events)
    ) {
      return c.json({ error: "Expected scopeId, modeEpoch, seq, and events." }, 400);
    }
    const sessionId = verifiedSessionId(c);
    if (!sessionId) return c.json({ error: "A paired browser session is required." }, 401);
    const res = await getBrokerClient().call("browser.input", {
      scopeId: body.scopeId,
      controllerSessionId: sessionId,
      modeEpoch: body.modeEpoch,
      docEpoch: body.docEpoch,
      seq: body.seq,
      events: body.events,
    });
    return c.json(res);
  });

  app.post("/session-permission", async c => {
    const body = await parseJsonObject(c);
    const sessionId = verifiedSessionId(c);
    if (!sessionId || !body || typeof body.scopeId !== "string" || typeof body.origin !== "string" ||
        !Number.isSafeInteger(body.revision) || typeof body.enabled !== "boolean" ||
        (body.kind !== "actions" && body.kind !== "resources")) return c.json({ error: "Invalid session permission." }, 400);
    try {
      const snap = await getBrokerClient().call<BrowserSessionSnapshot>("browser.setSessionPermission", {
        scopeId: body.scopeId, controllerSessionId: sessionId, origin: body.origin, kind: body.kind,
        enabled: body.enabled, revision: body.revision,
      });
      await commitSignedBrokerAction(c);
      browserBridge.updateSnapshot(snap);
      return c.json(snap);
    } catch {
      return c.json({ error: "The browser session changed. Check the current page and try again." }, 409);
    }
  });

  app.post("/approve-origin", async (c) => {
    const body = await parseJsonObject(c);
    if (!body || typeof body.scopeId !== "string" || typeof body.origin !== "string") {
      return c.json({ error: "Expected scopeId and origin." }, 400);
    }
    const sessionId = verifiedSessionId(c);
    if (!sessionId) return c.json({ error: "A paired browser session is required." }, 401);
    const snap = await getBrokerClient().call<BrowserSessionSnapshot>("browser.approveOrigin", {
      scopeId: body.scopeId,
      origin: body.origin,
      controllerSessionId: sessionId,
    });
    browserBridge.updateSnapshot(snap);
    if (body.remember === true) await changeBrowserSite(LOCAL_USER, { origin: body.origin, permission: "access" }, true);
    return c.json(snap);
  });

  // Priority Stop route — fixed literal path listed in `allowDisabledPostPaths: ["/stop"]`.
  app.post("/stop", async (c) => {
    const body = await optionalJsonObject(c);
    if (body === null) return c.json({ error: "Expected a JSON object body." }, 400);
    const scopeId = typeof body.scopeId === "string" && body.scopeId ? body.scopeId : undefined;
    const active = browserBridge.getActiveSnapshot();
    const res = await browserBridge.stopAll(scopeId);
    if (body.stopChat === true && active?.chatId) {
      stopRun(active.chatId);
    }
    return c.json(res);
  });

  return app;
}

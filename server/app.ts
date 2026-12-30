// Side-effect-free runtime Hono app assembly (security middleware + API/internal/MCP route mounting).
// Imported by `server/index.ts` in production and by route integration / security tests so tests exercise
// the exact production middleware chain (`loopbackHostOnly`, `sameOriginOnly`, `sessionOnly`, `deferBrokerCommit`,
// and route-owned signed-commit coordination).

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { brandCopy } from "../shared/brand.ts";
import { PRODUCTION_SECURE_HEADERS } from "../shared/security-headers.ts";
import { mountPluginRoutes } from "./core/plugins.ts";
import { claudeCodeMcp } from "./engine/claude-code/index.ts";
import { registerLiveDesktopAgentBridge } from "./engine/live-agent-registration.ts";
import { artifactRoutes } from "./routes/artifacts.ts";
import { chatRoutes } from "./routes/chats.ts";
import { connectionRoutes } from "./routes/connections.ts";
import { folderRoutes } from "./routes/folders.ts";
import { alertLauncherRoutes, alertRoutes } from "./routes/alerts.ts";
import { handedLauncherRoutes, handedRoutes } from "./routes/handed.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { savedSkillRoutes } from "./routes/saved-skills.ts";
import { liveDesktopRoutes } from "./routes/live-desktop.ts";
import { mcpRoutes } from "./routes/mcp.ts";
import { memoryRoutes } from "./routes/memory.ts";
import { notesRoutes } from "./routes/notes.ts";
import { dockRoutes } from "./routes/docks.ts";
import { pageRoutes } from "./routes/pages.ts";
import { tileRoutes } from "./routes/tiles.ts";
import { projectRoutes } from "./routes/projects.ts";
import { providerRoutes } from "./routes/providers.ts";
import { todayRoutes } from "./routes/today.ts";
import { triggerRoutes } from "./routes/triggers.ts";
import { scheduleRoutes } from "./routes/schedules.ts";
import { screenRoutes } from "./routes/screen.ts";
import { launcherRoutes, sessionRoutes } from "./routes/session.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { skillRoutes } from "./routes/skills.ts";
import { systemRoutes } from "./routes/system.ts";
import {
  commitSignedBrokerAction,
  directLoopbackOnly,
  discardSignedBrokerAction,
  hasSessionAsync,
  isCanonicalApiPath,
  isRouteOwnedSignedCommit,
  isStreamingBinaryUploadRoute,
  loopbackHostOnly,
  noBrowsers,
  sameOriginOnly,
  sessionOnly,
} from "./security/gate.ts";
import { MAX_STANDARD_BODY_BYTES } from "./security/http-gateway.ts";
import { isResetting, setResetting } from "./store/db.ts";
import { scrubLogMessage } from "./store/private.ts";
import { voiceRoutes } from "./voice/index.ts";

export function createRuntimeApp(): Hono {
  registerLiveDesktopAgentBridge();
  const appName = brandCopy().name;
  const app = new Hono();

  app.use("*", loopbackHostOnly);
  app.use("*", secureHeaders(PRODUCTION_SECURE_HEADERS));

  // Reset excludes mutations already in flight, including uploads that are streaming their body.
  // Never increment `mutations` or set `isResetting()` until full `sessionOnly` v2 HMAC verification succeeds,
  // so a cookie-only client trickling a request body can never hold reset/mutation lockouts.
  let mutations = 0;
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", async (c, next) => {
    if (!isCanonicalApiPath(c.req.url)) return c.json({ error: "Invalid request path." }, 400);
    if (isResetting()) return c.json({ error: "Reset is in progress. Try again when it finishes." }, 409);
    const pathname = new URL(c.req.url).pathname;
    if (c.req.method === "POST" && pathname === "/api/reset" && mutations) {
      if (!(await hasSessionAsync(c, true))) {
        return c.json({ error: `Open ${appName} with its own link to continue.`, code: "no-session" }, 401);
      }
      return c.json({ error: "Another change is in progress. Try reset again when it finishes." }, 409);
    }
    c.set("deferBrokerCommit", true);
    return next();
  });
  app.use("/api/*", sessionOnly);
  app.use("/api/*", async (c, next) => {
    if (isResetting()) {
      await discardSignedBrokerAction(c);
      return c.json({ error: "Reset is in progress. Try again when it finishes." }, 409);
    }
    if (["GET", "HEAD", "OPTIONS"].includes(c.req.method)) return next();
    const pathname = new URL(c.req.url).pathname;
    if (pathname === "/api/session" || pathname === "/api/session/prove" || pathname === "/api/session/recover/start" || pathname === "/api/session/recover/complete") return next();
    const reset = c.req.method === "POST" && pathname === "/api/reset";
    if (reset && mutations) {
      await discardSignedBrokerAction(c);
      return c.json({ error: "Another change is in progress. Try reset again when it finishes." }, 409);
    }
    const routeOwnedCommit = isRouteOwnedSignedCommit(c.req.method, pathname);
    mutations++;
    if (reset) setResetting(true);
    try {
      if (!routeOwnedCommit) await commitSignedBrokerAction(c);
      return await next();
    } finally {
      await discardSignedBrokerAction(c);
      mutations--;
      if (reset) setResetting(false);
    }
  });
  app.use("/api/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  });
  app.use("/api/*", (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    // Streaming binary upload routes enforce their own bounded stream & concurrency caps directly
    // without buffering the entire body twice via Hono's bodyLimit middleware.
    if (isStreamingBinaryUploadRoute(c.req.method, pathname)) {
      return next();
    }
    const maxSize = pathname === "/api/session" || pathname === "/api/session/prove" ? 16 * 1024 : MAX_STANDARD_BODY_BYTES;
    return bodyLimit({ maxSize, onError: (ctx) => ctx.json({ error: "That is too large to send." }, 413) })(c, next);
  });

  app.use("/oauth/*", directLoopbackOnly);
  app.use("/oauth/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  });
  app.use("/mcp/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  });

  // Mount core API routes.
  app.route("/api", sessionRoutes);
  app.route("/api", settingsRoutes);
  app.route("/api", providerRoutes);
  app.route("/api", chatRoutes);
  app.route("/api", liveDesktopRoutes);
  app.route("/api", connectionRoutes);
  app.route("/api", mcpRoutes);
  app.route("/api", folderRoutes);
  app.route("/api", handedRoutes);
  app.route("/api", alertRoutes);
  app.route("/api", jobRoutes);
  app.route("/api", savedSkillRoutes);
  app.route("/api", skillRoutes);
  app.route("/api", memoryRoutes);
  app.route("/api", notesRoutes);
  app.route("/api", dockRoutes);
  app.route("/api", tileRoutes);
  app.route("/api", pageRoutes);
  app.route("/api", scheduleRoutes);
  app.route("/api", screenRoutes);
  app.route("/api", todayRoutes);
  app.route("/api", triggerRoutes);
  app.route("/api", projectRoutes);
  app.route("/api", artifactRoutes);
  app.route("/api", systemRoutes);
  app.route("/api/voice", voiceRoutes);
  mountPluginRoutes(app);
  app.use("/internal/*", noBrowsers);
  app.route("/internal", launcherRoutes);
  app.route("/internal", handedLauncherRoutes);
  app.route("/internal", alertLauncherRoutes);
  app.route("/mcp", claudeCodeMcp);

  app.onError((err, c) => {
    console.error("[server]", scrubLogMessage(err));
    return c.json({ error: "Something went wrong in the local runtime. Try again." }, 500);
  });

  return app;
}

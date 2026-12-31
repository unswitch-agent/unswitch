import { existsSync, readFileSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { Context, Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import { pinManifest, SHARE_PATH, SHARE_PIN, pinBase } from "../shared/pins.ts";
import { COMPILED_FOLDER } from "./compiled.mjs";

function statSignature(st: Stats): string {
  return `${st.mtimeMs}:${st.size}:${st.ino}`;
}

/**
 * Registers static asset serving and SPA fallback HTML for production builds.
 * Reloads cached `index.html` whenever mtime, size, or inode changes, serves all HTML shell
 * responses with `no-store` (and no `Last-Modified`), and returns 404 (never immutable HTML)
 * for missing `/assets/*` bundles so stale-chunk reloads cannot poison browser cache.
 */
export function registerProductionStatic(app: Hono, distDir = "dist"): boolean {
  const indexPath = join(distDir, "index.html");
  if (!existsSync(indexPath)) return false;

  let cachedHtml = readFileSync(indexPath, "utf8");
  let cachedSig = statSignature(statSync(indexPath));

  const readIndexHtml = (): string => {
    try {
      const sig = statSignature(statSync(indexPath));
      if (sig !== cachedSig) {
        cachedHtml = readFileSync(indexPath, "utf8");
        cachedSig = sig;
      }
    } catch {
      // Keep last good HTML if a rebuild briefly swaps index.html.
    }
    return cachedHtml;
  };

  const sendHtml = (c: Context) => {
    c.header("Cache-Control", "no-store, no-cache, must-revalidate");
    c.header("Pragma", "no-cache");
    return c.html(readIndexHtml());
  };

  app.use("/assets/*", async (c, next) => {
    await next();
    const contentType = c.res.headers.get("Content-Type") ?? "";
    if (c.res.status === 200 && !contentType.includes("text/html")) {
      c.res.headers.set("Cache-Control", "public, max-age=31536000, immutable");
    }
  });

  app.get("/", sendHtml);
  app.get("/index.html", sendHtml);

  // The compiled server is in the same folder (see compiled.mjs) and is not part of the page.
  app.all(`/${COMPILED_FOLDER}/*`, c => c.text("Not found.", 404, { "Cache-Control": "no-store" }));

  app.get("/app/:pin/manifest.webmanifest", c => {
    const manifest = pinManifest(new URL(c.req.url));
    return manifest
      ? c.body(JSON.stringify(manifest), 200, { "Content-Type": "application/manifest+json", "Cache-Control": "no-store" })
      : c.text("Not found.", 404, { "Cache-Control": "no-store" });
  });

  // Only arrives while the worker of the installed app is missing (public/phone-worker.js). Nothing of it is read or kept.
  app.post(SHARE_PATH, async c => {
    await c.req.raw.body?.cancel();
    return c.redirect(`${pinBase(SHARE_PIN)}/#shared=lost`, 303);
  });

  app.use("/*", serveStatic({ root: distDir, precompressed: true }));

  app.get("*", (c) => {
    const pathname = new URL(c.req.url).pathname;
    if (pathname.startsWith("/api/") || pathname === "/api" || pathname.startsWith("/internal/") || pathname.startsWith("/mcp/")) {
      return c.json({ error: "Not found." }, 404);
    }
    if (pathname.startsWith("/assets/")) {
      c.header("Cache-Control", "no-store");
      return c.text("Not found.", 404);
    }
    return sendHtml(c);
  });

  return true;
}

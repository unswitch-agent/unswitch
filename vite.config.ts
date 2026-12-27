import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { compileServer, compressAssets } from "./scripts/build-output.ts";
import { earlyTexts, initialJavaScriptGzip } from "./scripts/frontend-budget.ts";
import { BRAND, brandCopy, envName } from "./shared/brand.ts";
import { pinManifest } from "./shared/pins.ts";
import { buildSecurityHeadersRecord } from "./shared/security-headers.ts";
import { later } from "./src/locales/en/later.ts";

const runtime = `http://127.0.0.1:${process.env[envName("PORT")] ?? BRAND.defaultPort}`;
const webPort = Number(process.env[envName("WEB_PORT")] ?? BRAND.defaultWebPort);
const devCspNonce = randomBytes(16).toString("base64");
const initialJsLimit = 310_000;

const frontendBudget: Plugin = {
  name: "frontend-budget",
  apply: "build",
  writeBundle(_options, bundle) {
    const bytes = initialJavaScriptGzip(bundle);
    const report = `Initial JavaScript (gzip) ${bytes} / ${initialJsLimit} bytes`;
    if (bytes > initialJsLimit) this.error(`${report}. Load optional dependencies on demand.`);
    this.info(report);
    const early = earlyTexts(bundle, Object.keys(later));
    if (early.length) this.error(`Startup code uses texts that load after it. Move them to src/locales/en/startup.ts: ${early.join(", ")}`);
  },
};

const buildOutput: Plugin = {
  name: "build-output",
  apply: "build",
  async writeBundle({ dir = "dist" }) {
    const [assets, sources] = await Promise.all([compressAssets(dir), compileServer(fileURLToPath(new URL(".", import.meta.url)), dir)]);
    this.info(`Compressed ${assets} assets and compiled ${sources} server files`);
  },
};

/** The same answer as server/static-spa.ts gives in production. */
const pinManifests: Plugin = {
  name: "pin-manifests",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const manifest = pinManifest(new URL(req.url ?? "/", "http://localhost"));
      if (!manifest) return next();
      res.setHeader("Content-Type", "application/manifest+json");
      res.end(JSON.stringify(manifest));
    });
  },
};

const brandHtmlPlugin = (): Plugin => ({
  name: "brand-html-meta",
  transformIndexHtml(html) {
    const name = brandCopy(BRAND.defaultLocale).name.replace(/[<>&"]/g, "");
    const prefix = BRAND.storagePrefix.replace(/[<>&"]/g, "");
    return html
      .replace(/<title>[^<]*<\/title>/, `<title>${name}</title>`)
      .replace(/<meta name="brand-storage-prefix" content="[^"]*"\s*\/?>/, `<meta name="brand-storage-prefix" content="${prefix}" />`);
  },
});

export default defineConfig(({ command }) => {
  const isServe = command === "serve";
  return {
    plugins: [react(), tailwindcss(), brandHtmlPlugin(), pinManifests, frontendBudget, buildOutput],
    ...(isServe ? { html: { cspNonce: devCspNonce } } : {}),
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("./src", import.meta.url)),
        "@shared": fileURLToPath(new URL("./shared", import.meta.url)),
        "@plugins": fileURLToPath(new URL("./plugins", import.meta.url)),
      },
    },
    server: {
      host: "127.0.0.1",
      port: webPort,
      strictPort: true,
      // Restrict Vite dev filesystem serving strictly to frontend source trees (never .env, .data-*, or server code).
      fs: {
        strict: true,
        allow: [
          fileURLToPath(new URL("./index.html", import.meta.url)),
          fileURLToPath(new URL("./src", import.meta.url)),
          fileURLToPath(new URL("./shared", import.meta.url)),
          fileURLToPath(new URL("./plugins", import.meta.url)),
          fileURLToPath(new URL("./public", import.meta.url)),
          fileURLToPath(new URL("./node_modules", import.meta.url)),
        ],
        deny: [".env", ".env.*", "**/.data*", "**/.git/**"],
      },
      // Shared strict security headers and CSP with Vite's per-run nonce + port-pinned HMR WS (`F270`).
      headers: buildSecurityHeadersRecord({ devCspNonce, devPort: webPort }),
      proxy: {
        "/api": { target: runtime, changeOrigin: false },
      },
    },
  };
});

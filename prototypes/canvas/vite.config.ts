// Serves the prototype on its own port with no runtime, no profile and the app's own security headers.
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { buildSecurityHeadersRecord } from "../../shared/security-headers.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const devPort = 5317;
const devCspNonce = randomBytes(16).toString("base64");

export default defineConfig(({ command }) => ({
  root: here("."),
  publicDir: here("../../public"),
  plugins: [react(), tailwindcss()],
  ...(command === "serve" ? { html: { cspNonce: devCspNonce } } : {}),
  resolve: { alias: { "@": here("../../src"), "@shared": here("../../shared"), "@plugins": here("../../plugins") } },
  build: { outDir: here("dist"), emptyOutDir: true },
  server: {
    host: "127.0.0.1", port: devPort, strictPort: true,
    fs: { strict: true, allow: [here("."), here("../../src"), here("../../shared"), here("../../plugins"), here("../../public"), here("../../node_modules")] },
    headers: buildSecurityHeadersRecord({ devCspNonce, devPort }),
  },
  // The built prototype runs under exactly the headers the app ships with.
  preview: { host: "127.0.0.1", port: devPort + 1, strictPort: true, headers: buildSecurityHeadersRecord() },
}));

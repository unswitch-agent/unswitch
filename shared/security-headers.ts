// Canonical HTTP security headers and Content-Security-Policy shared by production (`server/index.ts`)
// and the Vite dev server (`vite.config.ts`) so dev never drifts weaker than production (`F270`).

export interface SecurityHeaderPolicyOptions {
  /** Dev-only Vite HMR nonce appended to `script-src`. */
  devCspNonce?: string;
  /** Dev-only exact Vite server port for port-pinned HMR WebSocket connections. */
  devPort?: number;
}

export function buildCspDirectives(opts: SecurityHeaderPolicyOptions = {}) {
  const scriptSrc = opts.devCspNonce ? ["'self'", `'nonce-${opts.devCspNonce}'`] : ["'self'"];
  const connectSrc =
    opts.devPort !== undefined
      ? ["'self'", `ws://127.0.0.1:${opts.devPort}`, `ws://localhost:${opts.devPort}`]
      : ["'self'"];
  return {
    defaultSrc: ["'self'"],
    scriptSrc,
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", "data:", "blob:"],
    mediaSrc: ["'self'", "blob:"],
    fontSrc: ["'self'"],
    connectSrc,
    workerSrc: ["'self'"],
    objectSrc: ["'none'"],
    baseUri: ["'none'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
  };
}

export function formatCspHeader(opts: SecurityHeaderPolicyOptions = {}): string {
  const d = buildCspDirectives(opts);
  return [
    `default-src ${d.defaultSrc.join(" ")}`,
    `script-src ${d.scriptSrc.join(" ")}`,
    `style-src ${d.styleSrc.join(" ")}`,
    `img-src ${d.imgSrc.join(" ")}`,
    `media-src ${d.mediaSrc.join(" ")}`,
    `font-src ${d.fontSrc.join(" ")}`,
    `connect-src ${d.connectSrc.join(" ")}`,
    `worker-src ${d.workerSrc.join(" ")}`,
    `object-src ${d.objectSrc.join(" ")}`,
    `base-uri ${d.baseUri.join(" ")}`,
    `form-action ${d.formAction.join(" ")}`,
    `frame-ancestors ${d.frameAncestors.join(" ")}`,
  ].join("; ");
}

export function buildSecurityHeadersRecord(opts: SecurityHeaderPolicyOptions = {}): Record<string, string> {
  return {
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "X-DNS-Prefetch-Control": "off",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": formatCspHeader(opts),
  };
}

/** Shared Hono `secureHeaders(...)` configuration used by `server/index.ts` and verified by `F72`. */
export const PRODUCTION_SECURE_HEADERS = {
  xFrameOptions: "DENY",
  xDnsPrefetchControl: "off",
  referrerPolicy: "no-referrer",
  crossOriginOpenerPolicy: "same-origin",
  crossOriginResourcePolicy: "same-origin",
  strictTransportSecurity: false,
  contentSecurityPolicy: buildCspDirectives(),
} as const;

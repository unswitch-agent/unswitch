// Pure HTTP gate constants, pairing-link notices, and canonical API path checks shared by
// the broker and runtime without importing `server/broker/client.ts` or Hono middleware.
import { BRAND, brandCopy, envName } from "../../shared/brand.ts";

export const PORT = Number(process.env[envName("PORT")] ?? BRAND.defaultPort);
export const WEB_PORT = Number(process.env[envName("WEB_PORT")] ?? BRAND.defaultWebPort);
export const PROD = process.env.NODE_ENV === "production";

export function appOrigin(): string {
  const port = PROD ? PORT : WEB_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError("Invalid app port.");
  return `http://${PROD ? "localhost" : "127.0.0.1"}:${port}`;
}

const PRINT_PAIRING_LINK_ENV = envName("PRINT_PAIRING_LINK");

/**
 * Whether the one-time pairing link is printed at startup. By default only for a terminal or a
 * development run, because the packaged app's output goes to a log file.
 */
export function shouldPrintPairingLink(isTTY: boolean, env: NodeJS.ProcessEnv = process.env, prod = PROD): boolean {
  return isTTY || !prod || env[PRINT_PAIRING_LINK_ENV] === "1";
}

/** Only the supervisor can supply the token for a terminal or signal-initiated invitation. */
export function pairingLinkNotice(token: string): string {
  return `\n  Open ${brandCopy().name} with this one-time link (expires in 5 minutes):\n  ${appOrigin()}/#k=${token}\n\n  It signs this browser in once. Treat it like a password.\n`;
}

export function printPairingLinkOnSignal(printNotice: () => void, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform) {
  if (env[PRINT_PAIRING_LINK_ENV] !== "1" || platform === "win32") return false;
  process.on("SIGUSR2", printNotice);
  return true;
}

/**
 * Rejects non-canonical API paths (double slashes, backslashes, malformed escapes, or percent-encoded
 * ASCII route characters like `%72` in `/api/%72eset`) so Hono routing and raw-pathname auth/broker
 * hooks always observe the exact same route segments.
 */
export function isCanonicalApiPath(rawUrl: string): boolean {
  if (rawUrl.includes("\\") || rawUrl.includes("\0")) return false;
  let pathname: string;
  try {
    pathname = new URL(rawUrl, "http://localhost").pathname;
  } catch {
    return false;
  }
  if (!pathname.startsWith("/") || pathname.includes("//") || pathname.includes("\\")) return false;
  if (!pathname.includes("%")) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return false;
  const rawSegs = pathname.split("/");
  if (rawSegs.length !== decoded.split("/").length) return false;
  for (const seg of rawSegs) {
    for (const m of seg.matchAll(/%([0-9a-fA-F]{2})/g)) {
      const code = parseInt(m[1] ?? "", 16);
      if (
        (code >= 0x30 && code <= 0x39) ||
        (code >= 0x41 && code <= 0x5a) ||
        (code >= 0x61 && code <= 0x7a) ||
        code === 0x2d || code === 0x2e || code === 0x5f || code === 0x7e ||
        code === 0x2f || code === 0x5c || code === 0x00
      ) {
        return false;
      }
    }
  }
  return true;
}

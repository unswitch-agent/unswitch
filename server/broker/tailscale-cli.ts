import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isAllowedTailscaleActionUrl,
  isTailscaleIpv4,
  isTailscaleIpv6,
  isValidTailscaleHostname,
} from "../security/lan-address.ts";
import { resolveTrustedExecutable } from "../security/sealed-binary.ts";
import { pickEnv, TAILSCALE_CLI_ENV } from "./child-env.ts";

export interface TailscaleParsedStatus {
  backendState: string;
  dnsName: string;
  certDomains: string[];
  tailscaleIps: string[];
  ipv4: string | null;
  ipv6: string | null;
  authUrl?: string;
}

export interface TailscaleCertBundle {
  certPem: string;
  keyPem: string;
  notAfter: number;
}

export interface TailscaleCliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  errorMessage?: string;
}

export const MAC_TAILSCALE_APP_PATHS = [
  "/Applications/Tailscale.app",
  path.join(os.homedir(), "Applications/Tailscale.app"),
];

/** True only for a node-specific Tailscale authentication URL (`https://login.tailscale.com/<path>`). */
export function isTailscaleDeviceAuthUrl(raw: string): boolean {
  if (!isAllowedTailscaleActionUrl(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.hostname === "login.tailscale.com" && parsed.pathname.length > 1;
  } catch {
    return false;
  }
}

/**
 * Clean child environment for Tailscale CLI calls. Sets `TAILSCALE_BE_CLI=1` and `SHLVL` so the
 * macOS `/Applications/Tailscale.app/Contents/MacOS/Tailscale` binary runs in CLI mode instead of
 * failing with `Tailscale.CLIError error 3` when launched from the GUI app bundle.
 */
export function buildTailscaleCliEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out = pickEnv(TAILSCALE_CLI_ENV, source, { locale: true });
  out.TAILSCALE_BE_CLI = "1";
  out.SHLVL = source.SHLVL?.trim() ? source.SHLVL : "1";
  return out;
}

/** Locates the Tailscale CLI binary on macOS, Linux, or Windows after verifying ownership and permissions. */
export function findTailscaleBinary(
  platform: NodeJS.Platform = process.platform,
  existsFn: (p: string) => boolean = fs.existsSync,
  isExecFn?: (p: string) => boolean,
): string | null {
  const candidates =
    platform === "darwin"
      ? [
          "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
          path.join(os.homedir(), "Applications/Tailscale.app/Contents/MacOS/Tailscale"),
          "/opt/homebrew/bin/tailscale",
          "/usr/local/bin/tailscale",
        ]
      : platform === "linux"
        ? ["/usr/bin/tailscale", "/usr/local/bin/tailscale"]
        : platform === "win32"
          ? ["C:\\Program Files\\Tailscale\\tailscale.exe"]
          : [];

  if (existsFn === fs.existsSync && !isExecFn) {
    return resolveTrustedExecutable(candidates, {
      requireTrustedOwner: true,
      allowedBasenames: new Set(["tailscale", "tailscale.exe"]),
    });
  }

  const checkExec = isExecFn ?? existsFn;
  for (const candidate of candidates) {
    if (existsFn(candidate) && checkExec(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Validates and returns the first trusted macOS `Tailscale.app` bundle path, if installed. */
export function findTrustedMacApp(candidates: readonly string[] = MAC_TAILSCALE_APP_PATHS): string | null {
  const uid = process.getuid?.();
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const realApp = fs.realpathSync(candidate);
      if (!realApp.endsWith(".app")) continue;
      const st = fs.lstatSync(realApp);
      if (!st.isDirectory()) continue;
      if (process.platform !== "win32") {
        if ((st.mode & 0o022) !== 0) continue;
        if (uid !== undefined && st.uid !== 0 && st.uid !== uid) continue;
        const parentSt = fs.lstatSync(path.dirname(realApp));
        if ((parentSt.mode & 0o002) !== 0 && (parentSt.mode & 0o1000) === 0) continue;
      }
      const binary = resolveTrustedExecutable([path.join(realApp, "Contents/MacOS/Tailscale")], {
        requireTrustedOwner: true,
        allowedBasenames: new Set(["tailscale"]),
      });
      if (binary) return realApp;
    } catch {
      // Candidate absent or untrusted; try the next one.
    }
  }
  return null;
}

function normalizeTailscaleDomain(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

/** Extracts safe structured fields from `tailscale status --json`. */
export function parseTailscaleStatus(rawJson: string): TailscaleParsedStatus {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid Tailscale status JSON.");
  }
  const backendState = typeof parsed.BackendState === "string" ? parsed.BackendState.trim() : "";
  const selfRec =
    parsed.Self && typeof parsed.Self === "object" && !Array.isArray(parsed.Self)
      ? (parsed.Self as Record<string, unknown>)
      : {};
  const dnsName = normalizeTailscaleDomain(selfRec.DNSName);
  const rawCertDomains = Array.isArray(parsed.CertDomains) ? parsed.CertDomains : [];
  const certDomains = [
    ...new Set(
      rawCertDomains
        .map(normalizeTailscaleDomain)
        .filter((d) => isValidTailscaleHostname(d)),
    ),
  ];

  const rawIps = Array.isArray(selfRec.TailscaleIPs)
    ? selfRec.TailscaleIPs.filter((v): v is string => typeof v === "string").map((v) => v.trim())
    : [];

  const ipv4 = rawIps.find((ip) => isTailscaleIpv4(ip)) ?? null;
  const ipv6 = rawIps.find((ip) => isTailscaleIpv6(ip)) ?? null;
  const tailscaleIps = [ipv4, ipv6].filter((ip): ip is string => Boolean(ip));

  const rawAuthUrl = typeof parsed.AuthURL === "string" ? parsed.AuthURL.trim() : "";
  const authUrl = rawAuthUrl && isTailscaleDeviceAuthUrl(rawAuthUrl) ? rawAuthUrl : undefined;

  return {
    backendState,
    dnsName,
    certDomains,
    tailscaleIps,
    ipv4,
    ipv6,
    ...(authUrl ? { authUrl } : {}),
  };
}

/**
 * Extracts and cryptographically verifies a Tailscale certificate chain + matching private key
 * streamed via `tailscale cert --cert-file=- --key-file=-`.
 */
export function parseAndValidateTailscalePem(stdout: string, hostname: string, nowMs = Date.now()): TailscaleCertBundle {
  const certBlocks = stdout.match(/-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  const leafPem = certBlocks[0];
  const keyMatch = /-----BEGIN (?:EC |RSA )?PRIVATE KEY-----[\r\n]+[\s\S]*?-----END (?:EC |RSA )?PRIVATE KEY-----/.exec(stdout);
  if (!leafPem || !keyMatch) {
    throw new Error("Tailscale did not return a complete certificate and private key.");
  }

  const leaf = new X509Certificate(leafPem);
  if (!leaf.checkHost(hostname)) {
    throw new Error("Tailscale certificate does not match this computer's Tailscale hostname.");
  }
  const notAfter = Date.parse(leaf.validTo);
  if (!Number.isFinite(notAfter) || notAfter <= nowMs) {
    throw new Error("Tailscale certificate is expired.");
  }

  const privKey = createPrivateKey(keyMatch[0]);
  const derivedPub = createPublicKey(privKey).export({ type: "spki", format: "der" });
  const certPub = leaf.publicKey.export({ type: "spki", format: "der" });
  if (!derivedPub.equals(certPub)) {
    throw new Error("Tailscale private key does not match certificate.");
  }

  return {
    certPem: `${certBlocks.map((b) => b.trim()).join("\n")}\n`,
    keyPem: `${keyMatch[0].trim()}\n`,
    notAfter,
  };
}

export function extractTailscaleAuthUrl(text: string): string | undefined {
  for (const match of text.matchAll(/https:\/\/login\.tailscale\.com\/[^\s"'<>)]+/g)) {
    if (isTailscaleDeviceAuthUrl(match[0])) return match[0];
  }
  return undefined;
}

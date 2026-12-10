// Integrity metadata is obtained through the same reviewed request as the package
// manager's registry lookup. Only this trusted run-local cache can authorize bytes
// as the archive named in that metadata. Every download still needs web permission.
import { createHash } from "node:crypto";
import { webRuleURL } from "./web-policy.ts";
import type { InspectedResponse } from "../core/tools.ts";

type Dispatch = (args: Record<string, unknown>, signal: AbortSignal) => Promise<InspectedResponse>;
type Digest = { algo: string; hex: string };
const npm = "https://registry.npmjs.org";
const pypi = "https://pypi.org";
const files = "https://files.pythonhosted.org";

function error(status: number, body: string): InspectedResponse { return { status, body, contentType: "text/plain" }; }
function bytes(res: InspectedResponse) { return Buffer.from(res.body, res.encoding ?? "utf8"); }
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function npmDigest(dist: Record<string, unknown>): Digest | undefined {
  if (typeof dist.integrity !== "string") return undefined;
  for (const algo of ["sha512", "sha384", "sha256"]) {
    for (const tag of dist.integrity.split(/\s+/)) {
      if (!tag.startsWith(algo + "-")) continue;
      const value = tag.slice(algo.length + 1);
      const hash = Buffer.from(value, "base64");
      if (hash.length * 8 === Number(algo.slice(3)) && hash.toString("base64") === value) return { algo, hex: hash.toString("hex") };
    }
  }
  return undefined;
}

export function registryPackages(dispatch: Dispatch): Dispatch {
  const pins = new Map<string, Digest>();
  const remember = (url: string, digest: Digest) => {
    if (pins.size >= 8192) throw new Error("Registry index exceeds the run limit.");
    const existing = pins.get(url);
    if (existing && (existing.algo !== digest.algo || existing.hex !== digest.hex)) throw new Error("Registry returned conflicting integrity metadata.");
    pins.set(url, digest);
  };
  return async (args, signal) => {
    const url = webRuleURL(String(args.url));
    if (!["registry.npmjs.org", "pypi.org", "files.pythonhosted.org"].includes(url.hostname)) return dispatch(args, signal);
    if (![npm, pypi, files].includes(url.origin)) return error(403, "Package registries require their standard HTTPS origin.");
    args = { ...args, url: url.href };
    if (args.method !== "GET" || args.body !== undefined || args.bodyBase64 !== undefined || url.search || url.hash || url.username || url.password) return error(403, "Only registry metadata and verified package downloads are available here.");
    let name: string;
    try {
      name = decodeURIComponent(url.pathname.slice(1));
    } catch {
      return error(400, "Invalid package registry URL encoding.");
    }
    const npmIndex = url.origin === npm && name.length <= 214 && /^(?:@[a-z0-9_-][a-z0-9._-]*\/)?[a-z0-9_-][a-z0-9._-]*$/.test(name);
    const pyIndex = url.origin === pypi && /^\/simple\/[a-z0-9]+(?:-[a-z0-9]+)*\/$/.test(url.pathname);
    const digest = pins.get(url.href);
    if (!npmIndex && !pyIndex && !digest) return error(403, "Fetch the registry index for this package first. Its download must have a published integrity digest.");
    const headers: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record(args.headers))) {
      headers[k.toLowerCase()] = v;
    }
    // The controller always obtains a fresh response. Keep client-side cache hints local.
    delete headers["cache-control"];
    delete headers.pragma;
    if (pyIndex || npmIndex) headers.accept = pyIndex ? "application/vnd.pypi.simple.v1+json" : "application/vnd.npm.install-v1+json";
    // Do not forward package-manager telemetry, which can carry workspace context.
    if (url.origin === npm) {
      for (const key of ["npm-command", "npm-in-ci", "npm-scope", "npm-auth-type", "pacote-version", "pacote-req-type", "pacote-pkg-id", "pacote-integrity"]) delete headers[key];
    }
    args = { ...args, headers };
    const reply = await dispatch(args, signal);
    if (reply.status !== 200) return reply;
    const data = bytes(reply);
    if (digest) return createHash(digest.algo).update(data).digest("hex") === digest.hex ? reply : error(502, "Package integrity check failed.");
    try {
      const index = record(JSON.parse(data.toString("utf8")));
      if (npmIndex) {
        if (index.name !== name) throw new Error();
        // The registry response for one package cannot set a digest for any other package.
        const prefix = npm + "/" + name + "/-/";
        for (const version of Object.values(record(index.versions))) {
          const dist = record(record(version).dist);
          if (typeof dist.tarball !== "string") continue;
          const pin = npmDigest(dist);
          if (pin && dist.tarball.startsWith(prefix) && /^[a-zA-Z0-9._+-]+\.tgz$/.test(dist.tarball.slice(prefix.length))) remember(dist.tarball, pin);
        }
      } else {
        if (typeof index.name !== "string" || index.name.toLowerCase().replace(/[-_.]+/g, "-") !== url.pathname.split("/")[2] || !Array.isArray(index.files)) throw new Error();
        for (const entry of index.files) {
          const file = record(entry);
          const hex = record(file.hashes).sha256;
          if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex) || typeof file.url !== "string") continue;
          const download = new URL(file.url, url);
          if (download.origin !== files || download.username || download.password || !download.pathname.startsWith("/packages/") || download.search || download.hash) continue;
          remember(download.href, { algo: "sha256", hex });
          const metadata = record(file["core-metadata"] ?? file["dist-info-metadata"]).sha256;
          if (typeof metadata === "string" && /^[0-9a-f]{64}$/.test(metadata)) remember(download.href + ".metadata", { algo: "sha256", hex: metadata });
        }
      }
    } catch { pins.clear(); return error(502, "Registry returned invalid package metadata."); }
    return reply;
  };
}

import assert from "node:assert/strict";
import { isIP } from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
  decideHostWrite,
  foldName,
  foldedSegments,
  INVISIBLE_OR_BIDI_RE,
  isAutoRunOrScript,
  isSecretFile,
  SAFE_ENV_TEMPLATES,
  SECRET_BACKUP_EXTENSIONS,
  SECRET_BASENAMES,
  SECRET_DIRS,
  SECRET_EXTENSIONS,
  SECRET_JSON_EXACT_SUFFIXES,
  SECRET_JSON_RULES,
  SECRET_KEY_SUFFIX_EXTENSIONS,
  SECRET_NESTED_DIRS,
  SECRET_NESTED_FILES,
  SECRET_PREFIX_BASENAMES,
  AGENT_NOTE_PREFIXES,
  AUTO_RUN_BASENAMES,
  AUTO_RUN_DIRS,
  AUTO_RUN_NESTED_PATHS,
  BUNDLE_DIR,
  BUNDLE_EXTENSIONS,
  GIT_HOOKS,
  HOST_WRITE_TYPES,
  NOTE_FILE_TYPES,
  OFFICE_BINARY_TYPES,
  SCRIPT_EXTENSIONS,
  TEXT_MARKUP_TYPES,
  TOOL_CONFIG_NAMES,
  WINDOWS_RESERVED_STEMS,
  PRIVATE_KEY_ALGORITHMS,
  type HostWriteOptions,
} from "../server/files/rules.mjs";
import { commitPermissionChange } from "../server/security/permission-change.ts";
import { isPolicyKernelLoaded, wasmDecideHostWrite, wasmIsAutoRunOrScript, wasmIsSecretFile, wasmPlanPermissionCommit } from "../server/security/policy-kernel.mjs";
import { isPrivateOrReservedIp } from "../server/security/ssrf.ts";
import { evaluateWebRules } from "../server/security/web-policy-eval.ts";
import type { AppId } from "../shared/types.ts";
import type { WebRule } from "../shared/web-policy.ts";

const NUM_RUNS = 320;

// --- Reference JS implementations for differential testing against the Rust/WASM kernel ---

function refParseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? nums : null;
}

function refIsPrivateIpv4Octets(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function refIsPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const ver = isIP(ip);
  if (ver === 4) {
    const octets = refParseIpv4(ip);
    return !octets || refIsPrivateIpv4Octets(octets[0]!, octets[1]!, octets[2]!);
  }
  if (ver !== 6) return true;
  let working = ip;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4 = refParseIpv4(working.slice(lastColon + 1));
    if (!v4) return true;
    working = `${working.slice(0, lastColon + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return true;
  const parseGroup = (part: string) =>
    !part ? [] : part.split(":").map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? Number.parseInt(g, 16) : -1));
  const left = parseGroup(halves[0] ?? "");
  const right = halves.length === 2 ? parseGroup(halves[1] ?? "") : [];
  if (left.includes(-1) || right.includes(-1)) return true;
  const groups =
    halves.length === 2
      ? [...left, ...Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => 0), ...right]
      : left;
  if (groups.length !== 8) return true;
  const b = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    b[i * 2] = (groups[i]! >> 8) & 0xff;
    b[i * 2 + 1] = groups[i]! & 0xff;
  }
  const zero = (start: number, end: number) => b.subarray(start, end).every((v) => v === 0);
  if (zero(0, 15) && (b[15] === 0 || b[15] === 1)) return true;
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return refIsPrivateIpv4Octets(b[12]!, b[13]!, b[14]!);
  if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) return true;
  if (zero(0, 12)) return true;
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && (zero(4, 12) || (b[4] === 0x00 && b[5] === 0x01))) return true;
  if (b[0] === 0x01 && b[1] === 0x00 && zero(2, 8)) return true;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2]! <= 0x01) return true;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true;
  if (b[0] === 0x20 && b[1] === 0x02) return true;
  if (b[0] === 0x3f && b[1] === 0xff && (b[2]! & 0xf0) === 0x00) return true;
  if (b[0] === 0x5f && b[1] === 0x00) return true;
  if ((b[0]! & 0xfe) === 0xfc) return true;
  if (b[0] === 0xfe && ((b[1]! & 0xc0) === 0x80 || (b[1]! & 0xc0) === 0xc0)) return true;
  return b[0] === 0xff;
}

function refMatchesHostPattern(hostname: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) return hostname === pattern.slice(2) || hostname.endsWith(pattern.slice(1));
  if (pattern.includes("*")) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[a-z0-9-]*");
    return new RegExp(`^${escaped}$`, "i").test(hostname);
  }
  return hostname === pattern;
}

function refEvaluateWebRules(
  rawUrl: string,
  method: string,
  rules: readonly WebRule[],
  services: readonly { app: AppId; target: string; name: string }[],
  removed: readonly string[],
) {
  const url = new URL(rawUrl);
  url.hash = "";
  url.hostname = url.hostname.replace(/\.+$/, "");
  for (const service of services) {
    if (removed.includes(`${service.app}:${service.target}`)) continue;
    const [host = "", ...parts] = service.target.split("/");
    if (!refMatchesHostPattern(url.hostname, host)) continue;
    let matched = parts.length === 0;
    if (!matched) {
      if (/%(?:25|2e|2f|3f|5c)|;|\/\//i.test(url.pathname)) {
        matched = true;
      } else {
        try {
          const segments = decodeURIComponent(url.pathname).toLowerCase().split("/").filter(Boolean);
          if (parts[0] === "**") {
            const targetSeg = (parts[1] ?? "").toLowerCase();
            matched = segments.some((s) => (s.split("(")[0] ?? "").split(".").at(-1) === targetSeg);
          } else {
            const prefix = (segs: string[]) => parts.every((p, i) => segs[i] === p.toLowerCase());
            if (prefix(segments)) matched = true;
            else {
              let stripped = segments;
              if (stripped[0] === "a" && stripped[1]) stripped = stripped.slice(2);
              if (stripped[0] === "u" && /^\d+$/.test(stripped[1] ?? "")) stripped = stripped.slice(2);
              matched = stripped !== segments && prefix(stripped);
            }
          }
        } catch {
          matched = true;
        }
      }
    }
    if (matched) return { decision: "deny", reason: `Use the ${service.name} connector for this destination.`, source: "connector" };
  }
  const access = method === "GET" || method === "HEAD" ? "read" : "write";
  const applied = rules.filter((r) => r.access === access && r.target === (r.scope === "site" ? url.origin : url.href));
  if (applied.some((r) => r.decision === "deny")) return { decision: "deny", reason: "Web Policies blocks this destination.", source: "user-rule" };
  return { decision: applied.length ? "allow" : "review" };
}

const REF_PRIVATE_KEY_RE = new RegExp(`^id_(${PRIVATE_KEY_ALGORITHMS.join("|")}|.*_sk)([.~_-].*)?$`);
const REF_SECRET_EXT_RE = new RegExp(`\\.(${SECRET_EXTENSIONS.join("|")})$`);
const REF_SECRET_KEY_SUFFIX_RE = new RegExp(`\\.(?:${SECRET_KEY_SUFFIX_EXTENSIONS.join("|")})(?:[.~_-].*)$`, "i");
const REF_ENV_RE = /\.env($|[._~-])|^\.envrc($|\.)/;
const REF_BACKUP_RE = new RegExp(`(?:\\.(?:${SECRET_BACKUP_EXTENSIONS.join("|")})|~| copy(?: \\d+)?| \\(\\d+\\)| \\d+)$`, "i");
const REF_SECRET_JSON_RE = new RegExp(
  `^(${SECRET_JSON_RULES.map((r) => (r.kind === "prefix-sep" ? `${r.first}[-_]${r.second}.*` : r.kind === "contains" ? `.*${r.word}.*` : r.kind === "prefix" ? `${r.word}.*` : `.*${r.first}[-_]${r.second}.*`)).join("|")})\\.json$|${SECRET_JSON_EXACT_SUFFIXES.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$").join("|")}`,
);
const REF_SCRIPT_EXT_RE =
  /\.(sh|bash|zsh|fish|command|tool|plist|bat|cmd|ps1|psm1|psd1|vbs|vbe|jse|wsh|scr|url|applescript|scpt|py|pth|rb|pl|js|mjs|cjs|ts|mts|cts|php|lua|jar|desktop|service|reg|hta|wsf|lnk|code-workspace|mk|exe|msi|dll|msc|chm|xll|xlsm|docm|terminal|mobileconfig|action)$/;

function refHasUnsafe(p: string): boolean {
  INVISIBLE_OR_BIDI_RE.lastIndex = 0;
  return INVISIBLE_OR_BIDI_RE.test(p);
}

function refStripBackup(name: string): string {
  let cur = name;
  for (let i = 0; i < 4; i++) {
    const next = cur.replace(REF_BACKUP_RE, "");
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function refIsSecretFile(target: string): boolean {
  if (refHasUnsafe(target)) return true;
  const segs = foldedSegments(target);
  if (!segs.length) return false;
  const base = segs.at(-1)!;
  const stripped = refStripBackup(base);
  if (SECRET_DIRS.has(base)) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    if (SECRET_DIRS.has(segs[i]!)) return true;
    if ((segs[i] === ".git" || segs[i]!.endsWith(".git")) && (stripped === "config" || stripped === "credentials")) return true;
    for (const nd of SECRET_NESTED_DIRS) {
      if (i + nd.length <= segs.length && nd.every((p, idx) => segs[i + idx] === p)) return true;
    }
  }
  for (const spec of SECRET_NESTED_FILES) {
    if (stripped === spec.file && segs.length > spec.parents.length) {
      const off = segs.length - 1 - spec.parents.length;
      if (spec.parents.every((p, idx) => p === "*" || segs[off + idx] === p)) return true;
    }
  }
  if ((REF_ENV_RE.test(base) || REF_ENV_RE.test(stripped)) && !SAFE_ENV_TEMPLATES.has(base)) return true;
  if (SECRET_PREFIX_BASENAMES.some((p) => stripped.startsWith(p))) return true;
  if (SECRET_BASENAMES.has(base) || SECRET_BASENAMES.has(stripped)) return true;
  if (/^wg\d*\.conf$/.test(stripped)) return true;
  if ((REF_PRIVATE_KEY_RE.test(base) || REF_PRIVATE_KEY_RE.test(stripped)) && !base.endsWith(".pub") && !stripped.endsWith(".pub")) return true;
  if ((/^[^/]+_sk([.~_-].*)?$/.test(base) || /^[^/]+_sk([.~_-].*)?$/.test(stripped)) && !base.endsWith(".pub") && !stripped.endsWith(".pub")) return true;
  if (REF_SECRET_KEY_SUFFIX_RE.test(stripped)) return true;
  if (REF_SECRET_EXT_RE.test(base) || REF_SECRET_EXT_RE.test(stripped)) return true;
  return REF_SECRET_JSON_RE.test(base) || REF_SECRET_JSON_RE.test(stripped);
}

function refIsAutoRun(target: string): boolean {
  if (refHasUnsafe(target)) return true;
  const segs = foldedSegments(target);
  const base = segs.at(-1) ?? "";
  if (AUTO_RUN_BASENAMES.includes(base)) return true;
  if (segs.at(-2) === "hooks" && GIT_HOOKS.includes(base.replace(/\.sample$/, ""))) return true;
  if (base === "activate" && segs.at(-2) === "bin") return true;
  if (/(?:^|[-_.])(?:requirements|constraints)(?:[-_.].*)?\.txt$/.test(base)) return true;
  if (/^(claude|agents?|gemini|qwen|crush|warp|opencode|iflow|codebuddy|replit|copilot-instructions|skill|instructions)(\.[a-z0-9_-]+)*\.md$/.test(base)) return true;
  if (/^(docker-)?compose(\.[a-z0-9_-]+)*\.ya?ml$/.test(base)) return true;
  if (/^(dockerfile|containerfile)\.[a-z0-9._-]+$/.test(base)) return true;
  if (/^(vite|webpack|next|nuxt|rollup|esbuild|vitest|jest|eslint|prettier|babel|postcss|tailwind)\.config\.[a-z0-9]+$/.test(base)) return true;
  if (REF_SCRIPT_EXT_RE.test(base)) return true;
  if (segs.some((s) => AUTO_RUN_DIRS.has(s))) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    const next = segs[i + 1];
    if (segs[i] === ".github" && (next === "workflows" || next === "actions" || next === "copilot-instructions.md")) return true;
    if (segs[i] === ".cargo" && (next === "config.toml" || next === "config")) return true;
    if (BUNDLE_DIR.test(segs[i]!)) return true;
  }
  return false;
}

describe("Rust/WASM Policy Kernel differential tests", () => {
  it("loads the verified policy-kernel.wasm module cleanly", () => {
    assert.equal(isPolicyKernelLoaded(), true);
  });

  it("matches reference SSRF IPv4/IPv6 classification across 320+ generated inputs", () => {
    const segArb = fc.oneof(
      fc.integer({ min: 0, max: 255 }).map((n) => String(n)),
      fc.constantFrom("01", "00", "256", "999", "abc"),
    );
    const ipLikeArb = fc.oneof(
      fc.tuple(segArb, segArb, segArb, segArb).map((xs) => xs.join(".")),
      fc.tuple(segArb, segArb, segArb, segArb).map(([a, b, c, d]) => `::ffff:${a}.${b}.${c}.${d}`),
      fc.tuple(fc.integer({ min: 0, max: 0xffff }), fc.integer({ min: 0, max: 0xffff })).map(([hi, lo]) => `[::FFFF:${hi.toString(16)}:${lo.toString(16)}%en0]`),
      fc.constantFrom(
        "::", "::1", "64:ff9b::1.1.1.1", "64:ff9b:1::1", "100::1", "2001::1", "2001:db8::1",
        "2002:0101:0101::1", "3fff::1", "5f00::1", "fc00::1", "fe80::1%eth0", "fec0::1", "ff02::1",
        "2606:4700::1", "2001:4860:4860::8888", "1.1.1.1", "8.8.8.8", "01.1.1.1", ":::", "", "host.example.test",
      ),
      fc.string({ minLength: 0, maxLength: 32 }),
    );

    fc.assert(
      fc.property(ipLikeArb, (candidate) => {
        assert.equal(isPrivateOrReservedIp(candidate), refIsPrivateOrReservedIp(candidate), `mismatch for ${JSON.stringify(candidate)}`);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("matches reference web policy evaluation across wildcards, paths, encodings, and rule precedence", () => {
    const services: readonly { app: AppId; target: string; name: string }[] = [
      { app: "gmail", target: "*.mail.example.test", name: "Gmail" },
      { app: "google-docs", target: "docs.example.test/document", name: "Google Docs" },
      { app: "icloud-mail", target: "p*-mailws.example.test", name: "iCloud Mail" },
      { app: "outlook", target: "graph.example.test/**/messages", name: "Outlook" },
    ];
    const hosts = [
      "sub.mail.example.test",
      "mail.example.test",
      "docs.example.test",
      "p42-mailws.example.test",
      "p42.evil-mailws.example.test",
      "graph.example.test",
      "public.example.test",
    ];
    const paths = [
      "/document/d/1",
      "/u/0/document",
      "/a/example.test/document",
      "/a/example.test/u/2/document",
      "/safe/%2e/document",
      "/safe/%25/doc",
      "/safe;/doc",
      "/safe//doc",
      "/v1.0/me/mailFolders('Inbox')/messages",
      "/other",
    ];

    fc.assert(
      fc.property(
        fc.constantFrom(...hosts),
        fc.constantFrom(...paths),
        fc.constantFrom("GET", "HEAD", "POST", "PUT", "DELETE"),
        fc.constantFrom<"site" | "url">("site", "url"),
        fc.constantFrom<"read" | "write">("read", "write"),
        fc.constantFrom<"allow" | "deny">("allow", "deny"),
        fc.boolean(),
        fc.boolean(),
        (host, pathname, method, scope, ruleAccess, decision, alsoAllow, removeMail) => {
          const rawUrl = `https://${host}${pathname}`;
          const target = scope === "site" ? `https://${host}` : rawUrl;
          const rules: WebRule[] = [{ target, scope, access: ruleAccess, decision }];
          if (alsoAllow) rules.push({ target: `https://${host}`, scope: "site", access: ruleAccess, decision: "allow" });
          const removed = removeMail ? ["gmail:*.mail.example.test", "icloud-mail:p*-mailws.example.test"] : [];

          assert.deepEqual(
            evaluateWebRules(rawUrl, method, rules, services, removed),
            refEvaluateWebRules(rawUrl, method, rules, services, removed),
          );
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("matches commitPermissionChange transition algebra across all key combinations", () => {
    fc.assert(
      fc.property(
        fc.record({
          a: fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
          b: fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
          c: fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
        }),
        fc.record({
          a: fc.option(fc.integer({ min: 10, max: 15 }), { nil: undefined }),
          c: fc.option(fc.integer({ min: 10, max: 15 }), { nil: undefined }),
          d: fc.option(fc.integer({ min: 10, max: 15 }), { nil: undefined }),
        }),
        fc.record({
          a: fc.option(fc.integer({ min: 20, max: 25 }), { nil: undefined }),
          b: fc.option(fc.integer({ min: 20, max: 25 }), { nil: undefined }),
          e: fc.option(fc.integer({ min: 20, max: 25 }), { nil: undefined }),
        }),
        fc.boolean(),
        (initRaw, nextRaw, restrRaw, shouldPersist) => {
          const stripUndef = (rec: Record<string, number | undefined>): Record<string, number> =>
            Object.fromEntries(
              Object.entries(rec).filter((entry): entry is [string, number] => entry[1] !== undefined),
            );
          const initial = stripUndef(initRaw);
          const next = stripUndef(nextRaw);
          const restrictions = stripUndef(restrRaw);

          const owner: Record<string, number> = { ...initial };
          const allKeys = [...new Set([...Object.keys(next), ...Object.keys(restrictions)])];
          const plan = wasmPlanPermissionCommit({
            keys: allKeys.map((k) => ({
              had_initial: Object.hasOwn(initial, k),
              has_next: Object.hasOwn(next, k),
              has_restriction: Object.hasOwn(restrictions, k),
            })),
            persist_ok: shouldPersist,
          });
          assert.equal(plan.committed, shouldPersist);

          let finishFlag: boolean | undefined;
          if (shouldPersist) {
            commitPermissionChange(owner, next, restrictions, () => {}, () => (c) => { finishFlag = c; });
            assert.equal(finishFlag, true);
            assert.deepEqual(owner, { ...initial, ...next });
          } else {
            assert.throws(() => {
              commitPermissionChange(owner, next, restrictions, () => { throw new Error("fail"); }, () => (c) => { finishFlag = c; });
            }, /fail/);
            assert.equal(finishFlag, false);
            assert.deepEqual(owner, { ...initial, ...restrictions });
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("matches reference secret, auto-run, and host-write rules across Unicode NFKC and backup edge cases", () => {
    const names = [
      "notes.md", "report.txt", "data.csv", "deck.pptx", "sheet.xlsx", "doc.docx", "scan.pdf",
      ".env", ".env.example", ".env.example.bak", ".env.local", "prod.env", "id_rsa", "id_rsa.pub",
      "id_ed25519_sk", "stripe_sk.txt", "service-account-01.json", "my_credentials.json",
      "wg0.conf", "vault.enc", "key.pem.old", "secret.key copy 2", "auth.json (1)", "token.json~",
      "CLAUDE.local.md", "AGENTS.md", "docker-compose.override.yml", "Dockerfile.dev",
      "vite.config.ts", "requirements-dev.txt", "run.sh", "CON.md", "note .md", "note.md.",
      "ﬂake.nix", "ﬁle.md", "ß.txt", "groß.md", "report\u202e.md", "zero\u200b.md",
      ".git/config", "bare.git/credentials", ".aws/config", ".curſor/hooks.md", "bin/activate",
      "my.workflow/step.md", "hooks/pre-commit.sample", "hooks/pre-commit.txt", "hooks/readme.md", "package.json",
    ];

    fc.assert(
      fc.property(
        fc.constantFrom(...names),
        fc.constantFrom("", "sub/", ".obsidian/plugins/x/", "gh/", ".m2/", ".gem/", ".github/workflows/", ".cargo/"),
        (name, prefix) => {
          const target = `/tmp/shared/${prefix}${name}`;
          assert.equal(isSecretFile(target), refIsSecretFile(target), `isSecretFile mismatch on ${target}`);
          assert.equal(isAutoRunOrScript(target), refIsAutoRun(target), `isAutoRunOrScript mismatch on ${target}`);
        },
      ),
      { numRuns: NUM_RUNS },
    );

    const writeGrant: HostWriteOptions["grant"] = { path: "/tmp/shared", mode: "write", writePolicy: "never" };
    const safeNames = ["note.md", "ﬁle.md", "groß.md", "report.docx", "bad.sh", ".env", "CON.md", "note\u202e.md"];
    fc.assert(
      fc.property(
        fc.constantFrom(...safeNames),
        fc.constantFrom<NonNullable<HostWriteOptions["operation"]>>("write", "rename", "delete", "mkdir"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (rel, operation, directory, empty, externalUntrustedRead, existingTarget) => {
          const target = path.join("/tmp/shared", rel);
          const d = decideHostWrite({
            path: target,
            grant: writeGrant,
            operation,
            directory,
            empty,
            externalUntrustedRead,
            existingTarget,
          });
          const blocked = refIsSecretFile(rel) || refIsAutoRun(rel) || rel === "CON.md";
          const refuse = blocked || (directory ? operation !== "mkdir" && !empty : operation === "write" && rel === "report.docx");
          const review = externalUntrustedRead && (operation === "delete" || operation === "rename" || (operation === "write" && existingTarget));
          assert.equal(d.outcome, refuse ? "refuse" : review ? "ask" : "allow", `${operation} ${target}`);
        },
      ),
      { numRuns: NUM_RUNS },
    );
    assert.equal(foldName("ﬁ"), "fi");
    assert.equal(foldName("ſ"), "s");
    assert.equal(foldName("ß"), "ss");
  });

  it("protects every registered secret and auto-run family on both Windows and POSIX", () => {
    const secrets = [
      ...SECRET_BASENAMES, ...Array.from(SECRET_DIRS, (dir) => `${dir}/readme.txt`),
      ...SECRET_EXTENSIONS.map((ext) => `key.${ext}`),
      ...SECRET_BACKUP_EXTENSIONS.map((ext) => `token.json.${ext}`),
      ...SECRET_KEY_SUFFIX_EXTENSIONS.map((ext) => `prod.${ext}-old`),
      ...SECRET_PREFIX_BASENAMES.map((prefix) => `${prefix}.v2`),
      ...PRIVATE_KEY_ALGORITHMS.map((alg) => `id_${alg}~`),
      ...SECRET_NESTED_DIRS.map((parts) => `${parts.join("/")}/readme.txt`),
      ...SECRET_NESTED_FILES.map(({ parents, file }) => [...parents, file].join("/").replace("*", "plug") + " copy 2"),
      "service_account_prod.json", "service-account-prod.json", "client_secret1.json", "local-credentials-dev.json",
      "local-firebase_adminsdk.json", "local-firebase-adminsdk.json", "local.tfvars.json", "project.git/config.bak",
    ];
    const scripts = [
      ...AUTO_RUN_BASENAMES, ...Array.from(AUTO_RUN_DIRS, (dir) => `${dir}/readme.txt`),
      ...AUTO_RUN_NESTED_PATHS.map((parts) => parts.join("/")),
      ...GIT_HOOKS.map((hook) => `hooks/${hook}.sample`),
      ...SCRIPT_EXTENSIONS.map((ext) => `run.${ext}`),
      ...AGENT_NOTE_PREFIXES.map((name) => `${name}.local.md`),
      ...TOOL_CONFIG_NAMES.map((tool) => `${tool}.config.json`),
      ...BUNDLE_EXTENSIONS.map((ext) => `bundle.${ext}/note.md`),
    ];
    for (const windows of [false, true]) {
      const target = (rel: string) => windows ? path.win32.join("C:\\shared", rel) : path.posix.join("/shared", rel);
      for (const rel of secrets) assert.equal(wasmIsSecretFile(target(rel.toUpperCase()), windows, false), true, rel);
      for (const rel of scripts) assert.equal(wasmIsAutoRunOrScript(target(rel.toUpperCase()), windows), true, rel);
      for (const rel of [...SAFE_ENV_TEMPLATES, "id_rsa.pub", "gh/sub/hosts.yml", "test-service-account.json", ".obsidian/plugins/data.json"]) {
        assert.equal(wasmIsSecretFile(target(rel), windows, false), false, rel);
      }
      for (const rel of ["hooks/pre-commit.txt", ".github/docs/file.md", "agentslocal.md", "app.config.json"]) {
        assert.equal(wasmIsAutoRunOrScript(target(rel), windows), false, rel);
      }
    }
    assert.equal(wasmIsSecretFile("sub\\.ssh\\note.md", false, false), false);
    assert.equal(wasmIsSecretFile("sub\\.ssh\\note.md", true, false), true);
    assert.equal(wasmIsSecretFile("repo/config.old", false, true), true);
    assert.equal(wasmIsSecretFile("repo/config.old", false, false), false);
  });

  it("uses the exact host and Notes file types and keeps Office publishing behind document tools", () => {
    const root = path.resolve("/tmp/shared");
    const grant = { path: root, mode: "write", writePolicy: "never" } as const;
    const allTypes = new Set([...HOST_WRITE_TYPES, ...NOTE_FILE_TYPES, ...OFFICE_BINARY_TYPES, "js", "json", "unknown"]);
    for (const notes of [true, false]) {
      for (const ext of allTypes) {
        const info = { grant, path: path.join(root, `report.${ext.toUpperCase()}`), notesRoot: notes ? root : undefined };
        const allowed = (notes ? NOTE_FILE_TYPES : HOST_WRITE_TYPES).has(ext);
        const office = OFFICE_BINARY_TYPES.has(ext);
        assert.equal(decideHostWrite(info).outcome, allowed && !office ? "allow" : "refuse", ext);
        assert.equal(decideHostWrite({ ...info, allowOfficeBinary: true }).outcome, allowed ? "allow" : "refuse", ext);
        if (office) {
          assert.equal(decideHostWrite({ ...info, operation: "rename", sourcePath: "note.txt" }).outcome, "refuse");
          assert.equal(decideHostWrite({ ...info, operation: "rename", sourcePath: `old.${ext}` }).outcome, "allow");
        }
      }
    }
    for (const ext of TEXT_MARKUP_TYPES) {
      const info = { grant, path: path.join(root, `report.${ext}`), content: "![image](https://files.example.test/img.png)" };
      assert.equal(decideHostWrite(info).outcome, "ask");
    }
    const note = { grant, notesRoot: root, path: path.join(root, "note.md") };
    assert.equal(decideHostWrite({ ...note, content: "![image](https://files.example.test/img.png)" }).outcome, "refuse");
    assert.equal(decideHostWrite({ ...note, content: "![image](img.png)" }).outcome, "allow");
    assert.equal(decideHostWrite({ ...note, existingMode: 0o755 }).outcome, "refuse");
    assert.equal(decideHostWrite({ ...note, grant: { ...grant, mode: "read" } }).outcome, "refuse");
  });

  it("blocks Windows reserved device stems, hidden and bundle ancestors, and alternate streams", () => {
    const check = (relative: string) => wasmDecideHostWrite({
      target: path.win32.join("C:\\shared", relative), relative_name: relative, is_win32: true,
      grant_mode: "write", write_policy: "never", operation: "write", allow_untrusted_updates: false,
      directory: false, empty: false, existing_mode: 0, notes: false, allow_office_binary: false,
      source_path: null, external_untrusted_read: false, existing_target: false, inside_git_storage: false,
      has_content: false, note_content_safe: true, has_active_or_remote_markup: false,
    }).outcome;
    for (const stem of WINDOWS_RESERVED_STEMS) assert.equal(check(`notes\\${stem.toUpperCase()}.md`), "refuse");
    for (const name of ["sub\\NUL.txt\\file.md", "sub\\COM¹.md", "a.\\note.md", "a \\note.md", "a\\.git\\note.md", "a.app\\note.md", "file.txt:stream.md"]) {
      assert.equal(check(name), "refuse", name);
    }
    assert.equal(check("notes\\COM10.md"), "allow");
    assert.equal(check("notes\\report.md"), "allow");
  });
});

import fs from "node:fs";
import path from "node:path";
import { CONSENT_REGISTRY, DISCLOSURE_TRUST_OWNERS } from "../shared/consent-registry.ts";

export interface OpenSourceViolation {
  rule: string;
  file: string;
  line?: number;
  message: string;
}

const PII_SCAN_ROOTS = [
  "tests",
  "server",
  "shared",
  "src",
  "plugins",
  "docs",
  "skills",
  "scripts",
  "cli",
  "packaging",
] as const;

const PII_SCAN_ROOT_FILES = [
  "README.md",
  "SECURITY.md",
  "AGENTS.md",
  "THIRD_PARTY_NOTICES.md",
] as const;

const PII_SKIP_DIRS = new Set(["node_modules", "dist", "build", ".git", "licenses"]);
const PII_TEXT_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".mjs", ".js", ".jsx", ".json", ".md", ".txt",
  ".sh", ".ps1", ".swift", ".cs", ".py", ".yml", ".yaml", ".css", ".html",
]);

const EMAIL_RE = /(?<![:/\w-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g;
const NON_EMAIL_TLDS = new Set([
  "ts", "tsx", "mts", "mjs", "js", "jsx", "json", "md", "txt", "sh", "ps1",
  "swift", "cs", "py", "yml", "yaml", "css", "html", "svg", "png", "jpg",
  "jpeg", "webp", "ico", "icns", "pdf", "zip", "gz", "tgz", "xz", "dmg",
  "exe", "app", "dll", "so", "dylib", "lock", "map", "woff", "woff2", "ttf",
  "gguf", "onnx", "wav", "mp3", "mp4", "pub", "pem", "crt", "key",
]);

const RFC2606_DOMAIN_RE = /^(?:(?:[a-z0-9-]+\.)*(?:example|test|invalid|localhost)|(?:[a-z0-9-]+\.)*example\.(?:com|org|net))$/i;

const SYNTHETIC_LOCAL_RE =
  /^(?:you|voce|alice|bob|carol|dave|sarah|jane|alex|john\.doe|billing-secret|family|work|home|user|me|a|b|u|board|noreply|pr42|test|example|admin|info|support|security)$/i;
const SYNTHETIC_COMMON_DOMAIN_RE =
  /^(?:icloud\.com|proton\.me|yahoo\.com|gmail\.com|outlook\.com|company\.com|corp\.com|acme\.com|nonprofit\.org|b\.com|github\.com|users\.noreply\.github\.com)$/i;

const COMPOSIO_ID_RE = /\bca_([A-Za-z0-9_-]{8,})\b/g;
const COMPOSIO_ALIAS_RE =
  /\b(?:gmail|outlook|slack|notion|google[a-z]*|onedrive|mercury_mcp)_([a-z]{4,7})-([a-z]{4,7})\b/g;
const SYNTHETIC_ALIAS_WORDS = new Set([
  "work", "home", "test", "fake", "demo", "mock", "sample", "legacy", "primary",
  "secondary", "attacker", "handle", "rebound", "alias", "acct", "user", "alt",
  "def", "fixture", "local", "dev",
]);
const LIVE_GMAIL_MSG_ID_RE = /["']1[89a-f][0-9a-f]{14}["']/g;

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function collectPiiScanFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (absDir: string, relPrefix: string) => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (PII_SKIP_DIRS.has(ent.name)) continue;
      const abs = path.join(absDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(abs, rel);
      } else {
        const ext = path.extname(ent.name).toLowerCase();
        if (PII_TEXT_EXTS.has(ext) || ent.name === "Dockerfile" || ent.name.endsWith(".Dockerfile")) {
          out.push(rel);
        }
      }
    }
  };

  for (const dir of PII_SCAN_ROOTS) {
    const abs = path.join(rootDir, dir);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      walk(abs, dir);
    }
  }
  for (const file of PII_SCAN_ROOT_FILES) {
    const abs = path.join(rootDir, file);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      out.push(file);
    }
  }
  return out.sort();
}

function isUrlUserinfo(text: string, matchStart: number): boolean {
  const lookback = text.slice(Math.max(0, matchStart - 40), matchStart);
  return /https?:\/\/[^\s"'`]*$/.test(lookback) || /:\/\/[^\s"'`]*$/.test(lookback);
}

/**
 * Deterministic zero-PII guard (`no-pii-in-repo`).
 * Blocks non-RFC-2606 personal emails, random/live Composio connected-account IDs & aliases,
 * and live 16-hex Gmail message IDs across tracked code, tests, fixtures, scripts, and docs.
 */
export function checkNoPiiInRepo(rootDir: string): OpenSourceViolation[] {
  const violations: OpenSourceViolation[] = [];
  const files = collectPiiScanFiles(rootDir);

  for (const rel of files) {
    // Skip this validator file itself so regex documentation cannot self-trigger.
    if (rel === "scripts/open-source-invariants.ts") continue;
    const abs = path.join(rootDir, rel);
    const text = fs.readFileSync(abs, "utf8");

    // 1. Non-RFC-2606 email addresses.
    for (const m of text.matchAll(EMAIL_RE)) {
      const idx = m.index ?? 0;
      const local = m[1]!;
      const domain = m[2]!;
      const tld = domain.slice(domain.lastIndexOf(".") + 1).toLowerCase();
      if (NON_EMAIL_TLDS.has(tld)) continue;
      if (isUrlUserinfo(text, idx)) continue;
      if (RFC2606_DOMAIN_RE.test(domain)) continue;
      if (SYNTHETIC_LOCAL_RE.test(local) && SYNTHETIC_COMMON_DOMAIN_RE.test(domain)) continue;
      // Ignore npm package version specs like pkg@1.2.3 or scoped patterns.
      if (/^\d/.test(domain)) continue;
      violations.push({
        rule: "no-pii-in-repo",
        file: rel,
        line: lineOf(text, idx),
        message: `Non-RFC-2606 email "${local}@${domain}" is forbidden; use @example.test / @example.com synthetic fixtures.`,
      });
    }

    // 2. Live Composio connected-account IDs (ca__... or mixed-case+digit random tokens).
    for (const m of text.matchAll(COMPOSIO_ID_RE)) {
      const idx = m.index ?? 0;
      const suffix = m[1]!;
      const isDoubleUnderscore = suffix.startsWith("_");
      const isMixedCaseRandom = /[A-Z]/.test(suffix) && /[a-z]/.test(suffix) && /[0-9]/.test(suffix);
      if (isDoubleUnderscore || isMixedCaseRandom) {
        violations.push({
          rule: "no-pii-in-repo",
          file: rel,
          line: lineOf(text, idx),
          message: `Suspicious live Composio connected-account ID "ca_${suffix}"; use lowercase synthetic IDs like ca_gmail_primary.`,
        });
      }
    }

    // 3. Live Composio account aliases (<app>_xxxx-yyyy).
    for (const m of text.matchAll(COMPOSIO_ALIAS_RE)) {
      const idx = m.index ?? 0;
      const partA = m[1]!;
      const partB = m[2]!;
      if (!SYNTHETIC_ALIAS_WORDS.has(partA) && !SYNTHETIC_ALIAS_WORDS.has(partB)) {
        violations.push({
          rule: "no-pii-in-repo",
          file: rel,
          line: lineOf(text, idx),
          message: `Suspicious live Composio account alias "${m[0]}"; use clearly synthetic handles.`,
        });
      }
    }

    // 4. Live 16-hex Gmail message IDs in tests/ and docs/.
    if ((rel.startsWith("tests/") || rel.startsWith("docs/")) && !rel.startsWith("skills/json-canvas/")) {
      for (const m of text.matchAll(LIVE_GMAIL_MSG_ID_RE)) {
        const idx = m.index ?? 0;
        violations.push({
          rule: "no-pii-in-repo",
          file: rel,
          line: lineOf(text, idx),
          message: `Suspicious 16-hex Gmail message ID ${m[0]}; use synthetic IDs like "msg_fixture_0001".`,
        });
      }
    }
  }

  return violations;
}

function joinRoutePath(prefix: string, subPath: string): string {
  const cleanPrefix = prefix.replace(/\/+$/, "");
  const cleanSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
  if (cleanSub === "/") return cleanPrefix || "/";
  return `${cleanPrefix}${cleanSub}`.replace(/\/+/g, "/");
}

function collectMountedApiRoutes(rootDir: string): Set<string> {
  const mounted = new Set<string>();
  const ROUTE_DECL_RE = /\.(get|post|put|patch|delete)\(\s*["']([^"']+)["']/g;

  const scanFile = (relPath: string, prefix: string) => {
    const abs = path.join(rootDir, relPath);
    if (!fs.existsSync(abs)) return;
    const text = fs.readFileSync(abs, "utf8");
    for (const m of text.matchAll(ROUTE_DECL_RE)) {
      const method = m[1]!.toUpperCase();
      const routePath = joinRoutePath(prefix, m[2]!);
      mounted.add(`${method} ${routePath}`);
    }
  };

  const routesDir = path.join(rootDir, "server/routes");
  if (fs.existsSync(routesDir)) {
    for (const ent of fs.readdirSync(routesDir)) {
      if (!ent.endsWith(".ts")) continue;
      let prefix = "/api";
      if (ent === "built-in-permissions.ts") prefix = "/api/connections/built-in";
      else if (ent === "composio-policy.ts") prefix = "/api/connections/composio";
      scanFile(`server/routes/${ent}`, prefix);
    }
  }
  scanFile("server/voice/index.ts", "/api/voice");

  const pluginsDir = path.join(rootDir, "plugins");
  if (fs.existsSync(pluginsDir)) {
    for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      scanFile(`plugins/${ent.name}/server.ts`, `/api/plugins/${ent.name}`);
    }
  }

  return mounted;
}

/**
 * Verifies every `revokeEndpoint` declared in `CONSENT_REGISTRY` and `DISCLOSURE_TRUST_OWNERS`
 * corresponds to an actually mounted Hono route with matching HTTP method and path.
 */
export function checkConsentRegistryRevokeEndpoints(rootDir: string): OpenSourceViolation[] {
  const violations: OpenSourceViolation[] = [];
  if (
    !fs.existsSync(path.join(rootDir, "shared/consent-registry.ts")) ||
    !fs.existsSync(path.join(rootDir, "server/routes"))
  ) {
    return violations;
  }

  const mounted = collectMountedApiRoutes(rootDir);
  if (mounted.size === 0) return violations;

  const entries: Array<[string, string]> = [
    ...Object.entries(CONSENT_REGISTRY).map(([k, v]): [string, string] => [`CONSENT_REGISTRY.${k}`, v.revokeEndpoint]),
    ...Object.entries(DISCLOSURE_TRUST_OWNERS).map(([k, v]): [string, string] => [`DISCLOSURE_TRUST_OWNERS.${k}`, v.revokeEndpoint]),
  ];

  for (const [label, endpoint] of entries) {
    if (!mounted.has(endpoint)) {
      violations.push({
        rule: "consent-registry-coherence",
        file: "shared/consent-registry.ts",
        message: `${label}.revokeEndpoint "${endpoint}" does not match any mounted HTTP route.`,
      });
    }
  }

  return violations;
}

/**
 * Static guardrails enforcing Computer Use fail-closed redaction, cross-platform shortcut blocking,
 * Windows password/window-occlusion hygiene, and non-OSI model exclusion.
 */
export function checkDesktopAndModelInvariants(rootDir: string): OpenSourceViolation[] {
  const violations: OpenSourceViolation[] = [];

  // 1. read-tools.ts must NEVER call captureUnredactedScreenshot inside the redacted branch.
  const readToolsRel = "plugins/fastforward/tools/read-tools.ts";
  const readToolsAbs = path.join(rootDir, readToolsRel);
  if (fs.existsSync(readToolsAbs)) {
    const text = fs.readFileSync(readToolsAbs, "utf8");
    const redactedBranchIdx = text.indexOf('if (plan.mode === "redacted")');
    if (redactedBranchIdx !== -1) {
      const tail = text.slice(redactedBranchIdx);
      const braceStart = tail.indexOf("{");
      if (braceStart !== -1) {
        let depth = 0;
        let end = -1;
        for (let i = braceStart; i < tail.length; i++) {
          if (tail[i] === "{") depth++;
          else if (tail[i] === "}") {
            depth--;
            if (depth === 0) {
              end = i;
              break;
            }
          }
        }
        const redactedBlock = (end === -1 ? tail : tail.slice(braceStart, end + 1))
          .replace(/\/\/[^\n]*/g, "")
          .replace(/\/\*[\s\S]*?\*\//g, "");
        if (/\bcaptureUnredactedScreenshot\s*\(/.test(redactedBlock)) {
          violations.push({
            rule: "desktop-security-invariants",
            file: readToolsRel,
            line: lineOf(text, redactedBranchIdx),
            message: "Redacted screenshot path must fail closed and never silently fall back to captureUnredactedScreenshot.",
          });
        }
      }
    }
  }

  // 2. Cross-platform blocked shortcuts in server/desktop/guardrails.ts.
  const guardrailsRel = "server/desktop/guardrails.ts";
  const guardrailsAbs = path.join(rootDir, guardrailsRel);
  if (fs.existsSync(guardrailsAbs)) {
    const text = fs.readFileSync(guardrailsAbs, "utf8");
    for (const requiredCombo of ['"alt+f2"', '"ctrl+shift+escape"', '"ctrl+alt+t"']) {
      if (!text.includes(requiredCombo)) {
        violations.push({
          rule: "desktop-security-invariants",
          file: guardrailsRel,
          message: `BLOCKED_KEY_COMBOS must include cross-platform shell/launcher escape ${requiredCombo}.`,
        });
      }
    }
  }

  // 3. Windows launcher UI Automation password detection + overlapping blocked window masking.
  const winCaptureRel = "packaging/windows/launcher/WindowCapture.cs";
  const winCaptureAbs = path.join(rootDir, winCaptureRel);
  if (fs.existsSync(winCaptureAbs)) {
    const text = fs.readFileSync(winCaptureAbs, "utf8");
    if (!text.includes("IsPassword")) {
      violations.push({
        rule: "desktop-security-invariants",
        file: winCaptureRel,
        message: "Windows WindowCapture.cs must check UI Automation IsPassword (not ES_PASSWORD alone).",
      });
    }
  }

  // 4. Non-OSI Gemma models must stay excluded from local model pins & catalog.
  const localPinsRel = "server/local-llm/local-model-pins.json";
  const localPinsAbs = path.join(rootDir, localPinsRel);
  if (fs.existsSync(localPinsAbs)) {
    const text = fs.readFileSync(localPinsAbs, "utf8");
    if (/\bgemma\b/i.test(text)) {
      violations.push({
        rule: "licensing-invariants",
        file: localPinsRel,
        message: "Non-OSI Gemma models must not appear in local-model-pins.json.",
      });
    }
  }

  return violations;
}

/**
 * Static guardrails for installers, WSL runtime packaging, toolchain pins, and GitHub release workflow.
 */
export function checkInstallerAndWorkflowInvariants(rootDir: string): OpenSourceViolation[] {
  const violations: OpenSourceViolation[] = [];

  // 1. Install scripts: ban pipe-to-shell, require strict SemVer validation on version arg.
  for (const scriptRel of ["install.sh", "install.ps1"]) {
    const abs = path.join(rootDir, scriptRel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, "utf8");

    const pipeToShellRe =
      scriptRel === "install.sh"
        ? /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/g
        : /\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/gi;

    for (const m of text.matchAll(pipeToShellRe)) {
      violations.push({
        rule: "installer-security-invariants",
        file: scriptRel,
        line: lineOf(text, m.index ?? 0),
        message: `Forbidden pipe-to-shell installer pattern: "${m[0].trim()}". Download, verify checksum, then execute.`,
      });
    }

    if (!/\[0-9\]\+\\?\.\[0-9\]\+\\?\.\[0-9\]\+|\\d\+\\\.\\d\+\\\.\\d\+/.test(text)) {
      violations.push({
        rule: "installer-security-invariants",
        file: scriptRel,
        message: "Installer must strictly validate --version / -Version as SemVer before building URLs or invoking git.",
      });
    }
  }

  // 2. Toolchain pin parity between packaging/toolchain-pins.json and install.sh / install.ps1.
  const pinsAbs = path.join(rootDir, "packaging/toolchain-pins.json");
  if (fs.existsSync(pinsAbs)) {
    const pins = JSON.parse(fs.readFileSync(pinsAbs, "utf8")) as {
      node?: { version?: string };
      agentDesktop?: { version?: string };
    };
    const installShAbs = path.join(rootDir, "install.sh");
    if (fs.existsSync(installShAbs)) {
      const sh = fs.readFileSync(installShAbs, "utf8");
      if (pins.node?.version && !sh.includes(`PINNED_NODE_VERSION="${pins.node.version}"`)) {
        violations.push({
          rule: "installer-security-invariants",
          file: "install.sh",
          message: `install.sh PINNED_NODE_VERSION drifted from packaging/toolchain-pins.json (${pins.node.version}).`,
        });
      }
      if (pins.agentDesktop?.version && !sh.includes(`PINNED_AGENT_DESKTOP_VERSION="${pins.agentDesktop.version}"`)) {
        violations.push({
          rule: "installer-security-invariants",
          file: "install.sh",
          message: `install.sh PINNED_AGENT_DESKTOP_VERSION drifted from packaging/toolchain-pins.json (${pins.agentDesktop.version}).`,
        });
      }
    }
    const installPs1Abs = path.join(rootDir, "install.ps1");
    if (fs.existsSync(installPs1Abs)) {
      const ps1 = fs.readFileSync(installPs1Abs, "utf8");
      if (pins.agentDesktop?.version && !ps1.includes(`$AGENT_DESKTOP_VERSION = '${pins.agentDesktop.version}'`)) {
        violations.push({
          rule: "installer-security-invariants",
          file: "install.ps1",
          message: `install.ps1 $AGENT_DESKTOP_VERSION drifted from packaging/toolchain-pins.json (${pins.agentDesktop.version}).`,
        });
      }
    }
  }

  // 3. GitHub release workflow: zero `${{ ... }}` interpolation inside `run:` blocks,
  //    include THIRD_PARTY_NOTICES.md in git archive, and run `npm run check`.
  const releaseRel = ".github/workflows/release.yml";
  const releaseAbs = path.join(rootDir, releaseRel);
  if (fs.existsSync(releaseAbs)) {
    const text = fs.readFileSync(releaseAbs, "utf8");
    const lines = text.split("\n");
    let inRunBlock = false;
    let runIndent = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const runMatch = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
      if (runMatch) {
        const inline = runMatch[2]!.trim();
        if (inline === "|" || inline === "|-" || inline === ">" || inline === ">-") {
          inRunBlock = true;
          runIndent = runMatch[1]!.length + (line.includes("- run:") ? 2 : 0);
        } else {
          inRunBlock = false;
          if (inline.includes("${{")) {
            violations.push({
              rule: "workflow-security-invariants",
              file: releaseRel,
              line: i + 1,
              message: "Direct ${{ ... }} expression inside run: risks shell injection; pass via step env: instead.",
            });
          }
        }
        continue;
      }

      if (inRunBlock) {
        if (line.trim() === "") continue;
        const indent = line.length - line.trimStart().length;
        if (indent <= runIndent) {
          inRunBlock = false;
        } else if (line.includes("${{")) {
          violations.push({
            rule: "workflow-security-invariants",
            file: releaseRel,
            line: i + 1,
            message: "Direct ${{ ... }} expression inside run: block risks shell injection; pass via step env: instead.",
          });
        }
      }
    }

    if (!text.includes("THIRD_PARTY_NOTICES.md")) {
      violations.push({
        rule: "workflow-security-invariants",
        file: releaseRel,
        message: "release.yml must include THIRD_PARTY_NOTICES.md in the release archive.",
      });
    }
    if (!text.includes("npm run check")) {
      violations.push({
        rule: "workflow-security-invariants",
        file: releaseRel,
        message: "release.yml must run `npm run check` before building release artifacts.",
      });
    }
  }

  // 4. WSL runtime Dockerfile + unswitch.ps1 hardening.
  const wslDockerRel = "packaging/windows/wsl-runtime.Dockerfile";
  const wslDockerAbs = path.join(rootDir, wslDockerRel);
  if (fs.existsSync(wslDockerAbs)) {
    const text = fs.readFileSync(wslDockerAbs, "utf8");
    if (!/\bprocps\b/.test(text)) {
      violations.push({
        rule: "installer-security-invariants",
        file: wslDockerRel,
        message: "wsl-runtime.Dockerfile must install procps (required by pkill in wsl-controller).",
      });
    }
  }

  const winCommonRel = "packaging/windows/common.ps1";
  const winCommonAbs = path.join(rootDir, winCommonRel);
  if (fs.existsSync(winCommonAbs)) {
    const text = fs.readFileSync(winCommonAbs, "utf8");
    if (!text.includes("function Test-SafeTarArchive")) {
      violations.push({
        rule: "installer-security-invariants",
        file: winCommonRel,
        message: "packaging/windows/common.ps1 must define Test-SafeTarArchive.",
      });
    }
  }

  return violations;
}

export function runOpenSourceInvariants(rootDir: string): OpenSourceViolation[] {
  return [
    ...checkNoPiiInRepo(rootDir),
    ...checkConsentRegistryRevokeEndpoints(rootDir),
    ...checkDesktopAndModelInvariants(rootDir),
    ...checkInstallerAndWorkflowInvariants(rootDir),
  ];
}

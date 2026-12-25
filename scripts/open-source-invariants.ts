import fs from "node:fs";
import path from "node:path";
import type { SourceFile } from "typescript/ast";
import { API } from "typescript/sync";
import { CONSENT_REGISTRY, DISCLOSURE_TRUST_OWNERS, LOOKUP_DISCLOSURE_PLUGINS, PLUGIN_READ_POLICIES } from "../shared/consent-registry.ts";
import { checkNoPiiInRepo } from "./pii-guard.mjs";
import { mountedLookupDisclosures } from "./read-consent-check.ts";

export { checkNoPiiInRepo };

export interface OpenSourceViolation {
  rule: string;
  file: string;
  line?: number;
  message: string;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function joinRoutePath(prefix: string, subPath: string): string {
  const cleanPrefix = prefix.replace(/\/+$/, "");
  const cleanSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
  if (cleanSub === "/") return cleanPrefix || "/";
  return `${cleanPrefix}${cleanSub}`.replace(/\/+/g, "/");
}

function collectDeclaredApiRoutes(rootDir: string): Set<string> {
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

// The full invariant pass already has these ASTs. Standalone checks use the
// same route inspection against the requested checkout or mutation fixture.
function lookupMounts(rootDir: string) {
  const config = path.resolve(rootDir, "tsconfig.server.json");
  const core = "server/core/plugins.ts";
  if (!fs.existsSync(config) || !fs.existsSync(path.join(rootDir, core))) return [];
  const api = new API();
  try {
    const project = api.createSnapshot({ openProjects: [config] }).getConfiguredProject(config);
    if (!project) throw new Error("Could not open tsconfig.server.json.");
    const files = new Map<string, SourceFile>();
    for (const file of [core, ...LOOKUP_DISCLOSURE_PLUGINS.map(id => "plugins/" + id + "/server.ts")]) {
      const sf = project.program.getSourceFile(path.resolve(rootDir, file));
      if (sf) files.set(file, sf);
    }
    return mountedLookupDisclosures(files);
  } finally {
    api.close();
  }
}

/**
 * Verifies every `revokeEndpoint` declared in `CONSENT_REGISTRY` and `DISCLOSURE_TRUST_OWNERS`
 * has a matching declaration. The composed router is checked in the consent route test.
 */
export function checkConsentRegistryRevokeEndpoints(rootDir: string, lookupIds?: readonly string[]): OpenSourceViolation[] {
  const violations: OpenSourceViolation[] = [];
  if (
    !fs.existsSync(path.join(rootDir, "shared/consent-registry.ts")) ||
    !fs.existsSync(path.join(rootDir, "server/routes"))
  ) {
    return violations;
  }

  const declared = collectDeclaredApiRoutes(rootDir);
  const mounted = new Set(lookupIds ?? lookupMounts(rootDir));
  for (const id of LOOKUP_DISCLOSURE_PLUGINS) {
    const endpoint = "DELETE /api/plugins/" + id + "/disclosure";
    if (declared.delete(endpoint)) {
      violations.push({ rule: "consent-registry-coherence", file: "plugins/" + id + "/server.ts",
        message: "Do not shadow the shared lookup disclosure revocation route " + endpoint + "." });
    }
    if (mounted.has(id)) declared.add(endpoint);
  }

  const entries: Array<[string, string]> = [
    ...Object.entries(CONSENT_REGISTRY).map(([k, v]): [string, string] => [`CONSENT_REGISTRY.${k}`, v.revokeEndpoint]),
    ...Object.entries(DISCLOSURE_TRUST_OWNERS).flatMap(([kind, owner]): Array<[string, string]> => {
      const label = `DISCLOSURE_TRUST_OWNERS.${kind}`;
      if (!("revokeEndpoints" in owner)) return [[label, owner.revokeEndpoint]];
      return Object.entries(owner.revokeEndpoints).map(([id, [method, path]]) => [`${label}.${id}`, `${method} /api${path}`]);
    }),
  ];

  for (const [label, template] of entries) {
    // Plugins mount independent routers. Every participating plugin needs
    // its own concrete revoke route, even if another plugin exposes the same path.
    const endpoints = label === "CONSENT_REGISTRY.plugin-read-auto"
      ? Object.keys(PLUGIN_READ_POLICIES).map(id => template.replace("/plugins/:id/", "/plugins/" + id + "/"))
      : [template];
    for (const endpoint of endpoints) {
      if (declared.has(endpoint)) continue;
      violations.push({
        rule: "consent-registry-coherence",
        file: "shared/consent-registry.ts",
        message: `${label}.revokeEndpoint "${endpoint}" does not match any declared HTTP route.`,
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
    if (fs.existsSync(pinsAbs)) {
      const pinsObj = JSON.parse(fs.readFileSync(pinsAbs, "utf8")) as Record<string, unknown>;
      for (const m of text.matchAll(/require\(["']\.\/packaging\/toolchain-pins\.json["']\)\.([A-Za-z0-9_.-]+)/g)) {
        const keyPath = m[1]!;
        let cur: unknown = pinsObj;
        for (const seg of keyPath.split(".")) {
          cur = cur && typeof cur === "object" && Object.hasOwn(cur, seg) ? (cur as Record<string, unknown>)[seg] : undefined;
        }
        if (typeof cur !== "string" || !cur.trim()) {
          violations.push({
            rule: "workflow-security-invariants",
            file: releaseRel,
            message: `release.yml references packaging/toolchain-pins.json.${keyPath}, which does not resolve to a non-empty string.`,
          });
        }
      }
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

export function runOpenSourceInvariants(rootDir: string, lookupIds?: readonly string[]): OpenSourceViolation[] {
  return [
    ...checkNoPiiInRepo(rootDir),
    ...checkConsentRegistryRevokeEndpoints(rootDir, lookupIds),
    ...checkDesktopAndModelInvariants(rootDir),
    ...checkInstallerAndWorkflowInvariants(rootDir),
  ];
}

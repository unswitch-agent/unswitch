import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { API } from "typescript/sync";
import { SUPPORTED_LOCALES } from "../shared/brand.ts";
import { CONSENT_REGISTRY, DISCLOSURE_TRUST_OWNERS } from "../shared/consent-registry.ts";
import { inspectStorageWriter } from "./storage-ownership.ts";
import { permissionUiInspector } from "./permission-ui-check.ts";
import { checkPermissionOwnershipInProgram } from "./permission-ownership-check.ts";
import { createReadConsentAudit, mountedLookupDisclosures } from "./read-consent-check.ts";
import { runOpenSourceInvariants } from "./open-source-invariants.ts";
import { checkWinBridgeContract } from "./win-bridge-contract-check.ts";
import {
  createFileSecurityState,
  finalizeTsSecurityFile,
  inspectMjsSecurityRules,
  inspectTsSecurityImport,
  inspectTsSecurityNode,
} from "./security-ast-rules.ts";

export interface QualityRatchet {
  asAny: number;
  asNever: number;
  asUnknownAs: number;
  tsDirectives: number;
  eslintDisable: number;
  dangerousHtmlOrEval: number;
  emptyCatches: number;
  circularDependencySccs: number;
  brokerToEngineImports: number;
  leafUseEffects: number;
  filesOver800Lines: number;
  allowOutcomeLiterals: number;
}

export interface InvariantViolation {
  rule: string;
  file: string;
  line?: number;
  message: string;
}

export interface StaticInvariantOptions {
  rootDir?: string;
  requireGitTracked?: boolean;
  ratchetOverride?: Partial<QualityRatchet>;
}

export interface StaticInvariantReport {
  violations: InvariantViolation[];
  metrics: QualityRatchet;
  reachableFiles: number;
}

const APPROVED_CHILD_PROCESS_FILES = new Set([
  "cli/activate-install.mjs",
  "cli/browser.mjs",
  "cli/cuda-runner.mjs",
  "cli/linux-desktop.mjs",
  "cli/node-runtime.mjs",
  "cli/supervisor.mjs",
  "cli/uninstall.mjs",
  "cli/unswitch.mjs",
  "cli/updater.mjs",
  "server/desktop/mac-helper-binary.ts",
  "plugins/fastforward/observer-bridge.ts",
  "server/broker/browser-authority.ts",
  "server/broker/browser-egress-gate.ts",
  "server/broker/browser-guest-installer.ts",
  "server/broker/child-volumes.ts",
  "server/broker/claude-egress.ts",
  "server/broker/claude-relay.mjs",
  "server/broker/desktop-authority.ts",
  "server/broker/host-permissions.ts",
  "server/broker/storage-setup.ts",
  "server/broker/linux-window-opacity.ts",
  "server/broker/mac-ui.ts",
  "server/broker/main.ts",
  "server/broker/spawner.ts",
  "server/broker/tailscale.ts",
  "server/engine/claude-code/auth.ts",
  "server/files/sandbox/helper-connection.ts",
  "server/files/sandbox/local-probe.ts",
  "server/files/worker.mjs",
  "server/guest/browser-image-assembler.mjs",
  "server/guest/browser-launch.ts",
  "server/guest/launch.ts",
  "server/local-llm/hardware.ts",
  "server/local-llm/service.ts",
  "server/security/process-sandbox.ts",
  "server/security/sandbox-platform.ts",
  "server/security/sealed-binary.ts",
  "server/store/keyring/linux.ts",
  "server/store/keyring/macos.ts",
  "server/store/keyring/windows.ts",
  "server/store/private.ts",
]);

const APPROVED_NETWORK_IMPORT_FILES = new Set([
  "cli/supervisor.mjs",
  "server/broker/browser-authority.ts",
  "server/broker/browser-egress-gate.ts",
  "server/broker/claude-egress.ts",
  "server/broker/claude-relay.mjs",
  "server/broker/client.ts",
  "server/broker/direct-mail-transport.ts",
  "server/broker/lan-https.ts",
  "server/broker/listeners.ts",
  "server/broker/openrouter-sign-in.ts", // Listens on 127.0.0.1 until the sign-in ends. Sends through fixedOriginFetch.
  "server/broker/trusted-ui.ts", // Loopback origin and private inherited AF_UNIX API socket.
  "server/egress/browser-proxy-worker.mjs",
  "server/egress/dispatch.ts",
  "server/egress/http-worker.mjs",
  "server/egress/mail-relay.mjs",
  "server/egress/mail.ts",
  "server/files/worker.mjs",
  "server/guest/browser-controller.mjs",
  "server/guest/controller.mjs",
  "server/local-llm/service.ts",
  "server/local-llm/sse-stream.ts",
  "server/security/lan-address.ts",
  "server/security/ssrf.ts",
]);

const APPROVED_GLOBAL_FETCH_FILES = new Set([
  "cli/updater.mjs",
  "server/broker/rpc/llm.ts",
  "server/models/pinned.mjs",
  "server/workers/runtime.mjs",
  "src/lib/api.ts",
]);

const APPROVED_WEBSOCKET_FILES = new Set([
  "server/broker/gemini-live.ts",
  "server/broker/slack-channel.ts",
]);

const APPROVED_AMBIENT_SECRET_FILES = new Set([
  "server/env.ts",
  "server/security/launch-environment.mjs",
]);

const FOLDER_SCHEDULED_PASSTHROUGH_FILES = new Set([
  "server/files/tools.ts",
  "server/notes/tools.ts",
  "server/connectors/health-consent.ts",
  "server/connectors/composio/index.ts",
  "server/connectors/composio/lookup.ts",
]);

const CHILD_PROCESS_MODULES = new Set(["child_process", "node:child_process"]);
const NETWORK_MODULES = new Set([
  "http", "https", "http2", "net", "tls", "dns", "dgram",
  "node:http", "node:https", "node:http2", "node:net", "node:tls", "node:dns", "node:dgram",
  "undici", "ws",
]);

const SECRET_ENV_NAME_RE =
  /^(?:.*_(?:API_?KEY|TOKEN|SECRET|PASS(?:WORD)?|PRIVATE_KEY|MASTER_KEY|ACCESS_KEY_ID|CREDENTIALS(?:_FILE)?)|(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE_API|MISTRAL|AZURE|OPENROUTER|TRUSTEDROUTER|ELEVENLABS|COMPOSIO|UNSWITCH_MASTER)_.*)$/i;

// Each UI translation repeats the full English key set. Measure the size of implementation
// files independently of catalog count. All other checks still scan every catalog.
const uiCatalogs = new Set([...SUPPORTED_LOCALES.map(({ code }) => `src/locales/${code}.ts`), "src/locales/en/startup.ts", "src/locales/en/later.ts"]);
function exceedsModuleSize(file: string, text: string): boolean {
  return !uiCatalogs.has(file) && text.split("\n").length > 800;
}

const PROD_ROOTS = ["shared", "server", "plugins", "src", "cli"] as const;
const SOURCE_EXTS = new Set([".ts", ".tsx", ".mjs", ".mts", ".js"]);
const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".git"]);
const IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[^"';]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

function normalizeRel(rootDir: string, filePath: string): string {
  const realRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  const absFile = path.isAbsolute(filePath) ? filePath : path.resolve(realRoot, filePath);
  const rootPosix = realRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const filePosix = absFile.replaceAll("\\", "/");
  // Go tsgo canonicalizes symbol declaration `.path` to lowercase on case-insensitive filesystems.
  const rootPrefix = `${rootPosix}/`;
  if (filePosix.toLowerCase().startsWith(rootPrefix.toLowerCase())) {
    return filePosix.slice(rootPrefix.length);
  }
  const altPrefix = rootPosix.startsWith("/private/") ? `${rootPosix.slice("/private".length)}/` : `/private${rootPrefix}`;
  if (filePosix.toLowerCase().startsWith(altPrefix.toLowerCase())) {
    return filePosix.slice(altPrefix.length);
  }
  return path.relative(realRoot, absFile).replaceAll("\\", "/");
}

function isProdPath(relPath: string): boolean {
  return /^(shared|server|plugins|src|cli)\//.test(relPath) && !relPath.endsWith(".d.ts") && !relPath.endsWith(".d.mts");
}

function collectAllSourceFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (absDir: string) => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const abs = path.join(absDir, ent.name);
      if (ent.isDirectory()) {
        walk(abs);
      } else {
        const ext = path.extname(ent.name);
        if (SOURCE_EXTS.has(ext) && !ent.name.endsWith(".d.ts") && !ent.name.endsWith(".d.mts")) {
          out.push(normalizeRel(rootDir, abs));
        }
      }
    }
  };
  for (const root of PROD_ROOTS) {
    const abs = path.join(rootDir, root);
    if (fs.existsSync(abs)) walk(abs);
  }
  return out.sort();
}

function scanRealComments(text: string, onComment: (commentText: string, line: number) => void): void {
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let i = 0;
  let line = 1;

  const advance = (count: number) => {
    for (let k = 0; k < count; k++) {
      if (text[i + k] === "\n") line++;
    }
    i += count;
  };

  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (inSingle) {
      if (c === "\\") advance(2);
      else {
        if (c === "'") inSingle = false;
        advance(1);
      }
      continue;
    }
    if (inDouble) {
      if (c === "\\") advance(2);
      else {
        if (c === '"') inDouble = false;
        advance(1);
      }
      continue;
    }
    if (inTemplate) {
      if (c === "\\") advance(2);
      else {
        if (c === "`") inTemplate = false;
        advance(1);
      }
      continue;
    }
    if (c === "/" && n === "/") {
      const end = text.indexOf("\n", i);
      const comment = end === -1 ? text.slice(i) : text.slice(i, end);
      onComment(comment, line);
      advance(end === -1 ? text.length - i : end - i);
      continue;
    }
    if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      const len = end === -1 ? text.length - i : end + 2 - i;
      onComment(text.slice(i, i + len), line);
      advance(len);
      continue;
    }
    if (c === "'") inSingle = true;
    else if (c === '"') inDouble = true;
    else if (c === "`") inTemplate = true;
    advance(1);
  }
}

function stripCommentsForScan(text: string): string {
  const out: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let i = 0;

  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (inSingle) {
      out.push(c!);
      if (c === "\\") { if (i + 1 < text.length) out.push(text[i + 1]!); i += 2; continue; }
      if (c === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      out.push(c!);
      if (c === "\\") { if (i + 1 < text.length) out.push(text[i + 1]!); i += 2; continue; }
      if (c === '"') inDouble = false;
      i++;
      continue;
    }
    if (inTemplate) {
      out.push(c!);
      if (c === "\\") { if (i + 1 < text.length) out.push(text[i + 1]!); i += 2; continue; }
      if (c === "`") inTemplate = false;
      i++;
      continue;
    }
    if (c === "/" && n === "/") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
      continue;
    }
    if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      const slice = end === -1 ? text.slice(i) : text.slice(i, end + 2);
      out.push(slice.replace(/[^\n]/g, " "));
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (c === "'") inSingle = true;
    else if (c === '"') inDouble = true;
    else if (c === "`") inTemplate = true;
    out.push(c!);
    i++;
  }
  return out.join("");
}

function resolveModulePath(fromRel: string, spec: string, allFilesSet: ReadonlySet<string>): { resolved?: string; missingLocal?: string } {
  let base: string | undefined;
  if (spec.startsWith("@shared/")) base = "shared/" + spec.slice(8);
  else if (spec.startsWith("@plugins/")) base = "plugins/" + spec.slice(9);
  else if (spec.startsWith("@/")) base = "src/" + spec.slice(2);
  else if (spec.startsWith(".")) base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  else return {};

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    `${base}.mts`,
    `${base}.js`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.mjs`,
  ];
  for (const cand of candidates) {
    if (allFilesSet.has(cand)) return { resolved: cand };
  }
  return { missingLocal: base };
}

function tarjanSccs(nodes: readonly string[], edges: ReadonlyMap<string, readonly string[]>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongconnect = (v: string) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of edges.get(v) ?? []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) sccs.push(comp);
    }
  };

  for (const node of nodes) {
    if (!indices.has(node)) strongconnect(node);
  }
  return sccs;
}

function propertyNameText(name: ts.PropertyName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

function isAllowedFolderScheduledPassthrough(relPath: string, propAccess: ts.PropertyAccessExpression): boolean {
  if (!FOLDER_SCHEDULED_PASSTHROUGH_FILES.has(relPath)) return false;
  const parent = propAccess.parent;
  if (!parent || !ts.isPropertyAssignment(parent)) return false;
  if (propertyNameText(parent.name) !== "scheduled") return false;
  return Boolean(parent.parent && ts.isObjectLiteralExpression(parent.parent));
}

function isGlobalFetchDeclarationPath(declPath: string): boolean {
  return (
    declPath === "" ||
    declPath.includes("node_modules/@types/node/") ||
    declPath.includes("node_modules/typescript/") ||
    declPath.endsWith("lib.dom.d.ts")
  );
}

function checkAllowedSecretEnvFile(relPath: string): boolean {
  if (APPROVED_AMBIENT_SECRET_FILES.has(relPath)) return true;
  return relPath.startsWith("server/store/keyring/");
}

/** Runs all deterministic architecture, security, and quality-ratchet invariant checks. */
export function runStaticInvariants(options: StaticInvariantOptions = {}): StaticInvariantReport {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const ratchetPath = path.join(rootDir, "scripts", "quality-ratchet.json");
  const baseRatchet: QualityRatchet = fs.existsSync(ratchetPath)
    ? JSON.parse(fs.readFileSync(ratchetPath, "utf8"))
    : {
        asAny: 0,
        asNever: 0,
        asUnknownAs: 0,
        tsDirectives: 0,
        eslintDisable: 0,
        dangerousHtmlOrEval: 0,
        emptyCatches: 0,
        circularDependencySccs: 0,
        brokerToEngineImports: 0,
        leafUseEffects: 0,
        filesOver800Lines: 0,
        allowOutcomeLiterals: 0,
      };
  const ratchet: QualityRatchet = options.ratchetOverride ? { ...baseRatchet, ...options.ratchetOverride } : baseRatchet;

  const allProdFiles = collectAllSourceFiles(rootDir);
  const allProdSet = new Set(allProdFiles);
  const violations: InvariantViolation[] = [];
  const readConsent = createReadConsentAudit(violations);

  const metrics: QualityRatchet = {
    asAny: 0,
    asNever: 0,
    asUnknownAs: 0,
    tsDirectives: 0,
    eslintDisable: 0,
    dangerousHtmlOrEval: 0,
    emptyCatches: 0,
    circularDependencySccs: 0,
    brokerToEngineImports: 0,
    leafUseEffects: 0,
    filesOver800Lines: 0,
    allowOutcomeLiterals: 0,
  };

  // 1 & 6: Line counts, comments, import graph, layer boundaries, and Tarjan SCCs across all prod files (.ts/.tsx/.mjs/.mts).
  const importGraph = new Map<string, string[]>();

  const recordImportEdge = (relPath: string, spec: string, line: number, deps: Set<string>) => {
    const { resolved } = resolveModulePath(relPath, spec, allProdSet);
    if (!resolved) return;
    deps.add(resolved);

    if (relPath.startsWith("src/") && resolved.startsWith("server/")) {
      violations.push({ rule: "layer-boundaries", file: relPath, line, message: `src/ cannot import server/ (${resolved}).` });
    }
    if (relPath.startsWith("server/") && resolved.startsWith("src/")) {
      violations.push({ rule: "layer-boundaries", file: relPath, line, message: `server/ cannot import src/ (${resolved}).` });
    }
    if (relPath.startsWith("shared/") && !resolved.startsWith("shared/")) {
      violations.push({ rule: "layer-boundaries", file: relPath, line, message: `shared/ cannot import outer layer (${resolved}).` });
    }
    if (relPath.startsWith("server/broker/") && resolved.startsWith("server/routes/")) {
      violations.push({ rule: "layer-boundaries", file: relPath, line, message: `server/broker/ cannot import server/routes/ (${resolved}).` });
    }
    if (relPath.startsWith("server/broker/") && resolved.startsWith("plugins/")) {
      violations.push({ rule: "layer-boundaries", file: relPath, line, message: `server/broker/ cannot import plugins/ (${resolved}).` });
    }
    if (relPath.startsWith("server/broker/") && resolved.startsWith("server/engine/")) {
      metrics.brokerToEngineImports++;
      if (metrics.brokerToEngineImports > ratchet.brokerToEngineImports) {
        violations.push({ rule: "layer-boundaries", file: relPath, line, message: `server/broker/ cannot import server/engine/ (${resolved}).` });
      }
    }
  };

  const tsconfigs = ["tsconfig.server.json", "tsconfig.json"]
    .map((cfg) => path.join(rootDir, cfg))
    .filter((cfg) => fs.existsSync(cfg));

  const seenTsFiles = new Set<string>();
  const api = tsconfigs.length > 0 ? new API() : undefined;

  try {
    if (api && tsconfigs.length > 0) {
      const snap = api.createSnapshot({ openProjects: tsconfigs });
      for (const cfg of tsconfigs) {
        const proj = snap.getConfiguredProject(cfg);
        // Skipping a project here would report success without having checked it.
        if (!proj) throw new Error(`Could not open ${path.basename(cfg)}.`);
        const { program, checker } = proj;
        if (path.basename(cfg) === "tsconfig.server.json") {
          const ownResult = checkPermissionOwnershipInProgram(program, checker, (filename) =>
            normalizeRel(rootDir, filename),
          );
          violations.push(...ownResult.violations);
        }

        for (const filename of program.getSourceFileNames()) {
          const relPath = normalizeRel(rootDir, filename);
          if (seenTsFiles.has(relPath) || !isProdPath(relPath)) continue;
          const sf = program.getSourceFile(filename);
          if (!sf) throw new Error(`Could not read ${relPath}.`);
          seenTsFiles.add(relPath);
          readConsent.files.set(relPath, sf);
          const inspectPermissionUi = permissionUiInspector(relPath, sf, violations);

          const text = sf.text;
          const isLeafTsx =
            (relPath.startsWith("src/") || relPath.startsWith("plugins/")) &&
            relPath.endsWith(".tsx") &&
            !relPath.startsWith("src/app/");

          if (exceedsModuleSize(relPath, text)) {
            metrics.filesOver800Lines++;
          }

          scanRealComments(text, (commentText, line) => {
            if (/@ts-(ignore|expect-error|nocheck)\b/.test(commentText)) {
              metrics.tsDirectives++;
              if (metrics.tsDirectives > ratchet.tsDirectives) {
                violations.push({
                  rule: "ratchet-checks",
                  file: relPath,
                  line,
                  message: `Forbidden TypeScript directive comment (${commentText.trim().slice(0, 60)}).`,
                });
              }
            }
            if (/\b(?:eslint|oxlint)-disable(?:-next-line|-line)?\b/.test(commentText)) {
              metrics.eslintDisable++;
              if (metrics.eslintDisable > ratchet.eslintDisable) {
                violations.push({
                  rule: "ratchet-checks",
                  file: relPath,
                  line,
                  message: `Forbidden lint-disable comment (${commentText.trim().slice(0, 60)}).`,
                });
              }
            }
          });

          const isInsideSpread = (node: ts.Node): boolean => {
            let cur: ts.Node | undefined = node.parent;
            while (cur) {
              if (ts.isSpreadAssignment(cur)) return true;
              if (ts.isFunctionLikeDeclaration(cur) || ts.isSourceFile(cur)) return false;
              cur = cur.parent;
            }
            return false;
          };

          const localFns = new Map<string, ts.Node>();
          const collectLocalFns = (node: ts.Node) => {
            if (ts.isFunctionDeclaration(node) && node.name && node.body) {
              localFns.set(node.name.text, node.body);
            } else if (
              ts.isVariableDeclaration(node) &&
              ts.isIdentifier(node.name) &&
              node.initializer &&
              (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
            ) {
              localFns.set(node.name.text, node.initializer);
            }
            node.forEachChild(collectLocalFns);
          };
          collectLocalFns(sf);

          const checkToolSpec = (obj: ts.ObjectLiteralExpression) => {
            readConsent.inspectCard(relPath, obj, checker);
            const contextual = checker.getContextualType(obj);
            const contextualName = contextual?.getSymbol()?.name;
            let hasName = false;
            let hasParameters = false;
            let hasRunning = false;
            let hasRun = false;
            let hasSpread = false;
            let hasScheduleOwner = false;

            for (const prop of obj.properties) {
              if (ts.isSpreadAssignment(prop)) {
                hasSpread = true;
                continue;
              }
              const pname = propertyNameText(prop.name);
              if (pname === "name") hasName = true;
              if (pname === "parameters") hasParameters = true;
              if (pname === "running") hasRunning = true;
              if (pname === "run") hasRun = true;
              if (pname === "scheduledConnector" || pname === "app" || pname === "pluginId") hasScheduleOwner = true;
            }

            const isToolSpec =
              contextualName === "ToolSpec" || (hasName && hasParameters && hasRunning && hasRun);
            if (!isToolSpec) return;
            if (hasRun || hasName) readConsent.inspectTool(relPath, obj, localFns);
            if (isInsideSpread(obj)) return;

            const line = sf.getLineAndCharacterOfPosition(obj.getStart()).line + 1;
            if (relPath.startsWith("server/") && !hasSpread && !hasScheduleOwner) {
              violations.push({
                rule: "tool-review-invariants",
                file: relPath,
                line,
                message: "Built-in ToolSpec in server/ must declare scheduledConnector, app, or pluginId.",
              });
            }

            for (const prop of obj.properties) {
              if (ts.isSpreadAssignment(prop)) continue;
              const pname = propertyNameText(prop.name);
              if (pname === "approval") {
                const approvalLine = sf.getLineAndCharacterOfPosition(prop.getStart()).line + 1;
                violations.push({
                  rule: "tool-review-invariants",
                  file: relPath,
                  line: approvalLine,
                  message: "ToolSpec.approval is retired; use ToolSpec.review returning a Review union.",
                });
                continue;
              }
              if (pname !== "review") continue;
              const target = ts.isMethodDeclaration(prop) ? prop : ts.isPropertyAssignment(prop) ? prop.initializer : undefined;
              if (!target) continue;

              const visitedFns = new Set<string>();
              const inspectReviewBody = (n: ts.Node) => {
                if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
                  const helperName = n.expression.text;
                  const helperNode = localFns.get(helperName);
                  if (helperNode && !visitedFns.has(helperName)) {
                    visitedFns.add(helperName);
                    inspectReviewBody(helperNode);
                  }
                }
                if (ts.isPropertyAccessExpression(n)) {
                  const field = n.name.text;
                  if (field === "unattended") {
                    const accessLine = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
                    violations.push({
                      rule: "tool-review-invariants",
                      file: relPath,
                      line: accessLine,
                      message: `ToolSpec.${pname} must not read .unattended.`,
                    });
                  } else if (field === "scheduled" && !isAllowedFolderScheduledPassthrough(relPath, n)) {
                    const accessLine = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
                    violations.push({
                      rule: "tool-review-invariants",
                      file: relPath,
                      line: accessLine,
                      message: `ToolSpec.${pname} must not read or branch on .scheduled.`,
                    });
                  }
                }
                n.forEachChild(inspectReviewBody);
              };
              inspectReviewBody(target);
            }
          };

          const checkModuleSpecifier = (mod: string, line: number, deps: Set<string>) => {
            recordImportEdge(relPath, mod, line, deps);
            if (CHILD_PROCESS_MODULES.has(mod) && !APPROVED_CHILD_PROCESS_FILES.has(relPath)) {
              violations.push({
                rule: "no-unapproved-child-process",
                file: relPath,
                line,
                message: `Unapproved child_process import "${mod}". Route subprocess launches through broker spawner.`,
              });
            }
            if (NETWORK_MODULES.has(mod) && !APPROVED_NETWORK_IMPORT_FILES.has(relPath)) {
              violations.push({
                rule: "no-unapproved-network",
                file: relPath,
                line,
                message: `Unapproved raw network module import "${mod}". Route outbound calls through broker/egress.`,
              });
            }
            if (mod === "dotenv" || mod.startsWith("dotenv/")) {
              violations.push({
                rule: "no-ambient-secrets",
                file: relPath,
                line,
                message: `Forbidden dotenv import "${mod}". Secrets live exclusively in the Vault Broker.`,
              });
            }
          };

          const deps = new Set<string>();
          const secState = createFileSecurityState();
          const visit = (node: ts.Node) => {
            if (ts.isCallExpression(node)) {
              const target = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
              if (ts.isIdentifier(target)) {
                const message = inspectStorageWriter(relPath,target.text);
                if (message) violations.push({rule:"storage-ownership",file:relPath,line:sf.getLineAndCharacterOfPosition(node.getStart()).line+1,message});
              }
            }
            if (ts.isImportDeclaration(node)) {
              inspectTsSecurityImport(node, relPath, sf, secState, violations);
            }
            inspectPermissionUi?.(node);
            inspectTsSecurityNode(node, relPath, sf, secState, violations, checker, (filename) =>
              normalizeRel(rootDir, filename),
            );
            if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
              checkModuleSpecifier(node.moduleSpecifier.text, line, deps);
            }
            if (
              ts.isCallExpression(node) &&
              node.expression.kind === ts.SyntaxKind.ImportKeyword &&
              node.arguments[0] &&
              ts.isStringLiteral(node.arguments[0])
            ) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
              checkModuleSpecifier(node.arguments[0].text, line, deps);
            }
            if (ts.isObjectLiteralExpression(node)) {
              checkToolSpec(node);
            }
            if (ts.isBinaryExpression(node) || ts.isDeleteExpression(node) || ts.isCallExpression(node)) {
              readConsent.inspectMutation(relPath, node, checker);
            }
            if (ts.isAsExpression(node) || ts.isTypeAssertion(node)) {
              const kind = node.type.kind;
              const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
              if (kind === ts.SyntaxKind.AnyKeyword) {
                metrics.asAny++;
                if (metrics.asAny > ratchet.asAny) {
                  violations.push({ rule: "ratchet-checks", file: relPath, line, message: 'Forbidden "as any" type assertion.' });
                }
              } else if (kind === ts.SyntaxKind.NeverKeyword) {
                metrics.asNever++;
                if (metrics.asNever > ratchet.asNever) {
                  violations.push({ rule: "ratchet-checks", file: relPath, line, message: 'Forbidden "as never" type assertion.' });
                }
              } else if (
                ts.isAsExpression(node) &&
                ts.isAsExpression(node.expression) &&
                node.expression.type.kind === ts.SyntaxKind.UnknownKeyword
              ) {
                metrics.asUnknownAs++;
              }
            }
            if (ts.isCallExpression(node)) {
              const expr = node.expression;
              const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
              if (
                ((ts.isIdentifier(expr) && expr.text === "fetch") ||
                  (ts.isPropertyAccessExpression(expr) &&
                    expr.name.text === "fetch" &&
                    (expr.expression.getText(sf) === "globalThis" ||
                      expr.expression.getText(sf) === "global" ||
                      expr.expression.getText(sf) === "window"))) &&
                !APPROVED_GLOBAL_FETCH_FILES.has(relPath)
              ) {
                const isBareIdent = ts.isIdentifier(expr);
                let isGlobal = !isBareIdent;
                if (isBareIdent) {
                  const sym = checker.getSymbolAtLocation(expr);
                  const declPaths = sym?.declarations?.map((d) => String(d.path ?? "")) ?? [];
                  isGlobal = declPaths.every(isGlobalFetchDeclarationPath);
                }
                if (isGlobal) {
                  violations.push({
                    rule: "no-unapproved-network",
                    file: relPath,
                    line,
                    message: "Unapproved global fetch() call outside broker/egress allowlist.",
                  });
                }
              }
              if (ts.isIdentifier(expr) && expr.text === "authorizeProviderSend" && ts.isExpressionStatement(node.parent)) {
                violations.push({ rule: "awaited-authority", file: relPath, line, message: "Await authorizeProviderSend(): the send must not start before the permission is confirmed." });
              }
              if (ts.isIdentifier(expr) && expr.text === "eval") {
                metrics.dangerousHtmlOrEval++;
                violations.push({ rule: "ratchet-checks", file: relPath, line, message: "Forbidden eval() call." });
              }
              if (isLeafTsx) {
                if (
                  (ts.isIdentifier(expr) && expr.text === "useEffect") ||
                  (ts.isPropertyAccessExpression(expr) && expr.name.text === "useEffect" && expr.expression.getText(sf) === "React")
                ) {
                  metrics.leafUseEffects++;
                }
              }
            }
            if (ts.isNewExpression(node)) {
              const expr = node.expression;
              const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
              if (ts.isIdentifier(expr) && expr.text === "Function") {
                metrics.dangerousHtmlOrEval++;
                violations.push({ rule: "ratchet-checks", file: relPath, line, message: "Forbidden new Function() call." });
              }
              if (
                ((ts.isIdentifier(expr) && expr.text === "WebSocket") ||
                  (ts.isPropertyAccessExpression(expr) &&
                    expr.name.text === "WebSocket" &&
                    (expr.expression.getText(sf) === "globalThis" ||
                      expr.expression.getText(sf) === "global" ||
                      expr.expression.getText(sf) === "window"))) &&
                !APPROVED_WEBSOCKET_FILES.has(relPath)
              ) {
                violations.push({
                  rule: "no-unapproved-network",
                  file: relPath,
                  line,
                  message: "Unapproved WebSocket connection outside broker allowlist.",
                });
              }
            }
            if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.name.text === "dangerouslySetInnerHTML") {
              const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
              metrics.dangerousHtmlOrEval++;
              violations.push({ rule: "ratchet-checks", file: relPath, line, message: "Forbidden dangerouslySetInnerHTML attribute." });
            }
            if (ts.isPropertyAccessExpression(node) && node.name.text === "innerHTML") {
              const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
              metrics.dangerousHtmlOrEval++;
              violations.push({ rule: "ratchet-checks", file: relPath, line, message: "Forbidden innerHTML property access." });
            }
            // Secret process.env checks (both process.env.KEY and process.env["KEY"]).
            if (!checkAllowedSecretEnvFile(relPath)) {
              if (
                ts.isPropertyAccessExpression(node) &&
                ts.isPropertyAccessExpression(node.expression) &&
                node.expression.name.text === "env" &&
                ts.isIdentifier(node.expression.expression) &&
                node.expression.expression.text === "process" &&
                SECRET_ENV_NAME_RE.test(node.name.text)
              ) {
                const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
                violations.push({
                  rule: "no-ambient-secrets",
                  file: relPath,
                  line,
                  message: `Forbidden process.env secret lookup "${node.name.text}".`,
                });
              }
              if (
                ts.isElementAccessExpression(node) &&
                ts.isStringLiteral(node.argumentExpression) &&
                ts.isPropertyAccessExpression(node.expression) &&
                node.expression.name.text === "env" &&
                ts.isIdentifier(node.expression.expression) &&
                node.expression.expression.text === "process" &&
                SECRET_ENV_NAME_RE.test(node.argumentExpression.text)
              ) {
                const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
                violations.push({
                  rule: "no-ambient-secrets",
                  file: relPath,
                  line,
                  message: `Forbidden process.env["${node.argumentExpression.text}"] secret lookup.`,
                });
              }
            }
            if (
              ts.isPropertyAssignment(node) &&
              ((ts.isIdentifier(node.name) && node.name.text === "outcome") ||
                (ts.isStringLiteral(node.name) && node.name.text === "outcome"))
            ) {
              let init: ts.Expression = node.initializer;
              while (ts.isParenthesizedExpression(init) || ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) {
                init = init.expression;
              }
              if (ts.isStringLiteral(init) && init.text === "allow") {
                metrics.allowOutcomeLiterals++;
              }
            }
            if (ts.isCatchClause(node) && node.block.statements.length === 0) {
              const slice = text.slice(node.block.getStart(), node.block.getEnd());
              if (!/\/\/|\/\*/.test(slice)) {
                const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
                metrics.emptyCatches++;
                if (metrics.emptyCatches > ratchet.emptyCatches) {
                  violations.push({
                    rule: "ratchet-checks",
                    file: relPath,
                    line,
                    message: "Empty catch {} block must explain why failure is ignored or handle the error.",
                  });
                }
              }
            }
            node.forEachChild(visit);
          };

          visit(sf);
          finalizeTsSecurityFile(relPath, secState, violations);
          importGraph.set(relPath, [...deps]);
        }
      }
      readConsent.finish();
    }
  } finally {
    api?.close();
  }

  // Also scan any .mjs/.mts/.js (and .ts/.tsx files excluded from tsconfig, if any) across prod roots.
  for (const relPath of allProdFiles) {
    if (seenTsFiles.has(relPath)) continue;
    const absPath = path.join(rootDir, relPath);
    const text = fs.readFileSync(absPath, "utf8");
    const code = stripCommentsForScan(text);

    if (exceedsModuleSize(relPath, text)) metrics.filesOver800Lines++;
    inspectMjsSecurityRules(code, relPath, violations);
    readConsent.inspectUnparsed(relPath, code);
    for (const call of code.matchAll(/\b(\w+)\s*\(/g)) {
      const message = inspectStorageWriter(relPath,call[1]!);
      if (message) violations.push({rule:"storage-ownership",file:relPath,line:code.slice(0,call.index).split("\n").length,message});
    }

    scanRealComments(text, (commentText, line) => {
      if (/@ts-(ignore|expect-error|nocheck)\b/.test(commentText)) {
        metrics.tsDirectives++;
        if (metrics.tsDirectives > ratchet.tsDirectives) {
          violations.push({ rule: "ratchet-checks", file: relPath, line, message: "Forbidden TypeScript directive comment." });
        }
      }
      if (/\b(?:eslint|oxlint)-disable(?:-next-line|-line)?\b/.test(commentText)) {
        metrics.eslintDisable++;
        if (metrics.eslintDisable > ratchet.eslintDisable) {
          violations.push({ rule: "ratchet-checks", file: relPath, line, message: "Forbidden lint-disable comment." });
        }
      }
    });

    const deps = new Set<string>();
    for (const m of code.matchAll(IMPORT_RE)) {
      const mod = m[1] || m[2];
      if (!mod) continue;
      const line = code.slice(0, m.index ?? 0).split("\n").length;
      recordImportEdge(relPath, mod, line, deps);
      if (CHILD_PROCESS_MODULES.has(mod) && !APPROVED_CHILD_PROCESS_FILES.has(relPath)) {
        violations.push({ rule: "no-unapproved-child-process", file: relPath, line, message: `Unapproved child_process import "${mod}".` });
      }
      if (NETWORK_MODULES.has(mod) && !APPROVED_NETWORK_IMPORT_FILES.has(relPath)) {
        violations.push({ rule: "no-unapproved-network", file: relPath, line, message: `Unapproved raw network import "${mod}".` });
      }
      if (mod === "dotenv" || mod.startsWith("dotenv/")) {
        violations.push({ rule: "no-ambient-secrets", file: relPath, line, message: `Forbidden dotenv import "${mod}".` });
      }
    }

    if (!APPROVED_GLOBAL_FETCH_FILES.has(relPath)) {
      for (const m of code.matchAll(/(?:^|[^.\w$])(?:globalThis\s*\.\s*|global\s*\.\s*)?fetch\s*\(/gm)) {
        const line = code.slice(0, m.index ?? 0).split("\n").length;
        violations.push({ rule: "no-unapproved-network", file: relPath, line, message: "Unapproved global fetch() call in JS/MJS file." });
      }
    }
    if (!APPROVED_WEBSOCKET_FILES.has(relPath)) {
      for (const m of code.matchAll(/\bnew\s+(?:globalThis\s*\.\s*|global\s*\.\s*|window\s*\.\s*)?WebSocket\s*\(/g)) {
        const line = code.slice(0, m.index ?? 0).split("\n").length;
        violations.push({ rule: "no-unapproved-network", file: relPath, line, message: "Unapproved WebSocket connection outside broker allowlist." });
      }
    }
    for (const m of code.matchAll(/\beval\s*\(|\bnew\s+Function\s*\(/g)) {
      const line = code.slice(0, m.index ?? 0).split("\n").length;
      metrics.dangerousHtmlOrEval++;
      violations.push({ rule: "ratchet-checks", file: relPath, line, message: "Forbidden eval/new Function call." });
    }
    if (!checkAllowedSecretEnvFile(relPath)) {
      for (const m of code.matchAll(/process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*["']([^"']+)["']\s*\])/g)) {
        const key = m[1] || m[2] || "";
        if (SECRET_ENV_NAME_RE.test(key)) {
          const line = code.slice(0, m.index ?? 0).split("\n").length;
          violations.push({ rule: "no-ambient-secrets", file: relPath, line, message: `Forbidden process.env secret lookup "${key}".` });
        }
      }
    }
    for (const m of text.matchAll(/\bcatch\b(?:\s*\([^)]*\))?\s*\{\s*\}/g)) {
      const line = text.slice(0, m.index ?? 0).split("\n").length;
      metrics.emptyCatches++;
      violations.push({ rule: "ratchet-checks", file: relPath, line, message: "Empty catch {} block without explanatory comment." });
    }
    for (const _m of code.matchAll(/(?:^|[,{\s])(?:outcome|["']outcome["'])\s*:\s*["']allow["']/g)) {
      metrics.allowOutcomeLiterals++;
    }

    importGraph.set(relPath, [...deps]);
  }

  // Tarjan SCC check over all production imports (type + runtime).
  const sccs = tarjanSccs(allProdFiles, importGraph);
  metrics.circularDependencySccs = sccs.length;
  if (sccs.length > ratchet.circularDependencySccs) {
    for (const scc of sccs) {
      violations.push({
        rule: "no-circular-dependencies",
        file: scc[0]!,
        message: `Circular dependency SCC (${scc.length} files): ${scc.join(" <-> ")}`,
      });
    }
  }

  // Compare numeric ratchet ceilings.
  if (metrics.asUnknownAs > ratchet.asUnknownAs) {
    violations.push({ rule: "ratchet-checks", file: "scripts/quality-ratchet.json", message: `"as unknown as" count ${metrics.asUnknownAs} exceeds ratchet ceiling ${ratchet.asUnknownAs}.` });
  }
  if (metrics.leafUseEffects > ratchet.leafUseEffects) {
    violations.push({ rule: "ratchet-checks", file: "scripts/quality-ratchet.json", message: `Leaf .tsx useEffect count ${metrics.leafUseEffects} exceeds ratchet ceiling ${ratchet.leafUseEffects}.` });
  }
  if (metrics.filesOver800Lines > ratchet.filesOver800Lines) {
    violations.push({ rule: "ratchet-checks", file: "scripts/quality-ratchet.json", message: `Files >800 lines count ${metrics.filesOver800Lines} exceeds ratchet ceiling ${ratchet.filesOver800Lines}.` });
  }
  if (metrics.allowOutcomeLiterals > ratchet.allowOutcomeLiterals) {
    violations.push({ rule: "ratchet-checks", file: "scripts/quality-ratchet.json", message: `Runtime outcome: "allow" literal count ${metrics.allowOutcomeLiterals} exceeds ratchet ceiling ${ratchet.allowOutcomeLiterals}.` });
  }

  // 7b: Verify every registered consent/disclosure settingsOwnerFile exists in the repository.
  if (fs.existsSync(path.join(rootDir, "shared/consent-registry.ts"))) {
    const ownerEntries = [
      ...Object.entries(CONSENT_REGISTRY).map(([k, v]) => [`CONSENT_REGISTRY.${k}`, v.settingsOwnerFile] as const),
      ...Object.entries(DISCLOSURE_TRUST_OWNERS).map(([k, v]) => [`DISCLOSURE_TRUST_OWNERS.${k}`, v.settingsOwnerFile] as const),
    ];
    for (const [label, ownerFile] of ownerEntries) {
      if (!fs.existsSync(path.join(rootDir, ownerFile))) {
        violations.push({
          rule: "consent-registry-coherence",
          file: "shared/consent-registry.ts",
          message: `${label} points to missing settingsOwnerFile "${ownerFile}".`,
        });
      }
    }
  }

  // 7c: Verify Windows C# launcher <-> Node WinHostBridge protocol & regex contracts.
  violations.push(...checkWinBridgeContract(rootDir));

  // 7d: Verify zero-PII, consent-registry revoke routes, desktop/model guardrails, and installer/workflow security invariants.
  violations.push(...runOpenSourceInvariants(rootDir, mountedLookupDisclosures(readConsent.files)));

  // 8: Entry reachability and optional git-tracked enforcement.
  const entrySeeds: string[] = [];
  for (const relSeed of ["server/boot.mjs", "server/index.ts", "src/main.tsx", "cli/unswitch.mjs"]) {
    if (fs.existsSync(path.join(rootDir, relSeed))) entrySeeds.push(relSeed);
  }
  const testsDir = path.join(rootDir, "tests");
  if (fs.existsSync(testsDir)) {
    for (const ent of fs.readdirSync(testsDir)) {
      if (/\.(ts|mts|mjs)$/.test(ent)) entrySeeds.push(`tests/${ent}`);
    }
  }

  const visited = new Set<string>();
  const queue = [...entrySeeds];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (visited.has(cur)) continue;
    const absCur = path.join(rootDir, cur);
    if (!fs.existsSync(absCur)) continue;
    visited.add(cur);
    const txt = stripCommentsForScan(fs.readFileSync(absCur, "utf8"));
    for (const m of txt.matchAll(IMPORT_RE)) {
      const spec = m[1] || m[2];
      if (!spec) continue;
      if (spec.startsWith("@shared/") || spec.startsWith("@plugins/") || spec.startsWith("@/") || spec.startsWith(".")) {
        const base = spec.startsWith("@shared/")
          ? "shared/" + spec.slice(8)
          : spec.startsWith("@plugins/")
            ? "plugins/" + spec.slice(9)
            : spec.startsWith("@/")
              ? "src/" + spec.slice(2)
              : path.posix.normalize(path.posix.join(path.posix.dirname(cur), spec));
        const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}.mts`, `${base}.js`, `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.mjs`];
        const found = candidates.find((c) => fs.existsSync(path.join(rootDir, c)) && fs.statSync(path.join(rootDir, c)).isFile());
        if (found && !visited.has(found)) queue.push(found);
      }
    }
  }

  const requireGitTracked = options.requireGitTracked ?? process.env.CI === "true";
  if (requireGitTracked && fs.existsSync(path.join(rootDir, ".git"))) {
    const rawTracked = execFileSync("git", ["ls-files", "-z"], { cwd: rootDir, encoding: "utf8" });
    const tracked = new Set(rawTracked.split("\0").filter(Boolean));
    for (const reachable of visited) {
      if (!tracked.has(reachable)) {
        violations.push({
          rule: "entry-reachability-git-tracked",
          file: reachable,
          message: `Reachable module "${reachable}" is not tracked in git.`,
        });
      }
    }
  }

  return { violations, metrics, reachableFiles: visited.size };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  const requireGitTracked = process.argv.includes("--require-git-tracked") || process.env.CI === "true";
  const report = runStaticInvariants({ requireGitTracked });
  if (report.violations.length > 0) {
    console.error(`Static invariant check failed (${report.violations.length} violation(s)):`);
    for (const v of report.violations) {
      const loc = v.line ? `${v.file}:${v.line}` : v.file;
      console.error(`  [${v.rule}] ${loc} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log(
    `Static invariants passed (${report.reachableFiles} reachable files, SCCs=${report.metrics.circularDependencySccs}, asUnknownAs=${report.metrics.asUnknownAs}, leafUseEffects=${report.metrics.leafUseEffects}, filesOver800=${report.metrics.filesOver800Lines}, allowOutcomes=${report.metrics.allowOutcomeLiterals}).`,
  );
}

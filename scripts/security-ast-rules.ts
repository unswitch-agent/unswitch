import * as ts from "typescript/unstable/ast";
import type { Project } from "typescript/unstable/sync";
import { PLUGIN_IDS } from "../shared/capabilities.ts";
import { ONE_TIME_ONLY_REASONS } from "../shared/consent-registry.ts";

export interface SecurityRuleViolation {
  rule: string;
  file: string;
  line?: number;
  message: string;
}

const HOST_FS_WRITE_SCOPE_RE = /^(server\/(tools|connectors|notes|files|routes)\/|plugins\/)/;
const APPROVED_HOST_FS_WRITE_FILES = new Set([
  "server/files/worker.mjs",
  "server/files/target.mjs",
  "server/files/sandbox/self-test.ts",
  "server/files/sandbox/linux.ts",
  "server/routes/settings.ts",
  "server/desktop/observer-binary.ts",
  "plugins/fastforward/server.ts",
]);

const FS_MUTATING_METHODS = new Set([
  "writeFile",
  "writeFileSync",
  "appendFile",
  "appendFileSync",
  "rename",
  "renameSync",
  "unlink",
  "unlinkSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "mkdir",
  "mkdirSync",
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "truncate",
  "truncateSync",
  "chmod",
  "chmodSync",
  "symlink",
  "symlinkSync",
  "link",
  "linkSync",
  "createWriteStream",
]);

const HOST_WRITE_REQUIRED_CALLERS = new Set([
  "server/files/worker.mjs",
  "server/files/tools.ts",
  "server/files/run-mount.ts",
  "server/notes/tools.ts",
]);

const DISCLOSURE_PRECHECK_ALLOWED_IMPORTS = new Set([
  "../../shared/disclosure.ts",
  "../security/secret-patterns.ts",
  "../security/text-scan.ts",
]);

const DIRECT_ERASE_HELPER_NAMES = new Set(["eraseCredentials", "eraseBlobs", "eraseDirectAccounts"]);
const RESTRICTED_BROKER_VAULT_DELETE_RPCS = new Set(["vault.deleteSecret", "composio.signOut", "openbudget.disconnect", "telegram.disconnect", "signal.disconnect"]);
const ALLOWED_RAW_VAULT_DELETE_FILES = new Set(["server/index.ts"]);

const PROTECTED_REVIEW_CAST_TYPES: Readonly<Record<string, string>> = {
  Review: "server/core/tools.ts",
  ApprovalPart: "shared/types/chat.ts",
  RememberOffer: "shared/consent-registry.ts",
};

const PROTECTED_APPROVAL_RAW_FIELDS = new Set([
  "sensitiveScopes",
  "disclosureTrustTarget",
  "chatGrantTarget",
  "healthReadTarget",
  "pluginReadTarget",
  "modelDisclosureCategories",
  "modelDisclosureSensitive",
  "folderScope",
  "folderScopeScheduled",
  "webPermission",
  "webPermissionAlternatives",
]);
const APPROVAL_UI_SURFACE_FILES = new Set(["src/features/chat/Parts.tsx", "src/features/voice/VoiceCards.tsx"]);
const PLUGIN_ID_LITERALS = new Set<string>(PLUGIN_IDS);
const VALID_ONE_TIME_REASONS = new Set<string>(Object.keys(ONE_TIME_ONLY_REASONS));
const REUSABLE_CONSENT_CARD_FIELDS = new Set([
  "disclosureTrustTarget",
  "healthReadTarget",
  "pluginReadTarget",
  "chatGrantTarget",
  "webPermission",
  "folderPermission",
]);

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function propNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

function extractOneTimeReasons(expr: ts.Expression): string[] | null {
  const inner = unwrapExpr(expr);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return [inner.text];
  if (ts.isConditionalExpression(inner)) {
    const t = extractOneTimeReasons(inner.whenTrue);
    const f = extractOneTimeReasons(inner.whenFalse);
    return t && f ? [...t, ...f] : null;
  }
  return null;
}

function extractReasonsFromSpread(expr: ts.Expression): string[] | null {
  const inner = unwrapExpr(expr);
  if (ts.isConditionalExpression(inner)) {
    const t = extractReasonsFromSpread(inner.whenTrue);
    const f = extractReasonsFromSpread(inner.whenFalse);
    const merged = [...(t ?? []), ...(f ?? [])];
    return merged.length ? merged : null;
  }
  if (ts.isObjectLiteralExpression(inner)) {
    for (const p of inner.properties) {
      if (ts.isPropertyAssignment(p) && propNameText(p.name) === "oneTimeReason") {
        return extractOneTimeReasons(p.initializer);
      }
    }
  }
  return null;
}

const FS_IMPORT_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);

export interface SecurityAstFileState {
  fsIdentifiers: Set<string>;
  fsMutatingBindings: Set<string>;
  callsWithdrawCredentialOwner: boolean;
  restrictedVaultDeletes: Array<{ line: number; op: string }>;
  importsDecideHostWrite: boolean;
}

export function createFileSecurityState(): SecurityAstFileState {
  return {
    fsIdentifiers: new Set(),
    fsMutatingBindings: new Set(),
    callsWithdrawCredentialOwner: false,
    restrictedVaultDeletes: [],
    importsDecideHostWrite: false,
  };
}

function isHonoRouteFile(relPath: string): boolean {
  return (
    relPath.startsWith("server/routes/") ||
    relPath === "server/voice/index.ts" ||
    /^plugins\/[^/]+\/server\.ts$/.test(relPath)
  );
}

/** Records module imports for TS AST security rules (`disclosure-precheck-isolation`, `no-unapproved-host-fs-write`, `single-host-write-policy`). */
export function inspectTsSecurityImport(
  node: ts.ImportDeclaration,
  relPath: string,
  sf: ts.SourceFile,
  state: SecurityAstFileState,
  violations: SecurityRuleViolation[],
): void {
  if (!ts.isStringLiteral(node.moduleSpecifier)) return;
  const spec = node.moduleSpecifier.text;
  const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;

  if (relPath === "server/disclosure/precheck.ts" && !DISCLOSURE_PRECHECK_ALLOWED_IMPORTS.has(spec)) {
    violations.push({
      rule: "disclosure-precheck-isolation",
      file: relPath,
      line,
      message: `server/disclosure/precheck.ts cannot import "${spec}" (only structural disclosure/secret/scan helpers allowed).`,
    });
  }

  if (spec.endsWith("/rules.mjs") || spec === "./rules.mjs") {
    const bindings = node.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const importedName = el.propertyName?.text ?? el.name.text;
        if (importedName === "decideHostWrite") state.importsDecideHostWrite = true;
      }
    }
  }

  if (FS_IMPORT_MODULES.has(spec) && node.importClause) {
    if (node.importClause.name) state.fsIdentifiers.add(node.importClause.name.text);
    const bindings = node.importClause.namedBindings;
    if (bindings) {
      if (ts.isNamespaceImport(bindings)) {
        state.fsIdentifiers.add(bindings.name.text);
      } else if (ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const importedName = el.propertyName?.text ?? el.name.text;
          if (FS_MUTATING_METHODS.has(importedName)) {
            state.fsMutatingBindings.add(el.name.text);
          }
        }
      }
    }
  }
}

/** Inspects a TS AST node against host-write, route JSON validation, policy single-source, review-cast, decision `via`, and vault withdrawal rules. */
export function inspectTsSecurityNode(
  node: ts.Node,
  relPath: string,
  sf: ts.SourceFile,
  state: SecurityAstFileState,
  violations: SecurityRuleViolation[],
  checker?: Project["checker"],
  normalizeRel?: (filePath: string) => string,
): void {
  const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;

  // 1. Single source of HOST_WRITE_TYPES / NOTE_FILE_TYPES
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    const varName = node.name.text;
    if ((varName === "HOST_WRITE_TYPES" || varName === "NOTE_FILE_TYPES") && relPath !== "server/files/rules.mjs") {
      violations.push({
        rule: "single-host-write-policy",
        file: relPath,
        line,
        message: `${varName} must be declared solely in server/files/rules.mjs.`,
      });
    }
  }

  // 2. Host filesystem write guard in server/(tools|connectors|notes|files|routes)/ and plugins/
  if (HOST_FS_WRITE_SCOPE_RE.test(relPath) && !APPROVED_HOST_FS_WRITE_FILES.has(relPath) && ts.isCallExpression(node)) {
    const expr = node.expression;
    if (ts.isIdentifier(expr) && state.fsMutatingBindings.has(expr.text)) {
      violations.push({
        rule: "no-unapproved-host-fs-write",
        file: relPath,
        line,
        message: `Unapproved host filesystem write "${expr.text}()". Route host file changes through the confined file worker and decideHostWrite.`,
      });
    } else if (ts.isPropertyAccessExpression(expr) && FS_MUTATING_METHODS.has(expr.name.text)) {
      const targetRoot = expr.expression.getText(sf).split(".")[0] ?? "";
      if (state.fsIdentifiers.has(targetRoot)) {
        violations.push({
          rule: "no-unapproved-host-fs-write",
          file: relPath,
          line,
          message: `Unapproved host filesystem write "${expr.getText(sf)}()". Route host file changes through the confined file worker and decideHostWrite.`,
        });
      }
    }
  }

  // 3. Expanded raw req.json() and JSON.parse(await req.text()) check across server/ & plugins/
  if (ts.isCallExpression(node) && relPath !== "server/routes/validation.ts") {
    const expr = node.expression;
    if (
      ts.isPropertyAccessExpression(expr) &&
      expr.name.text === "json" &&
      expr.expression.getText(sf).endsWith(".req")
    ) {
      violations.push({
        rule: "no-raw-req-json",
        file: relPath,
        line,
        message: "Use server/routes/validation.ts (parseJsonObject/optionalJsonObject/parseJsonValue) instead of raw c.req.json().",
      });
    }

    if (
      isHonoRouteFile(relPath) &&
      ts.isPropertyAccessExpression(expr) &&
      expr.name.text === "parse" &&
      expr.expression.getText(sf) === "JSON"
    ) {
      const argText = node.arguments[0]?.getText(sf) ?? "";
      if (/\.req\.text\s*\(/.test(argText)) {
        violations.push({
          rule: "no-raw-req-json",
          file: relPath,
          line,
          message: "Use optionalJsonObject/parseJsonObject from server/routes/validation.ts instead of manual JSON.parse(c.req.text()).",
        });
      }
    }
  }

  // 4. Vault withdrawal contract outside server/broker/ & server/store/credentials.ts
  if (
    ts.isCallExpression(node) &&
    !relPath.startsWith("server/broker/") &&
    relPath !== "server/store/credentials.ts"
  ) {
    const expr = node.expression;
    if (ts.isIdentifier(expr)) {
      if (expr.text === "withdrawCredentialOwner") state.callsWithdrawCredentialOwner = true;
      if (DIRECT_ERASE_HELPER_NAMES.has(expr.text)) {
        violations.push({
          rule: "vault-withdrawal-contract",
          file: relPath,
          line,
          message: `Direct call to ${expr.text}() outside broker/credentials store; use withdrawCredentialOwner().`,
        });
      }
    } else if (ts.isPropertyAccessExpression(expr)) {
      if (DIRECT_ERASE_HELPER_NAMES.has(expr.name.text)) {
        violations.push({
          rule: "vault-withdrawal-contract",
          file: relPath,
          line,
          message: `Direct call to ${expr.name.text}() outside broker/credentials store; use withdrawCredentialOwner().`,
        });
      }
      if (expr.name.text === "call" && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
        const rpc = node.arguments[0].text;
        if (RESTRICTED_BROKER_VAULT_DELETE_RPCS.has(rpc) && !ALLOWED_RAW_VAULT_DELETE_FILES.has(relPath)) {
          state.restrictedVaultDeletes.push({ line, op: rpc });
        }
      }
    }
  }

  // 5. Reject unsafe type casts to Review / ApprovalPart / RememberOffer using TypeChecker declarations
  if (checker && normalizeRel && (ts.isAsExpression(node) || ts.isTypeAssertion(node)) && ts.isTypeReferenceNode(node.type)) {
    const typeName = node.type.typeName;
    const identName = ts.isIdentifier(typeName) ? typeName.text : typeName.right.text;
    const expectedDeclFile = PROTECTED_REVIEW_CAST_TYPES[identName];
    if (expectedDeclFile) {
      const targetType = checker.getTypeAtLocation(node);
      const syms = [targetType?.getAliasSymbol(), targetType?.getSymbol()].filter((s): s is NonNullable<typeof s> => Boolean(s));
      const isProtected = syms.some(
        (sym) =>
          sym.name === identName &&
          sym.declarations.some((d) => normalizeRel(String(d.path ?? "")).toLowerCase() === expectedDeclFile.toLowerCase()),
      );
      if (isProtected) {
        violations.push({
          rule: "no-unsafe-review-casts",
          file: relPath,
          line,
          message: `Forbidden cast "as ${identName}" (${expectedDeclFile}); construct a typed value without casting.`,
        });
      }
    }
  }

  // 6. Every POST /decision(s) handler must validate `via`
  if (isHonoRouteFile(relPath) && ts.isCallExpression(node)) {
    const expr = node.expression;
    const routeArg = node.arguments[0];
    const handlerArg = node.arguments[node.arguments.length - 1];
    if (
      ts.isPropertyAccessExpression(expr) &&
      expr.name.text === "post" &&
      routeArg &&
      ts.isStringLiteral(routeArg) &&
      /\/decisions?$/.test(routeArg.text) &&
      handlerArg
    ) {
      const handlerText = handlerArg.getText(sf);
      if (!/\bvia\b/.test(handlerText) || (!/\bclick\b/.test(handlerText) && !/\balways\b/.test(handlerText))) {
        violations.push({
          rule: "decision-endpoint-via-check",
          file: relPath,
          line,
          message: `POST ${routeArg.text} handler must explicitly validate "via" ("click" | "voice") and permanent-grant eligibility.`,
        });
      }
    }
  }

  // 7. Approval UI surfaces must consume resolveApprovalPresentation instead of raw ApprovalPart remember fields
  if (APPROVAL_UI_SURFACE_FILES.has(relPath) && ts.isPropertyAccessExpression(node)) {
    const field = node.name.text;
    if (PROTECTED_APPROVAL_RAW_FIELDS.has(field)) {
      violations.push({
        rule: "approval-ui-single-source",
        file: relPath,
        line,
        message: `${relPath} must use resolveApprovalPresentation() instead of reading raw ApprovalPart.${field}.`,
      });
    }
  }

  // 8. Core engine must not hardcode built-in plugin IDs (use plugin manifest flags/hooks instead)
  if (relPath.startsWith("server/engine/") && ts.isStringLiteral(node) && PLUGIN_ID_LITERALS.has(node.text)) {
    violations.push({
      rule: "no-hardcoded-plugin-ids",
      file: relPath,
      line,
      message: `${relPath} must not hardcode plugin ID "${node.text}"; use PluginManifest flags or HarnessPlugin hooks.`,
    });
  }

  // 9. Every `noAlways` approval card (literal `true` or dynamic expression) must declare a canonical `oneTimeReason`
  //    and literal `noAlways: true` must never contradict a reusable consent target.
  if (/^(?:server|plugins)\//.test(relPath) && ts.isObjectLiteralExpression(node)) {
    let hasLiteralNoAlwaysTrue = false;
    let hasDynamicNoAlways = false;
    let oneTimeReasonExpr: ts.Expression | undefined;
    let hasSpreadOneTimePatch = false;
    const spreadReasons: string[] = [];
    const conflictingTargets: string[] = [];
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const inner = unwrapExpr(prop.expression);
        if (ts.isIdentifier(inner) && inner.text === "oneTimePatch") {
          hasSpreadOneTimePatch = true;
        } else {
          const found = extractReasonsFromSpread(inner);
          if (found?.length) spreadReasons.push(...found);
        }
        continue;
      }
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = propNameText(prop.name);
      if (!name) continue;
      if (name === "noAlways") {
        const init = unwrapExpr(prop.initializer);
        if (init.kind === ts.SyntaxKind.TrueKeyword) hasLiteralNoAlwaysTrue = true;
        else if (init.kind !== ts.SyntaxKind.FalseKeyword) hasDynamicNoAlways = true;
      } else if (name === "oneTimeReason") {
        oneTimeReasonExpr = prop.initializer;
      } else if (REUSABLE_CONSENT_CARD_FIELDS.has(name)) {
        conflictingTargets.push(name);
      }
    }
    if (oneTimeReasonExpr && !hasLiteralNoAlwaysTrue && !hasDynamicNoAlways && relPath !== "server/engine/session.ts") {
      const reasons = extractOneTimeReasons(oneTimeReasonExpr);
      if (reasons && reasons.some((r) => !VALID_ONE_TIME_REASONS.has(r))) {
        violations.push({
          rule: "approval-onetime-reason",
          file: relPath,
          line,
          message: `oneTimeReason must be a canonical key from ONE_TIME_ONLY_REASONS (shared/consent-registry.ts).`,
        });
      }
    }
    if (hasLiteralNoAlwaysTrue) {
      const reasons = oneTimeReasonExpr ? extractOneTimeReasons(oneTimeReasonExpr) : null;
      if (!reasons?.length || reasons.some((r) => !VALID_ONE_TIME_REASONS.has(r))) {
        violations.push({
          rule: "approval-onetime-reason",
          file: relPath,
          line,
          message: `Literal noAlways: true must declare a canonical oneTimeReason from ONE_TIME_ONLY_REASONS (shared/consent-registry.ts).`,
        });
      }
      if (conflictingTargets.length > 0) {
        violations.push({
          rule: "approval-onetime-reason",
          file: relPath,
          line,
          message: `Literal noAlways: true cannot appear alongside reusable consent target (${conflictingTargets.join(", ")}).`,
        });
      }
    } else if (hasDynamicNoAlways) {
      const directReasons = oneTimeReasonExpr ? extractOneTimeReasons(oneTimeReasonExpr) : null;
      const allReasons = [...(directReasons ?? []), ...spreadReasons];
      if (!hasSpreadOneTimePatch && (!allReasons.length || allReasons.some((r) => !VALID_ONE_TIME_REASONS.has(r)))) {
        violations.push({
          rule: "approval-onetime-reason",
          file: relPath,
          line,
          message: `Dynamic noAlways must pair with a canonical oneTimeReason (direct or conditional spread) from ONE_TIME_ONLY_REASONS.`,
        });
      }
    }
  }

  // 10. Never suppress click-only reusable consent offers purely because `request.partial` is true
  if (
    relPath === "server/engine/session.ts" &&
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.ExclamationToken
  ) {
    const operand = unwrapExpr(node.operand);
    if (
      ts.isPropertyAccessExpression(operand) &&
      operand.name.text === "partial" &&
      ts.isIdentifier(operand.expression) &&
      operand.expression.text === "request"
    ) {
      violations.push({
        rule: "no-partial-remember-suppression",
        file: relPath,
        line,
        message: "Do not gate reusable consent offers on !request.partial; keep click-only remember options consistent on batch and truncated cards.",
      });
    }
  }

  // 11. Never compare account-qualified destination/source strings against bare `"other:" + id` with `===`/`!==`
  //     (runtime sources carry `:accountId` suffixes like `other:mercury_mcp:mercury_mcp_acct1` and must use `otherAppIdFromSource()`).
  if (
    /^(?:server|plugins)\//.test(relPath) &&
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
      node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
  ) {
    const isOtherPrefixExpr = (expr: ts.Expression): boolean => {
      const inner = unwrapExpr(expr);
      if (ts.isTemplateExpression(inner) && inner.head.text === "other:") return true;
      if (
        ts.isBinaryExpression(inner) &&
        inner.operatorToken.kind === ts.SyntaxKind.PlusToken &&
        ts.isStringLiteral(unwrapExpr(inner.left)) &&
        (unwrapExpr(inner.left) as ts.StringLiteral).text === "other:"
      ) {
        return true;
      }
      return false;
    };
    const isQualifiedDestinationExpr = (expr: ts.Expression): boolean => {
      const inner = unwrapExpr(expr);
      const text = inner.getText(sf);
      return /\b(?:destinations?|flagged|privateSources?|transfer\.destination)\b/.test(text);
    };
    if (
      (isOtherPrefixExpr(node.left) && isQualifiedDestinationExpr(node.right)) ||
      (isOtherPrefixExpr(node.right) && isQualifiedDestinationExpr(node.left))
    ) {
      violations.push({
        rule: "no-raw-other-source-equality",
        file: relPath,
        line,
        message: "Use otherAppIdFromSource() instead of raw equality against \"other:\" + id (runtime destinations carry :accountId suffixes).",
      });
    }
  }
}

/** Checks finalized per-file security state (such as requiring `withdrawCredentialOwner` alongside vault deletes, and `decideHostWrite` imports). */
export function finalizeTsSecurityFile(
  relPath: string,
  state: SecurityAstFileState,
  violations: SecurityRuleViolation[],
): void {
  if (HOST_WRITE_REQUIRED_CALLERS.has(relPath) && !state.importsDecideHostWrite) {
    violations.push({
      rule: "single-host-write-policy",
      file: relPath,
      message: `${relPath} must import decideHostWrite from server/files/rules.mjs.`,
    });
  }
  if (state.restrictedVaultDeletes.length > 0 && !state.callsWithdrawCredentialOwner) {
    const first = state.restrictedVaultDeletes[0]!;
    violations.push({
      rule: "vault-withdrawal-contract",
      file: relPath,
      line: first.line,
      message: `Broker credential erasure "${first.op}" must be paired with withdrawCredentialOwner() in this owner module.`,
    });
  }
}

/** Inspects non-TS JS/MJS source files for host filesystem writes and single host-write policy definitions. */
export function inspectMjsSecurityRules(
  code: string,
  relPath: string,
  violations: SecurityRuleViolation[],
): void {
  if (relPath !== "server/files/rules.mjs") {
    for (const m of code.matchAll(/\b(?:export\s+)?const\s+(HOST_WRITE_TYPES|NOTE_FILE_TYPES)\b/g)) {
      const line = code.slice(0, m.index ?? 0).split("\n").length;
      violations.push({
        rule: "single-host-write-policy",
        file: relPath,
        line,
        message: `${m[1]} must be declared solely in server/files/rules.mjs.`,
      });
    }
  }

  if (HOST_WRITE_REQUIRED_CALLERS.has(relPath)) {
    const hasRulesImport = /from\s+["'][^"']*rules\.mjs["']/.test(code) && /\bdecideHostWrite\b/.test(code);
    if (!hasRulesImport) {
      violations.push({
        rule: "single-host-write-policy",
        file: relPath,
        message: `${relPath} must import decideHostWrite from server/files/rules.mjs.`,
      });
    }
  }

  if (HOST_FS_WRITE_SCOPE_RE.test(relPath) && !APPROVED_HOST_FS_WRITE_FILES.has(relPath)) {
    const fsWriteRe = new RegExp(`\\bfs(?:Promises)?\\s*\\.\\s*(${[...FS_MUTATING_METHODS].join("|")})\\s*\\(`, "g");
    for (const m of code.matchAll(fsWriteRe)) {
      const line = code.slice(0, m.index ?? 0).split("\n").length;
      violations.push({
        rule: "no-unapproved-host-fs-write",
        file: relPath,
        line,
        message: `Unapproved host filesystem write "${m[1]}()" in JS/MJS module.`,
      });
    }
  }
}

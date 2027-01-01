import * as ts from "typescript/ast";
import type { Project } from "typescript/sync";

export interface OwnershipViolation {
  rule: "permission-ownership" | "permission-schema-guard" | "permission-revocation-invalidation" | "no-raw-save-permissions";
  file: string;
  line?: number;
  message: string;
}

export const PERMISSION_OWNERS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  Connection: {
    ...Object.fromEntries(
      [
        "state",
        "userDisabled",
        "recoveryHold",
        "uninstalled",
        "disconnected",
        "access",
        "readPolicy",
        "accountReadGrants",
        "attachmentStorage",
        "standing",
        "disclosurePolicy",
        "readPolicyRevision",
        "accountReadClock",
      ].map((field) => [field, ["server/connectors/connection-permissions.ts"]]),
    ),
    accounts: [
      "server/connectors/connection-permissions.ts",
      "server/connectors/direct/store.ts",
      "server/connectors/composio/status.ts",
      "server/connectors/composio/account-labels.ts",
    ],
    webProtectionInstalled: [
      "server/connectors/connection-permissions.ts",
      "server/connectors/direct/store.ts",
      "server/connectors/composio/status.ts",
    ],
    lastAccountActivation: [
      "server/connectors/connection-permissions.ts",
      "server/connectors/composio/status.ts",
    ],
  },
  ConnectedAccount: {
    status: ["server/connectors/composio/status.ts", "server/connectors/direct/store.ts"],
    readRevision: ["server/connectors/connection-permissions.ts"],
  },
  // server/schedules/store.ts makes the one save of a ZIP import. Everything it brings in was turned off or paused before.
  UserState: {
    // Replacing the list or a row in it changes every permission of a connection at once.
    connections: ["server/connectors/connection-permissions.ts"],
    today: ["server/today/store.ts", "server/store/profile-restore.ts", "server/schedules/store.ts"],
    savedSkills: ["server/saved-skills/store.ts", "server/store/profile-restore.ts", "server/schedules/store.ts"],
    jobs: ["server/jobs/store.ts", "server/store/profile-restore.ts"],
    triggers: ["server/triggers/store.ts", "server/store/profile-restore.ts", "server/schedules/store.ts"],
    enabledExtensions: ["server/core/plugins.ts"],
    pluginSettings: ["server/core/plugins.ts"],
    folders: ["server/files/grants.ts"],
    otherApps: ["server/connectors/access.ts"],
    mcpServers: ["server/connectors/mcp.ts"],
    schedules: ["server/store/profile-restore.ts", "server/schedules/store.ts"],
    checkRetainedAccounts: ["server/connectors/connection-permissions.ts"],
    checkRetainedConnectors: ["server/connectors/connection-permissions.ts"],
    composioSignOutPending: ["server/connectors/composio/oauth.ts"],
    disclosureEvidence: ["server/store/profile-restore.ts", "server/today/store.ts", "server/engine/session.ts", "server/routes/chats.ts", "server/schedules/runner.ts", "server/schedules/store.ts", "server/tiles/update.ts"],
    tileEvidence: ["server/store/profile-restore.ts", "server/tiles/store.ts", "server/schedules/store.ts"],
    scheduleEvidence: ["server/store/profile-restore.ts", "server/schedules/store.ts"],
    webPermissionLabels: ["server/store/web-permissions.ts"],
  },
  Settings: {
    scheduledConnectors: ["server/schedules/connectors.ts"],
    scheduledReads: ["server/schedules/connectors.ts"],
    modelDisclosure: ["server/store/model-context.ts"],
    modelDisclosureProvider: ["server/store/model-context.ts"],
    otherModelPermissions: ["server/store/model-context.ts"],
    defaultModel: ["server/routes/providers.ts", "server/routes/settings.ts"],
    backgroundModel: ["server/routes/settings.ts"],
    voice: ["server/voice/index.ts", "server/voice/elevenlabs.ts"],
    experimental: ["server/core/plugins.ts"],
    browserSitePermissions: ["server/store/browser-sites.ts"],
    webPermissions: ["server/store/web-permissions.ts"],
    webDisclosure: ["server/store/web-permissions.ts"],
    composioDisclosure: ["server/connectors/composio/policy.ts"],
    webRules: ["server/store/web-permissions.ts"],
    removedConnectorWebRules: ["server/store/web-permissions.ts"],
    // A restore only ever turns memory off, keeps local models only, or brings back a daily limit (server/store/preferences.ts).
    memoryEnabled: ["server/routes/settings.ts", "server/store/profile-restore.ts"],
    routing: ["server/routes/settings.ts", "server/store/profile-restore.ts"],
    automationBudget: ["server/routes/settings.ts", "server/engine/budget.ts", "server/store/profile-restore.ts"],
    memorySearch: ["server/memory/search.ts"],
    notes: ["server/notes/store.ts"],
  },
  Memory: {
    pinned: ["server/memory/store.ts"],
    always: ["server/memory/store.ts"],
  },
  Chat: {
    browserTypingAllowed: ["server/store/browser-sites.ts"],
    browserTypingRevision: ["server/store/browser-sites.ts"],
    readGrants: ["server/connectors/plugin-consent.ts", "server/connectors/health-consent.ts", "server/connectors/read-policy.ts", "server/engine/session.ts"],
    readGrantRevisions: ["server/connectors/health-consent.ts", "server/connectors/read-policy.ts"],
    privateSources: ["server/engine/session.ts"],
    modelMetadataSources: ["server/engine/session.ts"],
    untrustedContentRead: ["server/engine/session.ts"],
  },
  ScheduledTask: {
    enabled: ["server/schedules/store.ts", "server/schedules/runner.ts", "server/routes/projects.ts"],
    needsImportReview: ["server/schedules/store.ts"],
    needsProjectSelection: ["server/schedules/store.ts", "server/routes/projects.ts"],
    approvedUrls: ["server/schedules/store.ts"],
    externalUntrustedRead: ["server/schedules/store.ts"],
  },
  OtherApp: {
    access: ["server/connectors/access.ts"],
    disclosurePolicy: ["server/connectors/access.ts"],
  },
  CustomMcpServer: Object.fromEntries(
    ["enabled", "access", "disclosurePolicy", "disclosureTrustEnrollment", "credentialCleanupPending", "guestStdio"].map(
      (k) => [k, ["server/connectors/mcp.ts"]],
    ),
  ),
  FolderGrant: {
    writePolicy: ["server/files/grants.ts"],
    mode: ["server/files/grants.ts"],
    scheduledPolicy: ["server/files/grants.ts"],
    requiresReauthorization: ["server/files/grants.ts"],
  },
};

/**
 * Benign or read-only metadata properties whose names match the permission-schema heuristic
 * (explicitly audited as non-policy metadata or created-once structural IDs).
 */
const NON_PERMISSION_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  ConnectedAccount: new Set(["providerAliases"]),
  Connection: new Set(["reviewActions"]),
  Chat: new Set(["scheduleApprovedUrls"]),
  Memory: new Set(["scope"]),
};

/** Permission-owner modules responsible for revoking/updating types guarded by `permissionRevision()`. */
const REQUIRED_INVALIDATION_OWNERS = new Set([
  "server/connectors/access.ts",
  "server/connectors/composio/policy.ts",
  "server/connectors/connection-permissions.ts",
  "server/connectors/health-consent.ts",
  "server/connectors/mcp.ts",
  "server/connectors/read-policy.ts",
  "server/core/plugins.ts",
  "server/files/grants.ts",
  "server/memory/store.ts",
  "server/schedules/store.ts",
  "server/today/store.ts",
  "server/store/model-context.ts",
  "server/store/browser-sites.ts",
  "server/store/web-permissions.ts",
  "server/voice/elevenlabs.ts",
  "server/voice/index.ts",
]);

const ALLOWED_SAVE_PERMISSIONS_FILES = new Set([
  "server/store/db.ts",
  "server/store/permission-commit.ts",
  "server/connectors/connection-permissions.ts",
]);

const PERMISSION_FIELD_RE = /(Policy|Access|Grant|Permission|Disabled|Enabled|Trust|Enrollment|Revision|Approved|Evidence|Scope|Reauth)/i;
const ARRAY_MUTATORS = new Set(["push", "pop", "splice", "shift", "unshift", "sort", "reverse", "fill", "copyWithin"]);

export function checkPermissionOwnershipInProgram(
  program: Project["program"],
  checker: Project["checker"],
  normalizeRel: (filePath: string) => string,
): { violations: OwnershipViolation[]; resolvedFields: Set<string> } {
  const violations: OwnershipViolation[] = [];
  const resolvedFields = new Set<string>();
  const trackedFields = new Set(Object.values(PERMISSION_OWNERS).flatMap((group) => Object.keys(group)));
  const invalidationCalls = new Map<string, number>();
  const seenFiles = new Set<string>();

  for (const filename of program.getSourceFileNames()) {
    const relPath = normalizeRel(filename);
    if (!/^(server|plugins|shared\/types)\//.test(relPath) || filename.endsWith(".d.ts")) continue;
    const sf = program.getSourceFile(filename);
    if (!sf) continue;
    seenFiles.add(relPath);

    // 1. Schema-discovery guard over tracked interface/type declarations.
    if (relPath === "server/store/db.ts" || relPath.startsWith('shared/types/')) {
      const scanDecl = (node: ts.Node) => {
        if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
          const typeName = node.name.text;
          const registered = PERMISSION_OWNERS[typeName];
          if (registered) {
            const sym = checker.getSymbolAtLocation(node.name);
            const declType = sym ? checker.getDeclaredTypeOfSymbol(sym) : undefined;
            if (declType) {
              for (const prop of checker.getPropertiesOfType(declType)) {
                const field = prop.name;
                if (
                  PERMISSION_FIELD_RE.test(field) &&
                  !Object.hasOwn(registered, field) &&
                  !NON_PERMISSION_FIELDS[typeName]?.has(field)
                ) {
                  const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
                  violations.push({
                    rule: "permission-schema-guard",
                    file: relPath,
                    line,
                    message: `${typeName}.${field} looks like a permission/security field and must be registered in PERMISSION_OWNERS (scripts/permission-ownership-check.ts).`,
                  });
                }
              }
            }
          }
        }
        node.forEachChild(scanDecl);
      };
      scanDecl(sf);
    }

    if (!/^(server|plugins)\//.test(relPath) || relPath === "server/store/db.ts") continue;

    const recordWrite = (target: ts.Expression, field: string) => {
      if (!trackedFields.has(field)) return;
      const type = checker.getTypeAtLocation(target);
      if (!type) return;
      const parts = type.isUnionType() ? type.getTypes() : [type];
      for (const part of parts) {
        const typeName = part.getSymbol()?.name ?? "";
        const allowed = PERMISSION_OWNERS[typeName]?.[field];
        if (!allowed) continue;
        resolvedFields.add(`${typeName}.${field}`);
        if (!allowed.includes(relPath)) {
          const line = sf.getLineAndCharacterOfPosition(target.getStart()).line + 1;
          violations.push({
            rule: "permission-ownership",
            file: relPath,
            line,
            message: `${relPath}:${line} writes protected field ${typeName}.${field} outside its registered owner(s).`,
          });
        }
      }
    };

    const checkWriteTarget = (expr: ts.Expression) => {
      if (ts.isPropertyAccessExpression(expr)) {
        recordWrite(expr.expression, expr.name.text);
        checkWriteTarget(expr.expression);
      } else if (ts.isElementAccessExpression(expr)) {
        if (ts.isStringLiteral(expr.argumentExpression)) {
          recordWrite(expr.expression, expr.argumentExpression.text);
        }
        checkWriteTarget(expr.expression);
      }
    };

    const visit = (node: ts.Node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        checkWriteTarget(node.left);
      }
      if (ts.isDeleteExpression(node)) {
        checkWriteTarget(node.expression);
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (ts.isPropertyAccessExpression(callee) && ARRAY_MUTATORS.has(callee.name.text)) {
          checkWriteTarget(callee.expression);
        }
        if (ts.isIdentifier(callee) && callee.text === "savePermissions" && !ALLOWED_SAVE_PERMISSIONS_FILES.has(relPath)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          violations.push({
            rule: "no-raw-save-permissions",
            file: relPath,
            line,
            message: `Direct savePermissions() call outside permission-commit owner; use commitPermission().`,
          });
        }
        if (ts.isIdentifier(callee) && callee.text === "invalidatePendingSends") {
          invalidationCalls.set(relPath, (invalidationCalls.get(relPath) ?? 0) + 1);
        }
        if (
          (ts.isIdentifier(callee) && ["commitPermission", "commitPermissionChange"].includes(callee.text)) ||
          (ts.isPropertyAccessExpression(callee) && callee.name.text === "assign" && callee.expression.getText(sf) === "Object")
        ) {
          const [target, ...updates] = node.arguments;
          if (target) {
            checkWriteTarget(target);
            for (const update of updates) {
              const updateType = checker.getTypeAtLocation(update);
              if (!updateType) continue;
              for (const field of checker.getPropertiesOfType(updateType)) {
                recordWrite(target, field.name);
              }
            }
          }
        }
      }
      node.forEachChild(visit);
    };
    visit(sf);
  }

  for (const ownerFile of REQUIRED_INVALIDATION_OWNERS) {
    if (!seenFiles.has(ownerFile)) continue;
    if (!invalidationCalls.has(ownerFile)) {
      violations.push({
        rule: "permission-revocation-invalidation",
        file: ownerFile,
        message: `Permission owner "${ownerFile}" must call invalidatePendingSends() on revocations/modifications.`,
      });
    }
  }

  if (seenFiles.has("server/connectors/connection-permissions.ts")) {
    for (const [typeName, group] of Object.entries(PERMISSION_OWNERS)) {
      for (const field of Object.keys(group)) {
        if (typeName === "Connection" || typeName === "Settings" || typeName === "Memory" || typeName === "OtherApp" || typeName === "FolderGrant") {
          if (!resolvedFields.has(`${typeName}.${field}`)) {
            violations.push({
              rule: "permission-ownership",
              file: "scripts/permission-ownership-check.ts",
              message: `Registered permission field "${typeName}.${field}" was not resolved in TypeScript AST (stale rule or missing type check).`,
            });
          }
        }
      }
    }
  }

  return { violations, resolvedFields };
}

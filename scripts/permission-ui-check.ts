import * as ts from "typescript/ast";
import type { InvariantViolation } from "./check-invariants.ts";

// Reuse the editor from other screens. The explicit secondary entry points below
// edit a different scope (e.g. scheduled vs chat) or share a policy control.
const connections = "src/features/connections/";
const details = connections + "ConnectionDetailsModal.tsx";
const exceptions = connections + "SensitiveChanges.tsx";
const scheduled = connections + "ScheduledAccessCard.tsx";
const health = connections + "HealthPermissionsControl.tsx";
const web = connections + "WebPermissionSettings.tsx";
const other = connections + "OtherAppSetupDialog.tsx";
const mcp = "src/features/settings/sections/CustomMcpSection.tsx";
const editors: Readonly<Record<string, readonly string[]>> = {
  decide: ["src/lib/disclosureDecision.ts", "src/features/chat/Parts.tsx"],
  decideDispatch: ["src/features/chat/DispatchPermissions.tsx"],
  revokeAccountRead: [details],
  setAccess: [details],
  setReadPolicy: [details],
  setAttachmentStorage: [details],
  setDisclosurePolicy: [details],
  setStanding: [exceptions],
  setSensitiveChanges: [exceptions],
  setOtherApp: [other, connections + "OtherAppsSection.tsx"],
  setScheduledConnector: [scheduled, health, other],
  setHealthReadPolicy: [health, scheduled],
  setComposioDisclosurePolicy: [connections + "ComposioAccount.tsx", scheduled],
  configureWebPermission: [web],
  setWebDisclosurePolicy: [web],
  configureWebPolicy: [connections + "WebPolicies.tsx"],
  forgetSavedWebPermissions: ["src/features/settings/sections/PrivacySection.tsx"],
  patchFolder: ["src/features/folders/FolderShare.tsx", "src/features/notes/NotesPreference.tsx", scheduled],
  createMcpServer: [mcp],
  updateMcpServer: [mcp],
  saveSkill: ["src/features/skills/SkillReview.tsx"],
  switchSkill: ["src/features/skills/YourSkills.tsx"],
};

/** Voice mode can use every control that isn't marked. A permission is only ever changed with a press on the screen. */
const byHand = new Set([
  ...Object.values(editors).flat().filter(file => file.endsWith(".tsx")),
  connections + "DisclosurePolicyControl.tsx", connections + "PluginReadPermissionsControl.tsx", connections + "ScheduledPermission.tsx",
  connections + "ModelContextPermissions.tsx", connections + "ConnectDialog.tsx", connections + "EnableConnectionDialog.tsx",
  "src/features/chat/DispatchPermissions.tsx", "src/features/settings/SavedPermissions.tsx", "src/features/pages/PageSources.tsx",
  "src/features/today/TodaySettings.tsx", "src/features/skills/ElevenLabsPluginSettings.tsx", "src/lib/pluginUi.tsx",
]);
/** A settings page is closed to voice unless it says otherwise, and these never may. */
const closedSections = new Set(["PrivacySection.tsx", "AdvancedSection.tsx", "BrowserSection.tsx", "ExperimentalSection.tsx"].map(name => "src/features/settings/sections/" + name));

function unwrap(expr: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr)) expr = expr.expression;
  return expr;
}

function negative(expr: ts.Node): expr is ts.PrefixUnaryExpression {
  return ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken;
}

function requestsReview(value: ts.Expression): boolean {
  const expr = unwrap(value);
  if (negative(expr)) return !negative(unwrap(expr.operand));
  if (ts.isBinaryExpression(expr)) {
    if (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return requestsReview(expr.right);
    if (expr.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
      const right = unwrap(expr.right);
      return right.kind === ts.SyntaxKind.FalseKeyword || (ts.isStringLiteral(right) && ["ask", "each", "block", "off"].includes(right.text));
    }
  }
  const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : "";
  return /^(ask|askFirst|askMeFirst|askBeforeChanges|review|reviewRequired|needsReview|requires?Review|requires?Approval|fullControlCommitGate)$/.test(name);
}

function invertsParameter(handler: ts.Expression) {
  if (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler)) return false;
  const name = handler.parameters[0]?.name;
  if (!name || !ts.isIdentifier(name)) return false;
  const parameter = name.text;
  function visit(n: ts.Node): boolean {
    if (negative(n) && (ts.isCallExpression(n.parent) || ts.isPropertyAssignment(n.parent))) {
      const arg = unwrap(n.operand);
      if (ts.isIdentifier(arg) && arg.text === parameter) return true;
    }
    return !!n.forEachChild(child => visit(child) || undefined);
  }
  return visit(handler.body);
}

const host = "server/broker/host-permissions.ts";
const recovery = "server/broker/browser-sessions.ts";
const service = "server/broker/service.ts";
const enrollment = new Set(["setFolder", "reconnectFolder", "driveAccess", "allowBrowse", "setCapabilities", "confirmOnce"]);
const promptOwners: Readonly<Record<string, readonly string[]>> = {
  confirmOnHostPrompt: [host, recovery],
  confirmOnHost: [host],
  hostPromptCommand: [host],
  runPromptCommand: [host],
  hostConfirmBridge: [host],
  setHostConfirmBridge: [host, service],
  confirmHostPermission: [service],
  confirmHost: [recovery],
  requestConfirmation: [host],
  confirmTransaction: [host, "server/broker/transaction.ts"],
  confirmDesktop: [host, "server/broker/desktop-authority.ts"],
  confirmAutostart: [host, "server/broker/autostart.ts", "server/broker/rpc/desktop.ts"],
  confirmUpdate: [host, "server/broker/update-check.ts", service],
  confirmOnce: [host],
  reviewOnce: [service, "server/broker/grants.ts"],
  reviewAction: [host, service],
};

function enclosingMethod(node: ts.Node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isMethodDeclaration(p) || ts.isFunctionDeclaration(p)) return p.name?.getText();
  }
}

// Work outside the chat may only run on a model Settings shows. One module decides which.
const backgroundModelOwners: Readonly<Record<string, readonly string[]>> = {
  backgroundModelTier: ["server/engine/background-model.ts", "server/routes/settings.ts", "server/store/seed.ts", "server/today/tools.ts"],
  backgroundModel: ["server/engine/background-model.ts", "server/routes/settings.ts"],
};

/** An internal id such as "model-provider" or "send", printed as if it were words. */
function printsInternalId(node: ts.Node): boolean {
  if (!ts.isPropertyAccessExpression(node) || !["app", "kind"].includes(node.name.text) ||
      !/(?:^|\.)(?:approval|part|permission|request|stoppedFor)$/.test(node.expression.getText().replace(/[?!]$/, ""))) return false;
  let child: ts.Node = node;
  let parent = node.parent;
  while (ts.isParenthesizedExpression(parent) || (ts.isConditionalExpression(parent) && parent.condition !== child) ||
      (ts.isBinaryExpression(parent) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind) &&
        (parent.right === child || parent.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken))) {
    child = parent;
    parent = parent.parent;
  }
  if (ts.isJsxExpression(parent)) return ts.isJsxElement(parent.parent) || ts.isJsxFragment(parent.parent);
  if (!ts.isArrayLiteralExpression(parent)) return false;
  for (let call: ts.Node = parent.parent; ts.isPropertyAccessExpression(call) || ts.isCallExpression(call); call = call.parent) {
    if (ts.isPropertyAccessExpression(call) && call.name.text === "join") return true;
  }
  return false;
}

// Inspect references, including renamed imports, destructuring and bracket access.
// A signed decision may validate and commit, never start another review.
function promptViolation(node: ts.Node, file: string, committing: boolean): boolean {
  if (ts.isJsxElement(node)) {
    const tag = node.openingElement.tagName.getText();
    if ((/(?:Modal|Dialog|Dialog\.Root|dialog)$/.test(tag) || node.openingElement.attributes.properties.some(
      attr => ts.isJsxAttribute(attr) && attr.name.getText() === "role" && /dialog/.test(attr.initializer?.getText() ?? "")
    )) && /\b(?:ApprovalCard(?:Body)?|PendingPermission|PermissionReview|RememberPermission|decideDispatch|sendApproval)\b/.test(node.getText())) return true;
  }
  if (ts.isStringLiteral(node) || ts.isTemplateLiteralLikeNode(node)) {
    if (file !== host && file !== "server/broker/storage-setup.ts" &&
        /\b(?:display (?:dialog|alert)|zenity|kdialog|MessageBox\]?\.?(?:::)?Show|NSAlert)\b/i.test(node.text)) return true;
  }
  const member = ts.isPropertyAccessExpression(node) ? node.name.text :
    ts.isElementAccessExpression(node) && (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)) ? node.argumentExpression.text :
    ts.isBindingElement(node) || ts.isImportSpecifier(node) ? (node.propertyName ?? node.name)?.getText().replace(/^['"]|['"]$/g, "") :
    undefined;
  const name = member ?? (ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node.parent) ? node.text : undefined);
  if (!name) return false;
  if (Object.hasOwn(promptOwners, name) && !promptOwners[name].includes(file)) return true;
  if (member === "requestConfirmation" && !enrollment.has(enclosingMethod(node) ?? "")) return true;
  if (member === "confirmHost" && enclosingMethod(node) !== "completeHostRecovery") return true;
  if (file === host && !(ts.isFunctionDeclaration(node.parent) && node.parent.name === node)) {
    if (name === "confirmOnHost" && enclosingMethod(node) !== "requestConfirmation") return true;
    if (name === "confirmOnHostPrompt" && enclosingMethod(node) !== "confirmOnHost") return true;
    if ((name === "hostPromptCommand" || name === "runPromptCommand") && enclosingMethod(node) !== "confirmOnHostPrompt") return true;
    if (name === "hostConfirmBridge" && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) &&
        !["setHostConfirmBridge", "confirmOnHostPrompt"].includes(enclosingMethod(node) ?? "")) return true;
  }
  if (file === recovery && name === "confirmOnHostPrompt" && !ts.isImportSpecifier(node) &&
      !ts.isImportSpecifier(node.parent) && !ts.isParameterDeclaration(node.parent)) return true;
  // Two doors open a card in the vault process: a permission that can be saved, and an exact one-time review.
  if (file === "server/broker/grants.ts" && member === "ask" && !["require", "reviewOnce"].includes(enclosingMethod(node) ?? "")) return true;
  if (committing && /^(?:confirm.*|ask|prompt|require|reviewOnce|reviewAction|requestConfirmation)$/.test(name)) return true;
  if (name === "showMessageBox" || name === "showMessageBoxSync" || name === "showModal") return true;
  if (!/^(?:alert|confirm|prompt)$/.test(name)) return false;
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return name === "confirm" ? ![service, "server/broker/transaction.ts", "server/broker/rpc/vault-and-connectors.ts"].includes(file)
      : /^(?:window|globalThis|self)$/.test(node.expression.getText());
  }
  if (ts.isBindingElement(node)) {
    const source = node.parent.parent;
    return ts.isVariableDeclaration(source) && /^(?:window|globalThis|self)$/.test(source.initializer?.getText() ?? "");
  }
  return (ts.isCallExpression(node.parent) && node.parent.expression === node) ||
    (ts.isVariableDeclaration(node.parent) && node.parent.initializer === node);
}

export function permissionUiInspector(file: string, sf: ts.SourceFile, violations: InvariantViolation[]) {
  const client = file.startsWith("src/") || file.startsWith("plugins/");
  const committing = file === "server/broker/rpc/signed-actions.ts" || file === "server/broker/web-policy-owner.ts";
  // API ownership applies everywhere. Don't prescribe switch direction for unrelated UI preferences.
  const permissionSurface = file.startsWith("plugins/") ||
    /^src\/features\/(connections|settings|skills|folders|notes|schedules|setup|today)\//.test(file) ||
    /permission|consent|access/i.test(file);
  const switches = new Set(["Switch"]);
  const clients = new Set(["api"]);
  function report(node: ts.Node, message: string) {
    violations.push({ rule: "permission-ui-consistency", file, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, message });
  }
  function checkOwner(node: ts.Node, method: string) {
    if (!Object.hasOwn(editors, method) || editors[method].includes(file)) return;
    report(node, "Reuse the existing permission editor for " + method + " in " + editors[method].join(" or ") + ".");
  }
  const text = sf.getFullText();
  if (closedSections.has(file) ? /<Section\b[^>]*\bvoice=/.test(text) : byHand.has(file) && !/\bdata-hands=|\bvoice="hands"/.test(text)) {
    violations.push({ rule: "permission-ui-consistency", file, line: 1,
      message: "A permission is changed by hand only. Mark what edits it with data-hands or voice=\"hands\", so voice mode can't press it." });
  }
  return (node: ts.Node) => {
    if (promptViolation(node, file, committing)) {
      violations.push({ rule: "no-permission-popup", file, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        message: "Use a single signed inline review. Never reopen consent while committing a decision." });
    }
    if (file.startsWith("server/") && (ts.isPropertyAccessExpression(node) || ts.isBindingElement(node))) {
      const name = ts.isPropertyAccessExpression(node) ? node.name.text : (node.propertyName ?? node.name)?.getText() ?? "";
      if (Object.hasOwn(backgroundModelOwners, name) && !backgroundModelOwners[name].includes(file)) {
        report(node, "Use resolveBackgroundModel, so work outside the chat never runs on a model Settings does not show.");
      }
    }
    if (!client) return;
    if (printsInternalId(node)) report(node, "Name the app or action in words. Use sourceName or approvalServiceName for the app.");
    if (ts.isImportSpecifier(node)) {
      if (node.propertyName?.text === "Switch") switches.add(node.name.text);
      if (node.propertyName?.text === "api") clients.add(node.name.text);
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && clients.has(node.expression.text)) checkOwner(node, node.name.text);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && clients.has(node.expression.getText())) {
      checkOwner(node, node.argumentExpression.text);
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.initializer) && clients.has(node.initializer.text)) {
      if (ts.isIdentifier(node.name)) clients.add(node.name.text);
      else if (ts.isObjectBindingPattern(node.name)) {
        for (const item of node.name.elements) {
          const key = item.propertyName ?? item.name;
          if (key && (ts.isIdentifier(key) || ts.isStringLiteral(key))) checkOwner(item, key.text);
        }
      }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "decide" && clients.has(node.expression.expression.getText()) &&
        file === "src/features/chat/Parts.tsx") {
      const body = node.arguments[1];
      if (!body || !ts.isObjectLiteralExpression(body) || !body.properties.some(item => ts.isPropertyAssignment(item) &&
          item.name.getText() === "decision" && ts.isStringLiteral(item.initializer) && item.initializer.text === "dismiss")) {
        report(node, "Send approvals through sendApproval so text and voice sign the same permission scope.");
      }
    }
    if (!permissionSurface || !(ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) || !switches.has(node.tagName.getText())) return;
    for (const prop of node.attributes.properties) {
      if (!ts.isJsxAttribute(prop) || !prop.initializer || !ts.isJsxExpression(prop.initializer)) continue;
      const expr = prop.initializer.expression;
      if (!expr) continue;
      if (prop.name.getText() === "checked" && requestsReview(expr)) {
        report(prop, "A checked permission switch must allow access. Use explicit choices for an approval requirement.");
      }
      if (prop.name.getText() === "onChange" && invertsParameter(expr)) {
        report(prop, "Pass the enabled value through to the permission setter without inverting it.");
      }
    }
  };
}

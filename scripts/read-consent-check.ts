import path from "node:path";
import * as ts from "typescript/unstable/ast";
import type { PluginId } from "../shared/capabilities.ts";
import { DISCLOSURE_TRUST_OWNERS, type ReadPolicyPlugin } from "../shared/consent-registry.ts";
import { APP_IDS, type DirectAppId } from "../shared/types/policy-primitives.ts";
import type { SecurityRuleViolation } from "./security-ast-rules.ts";

// Classify every new plugin, including plugins that do not read accounts.
// A tool cannot opt out of a registered reader's gate by setting readsPrivateData to false.
type PrivateReader = "chat-policy" | "split-policy";
type Family = PrivateReader | "health" | "desktop" | "browser" | "generation";
const pluginFamilies = {
  telegram: "chat-policy", signal: "chat-policy", uber: "chat-policy", openbudget: "split-policy",
  garmin: "health", oura: "health",
  fastforward: "desktop", browser: "browser",
  music: "generation", podcast: "generation", standup: "generation", visuals: "generation",
} as const satisfies { [P in PluginId]: P extends ReadPolicyPlugin ? PrivateReader : Exclude<Family, PrivateReader> };

const hasPolicy = (family: Family): family is PrivateReader => family === "chat-policy" || family === "split-policy";

// Hosted apps all use the account planner in the batch adapter. Direct apps
// have distinct factories, so a new direct registration needs an explicit audit.
const directFactories = {
  "icloud-mail": "readyDirectMailAppTools", "yahoo-mail": "readyDirectMailAppTools", "proton-mail": "readyDirectMailAppTools",
  "icloud-calendar": "readyICloudCalendarTools", "icloud-drive": "readyICloudDriveTools",
} as const satisfies Record<DirectAppId, string>;

const pluginGate = "server/connectors/plugin-consent.ts";
const accountGate = "server/connectors/read-policy.ts";
const connectionsUi = "src/features/connections/";
const policyRegistry = "shared/consent-registry.ts";
const appRegistry = "shared/types/policy-primitives.ts";
const capabilities = "shared/capabilities.ts";
const directRegistry = "server/connectors/direct/index.ts";
const hostedRegistry = "server/connectors/composio/toolkits.ts";
const hostedAdapter = "server/connectors/composio/index.ts";
const registeredSources = new Set<string>([...APP_IDS, ...Object.keys(pluginFamilies), "composio", "mcp"]);

function unwrap(node: ts.Node): ts.Node {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

function literal(node?: ts.Node): string | undefined {
  if (!node) return;
  const value = unwrap(node);
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text;
}

function field(obj: ts.ObjectLiteralExpression, key: string): ts.Node | undefined {
  for (const p of obj.properties) {
    if (ts.isSpreadAssignment(p)) continue;
    const name = ts.isComputedPropertyName(p.name) ? literal(p.name.expression) :
      ts.isIdentifier(p.name) ? p.name.text : literal(p.name);
    if (name === key) return ts.isPropertyAssignment(p) ? unwrap(p.initializer) : p;
  }
}

function contains(node: ts.Node | undefined, match: (n: ts.Node) => boolean): boolean {
  return !!node && (match(node) || !!node.forEachChild(child => contains(child, match) || undefined));
}

function call(node: ts.Node | undefined, name: string): boolean {
  return contains(node, n => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name);
}

function method(node: ts.Node | undefined, name: string): boolean {
  return contains(node, n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === name);
}

function declaration(sf: ts.SourceFile | undefined, name: string): ts.Node | undefined {
  for (const statement of sf?.statements ?? []) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const d of statement.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return unwrap(d.initializer);
    }
  }
}

function namedImport(sf: ts.SourceFile, file: string, source: string, name: string) {
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue;
    const spec = s.moduleSpecifier.text;
    const resolved = spec.startsWith("@/") ? "src/" + spec.slice(2) : path.posix.join(path.posix.dirname(file), spec);
    if (resolved !== source && resolved !== source + ".tsx") continue;
    const bindings = s.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    return bindings.elements.find(e => (e.propertyName ?? e.name).text === name && !e.isTypeOnly)?.name.text;
  }
}

function hasSettings(sf: ts.SourceFile, tag: string, id: string, family: PrivateReader | "health" | "account") {
  return contains(sf, n => {
    if (!(ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) || n.tagName.getText() !== tag) return false;
    const prop = (key: string) => n.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === key);
    if (family === "health") return literal(prop("provider")?.initializer) === id && !!prop("readPolicy") && !!prop("onPolicyChange");
    const value = prop("value")?.initializer;
    if (!value || !prop("onChange")?.initializer) return false;
    const perChat = prop("perChat");
    if (family === "account" && !method(prop("onChange"), "setReadPolicy")) return false;
    if (family === "chat-policy" || family === "account") {
      return !!perChat && (!perChat.initializer || contains(perChat.initializer, x => x.kind === ts.SyntaxKind.TrueKeyword)) &&
        contains(value, x => ts.isPropertyAccessExpression(x) && x.name.text === "readPolicy");
    }
    // Split policies must iterate the canonical scopes, not just the first one.
    let parent = n.parent;
    while (parent && !ts.isCallExpression(parent)) parent = parent.parent;
    if (perChat || !parent || !ts.isPropertyAccessExpression(parent.expression) || parent.expression.name.text !== "map") return false;
    const list = parent.expression.expression;
    const source = ts.isIdentifier(list) ? declaration(sf, list.text) : list;
    return !!source && ts.isPropertyAccessExpression(source) && source.name.text === id &&
      ts.isIdentifier(source.expression) && source.expression.text === "PLUGIN_READ_POLICIES" && contains(value, ts.isElementAccessExpression);
  });
}

// Follow actual return values, including local review helpers. Calling the
// planner and discarding its decision or allowing a side branch is a bypass.
function returnsReview(node: ts.Node | undefined, locals: Map<string, ts.Node>, isGate: (value: ts.Node) => boolean): boolean {
  let gated = false;
  const seen = new Set<ts.Node>();
  function valid(n: ts.Node): boolean {
    const value = unwrap(n);
    if (ts.isConditionalExpression(value)) return valid(value.whenTrue) && valid(value.whenFalse);
    if (isGate(value)) {
      gated = true;
      return true;
    }
    if (ts.isObjectLiteralExpression(value)) return literal(field(value, "outcome")) === "refuse";
    if (ts.isCallExpression(value) && ts.isIdentifier(value.expression)) {
      const helper = locals.get(value.expression.text);
      return !!helper && valid(helper);
    }
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isMethodDeclaration(value)) {
      return !!value.body && valid(value.body);
    }
    if (!ts.isBlock(value) || seen.has(value)) return false;
    seen.add(value);
    const results: ts.Expression[] = [];
    const collect = (child: ts.Node) => {
      if (ts.isFunctionLikeDeclaration(child)) return;
      if (ts.isReturnStatement(child) && child.expression) results.push(child.expression);
      else child.forEachChild(collect);
    };
    value.forEachChild(collect);
    return results.length > 0 && results.every(valid);
  }
  return !!node && valid(node) && gated;
}

function returnsPluginGate(node: ts.Node | undefined, gate: string, locals: Map<string, ts.Node>, sf: ts.SourceFile, id: string, family: PrivateReader): boolean {
  return returnsReview(node, locals, value => {
    if (!ts.isCallExpression(value) || !ts.isIdentifier(value.expression) || value.expression.text !== gate) return false;
    const owner = value.arguments[1];
    if (!owner || literal(ts.isIdentifier(owner) ? declaration(sf, owner.text) : owner) !== id) return false;
    return family !== "split-policy" || call(value.arguments[3], "openBudgetPolicyKey");
  });
}

function present(node: ts.Node | undefined) {
  return !!node && node.kind !== ts.SyntaxKind.NullKeyword && node.getText() !== "undefined";
}

function asksRideOnce(value: ts.Node): boolean {
  if (!ts.isObjectLiteralExpression(value) || value.properties.some(ts.isSpreadAssignment) ||
      literal(field(value, "outcome")) !== "ask") return false;
  const request = field(value, "request");
  return !!request && ts.isObjectLiteralExpression(request) && !request.properties.some(ts.isSpreadAssignment) &&
    field(request, "noAlways")?.kind === ts.SyntaxKind.TrueKeyword &&
    literal(field(request, "detailsFormat")) === "json" &&
    present(field(request, "details")) && present(field(request, "signedReview")) &&
    literal(field(request, "oneTimeReason")) === "ungrantable-action";
}

export function createReadConsentAudit(violations: SecurityRuleViolation[]) {
  const files = new Map<string, ts.SourceFile>();
  const readers = new Set<string>();
  const web = new Set<string>();
  let hostedPlanner = false;

  function report(file: string, message: string, node?: ts.Node) {
    const sf = files.get(file);
    const line = sf && node ? sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 : undefined;
    violations.push({ rule: "read-consent-contract", file, line, message });
  }

  function inspectCard(file: string, obj: ts.ObjectLiteralExpression) {
    if (file === accountGate || file === pluginGate || !(file.startsWith("plugins/") || file.startsWith("server/connectors/") || file.startsWith("server/tools/"))) return;
    // A desktop receiver prompt selects which chat will handle an existing review.
    const reason = literal(field(obj, "reason"));
    const chooseChat = file === "plugins/fastforward/client-state.tsx" && reason === "desktop-receiver";
    if (field(obj, "readDuration") || field(obj, "pluginReadTarget") ||
        (literal(field(obj, "kind")) === "read" && reason !== "read-disclosure" && !chooseChat) ||
        contains(field(obj, "oneTimeReason"), n => literal(n) === "account-read-policy")) {
      report(file, "Do not construct one-off account read cards. Use accountReads or reviewPluginRead so Settings and reusable consent remain available.", obj);
    }
  }

  function inspectTool(file: string, obj: ts.ObjectLiteralExpression, locals: Map<string, ts.Node>) {
    const sf = files.get(file)!;
    const name = field(obj, "name");
    const tool = literal(name);
    const review = field(obj, "review");
    const reads = field(obj, "accountReads");
    const isPublic = field(obj, "readsPrivateData")?.kind === ts.SyntaxKind.FalseKeyword;
    const fail = (message: string) => report(file, message, obj);
    const id = file.startsWith("plugins/") ? file.split("/")[1] : undefined;
    if (id) {
      const family = Object.hasOwn(pluginFamilies, id) ? pluginFamilies[id as PluginId] : undefined;
      if (!family) return fail("Classify plugin " + id + " in pluginFamilies before exposing any tools.");
      if (hasPolicy(family)) {
        // The Telegram reply tool only sends a response in an existing owner chat.
        if (file === "plugins/telegram/chat.ts" && tool === "telegram_owner_reply" && isPublic && review) return;
        const app = field(obj, "app");
        if (!app || literal(ts.isIdentifier(app) ? declaration(sf, app.text) : app) !== id) fail("Bind ToolSpec.app to its own read policy plugin.");
        const identity = field(obj, "targetIdentity");
        // Only these two tools spend a previously reviewed preview. Looking up
        // a ride, a fare or an account still requires the private read gate.
        if (file === "plugins/uber/actions.ts" && (tool === "uber_book" || tool === "uber_cancel")) {
          if (!isPublic || reads || !present(identity) || obj.properties.some(ts.isSpreadAssignment) || !returnsReview(review, locals, asksRideOnce)) {
            fail("Uber booking and cancellation must bind targetIdentity, require signed one-time approval and perform no private lookup.");
          }
          return;
        }
        const gate = namedImport(sf, file, pluginGate, "reviewPluginRead");
        if (!gate || !returnsPluginGate(review, gate, locals, sf, id, family)) fail("Private plugin ToolSpec.review must return reviewPluginRead for its own plugin and scope or refuse.");
        if (field(obj, "readsPrivateData")?.kind !== ts.SyntaxKind.TrueKeyword || !present(identity)) {
          fail("A policy plugin read must declare readsPrivateData: true and targetIdentity.");
        }
        readers.add(id);
      } else if (family === "health") {
        const gate = namedImport(sf, file, "server/connectors/health-consent.ts", "withHealthGate");
        let ancestor: ts.Node | undefined = obj.parent;
        while (ancestor && !ts.isCallExpression(ancestor)) ancestor = ancestor.parent;
        if (!ancestor || !ts.isIdentifier(ancestor.expression) || ancestor.expression.text !== gate || literal(ancestor.arguments[0]) !== id || isPublic) {
          fail("Health tools must be wrapped in withHealthGate for their own provider.");
        }
        readers.add(id);
      } else if (family === "desktop") {
        // Window discovery is constrained by the outer desktop guard. All other tools have an inner review.
        if (!review && !(file === "plugins/fastforward/tools/read-tools.ts" && tool === "desktop_list_windows")) fail("Desktop tools require a review inside applyComputerUseGuard.");
        if (file === "plugins/fastforward/tools/read-tools.ts" && tool !== "desktop_list_windows" && !call(review, "reviewRead")) fail("Desktop observations must use reviewRead.");
      } else if (family === "browser") {
        // Uploads read only specifically selected local files and always require a per-batch review.
        if (!review || (!isPublic && !(file === "plugins/browser/upload.ts" && tool === "browser_upload" && contains(review, n => literal(n) === "browser-upload")))) {
          fail("Browser tools need a review and may not introduce an unclassified private read.");
        }
      } else {
        if (!isPublic) fail("Generation plugins must explicitly declare readsPrivateData: false or register a private read policy.");
        // A generator can send a private script without reading an account.
        const outbound = field(obj, "outboundDisclosure");
        if (present(outbound) || field(obj, "live")?.kind === ts.SyntaxKind.TrueKeyword) {
          if (!Object.hasOwn(DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints, id)) {
            fail("Register a disclosure revocation route for this external generation plugin.");
          }
          if (!present(review) || !present(outbound) || !present(field(obj, "targetIdentity")) || !present(field(obj, "dispatchPolicyKey"))) {
            fail("External generation tools must bind targetIdentity and dispatchPolicyKey and declare review and outboundDisclosure.");
          }
        }
      }
      return;
    }

    if (file === "server/tools/web.ts") {
      if (tool === "web_request" && review && ts.isIdentifier(review) && review.text === "reviewWebRequest") return;
      if (!tool || literal(field(obj, "scheduledConnector")) !== tool || !call(review, "evaluateRuntimeWebAction")) fail("Web connectors must review their registered web permission scope.");
      else web.add(tool);
      return;
    }
    if (file === "server/files/tools.ts" && tool !== "files_save_artifact") {
      const hooks = Array.from(obj.properties).filter(ts.isSpreadAssignment);
      if (!hooks.some(p => method(p, "readAccountReads") || method(p, "writeAccountReads"))) fail("Folder tools must forward the adapter's account read planner.");
      return;
    }
    if (!file.startsWith("server/connectors/")) {
      const owner = literal(field(obj, "app")) ?? literal(field(obj, "pluginId"));
      if (file.startsWith("server/") && owner && registeredSources.has(owner)) fail("Keep connector ToolSpecs inside their reviewed adapter for " + owner + ".");
      return;
    }
    if (!review) fail("Every connector tool needs an explicit review.");
    if (file === "server/connectors/mcp.ts" && literal(field(obj, "app")) === "mcp") {
      if (!call(review, "reviewMcpCall") || !field(obj, "targetIdentity") || !field(obj, "dispatchPolicyKey")) fail("Unverified MCP calls require reviewMcpCall and a bound dispatch target.");
      return;
    }
    if (file === hostedAdapter && call(reads, "composioAccountReads") && call(review, "reviewFor")) {
      hostedPlanner = true;
      return;
    }
    // Catalog and app discovery inspect metadata. These uploads and SMTP send
    // tools submit a local payload without reading a destination account.
    if (file === "server/connectors/composio/catalog.ts" && tool === "connector_catalog" && isPublic) return;
    if (file === "server/connectors/composio/lookup.ts" && tool === "composio_find_app") return;
    if (file === "server/connectors/composio/files.ts" && name && ts.isConditionalExpression(name) &&
        literal(name.whenTrue) === "gmail_send_chat_attachment" && literal(name.whenFalse) === "onedrive_upload_chat_file") return;
    if (file === "server/connectors/direct/mail.ts" && name && ts.isTemplateExpression(name) &&
        name.head.text === "" && name.templateSpans.length === 1 && name.templateSpans[0]?.literal.text === "_send" && call(review, "reviewDirectAction")) return;
    if (file === "server/connectors/composio/read-files.ts" && call(reads, "plan") && field(obj, "targetIdentity")) return;
    if (!call(review, "reviewDirectAction") || !(call(reads, "directAccountReads") || call(reads, "directChangeReads"))) {
      fail("Missing connector read planner. Bind accountReads and review to the approved provider adapter.");
    }
  }

  function finish() {
    const registry = (file: string, key: string) => {
      const obj = declaration(files.get(file), key);
      return obj && ts.isObjectLiteralExpression(obj) ? obj : undefined;
    };
    const ids = (file: string, key: string) => {
      const list = declaration(files.get(file), key);
      if (!list) return [];
      if (!ts.isArrayLiteralExpression(list)) {
        report(file, key + " must statically enumerate every read policy owner.");
        return [];
      }
      return Array.from(list.elements, e => literal(e) ?? "<dynamic>");
    };
    const requireControl = (component: string, id: string) => {
      const file = connectionsUi + component + ".tsx";
      if (!contains(files.get(file), node => ts.isJsxAttribute(node) && node.name.getText() === "data-consent-control" &&
        contains(node, n => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "consentControlId" && literal(n.arguments[0]) === id))) {
        report(file, "Missing rendered Settings control for " + id + ".");
      }
    };
    const policy = registry(policyRegistry, "PLUGIN_READ_POLICIES");
    const plugins = ids(capabilities, "PLUGIN_IDS");
    for (const id of plugins) {
      if (!Object.hasOwn(pluginFamilies, id)) {
        report(capabilities, "Classify " + id + " in pluginFamilies before registering it.");
        continue;
      }
      const family = pluginFamilies[id as PluginId];
      const scopes = policy && field(policy, id);
      if (hasPolicy(family) !== !!scopes || (scopes && (!ts.isArrayLiteralExpression(scopes) || !scopes.elements.length ||
          (family === "split-policy" && new Set(Array.from(scopes.elements, literal)).size < 2)))) {
        report(policyRegistry, "PLUGIN_READ_POLICIES disagrees with the reviewed policy for " + id + ".");
      }
      if (!hasPolicy(family) && family !== "health") continue;
      if (!readers.has(id)) report("plugins/" + id + "/server.ts", "No reviewed private read ToolSpec found for " + id + ".");
      const component = hasPolicy(family) ? "PluginReadPermissionsControl" : "HealthPermissionsControl";
      const file = "plugins/" + id + "/client.tsx";
      const sf = files.get(file);
      const tag = sf && namedImport(sf, file, connectionsUi + component, component);
      if (!sf || !tag || !hasSettings(sf, tag, id, family)) {
        report(file, "Render " + component + " in " + id + " Settings.");
      }
      if (hasPolicy(family)) {
        const server = "plugins/" + id + "/server.ts";
        if (!contains(files.get(server), n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === "patch" && literal(n.arguments[0]) === "/permissions" &&
            (call(n.arguments[1], "setPluginReadPolicy") || call(n.arguments[1], "setPolicy")))) {
          report(server, "Expose a working PATCH /permissions route to change and revoke plugin reads.");
        }
        const uses = (name: string) => [...files].some(([file, source]) => {
          if (!file.startsWith("plugins/" + id + "/")) return false;
          const reference = namedImport(source, file, pluginGate, name);
          return !!reference && call(source, reference);
        });
        if (!uses("readPolicyVersion") || !uses("matchesReadVersion")) {
          report(server, "Check the Settings readVersion against the current enrollment before widening reads.");
        }
        if (!contains(sf, node => ts.isCallExpression(node) && literal(node.arguments[0]) === "PATCH" &&
            contains(node.arguments[1], child => literal(child) === "/permissions") && node.arguments[2] !== undefined &&
            ts.isObjectLiteralExpression(node.arguments[2]) && !!field(node.arguments[2], "readVersion"))) {
          report(file, "Include the displayed readVersion when changing read permissions.");
        }
        if (!uses("setPluginReadPolicy") || (family === "chat-policy" && !uses("revokePluginReads"))) {
          report(server, "Use the shared plugin read policy writer and revoke saved chat grants when disconnecting.");
        }
      }
    }
    const session = "server/engine/session.ts";
    if (plugins.some(id => hasPolicy(pluginFamilies[id as PluginId]))) {
      requireControl("PluginReadPermissionsControl", "plugin-read-auto");
      const control = connectionsUi + "PluginReadPermissionsControl.tsx";
      if (!contains(files.get(control), n => ts.isJsxAttribute(n) && n.name.getText() === "options" &&
          (contains(n, child => ts.isIdentifier(child) && child.text === "READ_POLICIES") ||
            ["each", "chat", "allow"].every(mode => contains(n, child => ts.isObjectLiteralExpression(child) && literal(field(child, "value")) === mode))))) {
        report(control, "Offer each, chat and allow through the shared read policy choices.");
      }
      if (!contains(files.get(pluginGate), n => ts.isObjectLiteralExpression(n) && literal(field(n, "kind")) === "read" && !!field(n, "pluginReadTarget"))) {
        report(pluginGate, "Plugin read review must expose the reusable pluginReadTarget.");
      }
      if (!contains(files.get(session), n => ts.isCaseClause(n) && literal(n.expression) === "plugin-read-auto" && call(n, "setPluginReadPolicy"))) {
        report(session, "Apply approved plugin-read-auto choices through setPluginReadPolicy.");
      }
      if (!call(files.get(accountGate), "pluginChatGrant")) report(accountGate, "Include plugin chat grants in the revocation path.");
    }
    if (plugins.some(id => pluginFamilies[id as PluginId] === "health")) requireControl("HealthPermissionsControl", "health-read-auto");
    if (plugins.includes("fastforward") && !call(files.get("plugins/fastforward/desktop-tools.ts"), "applyComputerUseGuard")) report("plugins/fastforward/desktop-tools.ts", "Desktop tools must use applyComputerUseGuard.");

    const direct = ids(appRegistry, "DIRECT_APP_IDS");
    const apps = ids(appRegistry, "APP_IDS");
    const providers = registry(directRegistry, "DIRECT_TOOL_PROVIDERS");
    const toolkits = registry(hostedRegistry, "TOOLKIT_BY_COMPOSIO_APP");
    for (const id of direct) {
      if (!Object.hasOwn(directFactories, id) || !providers || !call(field(providers, id), directFactories[id as DirectAppId])) {
        report(directRegistry, "Register a reviewed account-read factory for direct connector " + id + ".");
      }
    }
    for (const id of apps.filter(id => !direct.includes(id))) {
      if (!toolkits || !literal(field(toolkits, id)) || !hostedPlanner) report(hostedRegistry, "Hosted app " + id + " needs a toolkit and composioAccountReads on the batch adapter.");
    }
    if (direct.includes("icloud-drive")) {
      const file = "server/connectors/direct/icloud-drive.ts";
      if (!contains(files.get(file), n => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "buildFolderTools" &&
          !!n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0]) && call(field(n.arguments[0], "readAccountReads"), "directAccountReads") &&
          call(field(n.arguments[0], "writeAccountReads"), "directChangeReads") && call(field(n.arguments[0], "reviewRead"), "reviewDirectAction"))) {
        report(file, "iCloud Drive must attach account read and review hooks to the folder adapter.");
      }
    }
    if (apps.length) {
      const file = connectionsUi + "ConnectionDetailsModal.tsx";
      const sf = files.get(file);
      const tag = sf && namedImport(sf, file, connectionsUi + "PluginReadPermissionsControl", "ReadPolicyChoices");
      if (!sf || !tag || !hasSettings(sf, tag, "connection", "account")) {
        report(file, "Expose the account read policy in Settings through ReadPolicyChoices with per-chat support and setReadPolicy.");
      }
      requireControl("ConnectionsPage", "account-read-chat");
      if (!contains(files.get(session), n => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "planAccountReads" &&
          method(n.arguments[0], "accountReads"))) report(session, "Pass ToolSpec.accountReads to planAccountReads before dispatch.");
    }
    const builtIns = registry("shared/types/settings.ts", "BUILT_IN_CONNECTORS");
    for (const p of builtIns?.properties ?? []) {
      if (ts.isSpreadAssignment(p) || !web.has(literal(p.name) ?? p.name.getText())) report("shared/types/settings.ts", "Missing reviewed web read tool for " + p.getText() + ".", p);
    }
    const webSettings = connectionsUi + "WebPermissionSettings.tsx";
    if (builtIns && !method(files.get(webSettings), "configureWebPermission")) report(webSettings, "Web read permissions must be configurable in Settings.");
  }

  return { files, inspectCard, inspectTool, finish };
}

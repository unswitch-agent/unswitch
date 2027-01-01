import path from "node:path";
import * as ts from "typescript/ast";
import type { Project } from "typescript/sync";
import type { PluginId } from "../shared/capabilities.ts";
import { DISCLOSURE_TRUST_OWNERS, LOOKUP_DISCLOSURE_PLUGINS, type OneTimeOnlyReason, type ReadPolicyPlugin } from "../shared/consent-registry.ts";
import { APP_IDS, type DirectAppId } from "../shared/types/policy-primitives.ts";
import { isBuiltInConnector, type BUILT_IN_CONNECTORS, type BuiltInConnectorId } from "../shared/types/settings.ts";
import type { SecurityRuleViolation } from "./security-ast-rules.ts";

// Classify every new plugin, including plugins that do not read accounts.
// A tool cannot opt out of a registered reader's gate by setting readsPrivateData to false.
type PrivateReader = "chat-policy" | "split-policy";
type Family = PrivateReader | "own-data" | "health" | "desktop" | "browser" | "generation" | "channel" | "commerce";
const pluginFamilies = {
  telegram: "chat-policy", openbudget: "split-policy", telebee: "chat-policy",
  "slack-channel": "channel",
  shop: "commerce",
  garmin: "health", oura: "health",
  "hosted-apps": "own-data",
  fastforward: "desktop", "next-clicks": "desktop", browser: "browser",
  music: "generation", podcast: "generation", standup: "generation", visuals: "generation",
} as const satisfies { [P in PluginId]: P extends ReadPolicyPlugin ? PrivateReader : Exclude<Family, PrivateReader> };

const hasPolicy = (family: Family): family is PrivateReader => family === "chat-policy" || family === "split-policy";

// Hosted apps all use the account planner in the batch adapter. Direct apps
// have distinct factories, so a new direct registration needs an explicit audit.
const directFactories = {
  "imap-mail": "readyDirectMailAppTools", "caldav-calendar": "readyCalDavCalendarTools", "mac-calendar": "readyMacCalendarTools",
  "icloud-mail": "readyDirectMailAppTools", "yahoo-mail": "readyDirectMailAppTools", "proton-mail": "readyDirectMailAppTools",
  "icloud-calendar": "readyICloudCalendarTools", "icloud-drive": "readyICloudDriveTools", dropbox: "readyDropboxTools",
} as const satisfies Record<DirectAppId, string>;

const pluginGate = "server/connectors/plugin-consent.ts";
const accountGate = "server/connectors/read-policy.ts";
const connectionsUi = "src/features/connections/";
const policyRegistry = "shared/consent-registry.ts";
const cardConsentGate = "server/security/card-consent.ts";
const appRegistry = "shared/types/policy-primitives.ts";
const capabilities = "shared/capabilities.ts";
const directRegistry = "server/connectors/direct/index.ts";
const hostedRegistry = "server/connectors/composio/toolkits.ts";
const hostedAdapter = "server/connectors/composio/index.ts";
const reviewCard = "server/connectors/review-card.ts";
const directGate = "server/connectors/direct/store.ts";
const session = "server/engine/session.ts";
const savedConsents = "server/engine/remember.ts";
const browserRegistry = "shared/browser-navigation.ts";
const webTools = "server/tools/web.ts";
const webFields = /^webPermission(?:Alternatives)?$/;
const reviewedScopes = {
  web_fetch: ["domain", "page"], web_search: ["searches", "query"],
} as const satisfies typeof BUILT_IN_CONNECTORS;
const registeredSources = new Set<string>([...APP_IDS, ...Object.keys(pluginFamilies), "composio", "mcp"]);

// The read disclosure factory starts with a one-time fallback. Only these
// adapters can determine whether a single destination owns the whole request.
const lookupProducers = new Set([reviewCard, hostedAdapter, "server/connectors/composio/lookup.ts", directGate, session]);
const isAdapter = (file: string) => /^(?:plugins|server\/(?:connectors|tools))\//.test(file);
const consentField = /^(?:noAlways|oneTimeReason|readDuration|pluginReadTarget|healthReadTarget|disclosureTrustTarget)$/;

// A registered reason alone is not a license for an arbitrary connector to
// suppress the remember control. Keep exceptions at their actual policy owner.
const oneTimeOwners: Readonly<Record<string, readonly OneTimeOnlyReason[]>> = {
  [reviewCard]: ["read-disclosure"],
  [accountGate]: ["unverified-scope"],
  [hostedAdapter]: ["unverified-tool", "ungrantable-action"],
  [directGate]: ["ungrantable-action"],
  "server/connectors/composio/files.ts": ["ungrantable-action", "one-time-upload"],
  "server/connectors/mcp.ts": ["unverified-tool"],
  "server/tools/index.ts": ["memory-mutation"],
  "server/tools/web.ts": ["custom-http-request"],
  "plugins/telegram/chat.ts": ["ungrantable-action"],
  "plugins/slack-channel/chat.ts": ["ungrantable-action"],
  "plugins/telebee/tools.ts": ["ungrantable-action"],
  "plugins/telebee/inbound-chat.ts": ["ungrantable-action"],
  "plugins/shop/server.ts": ["ungrantable-action"],
  "plugins/hosted-apps/tools.ts": ["schedule-mutation"],

  "plugins/browser/review.ts": ["browser-committing-action", "browser-key", "browser-upload"],
  "plugins/browser/tools.ts": ["browser-origin-navigation", "browser-takeover"],
  "plugins/fastforward/server.ts": ["desktop-action"],
  "plugins/fastforward/desktop-review.ts": ["desktop-action"],
  "plugins/fastforward/client-state.tsx": ["desktop-action"],
  "plugins/fastforward/tools/read-tools.ts": ["desktop-action"],
  "plugins/fastforward/tools/common.ts": ["desktop-action"],
};

function unwrap(node: ts.Node): ts.Node {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

function enclosingFunction(node: ts.Node): string | undefined {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) return p.name?.getText();
  }
}

function isBatchTag(obj: ts.ObjectLiteralExpression): boolean {
  if (obj.properties.length !== 2 || literal(field(obj, "kind")) !== "read" || literal(field(obj, "reason")) !== "read-disclosure") return false;
  let node: ts.Node = obj;
  while (ts.isAsExpression(node.parent) || ts.isParenthesizedExpression(node.parent) || ts.isConditionalExpression(node.parent)) node = node.parent;
  const spread = node.parent;
  return ts.isSpreadAssignment(spread) && ts.isObjectLiteralExpression(spread.parent) &&
    !!field(spread.parent, "actionCount") && !!field(spread.parent, "noAlways");
}

// Include shorthand properties, literal aliases and every conditional arm.
function alternatives(node: ts.Node | undefined, checker: Project["checker"]): string[] {
  if (!node) return [];
  if (ts.isShorthandPropertyAssignment(node)) node = node.name;
  if (ts.isConditionalExpression(node)) {
    return [...alternatives(unwrap(node.whenTrue), checker), ...alternatives(unwrap(node.whenFalse), checker)];
  }
  const text = literal(node);
  if (text !== undefined) return [text];
  if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return [];
  const type = checker.getTypeAtLocation(node);
  if (!type) return [];
  return (type.isUnionType() ? type.getTypes() : [type]).flatMap(t => t.isStringLiteralType() ? [t.value] : []);
}

/** The same checked object must reach the card used for chat and scheduled stops. */
function hasFinalConsentGuard(method: ts.MethodDeclaration, guard: string): boolean {
  if (!method.body) return false;
  let result: string | undefined;
  let checked = false;
  for (const statement of method.body.statements) {
    if (ts.isIfStatement(statement) && result && ts.isPrefixUnaryExpression(statement.expression) &&
        statement.expression.operator === ts.SyntaxKind.ExclamationToken && ts.isIdentifier(statement.expression.operand) &&
        statement.expression.operand.text === result && contains(statement.thenStatement, ts.isReturnStatement)) checked = true;
    if (!ts.isVariableStatement(statement)) continue;
    for (const d of statement.declarationList.declarations) {
      const value = d.initializer && unwrap(d.initializer);
      if (!value) continue;
      if (ts.isCallExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === guard && ts.isIdentifier(d.name)) {
        result = d.name.text;
      }
      if (ts.isObjectLiteralExpression(value) && literal(field(value, "type")) === "approval") {
        return checked && value.properties.some(p => ts.isSpreadAssignment(p) && ts.isIdentifier(p.expression) && p.expression.text === result)
          && !field(value, "canAlways") && !field(value, "remember") && !field(value, "oneTimeReason");
      }
    }
  }
  return false;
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

/** Expand only the actual guarded DELETE mount, and only for plugins with a router. */
export function mountedLookupDisclosures(files: ReadonlyMap<string, ts.SourceFile>): readonly string[] {
  const file = "server/core/plugins.ts";
  const sf = files.get(file);
  if (!sf) return [];
  const owner = namedImport(sf, file, policyRegistry, "isLookupDisclosurePlugin");
  const mount = sf.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "mountPluginRoutes");
  if (!owner || !mount || !contains(mount, n => ts.isVariableDeclaration(n) && n.name.getText() === "prefix" &&
      n.initializer?.getText() === "`/api/plugins/${id}`")) return [];
  const guarded = contains(mount, n => {
    if (!ts.isIfStatement(n) || !ts.isCallExpression(n.expression) || n.expression.expression.getText() !== owner ||
        n.expression.arguments[0]?.getText() !== "id") return false;
    return contains(n.thenStatement, route => {
      if (!ts.isCallExpression(route) || route.expression.getText() !== "app.delete") return false;
      const [url, handler] = route.arguments;
      if (!url || !ts.isBinaryExpression(url) || url.operatorToken.kind !== ts.SyntaxKind.PlusToken ||
          url.left.getText() !== "prefix" || literal(url.right) !== "/disclosure") return false;
      return contains(handler, c => ts.isCallExpression(c) && c.expression.getText() === "setLookupDisclosure" &&
        c.arguments.length === 2 && c.arguments[0]?.getText() === "LOCAL_USER" && c.arguments[1]?.getText() === "id");
    });
  });
  if (!guarded) return [];
  return LOOKUP_DISCLOSURE_PLUGINS.filter(id =>
    contains(files.get("plugins/" + id + "/server.ts"), n => ts.isObjectLiteralExpression(n) &&
      !!field(n, "manifest") && present(field(n, "routes"))));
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
function returnsReview(node: ts.Node | undefined, locals: Map<string, ts.Node>, isGate: (value: ts.Node) => boolean,
  otherOutcomes: readonly string[] = ["refuse"]): boolean {
  let gated = false;
  const seen = new Set<ts.Node>();
  function valid(n: ts.Node): boolean {
    const value = unwrap(n);
    if (ts.isConditionalExpression(value)) return valid(value.whenTrue) && valid(value.whenFalse);
    if (isGate(value)) {
      gated = true;
      return true;
    }
    if (ts.isObjectLiteralExpression(value)) return otherOutcomes.includes(literal(field(value, "outcome")) ?? "");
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

// Follow the actual card returned by BOTH review and outboundDisclosure. A
// second, valid but unused factory must not cover up a narrower approval.
function localConstant(node: ts.Node): ts.Node | undefined {
  if (!ts.isIdentifier(node)) return node;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!ts.isBlock(parent)) continue;
    for (const s of parent.statements) {
      if (!ts.isVariableStatement(s) || !(s.declarationList.flags & ts.NodeFlags.Const)) continue;
      const match = s.declarationList.declarations.find(d => d.name.getText() === node.text);
      if (match?.initializer) return unwrap(match.initializer);
    }
  }
}

// Follow the offer that actually reaches the approval card. An unrelated policy
// lookup must not hide a second list of tool names that omits e.g. pointer actions.
function forwardsBrowserSession(engine: ts.SourceFile): boolean {
  const policy = namedImport(engine, session, browserRegistry, "browserToolPolicy");
  if (!policy) return false;
  const hardcoded = (node: ts.Node) => literal(node)?.startsWith("browser_") === true;
  const usesPolicy = (value?: ts.Node) => contains(value, n => ts.isCallExpression(n) &&
    ts.isIdentifier(n.expression) && n.expression.text === policy && n.arguments[0]?.getText() === "spec.name") &&
    !contains(value, hardcoded);
  return contains(engine, card => ts.isObjectLiteralExpression(card) && literal(field(card, "type")) === "approval" &&
    enclosingFunction(card) === "ask" && !contains(card, hardcoded) && contains(card, obj => {
      if (!ts.isObjectLiteralExpression(obj)) return false;
      const prop = field(obj, "browserSession");
      if (!prop) return false;
      const offer = localConstant(ts.isShorthandPropertyAssignment(prop) ? prop.name : prop);
      return contains(offer, n => ts.isPropertyAccessExpression(n) && n.name.text === "browserSession") &&
        !contains(offer, hardcoded) && (usesPolicy(offer) || contains(offer, n => ts.isIdentifier(n) && usesPolicy(localConstant(n))));
    }));
}

function webScopePair(obj: ts.ObjectLiteralExpression, sf: ts.SourceFile): BuiltInConnectorId | undefined {
  if (literal(field(obj, "app")) !== "web" || literal(field(obj, "kind")) !== "send" ||
      obj.properties.some(ts.isSpreadAssignment) || field(obj, "noAlways") || field(obj, "oneTimeReason")) return;
  const primary = field(obj, "webPermission");
  const wider = field(obj, "webPermissionAlternatives");
  const factory = namedImport(sf, webTools, "server/security/web-policy-ops.ts", "exactWebPermission");
  if (!primary || !ts.isCallExpression(primary) || primary.expression.getText() !== factory ||
      !wider || !ts.isArrayLiteralExpression(wider) || wider.elements.length !== 1) return;
  const scope = localConstant(unwrap(wider.elements[0]!));
  const [kind, target] = primary.arguments;
  if (!scope || !ts.isObjectLiteralExpression(scope) || scope.properties.some(ts.isSpreadAssignment) || !target) return;
  const broadKind = literal(field(scope, "kind"));
  const [searches, query] = reviewedScopes.web_search;
  const [domain, page] = reviewedScopes.web_fetch;
  if (literal(kind) === query && broadKind === searches && scope.properties.length === 1) return "web_search";
  const origin = field(scope, "value");
  if (literal(kind) === page && broadKind === domain && ts.isPropertyAccessExpression(target) &&
      target.name.text === "href" && origin && ts.isPropertyAccessExpression(origin) && origin.name.text === "origin" &&
      target.expression.getText() === origin.expression.getText()) return "web_fetch";
}

function webToolCards(tool: BuiltInConnectorId, obj: ts.ObjectLiteralExpression, sf: ts.SourceFile, locals: Map<string, ts.Node>) {
  const valid = (key: "review" | "outboundDisclosure") => returnsReview(field(obj, key), locals, result => {
    if (!ts.isObjectLiteralExpression(result) || result.properties.some(ts.isSpreadAssignment)) return false;
    if (key === "review" && literal(field(result, "outcome")) !== "ask") return false;
    return returnsReview(field(result, key === "review" ? "request" : "card"), locals,
      card => ts.isObjectLiteralExpression(card) && webScopePair(card, sf) === tool, []);
  }, key === "review" ? ["refuse", "allow"] : []);
  return valid("review") && valid("outboundDisclosure");
}

function requiresCondition(node: ts.Node, expression: string): boolean {
  const n = unwrap(node);
  return n.getText() === expression || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
    (requiresCondition(n.left, expression) || requiresCondition(n.right, expression)));
}

// Scope removal belongs to the disclosure policy. A private URL or query
// can retain only the broker-selected public destination. An already-saved
// scope may instead require the separate sensitive-data consent.
function approvedWebPatch(file: string, obj: ts.ObjectLiteralExpression): boolean {
  const primary = field(obj, "webPermission");
  const wider = field(obj, "webPermissionAlternatives");
  const cleared = primary?.getText() === "undefined" && wider?.getText() === "undefined";
  if (file === session) {
    if (enclosingFunction(obj) === "ask" && primary?.getText() === "rememberOffer.primary" &&
        wider?.getText() === "rememberOffer.alternatives") return true;
    const trust = field(obj, "disclosureTrustTarget");
    const branch = obj.parent.parent.parent;
    return !!(cleared && trust && ts.isObjectLiteralExpression(trust) && literal(field(trust, "kind")) === "web" &&
      ts.isConditionalExpression(branch) && branch.whenTrue === obj.parent.parent &&
      ts.isVariableDeclaration(branch.parent) && branch.parent.name.getText() === "webTrustEffect" &&
      requiresCondition(branch.condition, "wasAllowedByScope") && requiresCondition(branch.condition, "!staged?.verifiedRead"));
  }
  if (file !== "server/disclosure/policy.ts") return false;
  if (cleared) return enclosingFunction(obj) === "buildDisclosedRequest" && ts.isConditionalExpression(obj.parent) &&
    obj.parent.whenTrue === obj && obj.parent.condition.getText() === "stripWebPermission";
  if (enclosingFunction(obj) !== "applyDisclosureReview" ||
      !obj.properties.some(p => ts.isSpreadAssignment(p) && p.expression.getText() === "request")) return false;
  if (primary?.getText() === "request.webPermission" && !wider) return true;
  if (!primary || !wider || !ts.isArrayLiteralExpression(wider) || wider.elements.length) return false;
  const selection = localConstant(primary);
  if (!selection || !ts.isCallExpression(selection) || selection.expression.getText() !== "request.webPermissionAlternatives?.find" ||
      !contains(selection, n => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        n.right.getText() === "staged.destinationOnly")) return false;
  for (let p = obj.parent; p.parent; p = p.parent) {
    if (ts.isIfStatement(p.parent) && p.parent.thenStatement === p &&
        requiresCondition(p.parent.expression, "staged?.destinationOnly")) return true;
  }
  return false;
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

export function createReadConsentAudit(violations: SecurityRuleViolation[]) {
  const files = new Map<string, ts.SourceFile>();
  const readers = new Set<string>();
  const web = new Set<string>();
  const browserTools = new Map<string, { file: string; obj: ts.ObjectLiteralExpression }>();
  let hostedPlanner = false;

  function report(file: string, message: string, node?: ts.Node) {
    const sf = files.get(file);
    const line = sf && node ? sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 : undefined;
    violations.push({ rule: "read-consent-contract", file, line, message });
  }

  function inspectMutation(file: string, node: ts.BinaryExpression | ts.DeleteExpression | ts.CallExpression, checker: Project["checker"]) {
    if (!isAdapter(file) && !file.startsWith("server/")) return;
    if (ts.isBinaryExpression(node) && ![ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
        ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken].includes(node.operatorToken.kind)) return;
    if (ts.isCallExpression(node) && (!ts.isPropertyAccessExpression(node.expression) ||
        !/^(?:copyWithin|fill|pop|push|shift|splice|unshift)$/.test(node.expression.name.text))) return;
    const target = unwrap(ts.isBinaryExpression(node) ? node.left : node.expression);
    for (let t = target; ts.isElementAccessExpression(t) || ts.isPropertyAccessExpression(t); t = t.expression) {
      const names = ts.isPropertyAccessExpression(t) ? [t.name.text] : alternatives(unwrap(t.argumentExpression), checker);
      if (names.some(name => webFields.test(name))) {
        report(file, "Do not mutate web scope choices. Only the shared disclosure policy can restrict web reads.", node);
        return;
      }
    }
    if (!isAdapter(file)) return;
    const key = ts.isPropertyAccessExpression(target) ? target.name.text :
      ts.isElementAccessExpression(target) ? literal(target.argumentExpression) : undefined;
    if (!key) return;
    if (consentField.test(key) || ((key === "kind" || key === "reason") && ts.isBinaryExpression(node) &&
        alternatives(unwrap(node.right), checker).includes(key === "kind" ? "read" : "read-disclosure"))) {
      report(file, "Do not mutate consent fields after planning a review. Use the shared read or lookup gate.", node);
    }
  }

  function inspectUnparsed(file: string, code: string) {
    if (isAdapter(file) && /\b(?:read-disclosure|buildReadDisclosure|noAlways|oneTimeReason|readDuration|pluginReadTarget|healthReadTarget|disclosureTrustTarget|webPermission(?:Alternatives)?)\b/.test(code)) {
      report(file, "Keep read consent decisions in a TypeScript module covered by the read consent audit.");
    }
  }

  function inspectCard(file: string, obj: ts.ObjectLiteralExpression, checker: Project["checker"]) {
    const adapter = isAdapter(file);
    if (!adapter && !file.startsWith("server/")) return;
    const hasWebFields = field(obj, "webPermission") || field(obj, "webPermissionAlternatives") ||
      obj.properties.some(p => !ts.isSpreadAssignment(p) && ts.isComputedPropertyName(p.name) &&
        alternatives(unwrap(p.name.expression), checker).some(name => webFields.test(name)));
    if (hasWebFields && !(file === webTools ? webScopePair(obj, files.get(file)!) : approvedWebPatch(file, obj))) {
      report(file, "Do not replace or strip web scope choices. Keep both exact and wider scopes on the built-in web card.", obj);
    }
    const reason = field(obj, "reason");
    const reasons = file === session && reason?.getText() === "request.reason"
      ? [] : alternatives(reason, checker);
    const once = adapter ? field(obj, "oneTimeReason") : undefined;
    const exceptions = alternatives(once, checker);
    const noAlways = field(obj, "noAlways");
    const lookup = reasons.includes("read-disclosure") || exceptions.includes("read-disclosure");
    const factory = file === reviewCard && enclosingFunction(obj) === "buildReadDisclosure";
    // The batch adapter builds a discriminator fragment. The enclosing review
    // resolves either a single owner or a mixed/unverified batch exception.
    const batch = file === hostedAdapter && enclosingFunction(obj) === "hostedActionReview" && isBatchTag(obj);
    if (lookup && !factory && !batch) {
      report(file, "Do not construct read-disclosure cards by hand. Resolve the verified destination through the shared lookup gate.", obj);
    }
    if (!adapter) return;
    if (once || (noAlways && noAlways.kind !== ts.SyntaxKind.FalseKeyword)) {
      const owners: readonly string[] = oneTimeOwners[file] ?? [];
      if (!owners.length || (once && (!exceptions.length || exceptions.some(r => !owners.includes(r))))) {
        report(file, "A one-time exception must be issued by its registered policy owner. Do not override noAlways in an adapter.", obj);
      } else if (exceptions.includes("browser-committing-action") && enclosingFunction(obj) !== "actionOffer") {
        report(file, "Route browser actions through actionOffer so eligible controls retain session and site choices.", obj);
      }
    }
    // A desktop receiver prompt selects which chat will handle an existing review.
    const chooseChat = file === "plugins/fastforward/client-state.tsx" && reasons.includes("desktop-receiver");
    if (file === accountGate || file === pluginGate || factory || batch) return;
    if (field(obj, "readDuration") || field(obj, "pluginReadTarget") ||
        (field(obj, "healthReadTarget") && file !== "server/connectors/health-consent.ts") ||
        (alternatives(field(obj, "kind"), checker).includes("read") && !chooseChat) ||
        exceptions.includes("account-read-policy")) {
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
    if (tool && isBuiltInConnector(tool) && file !== webTools) return fail("Only the built-in web adapter may declare " + tool + ".");
    const id = file.startsWith("plugins/") ? file.split("/")[1] : undefined;
    if (id) {
      const family = Object.hasOwn(pluginFamilies, id) ? pluginFamilies[id as PluginId] : undefined;
      if (!family) return fail("Classify plugin " + id + " in pluginFamilies before exposing any tools.");
      if (hasPolicy(family)) {
        // The Telegram reply tool only sends a response in an existing owner chat.
        if (file === "plugins/telegram/chat.ts" && tool === "telegram_owner_reply" && isPublic && review) return;
        if (file === "plugins/telebee/inbound-chat.ts" && tool === "telebee_inbound_lookup_reply" && isPublic && review && field(obj, "outboundDisclosure")) return;
        if (file === "plugins/telebee/tools.ts" && enclosingFunction(obj) === "makeWriteTool" && isPublic && review && present(field(obj, "targetIdentity"))) return;
        const app = field(obj, "app");
        if (!app || literal(ts.isIdentifier(app) ? declaration(sf, app.text) : app) !== id) fail("Bind ToolSpec.app to its own read policy plugin.");
        const identity = field(obj, "targetIdentity");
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
        // This wrapper only watches a tool's run for a crashed tab. The tool it wraps is checked where it is declared.
        const [base, ...changed] = obj.properties;
        if (file === "plugins/browser/session-bridge.ts" && enclosingFunction(obj) === "forgetsCrashedSession" &&
            base && ts.isSpreadAssignment(base) && base.expression.getText() === "spec" &&
            changed.length === 1 && changed[0] && ts.isPropertyAssignment(changed[0]) && changed[0].name.getText() === "run") return;
        // Uploads read only specifically selected local files, through the upload rule in the policy kernel.
        if (!present(review) || (!isPublic && !(file === "plugins/browser/upload.ts" && tool === "browser_upload" && call(review, "reviewBrowserUpload")))) {
          fail("Browser tools need a review and may not introduce an unclassified private read.");
        }
        if (!tool || browserTools.has(tool) || obj.properties.some(ts.isSpreadAssignment) ||
            literal(field(obj, "app")) !== id || literal(field(obj, "pluginId")) !== id) {
          return fail("Bind each browser tool explicitly to its unique name, app and pluginId without overrides.");
        }
        browserTools.set(tool, { file, obj });
      } else if (family === "channel") {
        // Dedicated DM channel reply tool sends only to the enrolled owner DM with noAlways review.
        if (file === "plugins/slack-channel/chat.ts" && tool === "slack_channel_owner_reply" && isPublic && (review || field(obj, "outboundDisclosure"))) return;
        fail("Channel plugins may only expose a reviewed owner reply tool or register a private read policy.");
      } else if (family === "own-data") {
        // Only what the plugin itself keeps on this computer, which belongs to the tile it fills.
        if (literal(field(obj, "app")) !== "tiles" || present(field(obj, "outboundDisclosure")) || present(field(obj, "targetIdentity")) || field(obj, "readsUntrustedExternal")?.kind !== ts.SyntaxKind.FalseKeyword) {
          fail("These tools work with the plugin's own tiles only. Classify a plugin that reaches anything else as another family.");
        }
      } else if (family === "commerce") {
        if (!isPublic || field(obj, "readsUntrustedExternal")?.kind !== ts.SyntaxKind.TrueKeyword) {
          return fail("Commerce plugins must explicitly declare readsPrivateData: false and readsUntrustedExternal: true.");
        }
        const app = field(obj, "app");
        if (!app || literal(ts.isIdentifier(app) ? declaration(sf, app.text) : app) !== id) {
          fail("Bind commerce ToolSpec.app to its own plugin id.");
        }
        if (!Object.hasOwn(DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints, id)) {
          fail("Register a disclosure revocation route for this commerce plugin.");
        }
        if (field(obj, "live")?.kind !== ts.SyntaxKind.TrueKeyword || !present(field(obj, "outboundDisclosure")) ||
            !present(field(obj, "targetIdentity")) || !present(field(obj, "dispatchPolicyKey"))) {
          fail("Commerce tools must be live and declare outboundDisclosure, targetIdentity, and dispatchPolicyKey.");
        }
        if (tool && /^shop_(?:create|update)_/.test(tool) && !present(review)) {
          fail("Commerce write tools must declare an explicit review.");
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

    if (file === webTools) {
      if (tool === "web_request" && review && ts.isIdentifier(review) && review.text === "reviewWebRequest") return;
      if (!tool || !isBuiltInConnector(tool) || literal(field(obj, "scheduledConnector")) !== tool || !call(review, "evaluateRuntimeWebAction")) fail("Web connectors must review their registered web permission scope.");
      else if (!webToolCards(tool, obj, sf, locals)) fail(tool + " must offer both " + reviewedScopes[tool].join(" and ") + " in review and outboundDisclosure.");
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
        literal(name.whenTrue) === "gmail_send_chat_attachment" && ts.isConditionalExpression(name.whenFalse) &&
        literal(name.whenFalse.whenTrue) === "google_drive_upload_chat_file" &&
        literal(name.whenFalse.whenFalse) === "onedrive_upload_chat_file") return;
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
    const meta = registry(capabilities, "PLUGIN_CAPABILITY_META");
    const lookups = ids(policyRegistry, "LOOKUP_DISCLOSURE_PLUGINS");
    const owners = registry(policyRegistry, "DISCLOSURE_TRUST_OWNERS");
    const pluginOwner = owners && field(owners, "plugin");
    const endpoints = pluginOwner && ts.isObjectLiteralExpression(pluginOwner) && field(pluginOwner, "revokeEndpoints");
    for (const [file, sf] of files) {
      if (lookupProducers.has(file) || (!file.startsWith("plugins/") && !file.startsWith("server/"))) continue;
      if (contains(sf, n => (ts.isIdentifier(n) && n.text === "buildReadDisclosure") ||
          (ts.isElementAccessExpression(n) && literal(n.argumentExpression) === "buildReadDisclosure"))) {
        report(file, "Only verified lookup adapters may use buildReadDisclosure. Route reads through the registered planner.");
      }
    }
    for (const id of new Set(lookups)) {
      const family = pluginFamilies[id as PluginId];
      if (!plugins.includes(id) || (!hasPolicy(family) && family !== "health") || lookups.indexOf(id) !== lookups.lastIndexOf(id)) {
        report(policyRegistry, "LOOKUP_DISCLOSURE_PLUGINS must only list registered read providers once. Check " + id + ".");
      }
    }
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
      const capability = meta && field(meta, id);
      if (!capability || !ts.isObjectLiteralExpression(capability) || field(capability, "externalDestination")?.kind !== ts.SyntaxKind.TrueKeyword) {
        report(capabilities, "Declare externalDestination for " + id + " so its outgoing reads are checked.");
      }
      if (!lookups.includes(id)) {
        report(policyRegistry, "Register " + id + " in LOOKUP_DISCLOSURE_PLUGINS to cover lookups after read access is saved.");
      }
      const endpoint = endpoints && ts.isObjectLiteralExpression(endpoints) && field(endpoints, id);
      if (!endpoint || !ts.isArrayLiteralExpression(endpoint) || endpoint.elements.length !== 2 ||
          literal(endpoint.elements[0]) !== "DELETE" || literal(endpoint.elements[1]) !== "/plugins/" + id + "/disclosure") {
        report(policyRegistry, "Register a dedicated DELETE disclosure revocation route for " + id + " in DISCLOSURE_TRUST_OWNERS.");
      }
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
    // Both approval UIs must reach the signed gate. A runtime-only policy will
    // otherwise appear saved while the broker asks again on every operation.
    const dispatch = "server/broker/transaction.ts";
    const signed = "server/broker/rpc/signed-actions.ts";
    const serializer = "src/lib/disclosureDecision.ts";
    const broker = files.get(dispatch);
    if (broker) {
      for (const [label, branch] of [["direct", "direct"], ["composio", "composio.callTool"], ["health", "http.oura"]]) {
        const paths = contains(broker, n => (branch === "direct" ? ts.isMethodDeclaration(n) && n.name.getText() === branch :
          ts.isCaseClause(n) && literal(n.expression) === branch) && method(n, label) && method(n, "accountRead"));
        if (!paths) report(dispatch, "Use the shared accountRead scope for " + label + " dispatch.");
      }
      for (const entry of ["readDecision", "readSettings", "budgetDecision"]) {
        if (!method(files.get(signed), entry)) report(signed, "Missing signed permission handoff through " + entry + ".");
      }
      for (const entry of ["readAccess", "openBudgetRead"]) {
        if (!contains(files.get(serializer), n => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isPropertyAccessExpression(n.left) && n.left.name.text === entry)) {
          report(serializer, "Sign the reviewed " + entry + " when sending an approval.");
        }
      }
    }
    const engine = files.get(session);
    if (engine) {
      const guard = namedImport(engine, session, cardConsentGate, "resolveCardConsent");
      const guarded = guard && contains(engine, n => ts.isMethodDeclaration(n) && n.name.getText() === "ask" && hasFinalConsentGuard(n, guard));
      if (!guarded) report(session, "Resolve final approval and scheduled stop permissions with resolveCardConsent before publishing the card.");
    }
    const browser = registry(browserRegistry, "BROWSER_TOOL_POLICIES");
    if (browser && (!engine || !forwardsBrowserSession(engine))) {
      report(session, "Forward browserSession to the approval card through browserToolPolicy(spec.name) without a separate tool list.");
    }
    for (const [tool, { file, obj }] of browserTools) {
      const kind = browser && literal(field(browser, tool));
      if (!kind || !["open", "action", "typing", "key", "control", "payload"].includes(kind)) {
        report(file, "Classify " + tool + " in BROWSER_TOOL_POLICIES before exposing it.", obj);
        continue;
      }
      const pageAction = kind === "action" || kind === "typing" || kind === "key";
      if (pageAction && !present(field(obj, "targetIdentity"))) {
        report(file, tool + " must bind targetIdentity to the reviewed browser page or control.", obj);
      }
      if ((pageAction || kind === "open") &&
          (field(obj, "recheckBeforeRun")?.kind !== ts.SyntaxKind.TrueKeyword || !present(field(obj, "dispatchPolicyKey")))) {
        report(file, tool + " must recheckBeforeRun and bind dispatchPolicyKey to revocable browser permissions.", obj);
      }
      if ((kind === "typing" || kind === "open") && !present(field(obj, "outboundDisclosure"))) {
        report(file, tool + " must declare outboundDisclosure for the reviewed text or URL.", obj);
      }
    }
    for (const p of browser?.properties ?? []) {
      if (ts.isSpreadAssignment(p) || !browserTools.has(literal(p.name) ?? p.name.getText())) {
        report(browserRegistry, "Missing reviewed browser tool for " + p.getText() + ".", p);
      }
    }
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
      if (!contains(files.get(savedConsents), n => ts.isPropertyAssignment(n) && literal(n.name) === "plugin-read-auto" && call(n, "setPluginReadPolicy"))) {
        report(savedConsents, "Apply approved plugin-read-auto choices through setPluginReadPolicy.");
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
    if (builtIns) for (const [tool, kinds] of Object.entries(reviewedScopes)) {
      const declared = field(builtIns, tool);
      if (!declared || !ts.isArrayLiteralExpression(declared) || declared.elements.length !== kinds.length ||
          !kinds.every(k => declared.elements.some(e => literal(e) === k))) {
        report("shared/types/settings.ts", "Register both exact and wider web scopes for " + tool + ".");
      }
    }
    for (const p of builtIns?.properties ?? []) {
      if (ts.isSpreadAssignment(p) || !web.has(literal(p.name) ?? p.name.getText())) report("shared/types/settings.ts", "Missing reviewed web read tool for " + p.getText() + ".", p);
    }
    const webSettings = connectionsUi + "WebPermissionSettings.tsx";
    if (builtIns && !method(files.get(webSettings), "configureWebPermission")) report(webSettings, "Web read permissions must be configurable in Settings.");
  }

  return { files, inspectCard, inspectMutation, inspectUnparsed, inspectTool, finish };
}

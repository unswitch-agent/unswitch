import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KERNEL_SRC = path.join(ROOT, "rust/policy-kernel/src");
const LIB_RS = path.join(KERNEL_SRC, "lib.rs");
const WASM_ABI_RS = path.join(KERNEL_SRC, "wasm_abi.rs");
const OUT_DTS = path.join(ROOT, "server/security/policy-kernel.d.mts");
const OUT_VALIDATORS = path.join(ROOT, "server/security/policy-kernel.generated.mjs");

const SOURCE_FILES = [
  "authorization.rs",
  "browser_review.rs",
  "card_consent.rs",
  "connector_access.rs",
  "desktop_commit_gate.rs",
  "host_permissions.rs",
  "host_write.rs",
  "permission_commit.rs",
  "wasm_abi.rs",
  "web_policy.rs",
];

const INFRA_EXPORTS = new Set([
  "policy_abi_version",
  "alloc",
  "dealloc",
  "last_result_len",
]);

const BRIDGE_EXPORTS = [
  "is_private_or_reserved_ip_wasm",
  "evaluate_web_rules_wasm",
  "plan_permission_commit_wasm",
  "is_secret_file_wasm",
  "is_auto_run_or_script_wasm",
  "resolve_action_effect_wasm",
  "evaluate_builtin_connector_wasm",
  "evaluate_other_app_wasm",
  "intersect_host_permissions_wasm",
  "decide_host_write_wasm",
  "assemble_authorization_wasm",
  "current_authorization_wasm",
  "resolve_card_consent_wasm",
  "evaluate_browser_review_wasm",
  "evaluate_desktop_commit_wasm",
];

// Maps Rust type name -> exported TS type name (when exported publicly in policy-kernel.d.mts).
const TS_NAMES = {
  WebEvalInput: "WasmWebEvalInput",
  WebEvalDecision: "WasmWebEvalDecision",
  WebRuleInput: "WasmWebRuleInput",
  WebRuleScope: "WasmWebRuleScope",
  WebRuleAccess: "WasmWebRuleAccess",
  WebRuleDecision: "WasmWebRuleDecision",
  WebDenySource: "WasmWebDenySource",
  ServiceTargetInput: "WasmServiceTargetInput",
  CommitKeySpec: "WasmCommitKeySpec",
  KeyDisposition: "WasmKeyDisposition",
  CommitPlanInput: "WasmCommitPlanInput",
  CommitPlanOutput: "WasmCommitPlanOutput",
  FolderGrantMode: "WasmFolderGrantMode",
  FolderGrantSource: "WasmFolderGrantSource",
  FolderGrantInput: "WasmFolderGrant",
  ObserverPermissionsValue: "WasmObserverPermissionsValue",
  HostPermissionsValue: "WasmHostPermissionsValue",
  HostPermissionsIntersectInput: "WasmHostPermissionsIntersectInput",
  HostWritePolicy: "WasmHostWritePolicy",
  HostWriteOp: "WasmHostWriteOp",
  HostWriteInput: "WasmHostWriteInput",
  HostWriteDecision: "WasmHostWriteDecision",
  ActionKind: "WasmActionKind",
  ConnectorBackend: "WasmConnectorBackend",
  ConnStatus: "WasmConnStatus",
  ConnectorAccess: "WasmConnectorAccess",
  ParamCoverage: "WasmParamCoverage",
  AccountStatus: "WasmAccountStatus",
  PrivateContextSeen: "WasmPrivateContextSeen",
  RestrictiveOtherAccess: "WasmRestrictiveOtherAccess",
  DynamicArgEffect: "WasmDynamicArgEffect",
  OtherToolkitState: "WasmOtherToolkitState",
  SensitiveScopeInput: "WasmSensitiveScopeInput",
  AccountSpec: "WasmAccountSpec",
  StandingGrantSpec: "WasmStandingGrantSpec",
  BuiltinVerdictCore: "WasmBuiltinVerdictOutcome",
  BuiltinConnectorInput: "WasmBuiltinConnectorInput",
  BuiltinConnectorOutput: "WasmBuiltinConnectorOutput",
  OtherAppVerdictCore: "WasmOtherAppVerdictOutcome",
  OtherAppInput: "WasmOtherAppInput",
  OtherAppOutput: "WasmOtherAppOutput",
  ActionEffectInput: "WasmActionEffectInput",
  ActionEffectOutput: "WasmActionEffectOutput",
  Mode: "WasmAuthorizationMode",
  WebPermKind: "WasmWebPermKind",
  WebDestinationOnly: "WasmWebDestinationOnly",
  BrowserSitePerm: "WasmBrowserSitePerm",
  OneTimeReason: "WasmOneTimeReason",
  DisclosureTrustSpec: "WasmDisclosureTrustSpec",
  CardConsentProposal: "WasmCardConsentProposal",
  CardConsentInput: "WasmCardConsentInput",
  CardConsentDecision: "WasmCardConsentDecision",
  BrowserSessionFacts: "WasmBrowserSessionFacts",
  BrowserReviewInput: "WasmBrowserReviewInput",
  BrowserAllowGrant: "WasmBrowserAllowGrant",
  BrowserRefuseCode: "WasmBrowserRefuseCode",
  BrowserSessionOfferFlags: "WasmBrowserSessionOfferFlags",
  BrowserAskOffer: "WasmBrowserAskOffer",
  BrowserReviewDecision: "WasmBrowserReviewDecision",
  DesktopHostPlatform: "WasmDesktopHostPlatform",
  PhraseKind: "WasmPhraseKind",
  CommitActionKind: "WasmCommitActionKind",
  CommitReasonCode: "WasmCommitReasonCode",
  CommitTargetSource: "WasmCommitTargetSource",
  CommitRefuseCode: "WasmCommitRefuseCode",
  DesktopCommitInput: "WasmDesktopCommitInput",
  DesktopCommitDecision: "WasmDesktopCommitDecision",
};

// Types whose Vec<T> fields should be emitted as readonly T[] in TS declarations.
const INPUT_ONLY_STRUCTS = new Set([
  "WebEvalInput",
  "CommitPlanInput",
  "BuiltinConnectorInput",
  "HostWriteInput",
  "HostPermissionsIntersectInput",
  "OtherAppInput",
  "CardConsentProposal",
  "CardConsentInput",
  "BrowserReviewInput",
  "DesktopCommitInput",
]);

function stripComments(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '"') {
      out += ch;
      i++;
      while (i < source.length) {
        out += source[i];
        if (source[i] === "\\" && i + 1 < source.length) {
          i++;
          out += source[i];
        } else if (source[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function findMatchingBrace(text, openIdx) {
  assert.equal(text[openIdx], "{", `Expected '{' at offset ${openIdx}`);
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error(`Unmatched '{' at offset ${openIdx}`);
}

function splitTopLevelCommas(text) {
  const parts = [];
  let depthAngle = 0;
  let depthParen = 0;
  let depthBrace = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "<") depthAngle++;
    else if (ch === ">") depthAngle--;
    else if (ch === "(") depthParen++;
    else if (ch === ")") depthParen--;
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace--;
    else if (ch === "," && depthAngle === 0 && depthParen === 0 && depthBrace === 0) {
      const piece = text.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function extractLeadingAttrs(block) {
  const attrs = [];
  let rest = block.trimStart();
  while (rest.startsWith("#[")) {
    let depth = 0;
    let end = -1;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "[") depth++;
      else if (rest[i] === "]") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) throw new Error(`Unterminated attribute: ${rest.slice(0, 60)}`);
    attrs.push(rest.slice(2, end).trim());
    rest = rest.slice(end + 1).trimStart();
  }
  return { attrs, rest };
}

function parseSerdeAttrs(attrList, kind) {
  const out = {
    renameAll: null,
    tag: null,
    denyUnknownFields: false,
    default: false,
    skipSerializingIfNone: false,
  };
  for (const attr of attrList) {
    if (!attr.startsWith("serde(") || !attr.endsWith(")")) continue;
    const inner = attr.slice("serde(".length, -1);
    for (const rawItem of splitTopLevelCommas(inner)) {
      const item = rawItem.trim();
      if (item === "deny_unknown_fields" && kind === "container") {
        out.denyUnknownFields = true;
      } else if (item === "default" && kind === "field") {
        out.default = true;
      } else if (item === 'skip_serializing_if = "Option::is_none"' && kind === "field") {
        out.skipSerializingIfNone = true;
      } else {
        const renameMatch = item.match(/^rename_all\s*=\s*"([^"]+)"$/);
        const tagMatch = item.match(/^tag\s*=\s*"([^"]+)"$/);
        if (renameMatch && kind === "container") {
          const mode = renameMatch[1];
          if (mode !== "lowercase" && mode !== "kebab-case" && mode !== "snake_case") {
            throw new Error(`Unsupported serde rename_all mode: ${mode}`);
          }
          out.renameAll = mode;
        } else if (tagMatch && kind === "container") {
          out.tag = tagMatch[1];
        } else {
          throw new Error(`Unsupported serde ${kind} attribute: ${item}`);
        }
      }
    }
  }
  return out;
}

function hasSerdeDerive(attrList) {
  return attrList.some(attr => {
    const m = attr.match(/^derive\(([\s\S]*)\)$/);
    if (!m) return false;
    const names = m[1].split(",").map(s => s.trim());
    return names.includes("Serialize") || names.includes("Deserialize");
  });
}

function renameVariant(name, mode) {
  if (!mode) return name;
  if (mode === "lowercase") return name.toLowerCase();
  if (mode === "kebab-case") {
    return name
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
      .toLowerCase();
  }
  if (mode === "snake_case") {
    return name
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
      .toLowerCase();
  }
  throw new Error(`Unknown rename_all mode: ${mode}`);
}

function parseStructFields(body) {
  const fields = [];
  for (const rawField of splitTopLevelCommas(body)) {
    const { attrs, rest } = extractLeadingAttrs(rawField);
    const serde = parseSerdeAttrs(attrs, "field");
    const m = rest.match(/^(?:pub(?:\([^)]*\))?\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]+)$/);
    if (!m) {
      throw new Error(`Unsupported struct field syntax: ${rawField}`);
    }
    fields.push({ name: m[1], rustType: m[2].replace(/\s+/g, " ").trim(), serde });
  }
  return fields;
}

function parseEnumVariants(body) {
  const variants = [];
  for (const rawVar of splitTopLevelCommas(body)) {
    const { attrs, rest } = extractLeadingAttrs(rawVar);
    for (const attr of attrs) {
      if (attr.startsWith("serde(")) {
        throw new Error(`Unsupported serde variant attribute: ${attr}`);
      }
    }
    const structMatch = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*)\}$/);
    if (structMatch) {
      variants.push({
        kind: "struct",
        name: structMatch[1],
        fields: parseStructFields(structMatch[2]),
      });
      continue;
    }
    const tupleMatch = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*)\)$/);
    if (tupleMatch) {
      const args = splitTopLevelCommas(tupleMatch[2]);
      if (args.length !== 1) {
        throw new Error(`Only 1-tuple enum variants are supported: ${rawVar}`);
      }
      variants.push({
        kind: "tuple",
        name: tupleMatch[1],
        rustType: args[0].replace(/\s+/g, " ").trim(),
      });
      continue;
    }
    const unitMatch = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)$/);
    if (unitMatch) {
      variants.push({ kind: "unit", name: unitMatch[1] });
      continue;
    }
    throw new Error(`Unsupported enum variant syntax: ${rawVar}`);
  }
  return variants;
}

function parseTypesFromFile(filename) {
  const raw = fs.readFileSync(path.join(KERNEL_SRC, filename), "utf8");
  const clean = stripComments(raw);
  const parsed = new Map();
  const declRe = /(?:^|\n)[ \t]*((?:#\[[^\]]*\]\s*)+)(?:pub(?:\([^)]*\))?\s+)?(struct|enum)\s+([A-Za-z_][A-Za-z0-9_]*)(<[^>]+>)?\s*\{/g;
  let match;
  while ((match = declRe.exec(clean)) !== null) {
    const { attrs } = extractLeadingAttrs(match[1]);
    if (!hasSerdeDerive(attrs)) continue;
    const itemKind = match[2];
    const name = match[3];
    const generics = match[4] ?? "";
    const openBrace = match.index + match[0].length - 1;
    const closeBrace = findMatchingBrace(clean, openBrace);
    const body = clean.slice(openBrace + 1, closeBrace);
    const serde = parseSerdeAttrs(attrs, "container");
    if (itemKind === "struct") {
      parsed.set(name, {
        kind: "struct",
        name,
        generics,
        file: filename,
        serde,
        fields: parseStructFields(body),
      });
    } else {
      parsed.set(name, {
        kind: "enum",
        name,
        generics,
        file: filename,
        serde,
        variants: parseEnumVariants(body),
      });
    }
  }
  return parsed;
}

function parseAbiVersion() {
  const clean = stripComments(fs.readFileSync(LIB_RS, "utf8"));
  const m = clean.match(/pub\s+const\s+POLICY_ABI_VERSION\s*:\s*u32\s*=\s*(\d+)\s*;/);
  assert.ok(m, "Could not find `pub const POLICY_ABI_VERSION: u32 = ...;` in lib.rs");
  return Number(m[1]);
}

function assertWasmExportsMatch() {
  const clean = stripComments(fs.readFileSync(WASM_ABI_RS, "utf8"));
  const found = [];
  const re = /#\[no_mangle\]\s*pub\s+extern\s+"C"\s+fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    if (!INFRA_EXPORTS.has(m[1])) found.push(m[1]);
  }
  assert.deepEqual(
    [...found].sort(),
    [...BRIDGE_EXPORTS].sort(),
    "BRIDGE_EXPORTS in scripts/generate-policy-bridge.mjs does not match #[no_mangle] exports in wasm_abi.rs",
  );
}

function parseRustType(rustType) {
  const t = rustType.trim();
  if (t === "bool") return { kind: "bool" };
  if (t === "String") return { kind: "string" };
  if (t === "u32" || t === "usize" || t === "u64") return { kind: "uint", rust: t };
  if (t === "i64") return { kind: "int", rust: t };
  const optMatch = t.match(/^Option<([\s\S]+)>$/);
  if (optMatch) return { kind: "option", inner: parseRustType(optMatch[1]) };
  const vecMatch = t.match(/^Vec<([\s\S]+)>$/);
  if (vecMatch) return { kind: "vec", inner: parseRustType(vecMatch[1]) };
  // Generic authorization types carry opaque digests on the wire.
  if (t === "T") return { kind: "string" };
  if (t === "Snapshot<String>") return { kind: "named", name: "SnapshotString" };
  if (t === "AuthorizationFacts<String>") return { kind: "named", name: "FactsString" };
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) return { kind: "named", name: t };
  throw new Error(`Unsupported Rust type in policy bridge: ${rustType}`);
}

function tsTypeFor(parsedType, opts) {
  switch (parsedType.kind) {
    case "bool":
      return "boolean";
    case "string":
      return "string";
    case "uint":
    case "int":
      return "number";
    case "option": {
      const inner = tsTypeFor(parsedType.inner, opts);
      return opts.omitNull ? inner : `${inner} | null`;
    }
    case "vec": {
      const inner = tsTypeFor(parsedType.inner, { ...opts, omitNull: false });
      const needsParens = inner.includes(" | ");
      const elem = needsParens ? `(${inner})` : inner;
      return opts.readonlyVec ? `readonly ${elem}[]` : `${elem}[]`;
    }
    case "named": {
      if (parsedType.name === "SnapshotString") return "AuthorizationSnapshot";
      if (parsedType.name === "FactsString") return "AuthorizationFacts";
      const tsName = TS_NAMES[parsedType.name];
      if (!tsName) throw new Error(`Missing TS name mapping for Rust type: ${parsedType.name}`);
      return tsName;
    }
  }
}

function renderTsStruct(def) {
  const readonlyVec = INPUT_ONLY_STRUCTS.has(def.name);
  const lines = [`export interface ${TS_NAMES[def.name]} {`];
  for (const field of def.fields) {
    const parsed = parseRustType(field.rustType);
    const optional = field.serde.skipSerializingIfNone && parsed.kind === "option";
    const typeStr = tsTypeFor(parsed, { readonlyVec, omitNull: optional });
    lines.push(`  ${field.name}${optional ? "?" : ""}: ${typeStr};`);
  }
  lines.push("}");
  return lines.join("\n");
}

function renderTsEnum(def) {
  const tsName = TS_NAMES[def.name];
  const tag = def.serde.tag;
  const members = [];
  for (const v of def.variants) {
    const wire = renameVariant(v.name, def.serde.renameAll);
    const wireLit = JSON.stringify(wire);
    if (tag) {
      if (v.kind === "unit") {
        members.push(`{ ${tag}: ${wireLit} }`);
      } else if (v.kind === "struct") {
        const fields = v.fields.map(f => {
          const parsed = parseRustType(f.rustType);
          const optional = f.serde.skipSerializingIfNone && parsed.kind === "option";
          return `${f.name}${optional ? "?" : ""}: ${tsTypeFor(parsed, { readonlyVec: false, omitNull: optional })}`;
        });
        members.push(fields.length ? `{ ${tag}: ${wireLit}; ${fields.join("; ")} }` : `{ ${tag}: ${wireLit} }`);
      } else {
        throw new Error(`Internally tagged tuple variant unsupported: ${def.name}::${v.name}`);
      }
    } else if (v.kind === "unit") {
      members.push(wireLit);
    } else if (v.kind === "tuple") {
      const inner = tsTypeFor(parseRustType(v.rustType), { readonlyVec: false, omitNull: false });
      members.push(`{ ${wireLit}: ${inner} }`);
    } else {
      const fields = v.fields.map(f => {
        const parsed = parseRustType(f.rustType);
        const optional = f.serde.skipSerializingIfNone && parsed.kind === "option";
        return `${f.name}${optional ? "?" : ""}: ${tsTypeFor(parsed, { readonlyVec: false, omitNull: optional })}`;
      });
      members.push(`{ ${wireLit}: { ${fields.join("; ")} } }`);
    }
  }
  if (members.every(m => m.startsWith('"')) && members.join(" | ").length <= 100) {
    return `export type ${tsName} = ${members.join(" | ")};`;
  }
  return `export type ${tsName} =\n${members.map(m => `  | ${m}`).join("\n")};`;
}

function renderDts(types) {
  const orderedTypes = [
    "WebRuleScope",
    "WebRuleAccess",
    "WebRuleDecision",
    "WebDenySource",
    "WebRuleInput",
    "ServiceTargetInput",
    "WebEvalInput",
    "WebEvalDecision",
    "CommitKeySpec",
    "KeyDisposition",
    "CommitPlanInput",
    "CommitPlanOutput",
    "FolderGrantMode",
    "FolderGrantSource",
    "FolderGrantInput",
    "ObserverPermissionsValue",
    "HostPermissionsValue",
    "HostPermissionsIntersectInput",
    "HostWritePolicy",
    "HostWriteOp",
    "HostWriteInput",
    "HostWriteDecision",
    "ActionKind",
    "ConnectorBackend",
    "ConnStatus",
    "ConnectorAccess",
    "ParamCoverage",
    "AccountStatus",
    "PrivateContextSeen",
    "RestrictiveOtherAccess",
    "DynamicArgEffect",
    "OtherToolkitState",
    "SensitiveScopeInput",
    "AccountSpec",
    "StandingGrantSpec",
    "BuiltinVerdictCore",
    "BuiltinConnectorInput",
    "BuiltinConnectorOutput",
    "OtherAppVerdictCore",
    "OtherAppInput",
    "OtherAppOutput",
    "ActionEffectInput",
    "ActionEffectOutput",
    "Mode",
    "WebPermKind",
    "WebDestinationOnly",
    "BrowserSitePerm",
    "OneTimeReason",
    "DisclosureTrustSpec",
    "CardConsentProposal",
    "CardConsentInput",
    "CardConsentDecision",
    "BrowserSessionFacts",
    "BrowserReviewInput",
    "BrowserAllowGrant",
    "BrowserRefuseCode",
    "BrowserSessionOfferFlags",
    "BrowserAskOffer",
    "BrowserReviewDecision",
    "DesktopHostPlatform",
    "PhraseKind",
    "CommitActionKind",
    "CommitReasonCode",
    "CommitTargetSource",
    "CommitRefuseCode",
    "DesktopCommitInput",
    "DesktopCommitDecision",
  ];

  const blocks = [
    "// Generated by scripts/generate-policy-bridge.mjs from rust/policy-kernel/src/*.rs. Do not edit by hand.",
    "",
    "export function isPolicyKernelLoaded(): boolean;",
    "",
    "export function wasmIsPrivateOrReservedIp(rawIp: string): boolean;",
    "",
  ];

  const rendered = new Set();
  for (const name of orderedTypes) {
    const def = types.get(name);
    assert.ok(def, `Missing parsed Rust definition for ${name}`);
    rendered.add(name);
    blocks.push(def.kind === "struct" ? renderTsStruct(def) : renderTsEnum(def));
    blocks.push("");
  }

  for (const [name, tsName] of [["AuthorizationFacts", "AuthorizationFacts"], ["Snapshot", "AuthorizationSnapshot"]]) {
    const def = types.get(name);
    assert.ok(def && def.kind === "struct", `Missing ${name}<T> definition`);
    blocks.push([
      `export type ${tsName} = Readonly<{`,
      ...def.fields.map(field => `  ${field.name}: ${tsTypeFor(parseRustType(field.rustType), { readonlyVec: false, omitNull: false })};`),
      "}>;",
    ].join("\n"), "");
  }

  blocks.push(
    "export function wasmEvaluateWebRules(input: WasmWebEvalInput): WasmWebEvalDecision;",
    "export function wasmPlanPermissionCommit(input: WasmCommitPlanInput): WasmCommitPlanOutput;",
    "export function wasmIsSecretFile(target: string, isWin32: boolean, insideGitStorage: boolean): boolean;",
    "export function wasmIsAutoRunOrScript(target: string, isWin32: boolean): boolean;",
    "export function wasmDecideHostWrite(input: WasmHostWriteInput): WasmHostWriteDecision;",
    "export function wasmResolveActionEffect(input: WasmActionEffectInput): WasmActionEffectOutput;",
    "export function wasmEvaluateBuiltinConnector(input: WasmBuiltinConnectorInput): WasmBuiltinConnectorOutput;",
    "export function wasmEvaluateOtherApp(input: WasmOtherAppInput): WasmOtherAppOutput;",
    "export function wasmIntersectHostPermissions(input: WasmHostPermissionsIntersectInput): WasmHostPermissionsValue;",
    "export function wasmAssembleAuthorization(facts: AuthorizationFacts): AuthorizationSnapshot;",
    "export function wasmCurrentAuthorization(approved: AuthorizationSnapshot, live: AuthorizationFacts, now: number, expires: number): boolean;",
    "export function wasmResolveCardConsent(input: WasmCardConsentInput): WasmCardConsentDecision;",
    "export function wasmEvaluateBrowserReview(input: WasmBrowserReviewInput): WasmBrowserReviewDecision;",
    "export function wasmEvaluateDesktopCommit(input: WasmDesktopCommitInput): WasmDesktopCommitDecision;",
    "",
  );

  return blocks.join("\n");
}

function validatorExpr(parsedType, expr, helperSet) {
  switch (parsedType.kind) {
    case "bool":
      return `typeof ${expr} === "boolean"`;
    case "string":
      return `typeof ${expr} === "string"`;
    case "uint":
      return `(Number.isSafeInteger(${expr}) && ${expr} >= 0)`;
    case "int":
      return `Number.isSafeInteger(${expr})`;
    case "option":
      return `(${expr} === null || ${validatorExpr(parsedType.inner, expr, helperSet)})`;
    case "vec":
      return `(Array.isArray(${expr}) && ${expr}.every((item) => ${validatorExpr(parsedType.inner, "item", helperSet)}))`;
    case "named":
      helperSet.add(parsedType.name);
      return `is${parsedType.name}(${expr})`;
  }
}

function collectClosure(types, roots) {
  const visited = new Set();
  const order = [];
  function visit(name) {
    if (visited.has(name)) return;
    visited.add(name);
    const def = types.get(name);
    assert.ok(def, `Missing Rust definition for validator type: ${name}`);
    const deps = new Set();
    if (def.kind === "struct") {
      for (const f of def.fields) {
        validatorExpr(parseRustType(f.rustType), "x", deps);
      }
    } else {
      for (const v of def.variants) {
        if (v.kind === "tuple") validatorExpr(parseRustType(v.rustType), "x", deps);
        if (v.kind === "struct") {
          for (const f of v.fields) validatorExpr(parseRustType(f.rustType), "x", deps);
        }
      }
    }
    for (const dep of deps) visit(dep);
    order.push(name);
  }
  for (const r of roots) visit(r);
  return order;
}

function renderFieldChecks(fields, objExpr, helperSet) {
  const required = [];
  const allowed = [];
  const checks = [];
  for (const f of fields) {
    allowed.push(f.name);
    const parsed = parseRustType(f.rustType);
    const optional = f.serde.skipSerializingIfNone && parsed.kind === "option";
    const keyExpr = `${objExpr}[${JSON.stringify(f.name)}]`;
    if (optional) {
      checks.push(`(!Object.hasOwn(${objExpr}, ${JSON.stringify(f.name)}) || ${validatorExpr(parsed.inner, keyExpr, helperSet)})`);
    } else {
      required.push(f.name);
      checks.push(`(Object.hasOwn(${objExpr}, ${JSON.stringify(f.name)}) && ${validatorExpr(parsed, keyExpr, helperSet)})`);
    }
  }
  return { required, allowed, checks };
}

function renderValidatorFn(def, exported) {
  const prefix = exported ? "export " : "";
  const fnName = `is${def.name}`;
  const helperSet = new Set();

  if (def.kind === "struct") {
    const { allowed, checks } = renderFieldChecks(def.fields, "v", helperSet);
    const allowedExpr = allowed.length
      ? `const keys = new Set(${JSON.stringify(allowed)});\n  for (const k of Object.keys(v)) if (!keys.has(k)) return false;`
      : `if (Object.keys(v).length !== 0) return false;`;
    return [
      `${prefix}function ${fnName}(v) {`,
      `  if (!isPlainObject(v)) return false;`,
      `  ${allowedExpr}`,
      `  return ${checks.length ? checks.join(" && ") : "true"};`,
      `}`,
    ].join("\n");
  }

  const tag = def.serde.tag;
  if (tag) {
    const branches = [];
    for (const v of def.variants) {
      const wire = renameVariant(v.name, def.serde.renameAll);
      if (v.kind === "unit") {
        branches.push(`    case ${JSON.stringify(wire)}: return Object.keys(v).length === 1;`);
      } else if (v.kind === "struct") {
        const { allowed, checks } = renderFieldChecks(v.fields, "v", helperSet);
        const allowedList = [tag, ...allowed];
        branches.push(
          `    case ${JSON.stringify(wire)}: {`,
          `      const keys = new Set(${JSON.stringify(allowedList)});`,
          `      for (const k of Object.keys(v)) if (!keys.has(k)) return false;`,
          `      return ${checks.length ? checks.join(" && ") : "true"};`,
          `    }`,
        );
      } else {
        throw new Error(`Internally tagged tuple variant unsupported: ${def.name}::${v.name}`);
      }
    }
    return [
      `${prefix}function ${fnName}(v) {`,
      `  if (!isPlainObject(v) || !Object.hasOwn(v, ${JSON.stringify(tag)})) return false;`,
      `  switch (v[${JSON.stringify(tag)}]) {`,
      ...branches,
      `    default: return false;`,
      `  }`,
      `}`,
    ].join("\n");
  }

  const unitWires = [];
  const taggedBranches = [];
  for (const v of def.variants) {
    const wire = renameVariant(v.name, def.serde.renameAll);
    if (v.kind === "unit") {
      unitWires.push(wire);
    } else if (v.kind === "tuple") {
      const expr = validatorExpr(parseRustType(v.rustType), "inner", helperSet);
      taggedBranches.push(`    case ${JSON.stringify(wire)}: return ${expr};`);
    } else {
      const { allowed, checks } = renderFieldChecks(v.fields, "inner", helperSet);
      const allowedExpr = `const keys = new Set(${JSON.stringify(allowed)});\n      for (const k of Object.keys(inner)) if (!keys.has(k)) return false;`;
      taggedBranches.push(
        `    case ${JSON.stringify(wire)}: {`,
        `      if (!isPlainObject(inner)) return false;`,
        `      ${allowedExpr}`,
        `      return ${checks.length ? checks.join(" && ") : "true"};`,
        `    }`,
      );
    }
  }

  if (taggedBranches.length === 0) {
    return [
      `${prefix}function ${fnName}(v) {`,
      `  return typeof v === "string" && ${JSON.stringify(unitWires)}.includes(v);`,
      `}`,
    ].join("\n");
  }

  const lines = [`${prefix}function ${fnName}(v) {`];
  if (unitWires.length > 0) {
    lines.push(`  if (typeof v === "string") return ${JSON.stringify(unitWires)}.includes(v);`);
  }
  lines.push(
    `  if (!isPlainObject(v)) return false;`,
    `  const keys = Object.keys(v);`,
    `  if (keys.length !== 1) return false;`,
    `  const tag = keys[0];`,
    `  const inner = v[tag];`,
    `  switch (tag) {`,
    ...taggedBranches,
    `    default: return false;`,
    `  }`,
    `}`,
  );
  return lines.join("\n");
}

function renderValidators(types, abiVersion) {
  const exportedRoots = [
    "WebEvalDecision",
    "CommitPlanOutput",
    "HostWriteDecision",
    "BuiltinConnectorOutput",
    "OtherAppOutput",
    "HostPermissionsValue",
    "ActionEffectOutput",
    "Snapshot",
    "CardConsentDecision",
    "BrowserReviewDecision",
    "DesktopCommitDecision",
  ];
  const order = collectClosure(types, exportedRoots);
  const exportedSet = new Set(exportedRoots);

  const lines = [
    "// Generated by scripts/generate-policy-bridge.mjs from rust/policy-kernel/src/*.rs. Do not edit by hand.",
    "",
    `export const POLICY_ABI_VERSION = ${abiVersion};`,
    "",
    "function isPlainObject(v) {",
    '  return v !== null && typeof v === "object" && !Array.isArray(v) &&',
    "    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);",
    "}",
    "",
  ];

  for (const name of order) {
    lines.push(renderValidatorFn(types.get(name), exportedSet.has(name)));
    lines.push("");
  }

  return lines.join("\n");
}

function writeOrCheck(filePath, content, checkOnly) {
  const rel = path.relative(ROOT, filePath);
  if (checkOnly) {
    if (!fs.existsSync(filePath) || fs.readFileSync(filePath, "utf8") !== content) {
      throw new Error(`Policy bridge drift detected in ${rel}. Run: npm run build:policy-kernel`);
    }
    return;
  }
  fs.writeFileSync(filePath, content, "utf8");
}

export function syncPolicyBridge(checkOnly = false) {
  const abiVersion = parseAbiVersion();
  assertWasmExportsMatch();
  const types = new Map();
  for (const file of SOURCE_FILES) {
    for (const [name, def] of parseTypesFromFile(file)) {
      const existing = types.get(name);
      if (existing) {
        const { file: _ef, ...existingShape } = existing;
        const { file: _df, ...defShape } = def;
        assert.deepEqual(
          defShape,
          existingShape,
          `Conflicting duplicate serde type ${name} in ${file} vs ${existing.file}`,
        );
        continue;
      }
      types.set(name, def);
    }
  }
  const dts = renderDts(types);
  const validators = renderValidators(types, abiVersion);
  writeOrCheck(OUT_DTS, dts, checkOnly);
  writeOrCheck(OUT_VALIDATORS, validators, checkOnly);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  syncPolicyBridge(process.argv.includes("--check"));
  if (process.argv.includes("--check")) {
    console.log("Policy bridge verified (policy-kernel.d.mts, policy-kernel.generated.mjs).");
  } else {
    console.log("Generated server/security/policy-kernel.d.mts and policy-kernel.generated.mjs.");
  }
}

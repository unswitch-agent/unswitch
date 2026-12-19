import { readFileSync } from "node:fs";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

let cachedExports = null;

function loadExports() {
  if (cachedExports) return cachedExports;
  const wasmBytes = readFileSync(new URL("./policy-kernel.wasm", import.meta.url));
  const module = new WebAssembly.Module(wasmBytes);
  const instance = new WebAssembly.Instance(module);
  if (instance.exports.policy_abi_version?.() !== 2) throw new Error("Incompatible policy kernel ABI.");
  cachedExports = instance.exports;
  return cachedExports;
}

export function isPolicyKernelLoaded() {
  return Boolean(loadExports());
}

function callIntWithBytes(fnName, inputBytes) {
  const exports = loadExports();
  const len = inputBytes.length;
  const ptr = len > 0 ? exports.alloc(len) : 0;
  if (len && !ptr) throw new Error("Policy kernel input allocation failed.");
  try {
    if (len > 0) {
      new Uint8Array(exports.memory.buffer, ptr, len).set(inputBytes);
    }
    const value = exports[fnName](ptr, len);
    if (value !== 0 && value !== 1) throw new Error("Invalid policy boolean.");
    return value === 1;
  } finally {
    if (len > 0) exports.dealloc(ptr, len);
  }
}

function callJson(fnName, payload) {
  const exports = loadExports();
  const inputBytes = encoder.encode(JSON.stringify(payload));
  const inPtr = exports.alloc(inputBytes.length);
  if (!inPtr) throw new Error("Policy kernel input allocation failed.");
  let outPtr = 0;
  let outLen = 0;
  try {
    new Uint8Array(exports.memory.buffer, inPtr, inputBytes.length).set(inputBytes);
    outPtr = exports[fnName](inPtr, inputBytes.length);
    outLen = exports.last_result_len();
    if (!outPtr || !outLen) throw new Error("Policy kernel returned no result.");
    return JSON.parse(decoder.decode(new Uint8Array(exports.memory.buffer, outPtr, outLen)));
  } finally {
    exports.dealloc(inPtr, inputBytes.length);
    if (outPtr !== 0 && outLen > 0) exports.dealloc(outPtr, outLen);
  }
}

export function wasmIsPrivateOrReservedIp(rawIp) {
  return callIntWithBytes("is_private_or_reserved_ip_wasm", encoder.encode(String(rawIp)));
}

function checked(value, valid) {
  if (!valid) throw new Error("Invalid policy kernel verdict.");
  return value;
}

const kinds = ["write", "invite", "share", "send", "delete"];

function tagged(value, names, key = "outbound") {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 1) return false;
  const [tag] = Object.keys(value);
  return names.includes(tag) && typeof value[tag]?.[key] === "boolean";
}

export function wasmEvaluateWebRules(input) {
  const value = callJson("evaluate_web_rules_wasm", input);
  return checked(value, ["allow", "review"].includes(value?.decision) ||
    (value?.decision === "deny" && typeof value.reason === "string" && ["user-rule", "connector"].includes(value.source)));
}

export function wasmPlanPermissionCommit(input) {
  return callJson("plan_permission_commit_wasm", input);
}

export function wasmIsSecretFile(target, isWin32, insideGitStorage) {
  return callIntWithBytes(
    "is_secret_file_wasm",
    encoder.encode(JSON.stringify({ target, is_win32: isWin32, inside_git_storage: insideGitStorage })),
  );
}

export function wasmIsAutoRunOrScript(target, isWin32) {
  return callIntWithBytes(
    "is_auto_run_or_script_wasm",
    encoder.encode(JSON.stringify({ target, is_win32: isWin32 })),
  );
}

export function wasmDecideHostWrite(input) {
  const value = callJson("decide_host_write_wasm", input);
  return checked(value, ["allow", "ask"].includes(value?.outcome) ||
    (value?.outcome === "refuse" && typeof value.reason === "string"));
}

export function wasmClassifyActionName(input) {
  const value = callJson("classify_action_name_wasm", input);
  return checked(value, value === null || kinds.includes(value));
}

export function wasmIsLastingAction(input) {
  return callIntWithBytes("is_lasting_action_wasm", encoder.encode(JSON.stringify(input)));
}

export function wasmEvaluateBuiltinConnector(input) {
  const value = callJson("evaluate_builtin_connector_wasm", input);
  const outcome = value?.outcome;
  const known = ["refuse-not-installed", "refuse-disabled", "refuse-disconnected", "refuse-policy-deny",
    "refuse-unknown-field", "ask-unverified-unknown-content", "refuse-read-only-unverified", "ask-search-text-outbound",
    "allow-inspect-read", "allow", "refuse-read-only", "sensitive-allow", "ask-outbound", "ask"].includes(outcome) ||
    tagged(outcome, ["sensitive-ask", "ask-unverified"]);
  return checked(value, known && typeof value.sensitive_allowed === "boolean" &&
    Array.isArray(value.sensitive_missing) && value.sensitive_missing.every(g =>
      kinds.includes(g?.kind) && typeof g.account_id === "string" && g.account_id.length &&
      Number.isSafeInteger(g.connected_at) && g.connected_at > 0 && typeof g.sensitive_effect === "string" &&
      (g.sensitive_target === null || typeof g.sensitive_target === "string")) &&
    (outcome !== "sensitive-allow" || (value.sensitive_allowed && !value.sensitive_missing.length &&
      input.sensitive_scopes?.length && !input.has_alternate_account)));
}

export function wasmEvaluateOtherApp(input) {
  const value = callJson("evaluate_other_app_wasm", input);
  return checked(value, ["refuse-search-account-selector", "refuse-web-deny", "refuse-other-off",
    "refuse-other-read-only", "refuse-other-apps-full", "allow-other-chat", "ask-search-outbound"].includes(value) ||
    tagged(value, ["ask-unknown-toolkit", "ask-unverified-other"]) || tagged(value, ["allow-search"], "inspect_read"));
}

export function wasmIntersectHostPermissions(input) {
  return callJson("intersect_host_permissions_wasm", input);
}

export function wasmCurrentAuthorization(approved, live, now, expires) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expires)) return false;
  return callIntWithBytes("current_authorization_wasm", encoder.encode(JSON.stringify({ approved, live, now, expires })));
}

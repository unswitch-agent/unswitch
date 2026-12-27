import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  POLICY_ABI_VERSION,
  isActionEffectOutput,
  isBrowserReviewDecision,
  isBuiltinConnectorOutput,
  isCardConsentDecision,
  isCommitPlanOutput,
  isDesktopCommitDecision,
  isHostPermissionsValue,
  isHostWriteDecision,
  isOtherAppOutput,
  isSnapshot,
  isWebEvalDecision,
} from "./policy-kernel.generated.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

let cachedExports = null;

function verifyWasmDigest(wasmBytes) {
  const recorded = readFileSync(new URL("./policy-kernel.sha256", import.meta.url), "utf8").trim().split(/\s+/)[0] ?? "";
  if (!/^[0-9a-f]{64}$/.test(recorded)) {
    throw new Error("Invalid policy kernel SHA-256 digest.");
  }
  const actual = createHash("sha256").update(wasmBytes).digest("hex");
  if (actual !== recorded) {
    throw new Error("Policy kernel WASM SHA-256 mismatch.");
  }
}

function loadExports() {
  if (cachedExports) return cachedExports;
  const wasmBytes = readFileSync(new URL("./policy-kernel.wasm", import.meta.url));
  verifyWasmDigest(wasmBytes);
  const module = new WebAssembly.Module(wasmBytes);
  const instance = new WebAssembly.Instance(module);
  if (instance.exports.policy_abi_version?.() !== POLICY_ABI_VERSION) throw new Error("Incompatible policy kernel ABI.");
  cachedExports = instance.exports;
  return cachedExports;
}

/** Loads and checks the kernel. Only tests use this. @internal */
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

function checked(value, valid) {
  if (!valid) throw new Error("Invalid policy kernel verdict.");
  return value;
}

export function wasmIsPrivateOrReservedIp(rawIp) {
  return callIntWithBytes("is_private_or_reserved_ip_wasm", encoder.encode(String(rawIp)));
}

export function wasmEvaluateWebRules(input) {
  const value = callJson("evaluate_web_rules_wasm", input);
  return checked(value, isWebEvalDecision(value));
}

export function wasmPlanPermissionCommit(input) {
  const value = callJson("plan_permission_commit_wasm", input);
  return checked(value, isCommitPlanOutput(value));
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
  return checked(value, isHostWriteDecision(value));
}

export function wasmResolveActionEffect(input) {
  const value = callJson("resolve_action_effect_wasm", input);
  return checked(value, isActionEffectOutput(value));
}

export function wasmEvaluateBuiltinConnector(input) {
  const value = callJson("evaluate_builtin_connector_wasm", input);
  const validShape = isBuiltinConnectorOutput(value);
  const outcome = validShape ? value.outcome : undefined;
  const sensitiveOk = validShape &&
    value.sensitive_missing.every(g => g.account_id.length > 0 && g.connected_at > 0 && typeof g.sensitive_effect === "string") &&
    (outcome !== "sensitive-allow" || (value.sensitive_allowed && !value.sensitive_missing.length &&
      Boolean(input.sensitive_scopes?.length) && !input.has_alternate_account));
  return checked(value, validShape && sensitiveOk);
}

export function wasmEvaluateOtherApp(input) {
  const value = callJson("evaluate_other_app_wasm", input);
  return checked(value, isOtherAppOutput(value));
}

export function wasmIntersectHostPermissions(input) {
  const value = callJson("intersect_host_permissions_wasm", input);
  return checked(value, isHostPermissionsValue(value));
}

/** Throws when the observed facts do not cover everything the call must bind. */
export function wasmAssembleAuthorization(facts) {
  const value = callJson("assemble_authorization_wasm", facts);
  return checked(value, isSnapshot(value));
}

export function wasmCurrentAuthorization(approved, live, now, expires) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expires)) return false;
  return callIntWithBytes("current_authorization_wasm", encoder.encode(JSON.stringify({ approved, live, now, expires })));
}

export function wasmResolveCardConsent(input) {
  const value = callJson("resolve_card_consent_wasm", input);
  return checked(value, isCardConsentDecision(value));
}

export function wasmEvaluateBrowserReview(input) {
  const value = callJson("evaluate_browser_review_wasm", input);
  return checked(value, isBrowserReviewDecision(value));
}

export function wasmEvaluateDesktopCommit(input) {
  const value = callJson("evaluate_desktop_commit_wasm", input);
  return checked(value, isDesktopCommitDecision(value));
}

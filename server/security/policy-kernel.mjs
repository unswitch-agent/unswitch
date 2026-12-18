import { readFileSync } from "node:fs";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

let cachedExports = null;

function loadExports() {
  if (cachedExports) return cachedExports;
  const wasmBytes = readFileSync(new URL("./policy-kernel.wasm", import.meta.url));
  const module = new WebAssembly.Module(wasmBytes);
  const instance = new WebAssembly.Instance(module);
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
    return exports[fnName](ptr, len) !== 0;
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

export function wasmEvaluateWebRules(input) {
  return callJson("evaluate_web_rules_wasm", input);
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
  return callJson("decide_host_write_wasm", input);
}

export function wasmClassifyActionName(input) {
  return callJson("classify_action_name_wasm", input);
}

export function wasmIsLastingAction(input) {
  return callIntWithBytes("is_lasting_action_wasm", encoder.encode(JSON.stringify(input)));
}

export function wasmEvaluateBuiltinConnector(input) {
  return callJson("evaluate_builtin_connector_wasm", input);
}

export function wasmEvaluateOtherApp(input) {
  return callJson("evaluate_other_app_wasm", input);
}

export function wasmIntersectHostPermissions(input) {
  return callJson("intersect_host_permissions_wasm", input);
}

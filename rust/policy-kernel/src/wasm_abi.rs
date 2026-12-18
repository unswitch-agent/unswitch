//! Minimal WASM linear-memory ABI for calling `unswitch-policy` from Node.js without WASI.

use std::alloc::{alloc as std_alloc, dealloc as std_dealloc, Layout};
use std::cell::Cell;
use std::slice;

use serde::Deserialize;

use crate::host_write::{
    decide_host_write_core, is_auto_run_or_script, is_secret_file_pure, HostWriteInput,
};
use crate::permission_commit::{plan_permission_commit, CommitPlanInput};
use crate::ssrf::is_private_or_reserved_ip;
use crate::web_policy::{evaluate_web_rules, WebEvalInput};

thread_local! {
    static LAST_LEN: Cell<usize> = const { Cell::new(0) };
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::NonNull::<u8>::dangling().as_ptr();
    }
    let Ok(layout) = Layout::from_size_align(len, 1) else {
        return std::ptr::null_mut();
    };
    // SAFETY: `len > 0` and alignment is 1, validated by `Layout::from_size_align`.
    unsafe { std_alloc(layout) }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 1) {
        // SAFETY: callers only pass buffers previously returned by `alloc` or `write_result` with matching `len`.
        unsafe { std_dealloc(ptr, layout) };
    }
}

#[no_mangle]
pub extern "C" fn last_result_len() -> usize {
    LAST_LEN.with(|c| c.get())
}

fn read_input_bytes<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if len == 0 {
        return Some(&[]);
    }
    if ptr.is_null() {
        return None;
    }
    // SAFETY: host writes `len` bytes into buffer obtained from `alloc(len)`.
    Some(unsafe { slice::from_raw_parts(ptr, len) })
}

fn write_result(bytes: &[u8]) -> *mut u8 {
    LAST_LEN.with(|c| c.set(bytes.len()));
    let ptr = alloc(bytes.len());
    if !ptr.is_null() && !bytes.is_empty() {
        // SAFETY: `ptr` was allocated with `bytes.len()` bytes.
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    }
    ptr
}

#[derive(Deserialize)]
struct SecretFileInput {
    target: String,
    is_win32: bool,
    inside_git_storage: bool,
}

#[derive(Deserialize)]
struct AutoRunInput {
    target: String,
    is_win32: bool,
}

#[no_mangle]
pub extern "C" fn is_private_or_reserved_ip_wasm(ptr: *const u8, len: usize) -> i32 {
    let Some(bytes) = read_input_bytes(ptr, len) else {
        return 1;
    };
    let Ok(s) = std::str::from_utf8(bytes) else {
        return 1;
    };
    if is_private_or_reserved_ip(s) {
        1
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn evaluate_web_rules_wasm(ptr: *const u8, len: usize) -> *mut u8 {
    let out = match read_input_bytes(ptr, len)
        .and_then(|b| serde_json::from_slice::<WebEvalInput>(b).ok())
    {
        Some(input) => {
            let decision = evaluate_web_rules(&input);
            serde_json::to_vec(&decision).unwrap_or_else(|_| {
                br#"{"decision":"deny","reason":"Policy serialization error.","source":"user-rule"}"#.to_vec()
            })
        }
        None => {
            br#"{"decision":"deny","reason":"Invalid policy input.","source":"user-rule"}"#.to_vec()
        }
    };
    write_result(&out)
}

#[no_mangle]
pub extern "C" fn plan_permission_commit_wasm(ptr: *const u8, len: usize) -> *mut u8 {
    let out = match read_input_bytes(ptr, len)
        .and_then(|b| serde_json::from_slice::<CommitPlanInput>(b).ok())
    {
        Some(input) => {
            let plan = plan_permission_commit(&input);
            serde_json::to_vec(&plan).unwrap_or_default()
        }
        None => Vec::new(),
    };
    write_result(&out)
}

#[no_mangle]
pub extern "C" fn is_secret_file_wasm(ptr: *const u8, len: usize) -> i32 {
    let Some(input) = read_input_bytes(ptr, len)
        .and_then(|b| serde_json::from_slice::<SecretFileInput>(b).ok())
    else {
        return 1;
    };
    if is_secret_file_pure(&input.target, input.is_win32, input.inside_git_storage) {
        1
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn is_auto_run_or_script_wasm(ptr: *const u8, len: usize) -> i32 {
    let Some(input) = read_input_bytes(ptr, len)
        .and_then(|b| serde_json::from_slice::<AutoRunInput>(b).ok())
    else {
        return 1;
    };
    if is_auto_run_or_script(&input.target, input.is_win32) {
        1
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn decide_host_write_wasm(ptr: *const u8, len: usize) -> *mut u8 {
    let out = match read_input_bytes(ptr, len)
        .and_then(|b| serde_json::from_slice::<HostWriteInput>(b).ok())
    {
        Some(input) => {
            let decision = decide_host_write_core(&input);
            serde_json::to_vec(&decision).unwrap_or_else(|_| {
                br#"{"outcome":"refuse","reason":"Policy serialization error."}"#.to_vec()
            })
        }
        None => br#"{"outcome":"refuse","reason":"Invalid host write policy input."}"#.to_vec(),
    };
    write_result(&out)
}

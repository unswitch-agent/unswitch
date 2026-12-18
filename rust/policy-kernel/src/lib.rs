#[forbid(unsafe_code)]
pub mod ssrf;

#[forbid(unsafe_code)]
pub mod web_policy;

#[forbid(unsafe_code)]
pub mod permission_commit;

#[forbid(unsafe_code)]
pub mod host_write;

#[cfg(target_arch = "wasm32")]
pub mod wasm_abi;

#[cfg(kani)]
#[forbid(unsafe_code)]
mod kani_proofs;

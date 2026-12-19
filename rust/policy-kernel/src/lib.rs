/// Wire ABI version shared between `wasm_abi.rs`, `policy-kernel.generated.mjs`, and `policy-kernel.mjs`.
pub const POLICY_ABI_VERSION: u32 = 5;

#[forbid(unsafe_code)]
pub mod authorization;

#[forbid(unsafe_code)]
pub mod ssrf;

#[forbid(unsafe_code)]
pub mod web_policy;

#[forbid(unsafe_code)]
pub mod permission_commit;

#[forbid(unsafe_code)]
pub mod host_write;

#[forbid(unsafe_code)]
pub mod connector_access;

#[forbid(unsafe_code)]
pub mod host_permissions;

#[forbid(unsafe_code)]
pub mod card_consent;

#[forbid(unsafe_code)]
pub mod browser_review;

#[cfg(not(target_arch = "wasm32"))]
#[forbid(unsafe_code)]
pub mod browser_review_domain;

#[forbid(unsafe_code)]
pub mod desktop_commit_gate;

#[cfg(target_arch = "wasm32")]
pub mod wasm_abi;

#[cfg(all(not(target_arch = "wasm32"), not(kani)))]
#[forbid(unsafe_code)]
pub mod decision_tables;

#[cfg(kani)]
#[forbid(unsafe_code)]
mod kani_proofs;

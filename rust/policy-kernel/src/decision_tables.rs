//! Exhaustive decision-table enumeration, canonical SHA-256 digesting, and
//! exact cube-merging diffs for the finite policy verdict cores.

use std::collections::HashMap;
use std::fmt::Write as _;

use crate::browser_review::{
    evaluate_browser_review_core, BrowserAllowGrant, BrowserAskOffer, BrowserRefuseCode,
    BrowserReviewDecision,
};
use crate::browser_review_domain::{
    representative, BrowserClass, BrowserOp, BROWSER_OPS, SESSION_FACTS,
};
use crate::card_consent::{
    decide_card_consent_core, CardConsentDecision, CardConsentFlags, CardContext, CardKind,
    DestOnlyFlag, ProposalClass,
};
use crate::connector_access::{
    decide_builtin_connector_core, decide_other_app_core, ActionKind, BuiltinAction,
    BuiltinVerdictCore, BuiltinVerdictFlags, ConnStatus, ConnectorAccess, OtherAppAction,
    OtherAppVerdictCore, OtherAppVerdictFlags, OtherToolkitState, ParamCoverage,
    PrivateContextSeen, RestrictiveOtherAccess, SensitiveState,
};
use crate::desktop_commit_gate::{
    evaluate_desktop_commit_core, CommitActionKind, CommitReasonCode, CommitRefuseCode,
    CommitTargetSource, DesktopCommitDecision, DesktopCommitInput, DesktopHostPlatform, PhraseKind,
};
use crate::host_write::{
    decide_host_write_policy_core, HostWriteCoreOutcome, HostWriteFlags, HostWriteOp,
};

pub const MAX_FIELDS: usize = 20;
pub const MAX_OUTCOMES: usize = 24;
const MAX_DISPLAYED_CLASSES: usize = 25;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldDef {
    pub name: String,
    pub values: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreSchema {
    pub name: String,
    pub fields: Vec<FieldDef>,
    pub outcomes: Vec<String>,
}

impl CoreSchema {
    pub fn total_inputs(&self) -> usize {
        self.fields.iter().fold(1usize, |acc, f| acc * f.values.len())
    }

    pub fn strides(&self) -> Vec<usize> {
        let mut strides = vec![1usize; self.fields.len()];
        for i in (0..self.fields.len().saturating_sub(1)).rev() {
            strides[i] = strides[i + 1] * self.fields[i + 1].values.len();
        }
        strides
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionTable {
    pub schema: CoreSchema,
    pub outcomes: Vec<u8>,
    pub counts: Vec<u64>,
    pub sha256: String,
}

impl DecisionTable {
    pub fn from_raw(schema: CoreSchema, outcomes: Vec<u8>) -> Result<Self, String> {
        let expected = schema.total_inputs();
        if outcomes.len() != expected {
            return Err(format!(
                "Core {} expected {} outcomes, got {}",
                schema.name,
                expected,
                outcomes.len()
            ));
        }
        if schema.fields.len() > MAX_FIELDS {
            return Err(format!("Core {} exceeds MAX_FIELDS", schema.name));
        }
        for f in &schema.fields {
            if f.values.is_empty() || f.values.len() > 64 {
                return Err(format!(
                    "Core {} field {} has {} values (expected 1..=64)",
                    schema.name,
                    f.name,
                    f.values.len()
                ));
            }
        }
        if schema.outcomes.len() > MAX_OUTCOMES {
            return Err(format!("Core {} exceeds MAX_OUTCOMES", schema.name));
        }
        let mut counts = vec![0u64; schema.outcomes.len()];
        for &o in &outcomes {
            let slot = counts.get_mut(o as usize).ok_or_else(|| {
                format!("Core {} contains out-of-range outcome byte {}", schema.name, o)
            })?;
            *slot += 1;
        }
        let sha256 = compute_table_sha256(&schema, &outcomes);
        Ok(Self {
            schema,
            outcomes,
            counts,
            sha256,
        })
    }

    pub fn encode_binary(&self) -> Vec<u8> {
        let mut header = format!(
            "unswitch-decision-table-v1\t{}\t{}\t",
            self.schema.name,
            self.schema.total_inputs()
        );
        for (i, field) in self.schema.fields.iter().enumerate() {
            if i > 0 {
                header.push('\x1e');
            }
            header.push_str(&field.name);
            header.push('\x1d');
            header.push_str(&field.values.join("\x1f"));
        }
        header.push('\t');
        header.push_str(&self.schema.outcomes.join("\x1f"));
        header.push('\n');
        let mut out = Vec::with_capacity(header.len() + self.outcomes.len());
        out.extend_from_slice(header.as_bytes());
        out.extend_from_slice(&self.outcomes);
        out
    }

    pub fn decode_binary(bytes: &[u8]) -> Result<Self, String> {
        let nl = bytes
            .iter()
            .position(|&b| b == b'\n')
            .ok_or_else(|| "Missing decision table header newline.".to_string())?;
        let header = std::str::from_utf8(&bytes[..nl])
            .map_err(|_| "Decision table header is not valid UTF-8.".to_string())?;
        let parts: Vec<&str> = header.split('\t').collect();
        if parts.len() != 5 || parts[0] != "unswitch-decision-table-v1" {
            return Err("Invalid decision table binary header.".to_string());
        }
        let name = parts[1].to_string();
        let total: usize = parts[2]
            .parse()
            .map_err(|_| "Invalid total input count in header.".to_string())?;
        let fields = parts[3]
            .split('\x1e')
            .map(|entry| {
                let (fname, fvals) = entry
                    .split_once('\x1d')
                    .ok_or_else(|| format!("Invalid field spec: {entry}"))?;
                Ok(FieldDef {
                    name: fname.to_string(),
                    values: fvals.split('\x1f').map(str::to_string).collect(),
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let outcome_names = parts[4].split('\x1f').map(str::to_string).collect::<Vec<_>>();
        let schema = CoreSchema {
            name,
            fields,
            outcomes: outcome_names,
        };
        if schema.total_inputs() != total {
            return Err("Decision table header total mismatch.".to_string());
        }
        Self::from_raw(schema, bytes[nl + 1..].to_vec())
    }
}

// ============================================================================
// Pure-Rust FIPS 180-4 SHA-256 (zero extra dependencies)
// ============================================================================

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

struct Sha256 {
    state: [u32; 8],
    block: [u8; 64],
    block_len: usize,
    total_bytes: u64,
}

impl Sha256 {
    const fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            block: [0u8; 64],
            block_len: 0,
            total_bytes: 0,
        }
    }

    fn compress(&mut self, chunk: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_bytes += data.len() as u64;
        if self.block_len > 0 {
            let take = (64 - self.block_len).min(data.len());
            self.block[self.block_len..self.block_len + take].copy_from_slice(&data[..take]);
            self.block_len += take;
            data = &data[take..];
            if self.block_len == 64 {
                let chunk = self.block;
                self.compress(&chunk);
                self.block_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut chunk = [0u8; 64];
            chunk.copy_from_slice(&data[..64]);
            self.compress(&chunk);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.block[..data.len()].copy_from_slice(data);
            self.block_len = data.len();
        }
    }

    fn finalize_hex(mut self) -> String {
        let bit_len = self.total_bytes.wrapping_mul(8);
        self.update(&[0x80]);
        if self.block_len > 56 {
            let zeros = [0u8; 64];
            let pad = 64 - self.block_len;
            self.update(&zeros[..pad]);
        }
        let zeros = [0u8; 56];
        let pad = 56 - self.block_len;
        if pad > 0 {
            self.update(&zeros[..pad]);
        }
        self.block[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let chunk = self.block;
        self.compress(&chunk);

        let mut hex = String::with_capacity(64);
        for word in self.state {
            let _ = write!(&mut hex, "{word:08x}");
        }
        hex
    }
}

fn compute_table_sha256(schema: &CoreSchema, outcomes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"unswitch-decision-table-v1\n");
    hasher.update(schema.name.as_bytes());
    hasher.update(b"\n");
    hasher.update(schema.total_inputs().to_string().as_bytes());
    hasher.update(b"\nfields\n");
    for field in &schema.fields {
        hasher.update(field.name.as_bytes());
        hasher.update(b"=");
        for (i, val) in field.values.iter().enumerate() {
            if i > 0 {
                hasher.update(b",");
            }
            hasher.update(val.as_bytes());
        }
        hasher.update(b"\n");
    }
    hasher.update(b"outcomes\n");
    for (i, name) in schema.outcomes.iter().enumerate() {
        if i > 0 {
            hasher.update(b",");
        }
        hasher.update(name.as_bytes());
    }
    hasher.update(b"\ndata\n");
    hasher.update(outcomes);
    hasher.finalize_hex()
}

// ============================================================================
// Core schemas and exhaustive enumerators
// ============================================================================

fn field(name: &str, values: &[&str]) -> FieldDef {
    FieldDef {
        name: name.to_string(),
        values: values.iter().map(|s| (*s).to_string()).collect(),
    }
}

const BOOL_VALS: &[&str] = &["false", "true"];

pub const BUILTIN_OUTCOME_NAMES: &[&str] = &[
    "refuse-not-installed",
    "refuse-disabled",
    "refuse-disconnected",
    "refuse-policy-deny",
    "refuse-unknown-field",
    "ask-unverified-unknown-content",
    "refuse-read-only-unverified",
    "ask-unverified(outbound=false)",
    "ask-unverified(outbound=true)",
    "ask-search-text-outbound",
    "allow-inspect-read",
    "allow",
    "refuse-read-only",
    "sensitive-allow",
    "sensitive-ask(outbound=false)",
    "sensitive-ask(outbound=true)",
    "ask-outbound",
    "ask",
];

fn builtin_outcome_index(out: BuiltinVerdictCore) -> u8 {
    match out {
        BuiltinVerdictCore::RefuseNotInstalled => 0,
        BuiltinVerdictCore::RefuseDisabled => 1,
        BuiltinVerdictCore::RefuseDisconnected => 2,
        BuiltinVerdictCore::RefusePolicyDeny => 3,
        BuiltinVerdictCore::RefuseUnknownField => 4,
        BuiltinVerdictCore::AskUnverifiedUnknownContent => 5,
        BuiltinVerdictCore::RefuseReadOnlyUnverified => 6,
        BuiltinVerdictCore::AskUnverified { outbound: false } => 7,
        BuiltinVerdictCore::AskUnverified { outbound: true } => 8,
        BuiltinVerdictCore::AskSearchTextOutbound => 9,
        BuiltinVerdictCore::AllowInspectRead => 10,
        BuiltinVerdictCore::Allow => 11,
        BuiltinVerdictCore::RefuseReadOnly => 12,
        BuiltinVerdictCore::SensitiveAllow => 13,
        BuiltinVerdictCore::SensitiveAsk { outbound: false } => 14,
        BuiltinVerdictCore::SensitiveAsk { outbound: true } => 15,
        BuiltinVerdictCore::AskOutbound => 16,
        BuiltinVerdictCore::Ask => 17,
    }
}

pub fn builtin_schema() -> CoreSchema {
    CoreSchema {
        name: "builtin_connector".to_string(),
        fields: vec![
            field("conn_status", &["not-installed", "disabled", "disconnected", "ready"]),
            field("access", &["read", "ask", "write"]),
            field("trusted_disclosure", BOOL_VALS),
            field(
                "action",
                &[
                    "declared-read",
                    "declared:send",
                    "declared:share",
                    "declared:delete",
                    "declared:invite",
                    "declared:write",
                    "unclassified:send",
                    "unclassified:share",
                    "unclassified:delete",
                    "unclassified:invite",
                    "unclassified:write",
                ],
            ),
            field("coverage", &["verified", "unknown-field", "unknown-content", "other"]),
            field("policy_hard_deny", BOOL_VALS),
            field("policy_mention_warning", BOOL_VALS),
            field("reviews_search_text", BOOL_VALS),
            field("private_context", &["none", "same-source-only", "cross-source"]),
            field(
                "sensitive",
                &[
                    "none",
                    "denied:non-publish",
                    "denied:publish",
                    "allowed:non-publish",
                    "allowed:publish",
                ],
            ),
            field("lasting", BOOL_VALS),
            field("has_alternate_account", BOOL_VALS),
            field("standing_allowed", BOOL_VALS),
        ],
        outcomes: BUILTIN_OUTCOME_NAMES.iter().map(|s| (*s).to_string()).collect(),
    }
}

pub fn enumerate_builtin_connector() -> DecisionTable {
    let schema = builtin_schema();
    let total = schema.total_inputs();
    let mut outcomes = Vec::with_capacity(total);

    let statuses = [
        ConnStatus::NotInstalled,
        ConnStatus::Disabled,
        ConnStatus::Disconnected,
        ConnStatus::Ready,
    ];
    let accesses = [
        ConnectorAccess::Read,
        ConnectorAccess::Ask,
        ConnectorAccess::Write,
    ];
    let actions = [
        BuiltinAction::DeclaredRead,
        BuiltinAction::DeclaredChange(ActionKind::Send),
        BuiltinAction::DeclaredChange(ActionKind::Share),
        BuiltinAction::DeclaredChange(ActionKind::Delete),
        BuiltinAction::DeclaredChange(ActionKind::Invite),
        BuiltinAction::DeclaredChange(ActionKind::Write),
        BuiltinAction::Unclassified(ActionKind::Send),
        BuiltinAction::Unclassified(ActionKind::Share),
        BuiltinAction::Unclassified(ActionKind::Delete),
        BuiltinAction::Unclassified(ActionKind::Invite),
        BuiltinAction::Unclassified(ActionKind::Write),
    ];
    let coverages = [
        ParamCoverage::Verified,
        ParamCoverage::UnknownField,
        ParamCoverage::UnknownContent,
        ParamCoverage::Other,
    ];
    let contexts = [
        PrivateContextSeen::None,
        PrivateContextSeen::SameSourceOnly,
        PrivateContextSeen::CrossSource,
    ];
    let sensitives = [
        SensitiveState::None,
        SensitiveState::Present { allowed: false, publishes: false },
        SensitiveState::Present { allowed: false, publishes: true },
        SensitiveState::Present { allowed: true, publishes: false },
        SensitiveState::Present { allowed: true, publishes: true },
    ];

    for conn_status in statuses {
        for access in accesses {
            for trusted_disclosure in [false, true] {
                for action in actions {
                    for coverage in coverages {
                        for policy_hard_deny in [false, true] {
                            for policy_mention_warning in [false, true] {
                                for reviews_search_text in [false, true] {
                                    for private_context in contexts {
                                        for sensitive in sensitives {
                                            for lasting in [false, true] {
                                                for has_alternate_account in [false, true] {
                                                    for standing_allowed in [false, true] {
                                                        let out = decide_builtin_connector_core(
                                                            &BuiltinVerdictFlags {
                                                                conn_status,
                                                                access,
                                                                trusted_disclosure,
                                                                action,
                                                                coverage,
                                                                policy_hard_deny,
                                                                policy_mention_warning,
                                                                reviews_search_text,
                                                                private_context,
                                                                sensitive,
                                                                lasting,
                                                                has_alternate_account,
                                                                standing_allowed,
                                                            },
                                                        );
                                                        outcomes.push(builtin_outcome_index(out));
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    DecisionTable::from_raw(schema, outcomes).expect("builtin_connector table must be valid")
}

pub const OTHER_APP_OUTCOME_NAMES: &[&str] = &[
    "refuse-search-account-selector",
    "refuse-web-deny",
    "refuse-other-off",
    "refuse-other-read-only",
    "ask-unknown-toolkit(outbound=false)",
    "ask-unknown-toolkit(outbound=true)",
    "refuse-other-apps-full",
    "allow-other-chat",
    "ask-unverified-other(outbound=false)",
    "ask-unverified-other(outbound=true)",
    "ask-search-outbound",
    "allow-search(inspect_read=false)",
    "allow-search(inspect_read=true)",
];

fn other_app_outcome_index(out: OtherAppVerdictCore) -> u8 {
    match out {
        OtherAppVerdictCore::RefuseSearchAccountSelector => 0,
        OtherAppVerdictCore::RefuseWebDeny => 1,
        OtherAppVerdictCore::RefuseOtherOff => 2,
        OtherAppVerdictCore::RefuseOtherReadOnly => 3,
        OtherAppVerdictCore::AskUnknownToolkit { outbound: false } => 4,
        OtherAppVerdictCore::AskUnknownToolkit { outbound: true } => 5,
        OtherAppVerdictCore::RefuseOtherAppsFull => 6,
        OtherAppVerdictCore::AllowOtherChat => 7,
        OtherAppVerdictCore::AskUnverifiedOther { outbound: false } => 8,
        OtherAppVerdictCore::AskUnverifiedOther { outbound: true } => 9,
        OtherAppVerdictCore::AskSearchOutbound => 10,
        OtherAppVerdictCore::AllowSearch { inspect_read: false } => 11,
        OtherAppVerdictCore::AllowSearch { inspect_read: true } => 12,
    }
}

pub fn other_app_schema() -> CoreSchema {
    CoreSchema {
        name: "other_app".to_string(),
        fields: vec![
            field(
                "action",
                &[
                    "explicit-search-read",
                    "unverified-read",
                    "unverified-change:send:not-lasting",
                    "unverified-change:share:not-lasting",
                    "unverified-change:delete:not-lasting",
                    "unverified-change:invite:not-lasting",
                    "unverified-change:write:not-lasting",
                    "unverified-change:send:lasting",
                    "unverified-change:share:lasting",
                    "unverified-change:delete:lasting",
                    "unverified-change:invite:lasting",
                    "unverified-change:write:lasting",
                ],
            ),
            field("has_account_selector", BOOL_VALS),
            field("web_hard_deny", BOOL_VALS),
            field("web_mention_warning", BOOL_VALS),
            field("restrictive_access", &["none", "off", "read"]),
            field(
                "toolkit",
                &[
                    "unknown",
                    "unsaved(full=false)",
                    "unsaved(full=true)",
                    "saved(ask=false,seen=false,search=false)",
                    "saved(ask=true,seen=false,search=false)",
                    "saved(ask=false,seen=true,search=false)",
                    "saved(ask=true,seen=true,search=false)",
                    "saved(ask=false,seen=false,search=true)",
                    "saved(ask=true,seen=false,search=true)",
                    "saved(ask=false,seen=true,search=true)",
                    "saved(ask=true,seen=true,search=true)",
                ],
            ),
            field("trusted_disclosure", BOOL_VALS),
            field("unprompted_addr", BOOL_VALS),
            field("cross_source", BOOL_VALS),
            field("carries_private_data", BOOL_VALS),
            field("live_delegation", BOOL_VALS),
            field("has_chat_grant", BOOL_VALS),
            field("reviews_search_text", BOOL_VALS),
        ],
        outcomes: OTHER_APP_OUTCOME_NAMES.iter().map(|s| (*s).to_string()).collect(),
    }
}

pub fn enumerate_other_app() -> DecisionTable {
    let schema = other_app_schema();
    let total = schema.total_inputs();
    let mut outcomes = Vec::with_capacity(total);

    let actions = [
        OtherAppAction::ExplicitSearchRead,
        OtherAppAction::UnverifiedRead,
        OtherAppAction::UnverifiedChange { kind: ActionKind::Send, lasting: false },
        OtherAppAction::UnverifiedChange { kind: ActionKind::Share, lasting: false },
        OtherAppAction::UnverifiedChange { kind: ActionKind::Delete, lasting: false },
        OtherAppAction::UnverifiedChange { kind: ActionKind::Invite, lasting: false },
        OtherAppAction::UnverifiedChange { kind: ActionKind::Write, lasting: false },
        OtherAppAction::UnverifiedChange { kind: ActionKind::Send, lasting: true },
        OtherAppAction::UnverifiedChange { kind: ActionKind::Share, lasting: true },
        OtherAppAction::UnverifiedChange { kind: ActionKind::Delete, lasting: true },
        OtherAppAction::UnverifiedChange { kind: ActionKind::Invite, lasting: true },
        OtherAppAction::UnverifiedChange { kind: ActionKind::Write, lasting: true },
    ];
    let restrictives = [
        RestrictiveOtherAccess::None,
        RestrictiveOtherAccess::Off,
        RestrictiveOtherAccess::Read,
    ];
    let toolkits = [
        OtherToolkitState::Unknown,
        OtherToolkitState::Unsaved { other_apps_full: false },
        OtherToolkitState::Unsaved { other_apps_full: true },
        OtherToolkitState::Saved { is_ask: false, seen_positive: false, is_composio_search: false },
        OtherToolkitState::Saved { is_ask: true, seen_positive: false, is_composio_search: false },
        OtherToolkitState::Saved { is_ask: false, seen_positive: true, is_composio_search: false },
        OtherToolkitState::Saved { is_ask: true, seen_positive: true, is_composio_search: false },
        OtherToolkitState::Saved { is_ask: false, seen_positive: false, is_composio_search: true },
        OtherToolkitState::Saved { is_ask: true, seen_positive: false, is_composio_search: true },
        OtherToolkitState::Saved { is_ask: false, seen_positive: true, is_composio_search: true },
        OtherToolkitState::Saved { is_ask: true, seen_positive: true, is_composio_search: true },
    ];

    for action in actions {
        for has_account_selector in [false, true] {
            for web_hard_deny in [false, true] {
                for web_mention_warning in [false, true] {
                    for restrictive_access in restrictives {
                        for toolkit in toolkits {
                            for trusted_disclosure in [false, true] {
                                for unprompted_addr in [false, true] {
                                    for cross_source in [false, true] {
                                        for carries_private_data in [false, true] {
                                            for live_delegation in [false, true] {
                                                for has_chat_grant in [false, true] {
                                                    for reviews_search_text in [false, true] {
                                                        let out = decide_other_app_core(
                                                            &OtherAppVerdictFlags {
                                                                action,
                                                                has_account_selector,
                                                                web_hard_deny,
                                                                web_mention_warning,
                                                                restrictive_access,
                                                                toolkit,
                                                                trusted_disclosure,
                                                                unprompted_addr,
                                                                cross_source,
                                                                carries_private_data,
                                                                live_delegation,
                                                                has_chat_grant,
                                                                reviews_search_text,
                                                            },
                                                        );
                                                        outcomes.push(other_app_outcome_index(out));
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    DecisionTable::from_raw(schema, outcomes).expect("other_app table must be valid")
}

pub const HOST_WRITE_OUTCOME_NAMES: &[&str] = &[
    "allow",
    "ask",
    "refuse-read-only",
    "refuse-sandbox-only",
    "refuse-office-tool-only",
    "refuse-non-empty-dir",
    "refuse-unsafe-note",
    "refuse-unsafe-office",
];

fn host_write_outcome_index(out: HostWriteCoreOutcome) -> u8 {
    match out {
        HostWriteCoreOutcome::Allow => 0,
        HostWriteCoreOutcome::Ask => 1,
        HostWriteCoreOutcome::RefuseReadOnly => 2,
        HostWriteCoreOutcome::RefuseSandboxOnly => 3,
        HostWriteCoreOutcome::RefuseOfficeToolOnly => 4,
        HostWriteCoreOutcome::RefuseNonEmptyDir => 5,
        HostWriteCoreOutcome::RefuseUnsafeNote => 6,
        HostWriteCoreOutcome::RefuseUnsafeOffice => 7,
    }
}

pub fn host_write_schema() -> CoreSchema {
    CoreSchema {
        name: "host_write".to_string(),
        fields: vec![
            field("grant_is_write", BOOL_VALS),
            field("write_policy_is_never", BOOL_VALS),
            field("allow_untrusted_updates", BOOL_VALS),
            field("op", &["write", "rename", "delete", "mkdir"]),
            field("directory", BOOL_VALS),
            field("empty", BOOL_VALS),
            field("existing_is_executable", BOOL_VALS),
            field("notes", BOOL_VALS),
            field("allow_office_binary", BOOL_VALS),
            field("ext_allowed", BOOL_VALS),
            field("ext_is_office_binary", BOOL_VALS),
            field("rename_changes_ext_to_office", BOOL_VALS),
            field("ext_is_text_markup", BOOL_VALS),
            field("has_unsafe_or_blocked_path", BOOL_VALS),
            field("dir_ends_with_git", BOOL_VALS),
            field("has_content", BOOL_VALS),
            field("note_content_safe", BOOL_VALS),
            field("has_active_or_remote_markup", BOOL_VALS),
            field("external_untrusted_read", BOOL_VALS),
            field("existing_target", BOOL_VALS),
        ],
        outcomes: HOST_WRITE_OUTCOME_NAMES.iter().map(|s| (*s).to_string()).collect(),
    }
}

pub fn enumerate_host_write() -> DecisionTable {
    let schema = host_write_schema();
    let total = schema.total_inputs();
    let mut outcomes = Vec::with_capacity(total);
    let ops = [
        HostWriteOp::Write,
        HostWriteOp::Rename,
        HostWriteOp::Delete,
        HostWriteOp::Mkdir,
    ];

    for idx in 0..total {
        let mut rem = idx;
        let existing_target = (rem & 1) != 0;
        rem >>= 1;
        let external_untrusted_read = (rem & 1) != 0;
        rem >>= 1;
        let has_active_or_remote_markup = (rem & 1) != 0;
        rem >>= 1;
        let note_content_safe = (rem & 1) != 0;
        rem >>= 1;
        let has_content = (rem & 1) != 0;
        rem >>= 1;
        let dir_ends_with_git = (rem & 1) != 0;
        rem >>= 1;
        let has_unsafe_or_blocked_path = (rem & 1) != 0;
        rem >>= 1;
        let ext_is_text_markup = (rem & 1) != 0;
        rem >>= 1;
        let rename_changes_ext_to_office = (rem & 1) != 0;
        rem >>= 1;
        let ext_is_office_binary = (rem & 1) != 0;
        rem >>= 1;
        let ext_allowed = (rem & 1) != 0;
        rem >>= 1;
        let allow_office_binary = (rem & 1) != 0;
        rem >>= 1;
        let notes = (rem & 1) != 0;
        rem >>= 1;
        let existing_is_executable = (rem & 1) != 0;
        rem >>= 1;
        let empty = (rem & 1) != 0;
        rem >>= 1;
        let directory = (rem & 1) != 0;
        rem >>= 1;
        let op = ops[rem & 3];
        rem >>= 2;
        let allow_untrusted_updates = (rem & 1) != 0;
        rem >>= 1;
        let write_policy_is_never = (rem & 1) != 0;
        rem >>= 1;
        let grant_is_write = (rem & 1) != 0;

        let out = decide_host_write_policy_core(&HostWriteFlags {
            grant_is_write,
            write_policy_is_never,
            allow_untrusted_updates,
            op,
            directory,
            empty,
            existing_is_executable,
            notes,
            allow_office_binary,
            ext_allowed,
            ext_is_office_binary,
            rename_changes_ext_to_office,
            ext_is_text_markup,
            has_unsafe_or_blocked_path,
            dir_ends_with_git,
            has_content,
            note_content_safe,
            has_active_or_remote_markup,
            external_untrusted_read,
            existing_target,
        });
        outcomes.push(host_write_outcome_index(out));
    }

    DecisionTable::from_raw(schema, outcomes).expect("host_write table must be valid")
}

pub const CARD_CONSENT_OUTCOME_NAMES: &[&str] = &[
    "allow-remember",
    "allow-one-time",
    "reject",
];

fn card_consent_outcome_index(out: CardConsentDecision) -> u8 {
    match out {
        CardConsentDecision::AllowRemember => 0,
        CardConsentDecision::AllowOneTime => 1,
        CardConsentDecision::Reject => 2,
    }
}

pub fn card_consent_schema() -> CoreSchema {
    let proposals: Vec<String> = ProposalClass::ALL
        .iter()
        .map(|p| p.as_str().to_string())
        .collect();
    let contexts: Vec<String> = CardContext::ALL
        .iter()
        .map(|c| c.as_str().to_string())
        .collect();
    let kinds: Vec<String> = CardKind::ALL
        .iter()
        .map(|k| k.as_str().to_string())
        .collect();
    let dests: Vec<String> = DestOnlyFlag::ALL
        .iter()
        .map(|d| d.as_str().to_string())
        .collect();
    CoreSchema {
        name: "card_consent".to_string(),
        fields: vec![
            FieldDef { name: "proposal".to_string(), values: proposals },
            FieldDef { name: "card_ctx".to_string(), values: contexts },
            FieldDef { name: "card_kind".to_string(), values: kinds },
            field("lookup", BOOL_VALS),
            field("multiple_destinations", BOOL_VALS),
            field("verified_read", BOOL_VALS),
            field("has_reusable_target", BOOL_VALS),
            field("unverified_lookup", BOOL_VALS),
            field("private_origin", BOOL_VALS),
            FieldDef { name: "destination_only".to_string(), values: dests },
        ],
        outcomes: CARD_CONSENT_OUTCOME_NAMES
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
    }
}

pub fn enumerate_card_consent() -> DecisionTable {
    let schema = card_consent_schema();
    let total = schema.total_inputs();
    let mut outcomes = Vec::with_capacity(total);

    for &proposal in &ProposalClass::ALL {
        for &card_ctx in &CardContext::ALL {
            for &card_kind in &CardKind::ALL {
                for lookup in [false, true] {
                    for multiple_destinations in [false, true] {
                        for verified_read in [false, true] {
                            for has_reusable_target in [false, true] {
                                for unverified_lookup in [false, true] {
                                    for private_origin in [false, true] {
                                        for &destination_only in &DestOnlyFlag::ALL {
                                            let out = decide_card_consent_core(&CardConsentFlags {
                                                proposal,
                                                card_ctx,
                                                card_kind,
                                                lookup,
                                                multiple_destinations,
                                                verified_read,
                                                has_reusable_target,
                                                unverified_lookup,
                                                private_origin,
                                                destination_only,
                                            });
                                            outcomes.push(card_consent_outcome_index(out));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    DecisionTable::from_raw(schema, outcomes).expect("card_consent table must be valid")
}

/// Runs `decide` on every combination of field values, last field fastest.
fn enumerate_core<D: Copy + PartialEq>(
    name: &str,
    fields: Vec<FieldDef>,
    outcomes: &[(&str, D)],
    decide: impl Fn(&[usize]) -> D,
) -> DecisionTable {
    let schema = CoreSchema {
        name: name.to_string(),
        fields,
        outcomes: outcomes.iter().map(|(label, _)| (*label).to_string()).collect(),
    };
    let strides = schema.strides();
    let mut row = vec![0usize; schema.fields.len()];
    let mut data = Vec::with_capacity(schema.total_inputs());
    for index in 0..schema.total_inputs() {
        for (i, f) in schema.fields.iter().enumerate() {
            row[i] = (index / strides[i]) % f.values.len();
        }
        let decision = decide(&row);
        let outcome = outcomes
            .iter()
            .position(|(_, declared)| *declared == decision)
            .unwrap_or_else(|| panic!("{name} row {row:?} returned an undeclared outcome"));
        data.push(outcome as u8);
    }
    DecisionTable::from_raw(schema, data).expect("core table must be valid")
}

const fn allow(grant: BrowserAllowGrant) -> BrowserReviewDecision {
    BrowserReviewDecision::Allow { grant }
}

const fn refuse(code: BrowserRefuseCode) -> BrowserReviewDecision {
    BrowserReviewDecision::Refuse { code }
}

const fn ask(offer: BrowserAskOffer, session: Option<(bool, bool)>) -> BrowserReviewDecision {
    BrowserReviewDecision::Ask {
        offer,
        session_offer: match session {
            Some((actions, resources)) => {
                Some(crate::browser_review::BrowserSessionOfferFlags { actions, resources })
            }
            None => None,
        },
    }
}

fn browser_outcomes(op: BrowserOp) -> Vec<(&'static str, BrowserReviewDecision)> {
    use BrowserAllowGrant as G;
    use BrowserAskOffer as O;
    use BrowserRefuseCode as R;
    match op {
        BrowserOp::Open => vec![
            ("refuse-invalid-url", refuse(R::InvalidUrl)),
            ("refuse-web-rule-denied", refuse(R::WebRuleDenied)),
            ("allow-links", allow(G::Links)),
            ("allow-session", allow(G::Session)),
            ("allow-site-root", allow(G::SiteRoot)),
            ("allow-plain", allow(G::Plain)),
            ("ask-open-site", ask(O::OpenSite, None)),
            ("ask-open-site(session=actions)", ask(O::OpenSite, Some((true, false)))),
            ("ask-open-site(session=resources)", ask(O::OpenSite, Some((false, true)))),
            ("ask-open-site(session=actions+resources)", ask(O::OpenSite, Some((true, true)))),
        ],
        BrowserOp::Click => vec![
            ("refuse-invalid-ref", refuse(R::InvalidRef)),
            ("refuse-missing-ref", refuse(R::MissingRef)),
            ("refuse-disabled", refuse(R::Disabled)),
            ("refuse-file-input", refuse(R::FileInput)),
            ("refuse-download-disabled", refuse(R::DownloadDisabled)),
            ("refuse-password-field", refuse(R::PasswordField)),
            ("allow-session", allow(G::Session)),
            ("allow-site-actions", allow(G::SiteActions)),
            ("allow-plain", allow(G::Plain)),
            ("ask-site-actions(session=actions)", ask(O::SiteActions, Some((true, false)))),
            ("ask-one-time-committing", ask(O::OneTimeCommitting, None)),
        ],
        BrowserOp::Type => vec![
            ("refuse-invalid-ref", refuse(R::InvalidRef)),
            ("refuse-missing-ref", refuse(R::MissingRef)),
            ("refuse-password-field", refuse(R::PasswordField)),
            ("refuse-file-input", refuse(R::FileInput)),
            ("refuse-readonly-or-disabled", refuse(R::ReadonlyOrDisabled)),
            ("refuse-empty-text", refuse(R::EmptyText)),
            ("refuse-text-too-long", refuse(R::TextTooLong)),
            ("refuse-invalid-url", refuse(R::InvalidUrl)),
            ("allow-session", allow(G::Session)),
            ("allow-site-actions", allow(G::SiteActions)),
            ("allow-typing", allow(G::Typing)),
            ("allow-plain", allow(G::Plain)),
            ("ask-site-typing", ask(O::SiteTyping, None)),
            ("ask-site-typing(session=actions)", ask(O::SiteTyping, Some((true, false)))),
            ("ask-site-actions(session=actions)", ask(O::SiteActions, Some((true, false)))),
            ("ask-one-time-committing", ask(O::OneTimeCommitting, None)),
        ],
        BrowserOp::Press => vec![
            ("refuse-empty-key", refuse(R::EmptyKey)),
            ("refuse-invalid-key", refuse(R::InvalidKey)),
            ("refuse-blocked-key", refuse(R::BlockedKey)),
            ("allow-session", allow(G::Session)),
            ("allow-plain", allow(G::Plain)),
            ("ask-one-time-key", ask(O::OneTimeKey, None)),
            ("ask-one-time-key(session=actions)", ask(O::OneTimeKey, Some((true, false)))),
        ],
        BrowserOp::Upload => vec![
            ("allow-site-uploads", allow(G::SiteUploads)),
            ("ask-site-uploads", ask(O::SiteUploads, None)),
            ("ask-one-time-upload", ask(O::OneTimeUpload, None)),
        ],
        BrowserOp::Pointer => vec![
            ("refuse-invalid-pointer-action", refuse(R::InvalidPointerAction)),
            ("refuse-no-session", refuse(R::NoSession)),
            ("refuse-invalid-url", refuse(R::InvalidUrl)),
            ("refuse-origin-not-approved", refuse(R::OriginNotApproved)),
            ("refuse-invalid-steps", refuse(R::InvalidSteps)),
            ("refuse-click-uses-ref", refuse(R::ClickUsesRef)),
            ("refuse-drag-both-ref-and-coords", refuse(R::DragBothRefAndCoords)),
            ("refuse-invalid-drag-refs", refuse(R::InvalidDragRefs)),
            ("refuse-missing-ref", refuse(R::MissingRef)),
            ("refuse-disabled", refuse(R::Disabled)),
            ("refuse-password-field", refuse(R::PasswordField)),
            ("refuse-file-input", refuse(R::FileInput)),
            ("refuse-download-disabled", refuse(R::DownloadDisabled)),
            ("refuse-cross-origin-form", refuse(R::CrossOriginForm)),
            ("refuse-cross-origin-link", refuse(R::CrossOriginLink)),
            ("refuse-destructive-drag", refuse(R::DestructiveDrag)),
            ("refuse-coords-out-of-bounds", refuse(R::CoordsOutOfBounds)),
            ("allow-session", allow(G::Session)),
            ("allow-site-actions", allow(G::SiteActions)),
            ("ask-site-actions(session=actions)", ask(O::SiteActions, Some((true, false)))),
            ("ask-one-time-committing", ask(O::OneTimeCommitting, None)),
        ],
    }
}

pub fn enumerate_browser(op: BrowserOp) -> DecisionTable {
    let domain = op.domain();
    let session_bits: Vec<usize> =
        (0..SESSION_FACTS.len()).filter(|i| domain.session_mask >> i & 1 == 1).collect();
    let mut fields = vec![field("first_failing_check", domain.gates)];
    fields.extend(domain.flags.iter().map(|name| field(name, BOOL_VALS)));
    fields.extend(session_bits.iter().map(|&i| field(SESSION_FACTS[i], BOOL_VALS)));
    let flag_count = domain.flags.len();
    enumerate_core(domain.table, fields, &browser_outcomes(op), |row| {
        let flags = (0..flag_count).fold(0, |bits, i| bits | (row[1 + i] as u16) << i);
        let session = session_bits
            .iter()
            .enumerate()
            .fold(0, |bits, (i, &bit)| bits | (row[1 + flag_count + i] as u16) << bit);
        evaluate_browser_review_core(&representative(BrowserClass {
            op,
            gate: row[0],
            flags,
            session,
        }))
    })
}

const PHRASES: [PhraseKind; 3] = [PhraseKind::None, PhraseKind::Send, PhraseKind::Delete];
const PHRASE_VALS: &[&str] = &["none", "send", "delete"];

const fn confirm(
    action_kind: CommitActionKind,
    reason_code: CommitReasonCode,
    target_source: CommitTargetSource,
) -> DesktopCommitDecision {
    DesktopCommitDecision::Confirm { action_kind, reason_code, target_source }
}

const fn refuse_commit(code: CommitRefuseCode) -> DesktopCommitDecision {
    DesktopCommitDecision::Refuse { code }
}

/// The desktop inputs are small enough to enumerate in full, one table per kind.
pub fn enumerate_desktop() -> Vec<DecisionTable> {
    use CommitActionKind as A;
    use CommitReasonCode as C;
    use CommitRefuseCode as R;
    use CommitTargetSource as T;
    const ALLOW: (&str, DesktopCommitDecision) = ("allow", DesktopCommitDecision::Allow);
    const BLOCKED: (&str, DesktopCommitDecision) =
        ("refuse-blocked-menu", refuse_commit(R::BlockedMenu));
    let run = |input: DesktopCommitInput| evaluate_desktop_commit_core(&input);
    let flag = |name| field(name, BOOL_VALS);
    let phrase = |name| field(name, PHRASE_VALS);
    let labelled = |target| {
        [
            ("confirm-send-label", confirm(A::Send, C::DestructiveLabel, target)),
            ("confirm-delete-label", confirm(A::Delete, C::DestructiveLabel, target)),
        ]
    };
    vec![
        enumerate_core(
            "desktop_fixed",
            vec![field("kind", &["tab-switch-only", "press-commit-chord", "other"])],
            &[ALLOW, ("confirm-commit-key", confirm(A::Send, C::CommitKey, T::Chord))],
            |r| {
                run(match r[0] {
                    0 => DesktopCommitInput::TabSwitchOnly {},
                    1 => DesktopCommitInput::PressCommitChord {},
                    _ => DesktopCommitInput::Other {},
                })
            },
        ),
        enumerate_core(
            "desktop_ref_activation",
            vec![flag("blocked"), phrase("phrase_kind"), flag("button_like"), flag("label_empty")],
            &[
                &[ALLOW, BLOCKED][..],
                &labelled(T::Ref),
                &[("confirm-unlabeled", confirm(A::Write, C::UnlabeledButton, T::Ref))],
            ]
            .concat(),
            |r| {
                run(DesktopCommitInput::RefActivation {
                    blocked: r[0] == 1,
                    phrase_kind: PHRASES[r[1]],
                    button_like: r[2] == 1,
                    label_empty: r[3] == 1,
                })
            },
        ),
        enumerate_core(
            "desktop_coordinate_click",
            vec![
                field("host_platform", &["darwin", "win32", "linux"]),
                flag("has_inspection"),
                flag("inspection_ok"),
                flag("is_secure"),
                flag("blocked"),
                phrase("phrase_kind"),
                flag("button_like"),
                flag("label_empty"),
            ],
            &[
                &[
                    ALLOW,
                    BLOCKED,
                    ("refuse-secure-field", refuse_commit(R::SecureFieldClick)),
                    (
                        "confirm-uninspected",
                        confirm(A::Write, C::CoordinateUninspected, T::CoordNonmac),
                    ),
                    (
                        "confirm-inspection-failed",
                        confirm(A::Write, C::InspectionFailed, T::CoordFailed),
                    ),
                ][..],
                &labelled(T::CoordAx),
                &[("confirm-unlabeled", confirm(A::Write, C::UnlabeledButton, T::CoordAx))],
            ]
            .concat(),
            |r| {
                run(DesktopCommitInput::CoordinateClick {
                    host_platform: [
                        DesktopHostPlatform::Darwin,
                        DesktopHostPlatform::Win32,
                        DesktopHostPlatform::Linux,
                    ][r[0]],
                    has_inspection: r[1] == 1,
                    inspection_ok: r[2] == 1,
                    is_secure: r[3] == 1,
                    blocked: r[4] == 1,
                    phrase_kind: PHRASES[r[5]],
                    button_like: r[6] == 1,
                    label_empty: r[7] == 1,
                })
            },
        ),
        enumerate_core(
            "desktop_drag_to_ref",
            vec![phrase("phrase_kind")],
            &[&[ALLOW][..], &labelled(T::DragTo)].concat(),
            |r| run(DesktopCommitInput::DragToRef { phrase_kind: PHRASES[r[0]] }),
        ),
        enumerate_core(
            "desktop_return_or_newline",
            vec![
                flag("is_newline"),
                flag("inspection_ok"),
                flag("is_secure"),
                flag("blocked_focused"),
                phrase("focused_phrase"),
                phrase("default_btn_phrase"),
                flag("focused_button_like"),
                flag("focused_label_empty"),
                flag("is_messaging_or_mail"),
                flag("is_browser_commit_web"),
            ],
            &[
                ALLOW,
                BLOCKED,
                ("refuse-secure-field", refuse_commit(R::SecureFieldSubmit)),
                ("confirm-key-send-focused", confirm(A::Send, C::CommitKey, T::Focused)),
                ("confirm-key-delete-focused", confirm(A::Delete, C::CommitKey, T::Focused)),
                ("confirm-key-send-default-button", confirm(A::Send, C::CommitKey, T::DefaultButton)),
                ("confirm-key-delete-default-button", confirm(A::Delete, C::CommitKey, T::DefaultButton)),
                ("confirm-key-send-messaging-app", confirm(A::Send, C::CommitKey, T::MessagingApp)),
                ("confirm-key-send-commit-web", confirm(A::Send, C::CommitKey, T::CommitWeb)),
                ("confirm-newline-send-focused", confirm(A::Send, C::CommitNewline, T::Focused)),
                ("confirm-newline-delete-focused", confirm(A::Delete, C::CommitNewline, T::Focused)),
                ("confirm-newline-send-default-button", confirm(A::Send, C::CommitNewline, T::DefaultButton)),
                ("confirm-newline-delete-default-button", confirm(A::Delete, C::CommitNewline, T::DefaultButton)),
                ("confirm-newline-send-messaging-app", confirm(A::Send, C::CommitNewline, T::MessagingApp)),
                ("confirm-newline-send-commit-web", confirm(A::Send, C::CommitNewline, T::CommitWeb)),
                ("confirm-unlabeled", confirm(A::Write, C::UnlabeledButton, T::FocusedUnlabeled)),
            ],
            |r| {
                run(DesktopCommitInput::ReturnOrNewline {
                    is_newline: r[0] == 1,
                    inspection_ok: r[1] == 1,
                    is_secure: r[2] == 1,
                    blocked_focused: r[3] == 1,
                    focused_phrase: PHRASES[r[4]],
                    default_btn_phrase: PHRASES[r[5]],
                    focused_button_like: r[6] == 1,
                    focused_label_empty: r[7] == 1,
                    is_messaging_or_mail: r[8] == 1,
                    is_browser_commit_web: r[9] == 1,
                })
            },
        ),
        enumerate_core(
            "desktop_press_space",
            vec![
                flag("inspection_ok"),
                flag("blocked_focused"),
                flag("focused_button_like"),
                phrase("focused_phrase"),
                flag("focused_label_empty"),
            ],
            &[
                ALLOW,
                BLOCKED,
                ("confirm-send-focused", confirm(A::Send, C::CommitKey, T::SpaceFocused)),
                ("confirm-delete-focused", confirm(A::Delete, C::CommitKey, T::SpaceFocused)),
                ("confirm-unlabeled", confirm(A::Write, C::UnlabeledButton, T::SpaceUnlabeled)),
            ],
            |r| {
                run(DesktopCommitInput::PressSpace {
                    inspection_ok: r[0] == 1,
                    blocked_focused: r[1] == 1,
                    focused_button_like: r[2] == 1,
                    focused_phrase: PHRASES[r[3]],
                    focused_label_empty: r[4] == 1,
                })
            },
        ),
    ]
}

pub fn enumerate_all() -> Vec<DecisionTable> {
    let mut tables = vec![
        enumerate_builtin_connector(),
        enumerate_other_app(),
        enumerate_host_write(),
        enumerate_card_consent(),
    ];
    tables.extend(BROWSER_OPS.map(enumerate_browser));
    tables.extend(enumerate_desktop());
    tables
}

// ============================================================================
// Canonical JSON summary rendering (no serde_json native dependency needed)
// ============================================================================

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn render_summary_json(tables: &[DecisionTable]) -> String {
    let mut out = String::from("{\n  \"version\": 1,\n  \"cores\": {\n");
    for (ti, table) in tables.iter().enumerate() {
        if ti > 0 {
            out.push_str(",\n");
        }
        let _ = writeln!(&mut out, "    {}: {{", json_escape(&table.schema.name));
        let _ = writeln!(&mut out, "      \"sha256\": {},", json_escape(&table.sha256));
        let _ = writeln!(&mut out, "      \"totalInputs\": {},", table.schema.total_inputs());
        out.push_str("      \"counts\": {\n");
        for (oi, (name, count)) in table
            .schema
            .outcomes
            .iter()
            .zip(table.counts.iter())
            .enumerate()
        {
            if oi > 0 {
                out.push_str(",\n");
            }
            let _ = write!(&mut out, "        {}: {count}", json_escape(name));
        }
        out.push_str("\n      }\n    }");
    }
    out.push_str("\n  }\n}\n");
    out
}

// ============================================================================
// Exact bottom-up cube-merging diff
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffCube {
    pub masks: [u64; MAX_FIELDS],
    pub count: u64,
}

fn cube_size(masks: &[u64; MAX_FIELDS], num_fields: usize) -> u64 {
    masks[..num_fields]
        .iter()
        .fold(1u64, |acc, &m| acc * (m.count_ones() as u64))
}

fn merge_transition_cubes(
    dim: usize,
    start: usize,
    dims: &[usize],
    strides: &[usize],
    old_outcomes: &[u8],
    new_outcomes: &[u8],
    old_target: u8,
    new_target: u8,
) -> Vec<DiffCube> {
    let num_fields = dims.len();
    if dim == num_fields {
        return if old_outcomes[start] == old_target && new_outcomes[start] == new_target {
            vec![DiffCube {
                masks: [0u64; MAX_FIELDS],
                count: 1,
            }]
        } else {
            Vec::new()
        };
    }

    let k = dims[dim];
    let stride = strides[dim];
    let mut grouped: HashMap<[u64; MAX_FIELDS], (u64, u64)> = HashMap::new();
    let mut any = false;

    for v in 0..k {
        let children = merge_transition_cubes(
            dim + 1,
            start + v * stride,
            dims,
            strides,
            old_outcomes,
            new_outcomes,
            old_target,
            new_target,
        );
        if children.is_empty() {
            continue;
        }
        any = true;
        let bit = 1u64 << v;
        for child in children {
            let entry = grouped.entry(child.masks).or_insert((0u64, 0u64));
            entry.0 |= bit;
            entry.1 += child.count;
        }
    }

    if !any {
        return Vec::new();
    }

    let mut out = Vec::with_capacity(grouped.len());
    for (mut masks, (val_mask, count)) in grouped {
        masks[dim] = val_mask;
        out.push(DiffCube { masks, count });
    }
    out
}

pub fn transition_cubes(
    base: &DecisionTable,
    head: &DecisionTable,
    old_target: u8,
    new_target: u8,
) -> Vec<DiffCube> {
    let dims: Vec<usize> = head.schema.fields.iter().map(|f| f.values.len()).collect();
    let strides = head.schema.strides();
    let mut cubes = merge_transition_cubes(
        0,
        0,
        &dims,
        &strides,
        &base.outcomes,
        &head.outcomes,
        old_target,
        new_target,
    );
    cubes.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| a.masks[..dims.len()].cmp(&b.masks[..dims.len()]))
    });
    cubes
}

fn format_cube(schema: &CoreSchema, cube: &DiffCube) -> String {
    let mut parts: Vec<String> = Vec::new();
    for (i, field) in schema.fields.iter().enumerate() {
        let mask = cube.masks[i];
        let full = (!0u64) >> (64 - field.values.len());
        if mask == full {
            continue;
        }
        let chosen: Vec<&str> = field
            .values
            .iter()
            .enumerate()
            .filter_map(|(v, name)| ((mask & (1u64 << v)) != 0).then_some(name.as_str()))
            .collect();
        if chosen.len() == 1 {
            parts.push(format!("{}={}", field.name, chosen[0]));
        } else {
            parts.push(format!("{}={{{}}}", field.name, chosen.join("|")));
        }
    }
    if parts.is_empty() {
        "ALL inputs".to_string()
    } else {
        parts.join(", ")
    }
}

pub fn diff_tables(base: &DecisionTable, head: &DecisionTable) -> String {
    let mut out = String::new();
    let _ = writeln!(&mut out, "### Core `{}`", head.schema.name);
    if base.schema != head.schema {
        let _ = writeln!(&mut out, "Schema changed (`{}` -> `{}`).", base.sha256, head.sha256);
        let _ = writeln!(
            &mut out,
            "Total inputs: {} -> {}.",
            base.schema.total_inputs(),
            head.schema.total_inputs()
        );
        let _ = writeln!(&mut out, "Outcome counts (base -> head):");
        let mut all_outcomes: Vec<&str> = base
            .schema
            .outcomes
            .iter()
            .chain(head.schema.outcomes.iter())
            .map(String::as_str)
            .collect();
        all_outcomes.sort();
        all_outcomes.dedup();
        for name in all_outcomes {
            let bc = base
                .schema
                .outcomes
                .iter()
                .position(|o| o == name)
                .map_or(0, |i| base.counts[i]);
            let hc = head
                .schema
                .outcomes
                .iter()
                .position(|o| o == name)
                .map_or(0, |i| head.counts[i]);
            if bc != hc {
                let _ = writeln!(&mut out, "  - `{name}`: {bc} -> {hc}");
            }
        }
        return out;
    }

    if base.outcomes == head.outcomes {
        let _ = writeln!(&mut out, "Unchanged (`{}`).", head.sha256);
        return out;
    }

    let n_out = head.schema.outcomes.len();
    let mut trans_counts = vec![0u64; n_out * n_out];
    let mut changed_total = 0u64;
    for (&bo, &ho) in base.outcomes.iter().zip(head.outcomes.iter()) {
        if bo != ho {
            trans_counts[bo as usize * n_out + ho as usize] += 1;
            changed_total += 1;
        }
    }
    let _ = writeln!(
        &mut out,
        "Changed {changed_total} of {} inputs (`{}` -> `{}`).",
        head.schema.total_inputs(),
        base.sha256,
        head.sha256
    );
    for old_o in 0..n_out {
        for new_o in 0..n_out {
            let count = trans_counts[old_o * n_out + new_o];
            if count == 0 {
                continue;
            }
            let _ = writeln!(
                &mut out,
                "\n`{}` -> `{}` ({count} inputs):",
                head.schema.outcomes[old_o], head.schema.outcomes[new_o]
            );
            let cubes = transition_cubes(base, head, old_o as u8, new_o as u8);
            let num_fields = head.schema.fields.len();
            debug_assert_eq!(
                cubes.iter().map(|c| cube_size(&c.masks, num_fields)).sum::<u64>(),
                count
            );
            for cube in cubes.iter().take(MAX_DISPLAYED_CLASSES) {
                let _ = writeln!(
                    &mut out,
                    "  - {} inputs: {}",
                    cube.count,
                    format_cube(&head.schema, cube)
                );
            }
            if cubes.len() > MAX_DISPLAYED_CLASSES {
                let _ = writeln!(
                    &mut out,
                    "  - ... and {} more input classes",
                    cubes.len() - MAX_DISPLAYED_CLASSES
                );
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn sha256_str(s: &str) -> String {
        let mut h = Sha256::new();
        h.update(s.as_bytes());
        h.finalize_hex()
    }

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_str(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_str("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_str("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        assert_eq!(
            sha256_str(
                "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu"
            ),
            "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
        );
    }

    #[test]
    fn exhaustive_tables_cover_all_inputs_and_preserve_gap2_properties() {
        let tables = enumerate_all();
        let sizes: Vec<(&str, usize)> =
            tables.iter().map(|t| (t.schema.name.as_str(), t.schema.total_inputs())).collect();
        assert_eq!(
            sizes,
            [
                ("builtin_connector", 1_013_760),
                ("other_app", 405_504),
                ("host_write", 2_097_152),
                ("card_consent", 806_400),
                ("browser_open", 12_288),
                ("browser_click", 114_688),
                ("browser_type", 1_179_648),
                ("browser_press", 2_048),
                ("browser_pointer", 4_352),
                ("browser_upload", 1_024),
                ("desktop_fixed", 3),
                ("desktop_ref_activation", 24),
                ("desktop_coordinate_click", 576),
                ("desktop_drag_to_ref", 3),
                ("desktop_return_or_newline", 2_304),
                ("desktop_press_space", 48),
            ]
        );
        for t in &tables {
            assert_eq!(
                t.counts.iter().sum::<u64>(),
                t.schema.total_inputs() as u64,
                "count mismatch for {}",
                t.schema.name
            );
            assert_eq!(t.sha256.len(), 64);
        }

        // Binary round-trip on the smallest table.
        let encoded = tables[1].encode_binary();
        let decoded = DecisionTable::decode_binary(&encoded).unwrap();
        assert_eq!(decoded.sha256, tables[1].sha256);
        assert_eq!(decoded.outcomes, tables[1].outcomes);
    }

    #[test]
    fn cube_merging_diff_is_exact_and_disjoint() {
        let schema = builtin_schema();
        let base = enumerate_builtin_connector();
        let mut mutated_outcomes = base.outcomes.clone();
        let strides = schema.strides();
        let dims: Vec<usize> = schema.fields.iter().map(|f| f.values.len()).collect();
        let mut expected_diff: BTreeSet<usize> = BTreeSet::new();

        // Simulate dropping `!f.has_alternate_account` in SensitiveAllow:
        // change SensitiveAsk(outbound=false) -> SensitiveAllow when
        // conn_status=ready, access!=read, action=declared:*, coverage=verified,
        // sensitive=allowed:*, has_alternate_account=true, and not outbound.
        let sens_ask_idx = builtin_outcome_index(BuiltinVerdictCore::SensitiveAsk { outbound: false });
        let sens_allow_idx = builtin_outcome_index(BuiltinVerdictCore::SensitiveAllow);
        for idx in 0..base.outcomes.len() {
            let get = |f: usize| (idx / strides[f]) % dims[f];
            let conn_ready = get(0) == 3;
            let non_read = get(1) != 0;
            let declared_change = (1..=5).contains(&get(3));
            let verified = get(4) == 0;
            let sens_allowed = get(9) == 3 || get(9) == 4;
            let has_alt = get(11) == 1;
            if conn_ready
                && non_read
                && declared_change
                && verified
                && sens_allowed
                && has_alt
                && base.outcomes[idx] == sens_ask_idx
            {
                mutated_outcomes[idx] = sens_allow_idx;
                expected_diff.insert(idx);
            }
        }
        assert!(!expected_diff.is_empty());
        let mutated = DecisionTable::from_raw(schema.clone(), mutated_outcomes).unwrap();
        let cubes = transition_cubes(&base, &mutated, sens_ask_idx, sens_allow_idx);

        // Reconstruct every index from cubes and assert exact disjoint equality.
        let mut reconstructed: BTreeSet<usize> = BTreeSet::new();
        let mut sum_counts = 0u64;
        for cube in &cubes {
            assert_eq!(cube.count, cube_size(&cube.masks, dims.len()));
            sum_counts += cube.count;
            let mut idxs = vec![0usize];
            for d in 0..dims.len() {
                let mut next = Vec::new();
                for v in 0..dims[d] {
                    if (cube.masks[d] & (1u64 << v)) != 0 {
                        for &prefix in &idxs {
                            next.push(prefix + v * strides[d]);
                        }
                    }
                }
                idxs = next;
            }
            for i in idxs {
                assert!(reconstructed.insert(i), "overlapping cubes at index {i}");
            }
        }
        assert_eq!(sum_counts, expected_diff.len() as u64);
        assert_eq!(reconstructed, expected_diff);
        let report = diff_tables(&base, &mutated);
        assert!(report.contains("has_alternate_account=true"));
        assert!(report.contains("`sensitive-ask(outbound=false)` -> `sensitive-allow`"));
    }
}

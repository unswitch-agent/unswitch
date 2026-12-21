//! Finite input classes for the browser review core, used by decision tables and proofs.
//!
//! The raw inputs have up to 27 independent flags. Refusal checks run in a fixed
//! order, so only the first failing one matters, and each operation ignores some
//! session facts. `classify` maps an input to its class and `representative`
//! maps a class back to one input. Kani proves that the core decides every input
//! exactly as it decides its representative, so a table over classes covers all inputs.

use crate::browser_review::{BrowserReviewInput, BrowserSessionFacts};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserOp {
    Open,
    Click,
    Type,
    Press,
    Pointer,
    Upload,
}

pub const BROWSER_OPS: [BrowserOp; 6] = [
    BrowserOp::Open,
    BrowserOp::Click,
    BrowserOp::Type,
    BrowserOp::Press,
    BrowserOp::Pointer,
    BrowserOp::Upload,
];

/// Bit order of every session mask and of `BrowserClass::session`.
pub const SESSION_FACTS: [&str; 10] = [
    "scheduled",
    "has_snapshot",
    "snapshot_chat_matches",
    "snapshot_is_agent_mode",
    "snapshot_session_actions",
    "origin_in_approved_origins",
    "current_url_origin_matches",
    "current_url_exact_matches_snapshot",
    "origin_in_resource_origins",
    "site_resources_granted",
];

const PAGE_FACTS: u16 = 0b00_0111_1111;
const TYPING_FACTS: u16 = 0b00_1111_1111;
const OPEN_FACTS: u16 = 0b11_0011_1111;

pub struct BrowserDomain {
    pub table: &'static str,
    /// The first failing refusal check. Passing classes start with "pass".
    pub gates: &'static [&'static str],
    pub flags: &'static [&'static str],
    pub session_mask: u16,
}

impl BrowserOp {
    pub const fn domain(self) -> BrowserDomain {
        match self {
            Self::Open => BrowserDomain {
                table: "browser_open",
                gates: &["pass", "invalid-url", "web-rule-denied"],
                flags: &[
                    "site_links_granted",
                    "can_remember_link",
                    "site_access_granted",
                    "is_origin_root",
                ],
                session_mask: OPEN_FACTS,
            },
            Self::Click => BrowserDomain {
                table: "browser_click",
                gates: &[
                    "pass",
                    "invalid-ref",
                    "missing-ref",
                    "disabled",
                    "file-input",
                    "download-link",
                    "password",
                ],
                flags: &[
                    "has_destructive",
                    "has_consent",
                    "is_submit",
                    "routine_submit",
                    "cross_origin_form",
                    "cross_origin_href",
                    "site_actions_granted",
                ],
                session_mask: PAGE_FACTS,
            },
            Self::Type => BrowserDomain {
                table: "browser_type",
                gates: &[
                    "pass",
                    "invalid-ref",
                    "missing-ref",
                    "password",
                    "file-input",
                    "disabled-or-readonly",
                    "empty-text",
                    "text-too-long",
                    "invalid-url",
                ],
                flags: &[
                    "is_submit",
                    "has_risky_text",
                    "cross_origin_form",
                    "press_enter",
                    "private_data_read",
                    "text_over_200",
                    "site_actions_granted",
                    "site_typing_granted",
                    "chat_typing_allowed",
                ],
                session_mask: TYPING_FACTS,
            },
            Self::Press => BrowserDomain {
                table: "browser_press",
                gates: &["pass", "empty-key", "invalid-key", "blocked-key"],
                flags: &["key_risky", "key_submits"],
                session_mask: PAGE_FACTS,
            },
            Self::Upload => BrowserDomain {
                table: "browser_upload",
                gates: &["pass"],
                flags: &["images_only", "cross_origin_form", "site_uploads_granted"],
                session_mask: PAGE_FACTS,
            },
            Self::Pointer => BrowserDomain {
                table: "browser_pointer",
                gates: &[
                    "pass-coords",
                    "pass-refs",
                    "invalid-action",
                    "invalid-url",
                    "invalid-steps",
                    "click-has-ref",
                    "drag-refs-and-coords",
                    "invalid-drag-refs",
                    "missing-ref",
                    "disabled",
                    "password",
                    "file-input",
                    "download-link",
                    "cross-origin-form",
                    "cross-origin-link",
                    "destructive",
                    "coords-out-of-bounds",
                ],
                flags: &["site_actions_granted"],
                session_mask: PAGE_FACTS,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BrowserClass {
    pub op: BrowserOp,
    pub gate: usize,
    pub flags: u16,
    pub session: u16,
}

impl BrowserClass {
    /// Every class within these bounds is a row of the operation's table.
    pub fn in_domain(self) -> bool {
        let domain = self.op.domain();
        self.gate < domain.gates.len()
            && self.flags >> domain.flags.len() == 0
            && self.session & !domain.session_mask == 0
    }
}

fn pack(bits: &[bool]) -> u16 {
    let mut out = 0;
    let mut i = 0;
    while i < bits.len() {
        out |= (bits[i] as u16) << i;
        i += 1;
    }
    out
}

fn first_failure(passing: usize, failures: &[(usize, bool)]) -> usize {
    let mut i = 0;
    while i < failures.len() {
        if failures[i].1 {
            return failures[i].0;
        }
        i += 1;
    }
    passing
}

fn pack_session(s: &BrowserSessionFacts) -> u16 {
    pack(&[
        s.scheduled,
        s.has_snapshot,
        s.snapshot_chat_matches,
        s.snapshot_is_agent_mode,
        s.snapshot_session_actions,
        s.origin_in_approved_origins,
        s.current_url_origin_matches,
        s.current_url_exact_matches_snapshot,
        s.origin_in_resource_origins,
        s.site_resources_granted,
    ])
}

fn unpack_session(bits: u16) -> BrowserSessionFacts {
    let on = |i: u16| bits >> i & 1 == 1;
    BrowserSessionFacts {
        scheduled: on(0),
        has_snapshot: on(1),
        snapshot_chat_matches: on(2),
        snapshot_is_agent_mode: on(3),
        snapshot_session_actions: on(4),
        origin_in_approved_origins: on(5),
        current_url_origin_matches: on(6),
        current_url_exact_matches_snapshot: on(7),
        origin_in_resource_origins: on(8),
        site_resources_granted: on(9),
    }
}

pub fn classify(input: &BrowserReviewInput) -> BrowserClass {
    let (op, gate, flags, session) = match input {
        BrowserReviewInput::Open {
            url_valid,
            web_rule_denied,
            site_links_granted,
            can_remember_link,
            site_access_granted,
            is_origin_root,
            session,
        } => (
            BrowserOp::Open,
            first_failure(0, &[(1, !*url_valid), (2, *web_rule_denied)]),
            pack(&[
                *site_links_granted,
                *can_remember_link,
                *site_access_granted,
                *is_origin_root,
            ]),
            session,
        ),
        BrowserReviewInput::Click {
            ref_format_valid,
            has_ref_meta,
            disabled,
            is_file_input,
            is_download_link,
            is_password,
            has_destructive,
            has_consent,
            is_submit,
            routine_submit,
            cross_origin_form,
            cross_origin_href,
            site_actions_granted,
            session,
        } => (
            BrowserOp::Click,
            first_failure(
                0,
                &[
                    (1, !*ref_format_valid),
                    (2, !*has_ref_meta),
                    (3, *disabled),
                    (4, *is_file_input),
                    (5, *is_download_link),
                    (6, *is_password),
                ],
            ),
            pack(&[
                *has_destructive,
                *has_consent,
                *is_submit,
                *routine_submit,
                *cross_origin_form,
                *cross_origin_href,
                *site_actions_granted,
            ]),
            session,
        ),
        BrowserReviewInput::Type {
            ref_format_valid,
            has_ref_meta,
            is_password,
            is_file_input,
            disabled_or_readonly,
            text_empty,
            text_too_long,
            url_valid,
            is_submit,
            has_risky_text,
            cross_origin_form,
            press_enter,
            private_data_read,
            text_over_200,
            site_actions_granted,
            site_typing_granted,
            chat_typing_allowed,
            session,
        } => (
            BrowserOp::Type,
            first_failure(
                0,
                &[
                    (1, !*ref_format_valid),
                    (2, !*has_ref_meta),
                    (3, *is_password),
                    (4, *is_file_input),
                    (5, *disabled_or_readonly),
                    (6, *text_empty),
                    (7, *text_too_long),
                    (8, !*url_valid),
                ],
            ),
            pack(&[
                *is_submit,
                *has_risky_text,
                *cross_origin_form,
                *press_enter,
                *private_data_read,
                *text_over_200,
                *site_actions_granted,
                *site_typing_granted,
                *chat_typing_allowed,
            ]),
            session,
        ),
        BrowserReviewInput::Press {
            key_empty,
            key_invalid,
            key_blocked,
            key_risky,
            key_submits,
            session,
        } => (
            BrowserOp::Press,
            first_failure(0, &[(1, *key_empty), (2, *key_invalid), (3, *key_blocked)]),
            pack(&[*key_risky, *key_submits]),
            session,
        ),
        BrowserReviewInput::Upload {
            images_only,
            cross_origin_form,
            site_uploads_granted,
            session,
        } => (
            BrowserOp::Upload,
            0,
            pack(&[*images_only, *cross_origin_form, *site_uploads_granted]),
            session,
        ),
        BrowserReviewInput::Pointer {
            action_valid,
            url_valid,
            steps_valid,
            click_has_ref,
            drag_ref_mode,
            drag_has_coords,
            refs_format_valid,
            refs_present,
            ref_disabled,
            ref_password,
            ref_file_input,
            ref_download,
            ref_cross_origin_form,
            ref_cross_origin_href,
            ref_destructive,
            coords_in_bounds,
            site_actions_granted,
            session,
        } => {
            let refs = *drag_ref_mode;
            (
                BrowserOp::Pointer,
                first_failure(
                    refs as usize,
                    &[
                        (2, !*action_valid),
                        (3, !*url_valid),
                        (4, !*steps_valid),
                        (5, *click_has_ref),
                        (6, refs && *drag_has_coords),
                        (7, refs && !*refs_format_valid),
                        (8, refs && !*refs_present),
                        (9, refs && *ref_disabled),
                        (10, refs && *ref_password),
                        (11, refs && *ref_file_input),
                        (12, refs && *ref_download),
                        (13, refs && *ref_cross_origin_form),
                        (14, refs && *ref_cross_origin_href),
                        (15, refs && *ref_destructive),
                        (16, !refs && !*coords_in_bounds),
                    ],
                ),
                pack(&[*site_actions_granted]),
                session,
            )
        }
    };
    BrowserClass {
        op,
        gate,
        flags,
        session: pack_session(session) & op.domain().session_mask,
    }
}

pub fn representative(class: BrowserClass) -> BrowserReviewInput {
    let failed = |gate: usize| class.gate == gate;
    let on = |i: u16| class.flags >> i & 1 == 1;
    let session = unpack_session(class.session);
    match class.op {
        BrowserOp::Open => BrowserReviewInput::Open {
            url_valid: !failed(1),
            web_rule_denied: failed(2),
            site_links_granted: on(0),
            can_remember_link: on(1),
            site_access_granted: on(2),
            is_origin_root: on(3),
            session,
        },
        BrowserOp::Click => BrowserReviewInput::Click {
            ref_format_valid: !failed(1),
            has_ref_meta: !failed(2),
            disabled: failed(3),
            is_file_input: failed(4),
            is_download_link: failed(5),
            is_password: failed(6),
            has_destructive: on(0),
            has_consent: on(1),
            is_submit: on(2),
            routine_submit: on(3),
            cross_origin_form: on(4),
            cross_origin_href: on(5),
            site_actions_granted: on(6),
            session,
        },
        BrowserOp::Type => BrowserReviewInput::Type {
            ref_format_valid: !failed(1),
            has_ref_meta: !failed(2),
            is_password: failed(3),
            is_file_input: failed(4),
            disabled_or_readonly: failed(5),
            text_empty: failed(6),
            text_too_long: failed(7),
            url_valid: !failed(8),
            is_submit: on(0),
            has_risky_text: on(1),
            cross_origin_form: on(2),
            press_enter: on(3),
            private_data_read: on(4),
            text_over_200: on(5),
            site_actions_granted: on(6),
            site_typing_granted: on(7),
            chat_typing_allowed: on(8),
            session,
        },
        BrowserOp::Press => BrowserReviewInput::Press {
            key_empty: failed(1),
            key_invalid: failed(2),
            key_blocked: failed(3),
            key_risky: on(0),
            key_submits: on(1),
            session,
        },
        BrowserOp::Upload => BrowserReviewInput::Upload {
            images_only: on(0),
            cross_origin_form: on(1),
            site_uploads_granted: on(2),
            session,
        },
        BrowserOp::Pointer => BrowserReviewInput::Pointer {
            action_valid: !failed(2),
            url_valid: !failed(3),
            steps_valid: !failed(4),
            click_has_ref: failed(5),
            drag_ref_mode: failed(1) || (class.gate >= 6 && class.gate <= 15),
            drag_has_coords: failed(6),
            refs_format_valid: !failed(7),
            refs_present: !failed(8),
            ref_disabled: failed(9),
            ref_password: failed(10),
            ref_file_input: failed(11),
            ref_download: failed(12),
            ref_cross_origin_form: failed(13),
            ref_cross_origin_href: failed(14),
            ref_destructive: failed(15),
            coords_in_bounds: !failed(16),
            site_actions_granted: on(0),
            session,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classes_round_trip_through_their_representative() {
        for op in BROWSER_OPS {
            let domain = op.domain();
            for gate in 0..domain.gates.len() {
                for flags in 0..1u16 << domain.flags.len() {
                    for session in [0, domain.session_mask, 0b10_1010_1010 & domain.session_mask] {
                        let class = BrowserClass { op, gate, flags, session };
                        assert!(class.in_domain());
                        assert_eq!(classify(&representative(class)), class);
                    }
                }
            }
            let outside = BrowserClass { op, gate: domain.gates.len(), flags: 0, session: 0 };
            assert!(!outside.in_domain());
            assert!(!BrowserClass { gate: 0, flags: 1 << domain.flags.len(), ..outside }.in_domain());
            assert!(!BrowserClass { gate: 0, session: !domain.session_mask, ..outside }.in_domain());
        }
    }
}

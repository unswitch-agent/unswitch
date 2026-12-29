//! Kani formal verification proof harnesses for `unswitch-policy`.

use crate::authorization::{assemble, current, AuthorizationFacts, Mode};
use crate::browser_review::{
    evaluate_browser_review_core, BrowserAllowGrant, BrowserReviewDecision, BrowserReviewInput,
    BrowserSessionFacts,
};
use crate::browser_review_domain::{classify, representative};
use crate::card_consent::{
    decide_card_consent_core, CardConsentDecision, CardConsentFlags, CardContext, CardKind,
    DestOnlyFlag, OneTimeReason, ProposalClass,
};
use crate::connector_access::{
    classify_action_flags, decide_builtin_connector_core, decide_other_app_core,
    discloses_private_context, is_lasting_flags, ActionKind, BuiltinAction, BuiltinVerdictCore,
    BuiltinVerdictFlags, ConnStatus, ConnectorAccess, OtherAppAction, OtherAppVerdictCore,
    OtherAppVerdictFlags, OtherToolkitState, ParamCoverage, PrivateContextSeen,
    RestrictiveOtherAccess, SensitiveState,
};
use crate::desktop_commit_gate::{
    evaluate_desktop_commit_core, DesktopCommitDecision, DesktopCommitInput, DesktopHostPlatform,
    PhraseKind,
};
use crate::host_permissions::{
    intersect_host_capability_flags, HostCapabilityFlags, LIVE_CONSENT_VERSION,
};
use crate::host_write::{
    decide_host_write_policy_core, is_unsafe_path_char, last_dot_ext, matches_env_file_bytes,
    HostWriteCoreOutcome, HostWriteFlags, HostWriteOp,
};
use crate::permission_commit::{
    plan_permission_commit, CommitKeySpec, CommitPlanInput, KeyDisposition,
};
use crate::ssrf::{is_private_ipv4_octets, is_private_ipv6_bytes};
use crate::web_policy::{
    evaluate_web_decision_core, has_tricky_path_encoding_bytes, WebCoreOutcome, WebRuleMatch,
};

#[kani::proof]
fn proof_ipv4_all_private_ranges_rejected() {
    let a: u8 = kani::any();
    let b: u8 = kani::any();
    let c: u8 = kani::any();
    let d: u8 = kani::any();

    let is_private = is_private_ipv4_octets(a, b, c, d);
    let expected = a == 0
        || a == 10
        || (a == 100 && (64..=127).contains(&b))
        || a == 127
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 192 && b == 0 && c == 2)
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224;

    assert_eq!(is_private, expected);
}

#[kani::proof]
fn proof_ipv6_mapped_equals_ipv4() {
    let a: u8 = kani::any();
    let b: u8 = kani::any();
    let c: u8 = kani::any();
    let d: u8 = kani::any();

    let mapped = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, a, b, c, d];
    assert_eq!(
        is_private_ipv6_bytes(&mapped),
        is_private_ipv4_octets(a, b, c, d)
    );
}

#[kani::proof]
fn proof_ipv6_all_reserved_prefixes_rejected() {
    let b: [u8; 16] = kani::any();
    let res = is_private_ipv6_bytes(&b);

    let zeros_0_15 = b[0..15].iter().all(|&x| x == 0);
    let zeros_0_12 = b[0..12].iter().all(|&x| x == 0);
    let zeros_0_10 = b[0..10].iter().all(|&x| x == 0);
    let zeros_0_8 = b[0..8].iter().all(|&x| x == 0);

    if zeros_0_15 && (b[15] == 0 || b[15] == 1) {
        assert!(res);
    }
    if zeros_0_8 && b[8] == 0xff && b[9] == 0xff && b[10] == 0 && b[11] == 0 {
        assert!(res);
    }
    if zeros_0_12 && !(zeros_0_10 && b[10] == 0xff && b[11] == 0xff) {
        assert!(res);
    }
    if b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b {
        if b[4..12].iter().all(|&x| x == 0) || (b[4] == 0x00 && b[5] == 0x01) {
            assert!(res);
        }
    }
    if b[0] == 0x01 && b[1] == 0x00 && b[2..8].iter().all(|&x| x == 0) {
        assert!(res);
    }
    if b[0] == 0x20 && b[1] == 0x01 && b[2] <= 0x01 {
        assert!(res);
    }
    if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8 {
        assert!(res);
    }
    if b[0] == 0x20 && b[1] == 0x02 {
        assert!(res);
    }
    if b[0] == 0x3f && b[1] == 0xff && (b[2] & 0xf0) == 0x00 {
        assert!(res);
    }
    if b[0] == 0x5f && b[1] == 0x00 {
        assert!(res);
    }
    if (b[0] & 0xfe) == 0xfc {
        assert!(res);
    }
    if b[0] == 0xfe && ((b[1] & 0xc0) == 0x80 || (b[1] & 0xc0) == 0xc0) {
        assert!(res);
    }
    if b[0] == 0xff {
        assert!(res);
    }
}

fn any_rule() -> WebRuleMatch {
    WebRuleMatch {
        target_matches: kani::any(),
        is_read: kani::any(),
        is_deny: kani::any(),
    }
}

#[kani::proof]
fn proof_web_policy_deny_dominates_allow() {
    let request_is_read: bool = kani::any();
    let rules = [any_rule(), any_rule(), any_rule()];
    let has_matching_deny = rules
        .iter()
        .any(|r| r.target_matches && r.is_read == request_is_read && r.is_deny);
    kani::assume(has_matching_deny);

    assert_eq!(
        evaluate_web_decision_core(false, request_is_read, rules),
        WebCoreOutcome::UserDeny
    );
}

#[kani::proof]
fn proof_web_policy_connector_overrides_user_allow() {
    let request_is_read: bool = kani::any();
    let rules = [any_rule(), any_rule(), any_rule()];
    assert_eq!(
        evaluate_web_decision_core(true, request_is_read, rules),
        WebCoreOutcome::ConnectorDeny
    );
}

#[kani::proof]
fn proof_web_policy_read_write_isolated() {
    let request_is_read: bool = kani::any();
    let mut rules = [any_rule(), any_rule(), any_rule()];
    for r in &mut rules {
        r.is_read = !request_is_read;
    }
    assert_eq!(
        evaluate_web_decision_core(false, request_is_read, rules),
        WebCoreOutcome::Review
    );
}

#[kani::proof]
fn proof_web_policy_path_encoding_fail_closed() {
    let mut buf: [u8; 8] = kani::any();
    let kind: u8 = kani::any();
    kani::assume(kind < 17);
    let idx: usize = kani::any();
    match kind {
        0 => {
            kani::assume(idx < 8);
            buf[idx] = b';';
        }
        1 => {
            kani::assume(idx < 7);
            buf[idx] = b'/';
            buf[idx + 1] = b'/';
        }
        _ => {
            kani::assume(idx < 6);
            buf[idx] = b'%';
            let (h1, h2) = match kind {
                2 => (b'2', b'5'),
                3 => (b'2', b'e'),
                4 => (b'2', b'E'),
                5 => (b'2', b'f'),
                6 => (b'2', b'F'),
                7 => (b'3', b'f'),
                8 => (b'3', b'F'),
                9 => (b'5', b'c'),
                10 => (b'5', b'C'),
                11 => (b'3', b'b'),
                12 => (b'3', b'B'),
                13 => (b'7', b'f'),
                14 => (b'7', b'F'),
                15 => {
                    let first: bool = kani::any();
                    (if first { b'0' } else { b'1' }, kani::any())
                }
                _ => {
                    // A space at either end of a name.
                    let before = idx == 0 || buf[idx - 1] == b'/';
                    let after = idx + 3 == 8 || buf[idx + 3] == b'/';
                    kani::assume(before || after);
                    (b'2', b'0')
                }
            };
            buf[idx + 1] = h1;
            buf[idx + 2] = h2;
        }
    }
    assert!(has_tricky_path_encoding_bytes(&buf));
}

#[kani::proof]
fn proof_permission_commit_fail_closed() {
    let specs = [
        CommitKeySpec {
            had_initial: kani::any(),
            has_next: kani::any(),
            has_restriction: kani::any(),
        },
        CommitKeySpec {
            had_initial: kani::any(),
            has_next: kani::any(),
            has_restriction: kani::any(),
        },
        CommitKeySpec {
            had_initial: kani::any(),
            has_next: kani::any(),
            has_restriction: kani::any(),
        },
    ];
    let persist_ok: bool = kani::any();

    let out = plan_permission_commit(&CommitPlanInput {
        keys: specs.to_vec(),
        persist_ok,
    });

    assert_eq!(out.committed, persist_ok);
    assert_eq!(out.dispositions.len(), specs.len());
    for (spec, disp) in specs.iter().zip(out.dispositions.iter()) {
        if !persist_ok {
            assert_ne!(*disp, KeyDisposition::ApplyNext);
            if spec.has_restriction {
                assert_eq!(*disp, KeyDisposition::ApplyRestriction);
            } else if spec.had_initial {
                assert_eq!(*disp, KeyDisposition::KeepInitial);
            } else {
                assert_eq!(*disp, KeyDisposition::Delete);
            }
        } else if spec.has_next {
            assert_eq!(*disp, KeyDisposition::ApplyNext);
        }
    }
}

fn kani_any_op() -> HostWriteOp {
    let idx: u8 = kani::any();
    kani::assume(idx < 4);
    match idx {
        0 => HostWriteOp::Write,
        1 => HostWriteOp::Rename,
        2 => HostWriteOp::Delete,
        _ => HostWriteOp::Mkdir,
    }
}

fn kani_any_flags() -> HostWriteFlags {
    HostWriteFlags {
        grant_is_write: kani::any(),
        write_policy_is_never: kani::any(),
        allow_untrusted_updates: kani::any(),
        op: kani_any_op(),
        directory: kani::any(),
        empty: kani::any(),
        existing_is_executable: kani::any(),
        notes: kani::any(),
        allow_office_binary: kani::any(),
        ext_allowed: kani::any(),
        ext_is_office_binary: kani::any(),
        rename_changes_ext_to_office: kani::any(),
        ext_is_text_markup: kani::any(),
        has_unsafe_or_blocked_path: kani::any(),
        dir_ends_with_git: kani::any(),
        has_content: kani::any(),
        note_content_safe: kani::any(),
        has_active_or_remote_markup: kani::any(),
        external_untrusted_read: kani::any(),
        existing_target: kani::any(),
    }
}

#[kani::proof]
fn proof_host_write_read_only_never_allows() {
    let mut flags = kani_any_flags();
    flags.grant_is_write = false;
    assert_eq!(
        decide_host_write_policy_core(&flags),
        HostWriteCoreOutcome::RefuseReadOnly
    );
}

#[kani::proof]
fn proof_host_write_unsafe_flags_always_refuse() {
    let mut flags = kani_any_flags();
    flags.grant_is_write = true;
    let is_unsafe = flags.has_unsafe_or_blocked_path
        || (!flags.directory && (flags.existing_is_executable || !flags.ext_allowed))
        || (flags.directory && flags.dir_ends_with_git);
    kani::assume(is_unsafe);

    assert_eq!(
        decide_host_write_policy_core(&flags),
        HostWriteCoreOutcome::RefuseSandboxOnly
    );
}

#[kani::proof]
fn proof_host_write_untrusted_read_escalates_destructive() {
    let mut flags = kani_any_flags();
    flags.external_untrusted_read = true;
    let destructive = flags.op == HostWriteOp::Delete
        || flags.op == HostWriteOp::Rename
        || (flags.op == HostWriteOp::Write && flags.existing_target && !flags.allow_untrusted_updates);
    kani::assume(destructive);

    assert_ne!(
        decide_host_write_policy_core(&flags),
        HostWriteCoreOutcome::Allow
    );
}

#[kani::proof]
fn proof_host_write_nonempty_dir_delete_refused() {
    let mut flags = kani_any_flags();
    flags.directory = true;
    flags.empty = false;
    kani::assume(flags.op != HostWriteOp::Mkdir);

    let out = decide_host_write_policy_core(&flags);
    assert!(out != HostWriteCoreOutcome::Allow && out != HostWriteCoreOutcome::Ask);
}

#[kani::proof]
fn proof_host_write_office_binary_guarded() {
    let mut flags = kani_any_flags();
    flags.directory = false;
    let guarded_office = (flags.op == HostWriteOp::Write
        && !flags.allow_office_binary
        && flags.ext_is_office_binary)
        || (flags.op == HostWriteOp::Rename && flags.rename_changes_ext_to_office);
    kani::assume(guarded_office);

    let out = decide_host_write_policy_core(&flags);
    assert!(out != HostWriteCoreOutcome::Allow && out != HostWriteCoreOutcome::Ask);
}

#[kani::proof]
fn proof_host_write_unverified_office_never_saved() {
    let mut flags = kani_any_flags();
    flags.directory = false;
    flags.ext_is_office_binary = true;
    flags.has_content = true;
    flags.note_content_safe = false;

    let out = decide_host_write_policy_core(&flags);
    assert!(out != HostWriteCoreOutcome::Allow && out != HostWriteCoreOutcome::Ask);
}

fn kani_any_action_kind_non_opt() -> ActionKind {
    let idx: u8 = kani::any();
    kani::assume(idx < 5);
    match idx {
        0 => ActionKind::Send,
        1 => ActionKind::Share,
        2 => ActionKind::Delete,
        3 => ActionKind::Invite,
        _ => ActionKind::Write,
    }
}

fn kani_any_builtin_action() -> BuiltinAction {
    let idx: u8 = kani::any();
    kani::assume(idx < 11);
    match idx {
        0 => BuiltinAction::DeclaredRead,
        1..=5 => BuiltinAction::DeclaredChange(match idx {
            1 => ActionKind::Send,
            2 => ActionKind::Share,
            3 => ActionKind::Delete,
            4 => ActionKind::Invite,
            _ => ActionKind::Write,
        }),
        _ => BuiltinAction::Unclassified(match idx {
            6 => ActionKind::Send,
            7 => ActionKind::Share,
            8 => ActionKind::Delete,
            9 => ActionKind::Invite,
            _ => ActionKind::Write,
        }),
    }
}

fn kani_any_private_context() -> PrivateContextSeen {
    let idx: u8 = kani::any();
    kani::assume(idx < 3);
    match idx {
        0 => PrivateContextSeen::None,
        1 => PrivateContextSeen::SameSourceOnly,
        _ => PrivateContextSeen::CrossSource,
    }
}

fn kani_any_sensitive_state() -> SensitiveState {
    let idx: u8 = kani::any();
    kani::assume(idx < 5);
    match idx {
        0 => SensitiveState::None,
        1 => SensitiveState::Present {
            allowed: false,
            publishes: false,
        },
        2 => SensitiveState::Present {
            allowed: false,
            publishes: true,
        },
        3 => SensitiveState::Present {
            allowed: true,
            publishes: false,
        },
        _ => SensitiveState::Present {
            allowed: true,
            publishes: true,
        },
    }
}

fn kani_any_conn_status() -> ConnStatus {
    let idx: u8 = kani::any();
    kani::assume(idx < 4);
    match idx {
        0 => ConnStatus::NotInstalled,
        1 => ConnStatus::Disabled,
        2 => ConnStatus::Disconnected,
        _ => ConnStatus::Ready,
    }
}

fn kani_any_connector_access() -> ConnectorAccess {
    let idx: u8 = kani::any();
    kani::assume(idx < 3);
    match idx {
        0 => ConnectorAccess::Read,
        1 => ConnectorAccess::Ask,
        _ => ConnectorAccess::Write,
    }
}

fn kani_any_coverage() -> ParamCoverage {
    let idx: u8 = kani::any();
    kani::assume(idx < 4);
    match idx {
        0 => ParamCoverage::Verified,
        1 => ParamCoverage::UnknownField,
        2 => ParamCoverage::UnknownContent,
        _ => ParamCoverage::Other,
    }
}

fn kani_any_builtin_flags() -> BuiltinVerdictFlags {
    BuiltinVerdictFlags {
        conn_status: kani_any_conn_status(),
        access: kani_any_connector_access(),
        trusted_disclosure: kani::any(),
        action: kani_any_builtin_action(),
        coverage: kani_any_coverage(),
        policy_hard_deny: kani::any(),
        policy_mention_warning: kani::any(),
        reviews_search_text: kani::any(),
        private_context: kani_any_private_context(),
        sensitive: kani_any_sensitive_state(),
        lasting: kani::any(),
        has_alternate_account: kani::any(),
        standing_allowed: kani::any(),
    }
}

#[kani::proof]
fn proof_connector_read_only_never_allows_change() {
    let mut f = kani_any_builtin_flags();
    f.conn_status = ConnStatus::Ready;
    f.access = ConnectorAccess::Read;
    kani::assume(!f.action.is_declared_read() || f.coverage != ParamCoverage::Verified);

    let out = decide_builtin_connector_core(&f);
    assert!(
        !matches!(
            out,
            BuiltinVerdictCore::Allow
                | BuiltinVerdictCore::AllowInspectRead
                | BuiltinVerdictCore::SensitiveAllow
        )
    );
    if !(f.action.is_declared_read() && f.coverage == ParamCoverage::UnknownContent) {
        assert!(matches!(
            out,
            BuiltinVerdictCore::RefusePolicyDeny
                | BuiltinVerdictCore::RefuseUnknownField
                | BuiltinVerdictCore::RefuseReadOnlyUnverified
                | BuiltinVerdictCore::RefuseReadOnly
        ));
    }
}

#[kani::proof]
fn proof_connector_off_always_refuses() {
    let f = kani_any_builtin_flags();
    kani::assume(f.conn_status != ConnStatus::Ready);
    let expected = match f.conn_status {
        ConnStatus::NotInstalled => BuiltinVerdictCore::RefuseNotInstalled,
        ConnStatus::Disabled => BuiltinVerdictCore::RefuseDisabled,
        ConnStatus::Disconnected => BuiltinVerdictCore::RefuseDisconnected,
        ConnStatus::Ready => unreachable!(),
    };
    assert_eq!(decide_builtin_connector_core(&f), expected);
}

#[kani::proof]
fn proof_connector_untrusted_disclosure_never_auto_allows() {
    let mut f = kani_any_builtin_flags();
    f.trusted_disclosure = false;
    let kind = f.action.kind();
    kani::assume(kind.is_some());
    let discloses = discloses_private_context(
        kind,
        f.private_context.has_any(),
        f.private_context.has_cross_source(),
        false,
    );
    let publishes_with_seen = matches!(
        f.sensitive,
        SensitiveState::Present { publishes: true, .. }
    ) && f.private_context.has_any();
    kani::assume(discloses || publishes_with_seen);

    let out = decide_builtin_connector_core(&f);
    assert!(!matches!(
        out,
        BuiltinVerdictCore::Allow | BuiltinVerdictCore::SensitiveAllow
    ));
}

#[kani::proof]
fn proof_connector_lasting_or_alt_account_never_auto_allows() {
    let mut f = kani_any_builtin_flags();
    f.sensitive = SensitiveState::None;
    kani::assume(f.action.kind().is_some());
    kani::assume(f.lasting || f.has_alternate_account);

    let out = decide_builtin_connector_core(&f);
    assert!(!matches!(
        out,
        BuiltinVerdictCore::Allow
            | BuiltinVerdictCore::AllowInspectRead
            | BuiltinVerdictCore::SensitiveAllow
    ));
}

#[kani::proof]
fn proof_connector_alt_account_never_auto_allows() {
    let f = kani_any_builtin_flags();
    kani::assume(f.action.kind().is_some());
    kani::assume(f.has_alternate_account);

    let out = decide_builtin_connector_core(&f);
    assert!(!matches!(
        out,
        BuiltinVerdictCore::Allow
            | BuiltinVerdictCore::AllowInspectRead
            | BuiltinVerdictCore::SensitiveAllow
    ));
}

#[kani::proof]
fn proof_connector_lasting_auto_allow_only_via_sensitive_grant() {
    let f = kani_any_builtin_flags();
    kani::assume(f.action.kind().is_some());
    kani::assume(f.lasting);

    let out = decide_builtin_connector_core(&f);
    assert!(!matches!(
        out,
        BuiltinVerdictCore::Allow | BuiltinVerdictCore::AllowInspectRead
    ));
    if out == BuiltinVerdictCore::SensitiveAllow {
        assert_eq!(f.conn_status, ConnStatus::Ready);
        assert_ne!(f.access, ConnectorAccess::Read);
        assert!(matches!(f.action, BuiltinAction::DeclaredChange(_)));
        assert_eq!(f.coverage, ParamCoverage::Verified);
        assert!(!f.has_alternate_account);
        let discloses = discloses_private_context(
            f.action.kind(),
            f.private_context.has_any(),
            f.private_context.has_cross_source(),
            false,
        );
        match f.sensitive {
            SensitiveState::Present { allowed, publishes } => {
                assert!(allowed);
                assert!(
                    f.trusted_disclosure
                        || (!discloses && !(publishes && f.private_context.has_any()))
                );
            }
            SensitiveState::None => unreachable!(),
        }
    }
}

fn kani_any_other_app_action() -> OtherAppAction {
    let idx: u8 = kani::any();
    kani::assume(idx < 12);
    match idx {
        0 => OtherAppAction::ExplicitSearchRead,
        1 => OtherAppAction::UnverifiedRead,
        2..=6 => OtherAppAction::UnverifiedChange {
            kind: kani_any_action_kind_non_opt(),
            lasting: false,
        },
        _ => OtherAppAction::UnverifiedChange {
            kind: kani_any_action_kind_non_opt(),
            lasting: true,
        },
    }
}

fn kani_any_other_toolkit_state() -> OtherToolkitState {
    let idx: u8 = kani::any();
    kani::assume(idx < 11);
    match idx {
        0 => OtherToolkitState::Unknown,
        1 => OtherToolkitState::Unsaved {
            other_apps_full: false,
        },
        2 => OtherToolkitState::Unsaved {
            other_apps_full: true,
        },
        n => {
            let bits = n - 3;
            OtherToolkitState::Saved {
                is_ask: (bits & 1) != 0,
                seen_positive: (bits & 2) != 0,
                is_composio_search: (bits & 4) != 0,
            }
        }
    }
}

fn kani_any_other_flags() -> OtherAppVerdictFlags {
    let r_idx: u8 = kani::any();
    kani::assume(r_idx < 3);
    let restrictive_access = match r_idx {
        0 => RestrictiveOtherAccess::None,
        1 => RestrictiveOtherAccess::Off,
        _ => RestrictiveOtherAccess::Read,
    };
    OtherAppVerdictFlags {
        action: kani_any_other_app_action(),
        has_account_selector: kani::any(),
        web_hard_deny: kani::any(),
        web_mention_warning: kani::any(),
        restrictive_access,
        toolkit: kani_any_other_toolkit_state(),
        trusted_disclosure: kani::any(),
        unprompted_addr: kani::any(),
        cross_source: kani::any(),
        carries_private_data: kani::any(),
        live_delegation: kani::any(),
        has_chat_grant: kani::any(),
        reviews_search_text: kani::any(),
    }
}

#[kani::proof]
fn proof_connector_other_app_guards() {
    let f = kani_any_other_flags();
    let out = decide_other_app_core(&f);
    let explicit_read = matches!(f.action, OtherAppAction::ExplicitSearchRead);
    let is_composio_search = matches!(
        f.toolkit,
        OtherToolkitState::Saved {
            is_composio_search: true,
            ..
        }
    );
    let lasting = matches!(f.action, OtherAppAction::UnverifiedChange { lasting: true, .. });
    if explicit_read && f.has_account_selector {
        assert_eq!(out, OtherAppVerdictCore::RefuseSearchAccountSelector);
    } else if f.web_hard_deny {
        assert_eq!(out, OtherAppVerdictCore::RefuseWebDeny);
    } else if f.restrictive_access == RestrictiveOtherAccess::Off {
        assert_eq!(out, OtherAppVerdictCore::RefuseOtherOff);
    }
    if !f.trusted_disclosure
        && (is_composio_search
            || lasting
            || f.unprompted_addr
            || f.cross_source
            || f.web_mention_warning)
    {
        assert_ne!(out, OtherAppVerdictCore::AllowOtherChat);
    }
}

fn kani_any_cap_flags() -> HostCapabilityFlags {
    let ver_idx: u8 = kani::any();
    kani::assume(ver_idx < 3);
    let live_consent_version = match ver_idx {
        0 => None,
        1 => Some(1),
        _ => Some(LIVE_CONSENT_VERSION),
    };
    HostCapabilityFlags {
        paused: kani::any(),
        desktop: kani::any(),
        read_only: kani::any(),
        full_control: kani::any(),
        full_control_explicit_true: kani::any(),
        commit_gate: kani::any(),
        physical: kani::any(),
        live_streaming: kani::any(),
        live_consent_version,
        observer_prompt: kani::any(),
        observer_typed: kani::any(),
        observer_ghost: kani::any(),
    }
}

#[kani::proof]
fn proof_host_permissions_intersection_monotonic() {
    let prev = kani_any_cap_flags();
    let next = kani_any_cap_flags();
    let out = intersect_host_capability_flags(&prev, &next);
    let rev = intersect_host_capability_flags(&next, &prev);

    assert_eq!(out, rev);
    // Capabilities never widen beyond either input.
    assert!(!out.desktop || (prev.desktop && next.desktop));
    assert!(!out.full_control || (prev.full_control && next.full_control));
    assert!(!out.physical || (prev.physical && next.physical));
    assert!(!out.live_streaming || (prev.live_streaming && next.live_streaming));
    assert!(!out.observer_prompt || (prev.observer_prompt && next.observer_prompt));
    assert!(!out.observer_typed || (prev.observer_typed && next.observer_typed));
    assert!(!out.observer_ghost || (prev.observer_ghost && next.observer_ghost));
    if out.live_streaming {
        assert!(prev.full_control_explicit_true && next.full_control_explicit_true);
        assert_eq!(prev.live_consent_version, Some(LIVE_CONSENT_VERSION));
        assert_eq!(next.live_consent_version, Some(LIVE_CONSENT_VERSION));
    }
    // Restrictions never drop.
    assert!((prev.paused || next.paused) == out.paused);
    assert!((prev.read_only || next.read_only) == out.read_only);
    assert!((prev.commit_gate || next.commit_gate) == out.commit_gate);
    // read_only strictly disables mutating desktop modes.
    if out.read_only {
        assert!(!out.full_control && !out.physical && !out.live_streaming);
    }
    assert_eq!(out.live_consent_version, Some(LIVE_CONSENT_VERSION));
}

#[kani::proof]
fn proof_sensitive_allow_requires_complete_coverage() {
    let f = kani_any_builtin_flags();
    if decide_builtin_connector_core(&f) == BuiltinVerdictCore::SensitiveAllow {
        assert!(matches!(f.action, BuiltinAction::DeclaredChange(_)));
        assert_eq!(f.coverage, ParamCoverage::Verified);
        assert_ne!(f.access, ConnectorAccess::Read);
        assert_eq!(f.conn_status, ConnStatus::Ready);
        assert!(!f.has_alternate_account);
        match f.sensitive {
            SensitiveState::Present { allowed, publishes } => {
                assert!(allowed);
                assert!(!publishes || !f.private_context.has_any() || f.trusted_disclosure);
            }
            SensitiveState::None => unreachable!(),
        }
    }
}

fn any_authorization_facts() -> AuthorizationFacts<u8> {
    AuthorizationFacts {
        action: kani::any(),
        policy: kani::any(),
        requires_target: kani::any(),
        target: kani::any(),
        requires_accounts: kani::any(),
        accounts: kani::any(),
        requires_disclosure: kani::any(),
        disclosure: kani::any(),
        scheduled: kani::any(),
        unattended: kani::any(),
        schedule_scope: kani::any(),
        task: kani::any(),
        task_revision: kani::any(),
    }
}

/// Assembly succeeds only when every required dimension was observed, and keeps all of them.
#[kani::proof]
fn proof_authorization_assembly_is_complete() {
    let f = any_authorization_facts();
    let consistent = f.requires_target == f.target.is_some()
        && f.requires_accounts == f.accounts.is_some()
        && f.requires_disclosure == f.disclosure.is_some()
        && f.scheduled == f.schedule_scope.is_some()
        && (f.scheduled || (!f.unattended && f.task.is_none()))
        && (f.task.is_some() || f.task_revision.is_none());
    match assemble(f) {
        None => assert!(!consistent),
        Some(s) => {
            assert!(consistent);
            assert!(s.action == f.action && s.policy == f.policy);
            assert!(s.target == f.target && s.accounts == f.accounts);
            assert!(s.disclosure == f.disclosure && s.schedule_scope == f.schedule_scope);
            assert!(s.task == f.task && s.task_revision == f.task_revision);
            assert_eq!(s.mode == Mode::Unattended, f.unattended);
            assert_eq!(s.mode == Mode::Interactive, !f.scheduled);
        }
    }
}

/// An approval covers a live call exactly when every observed fact is unchanged and unexpired.
#[kani::proof]
fn proof_current_authorization() {
    let a = any_authorization_facts();
    let b = any_authorization_facts();
    let now = kani::any();
    let expires = kani::any();
    if let (Some(approved), Some(live)) = (assemble(a), assemble(b)) {
        assert_eq!(current(&approved, &live, now, expires), a == b && now < expires);
    }
}

#[kani::proof]
fn proof_secret_file_unsafe_char_always_rejected() {
    let ch: char = kani::any();
    let code = ch as u32;
    if code <= 0x1F
        || (0x7F..=0x9F).contains(&code)
        || (0x202A..=0x202E).contains(&code)
        || (0x2066..=0x2069).contains(&code)
        || (0x200B..=0x200F).contains(&code)
        || code == 0xFEFF
    {
        assert!(is_unsafe_path_char(ch));
    } else if (0x20..=0x7E).contains(&code) {
        assert!(!is_unsafe_path_char(ch));
    }

    let arr: [u8; 6] = kani::any();
    if &arr == b".envrc"
        || (&arr[0..4] == b".env" && matches!(arr[4], b'.' | b'_' | b'~' | b'-'))
        || (&arr[1..5] == b".env" && matches!(arr[5], b'.' | b'_' | b'~' | b'-'))
        || &arr[2..6] == b".env"
    {
        assert!(matches_env_file_bytes(&arr));
    }
}

#[kani::unwind(8)]
#[kani::proof]
fn proof_auto_run_unsafe_char_always_rejected() {
    let ch: char = kani::any();
    let code = ch as u32;
    if code <= 0x1F || (0x7F..=0x9F).contains(&code) {
        assert!(is_unsafe_path_char(ch));
    }

    let arr: [u8; 6] = kani::any();
    match last_dot_ext(&arr) {
        None => {
            for &b in &arr {
                assert_ne!(b, b'.');
            }
        }
        Some(ext) => {
            let dot_idx = arr.len() - ext.len() - 1;
            assert_eq!(arr[dot_idx], b'.');
            for (i, &b) in arr.iter().enumerate() {
                if i > dot_idx {
                    assert_ne!(b, b'.');
                }
            }
        }
    }
}

#[kani::proof]
fn proof_classify_action_flags_known_app_never_read() {
    let known_app: Option<bool> = match kani::any::<u8>() {
        0 => None,
        1 => Some(false),
        _ => Some(true),
    };
    let has_delete: bool = kani::any();
    let has_send: bool = kani::any();
    let has_share: bool = kani::any();
    let has_share_thing: bool = kani::any();
    let has_invite: bool = kani::any();
    let has_invite_thing: bool = kani::any();
    let has_event_word: bool = kani::any();
    let changes: bool = kani::any();
    let args_mention_guests: bool = kani::any();
    let reads: bool = kani::any();
    let paired: bool = kani::any();
    let joined: bool = kani::any();
    let res = classify_action_flags(
        known_app,
        has_delete,
        has_send,
        has_share,
        has_share_thing,
        has_invite,
        has_invite_thing,
        has_event_word,
        changes,
        args_mention_guests,
        reads,
        paired,
        joined,
    );
    if known_app == Some(true) {
        assert!(res.is_some());
    }
    if has_delete {
        assert_eq!(res, Some(ActionKind::Delete));
    } else if has_send {
        assert_eq!(res, Some(ActionKind::Send));
    }
    if res.is_none() {
        assert!(known_app != Some(true) && reads && !changes && !paired && !joined);
        assert!(!has_delete && !has_send && !has_share && !has_invite);
    }
}

#[kani::proof]
fn proof_is_lasting_flags_sound() {
    let resolved_kind_is_read: bool = kani::any();
    let has_send_as: bool = kani::any();
    let has_lasting_word: bool = kani::any();
    let res = is_lasting_flags(resolved_kind_is_read, has_send_as, has_lasting_word);
    if resolved_kind_is_read {
        assert!(!res);
    } else {
        assert_eq!(res, has_send_as || has_lasting_word);
    }
}

fn any_proposal_class() -> ProposalClass {
    let idx: u8 = kani::any();
    kani::assume((idx as usize) < ProposalClass::ALL.len());
    ProposalClass::ALL[idx as usize]
}

fn any_card_context() -> CardContext {
    let idx: u8 = kani::any();
    kani::assume((idx as usize) < CardContext::ALL.len());
    CardContext::ALL[idx as usize]
}

fn any_card_kind() -> CardKind {
    let idx: u8 = kani::any();
    kani::assume((idx as usize) < CardKind::ALL.len());
    CardKind::ALL[idx as usize]
}

fn any_dest_only() -> DestOnlyFlag {
    let idx: u8 = kani::any();
    kani::assume((idx as usize) < DestOnlyFlag::ALL.len());
    DestOnlyFlag::ALL[idx as usize]
}

fn any_card_consent_flags() -> CardConsentFlags {
    CardConsentFlags {
        proposal: any_proposal_class(),
        card_ctx: any_card_context(),
        card_kind: any_card_kind(),
        lookup: kani::any(),
        multiple_destinations: kani::any(),
        verified_read: kani::any(),
        has_reusable_target: kani::any(),
        unverified_lookup: kani::any(),
        private_origin: kani::any(),
        destination_only: any_dest_only(),
    }
}

#[kani::proof]
fn proof_card_consent_lookup_requires_read() {
    let f = any_card_consent_flags();
    if f.lookup && f.card_kind != CardKind::Read {
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
    }
}

/// Outside built-in web, an ordinary private read is remembered only by a read permission.
#[kani::proof]
fn proof_card_consent_ordinary_read_needs_a_read_offer() {
    let f = any_card_consent_flags();
    if f.card_kind == CardKind::Read
        && !f.lookup
        && !f.card_ctx.is_builtin_web()
        && decide_card_consent_core(&f) == CardConsentDecision::AllowRemember
    {
        assert!(matches!(
            f.proposal,
            ProposalClass::OfferPluginReadValid | ProposalClass::OfferHealthOrAccountReadMatch
        ));
    }
}

#[kani::proof]
fn proof_card_consent_onetime_blocked_by_reusable_or_verified_read() {
    let f = any_card_consent_flags();
    if matches!(f.proposal, ProposalClass::OneTime(_))
        && !f.card_ctx.is_builtin_web()
        && (f.has_reusable_target || f.verified_read)
    {
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
    }
}

#[kani::proof]
fn proof_card_consent_builtin_web_requires_matching_web_offer_or_private_fetch() {
    let f = any_card_consent_flags();
    if f.card_ctx.is_builtin_web() {
        let out = decide_card_consent_core(&f);
        if out == CardConsentDecision::AllowOneTime {
            assert!(
                f.private_origin
                    && f.card_ctx == CardContext::WebFetch
                    && f.proposal == ProposalClass::OneTime(OneTimeReason::HighRiskDisclosure)
            );
        }
        if out == CardConsentDecision::AllowRemember {
            assert!(matches!(
                f.proposal,
                ProposalClass::OfferDisclosureTrustWebSearch
                    | ProposalClass::OfferDisclosureTrustWebFetch
                    | ProposalClass::OfferWebScopeSearchesOnly
                    | ProposalClass::OfferWebScopeDomainOnly
                    | ProposalClass::OfferWebScopeQueryWithSearches
                    | ProposalClass::OfferWebScopePageWithDomain
            ));
        }
    }
}

#[kani::proof]
fn proof_card_consent_browser_site_requires_browser_send_and_valid_origin() {
    let f = any_card_consent_flags();
    if matches!(
        f.proposal,
        ProposalClass::OfferBrowserSiteOpen
            | ProposalClass::OfferBrowserSiteTyping
            | ProposalClass::OfferBrowserSiteActions
            | ProposalClass::OfferBrowserSiteInvalid
    ) && decide_card_consent_core(&f) != CardConsentDecision::Reject
    {
        assert!(f.card_ctx.is_browser());
        assert_eq!(f.card_kind, CardKind::Send);
        assert_ne!(f.proposal, ProposalClass::OfferBrowserSiteInvalid);
    }
}

fn any_browser_session() -> BrowserSessionFacts {
    BrowserSessionFacts {
        scheduled: kani::any(),
        has_snapshot: kani::any(),
        snapshot_chat_matches: kani::any(),
        snapshot_is_agent_mode: kani::any(),
        snapshot_session_actions: kani::any(),
        origin_in_approved_origins: kani::any(),
        current_url_origin_matches: kani::any(),
        current_url_exact_matches_snapshot: kani::any(),
        origin_in_resource_origins: kani::any(),
        site_resources_granted: kani::any(),
    }
}

fn any_browser_input() -> BrowserReviewInput {
    let op: u8 = kani::any();
    let session = any_browser_session();
    match op {
        0 => BrowserReviewInput::Open {
            url_valid: kani::any(),
            web_rule_denied: kani::any(),
            site_links_granted: kani::any(),
            can_remember_link: kani::any(),
            site_access_granted: kani::any(),
            is_origin_root: kani::any(),
            session,
        },
        1 => BrowserReviewInput::Click {
            ref_format_valid: kani::any(),
            has_ref_meta: kani::any(),
            disabled: kani::any(),
            is_file_input: kani::any(),
            is_download_link: kani::any(),
            is_password: kani::any(),
            has_destructive: kani::any(),
            has_consent: kani::any(),
            is_submit: kani::any(),
            routine_submit: kani::any(),
            cross_origin_form: kani::any(),
            cross_origin_href: kani::any(),
            site_actions_granted: kani::any(),
            session,
        },
        2 => BrowserReviewInput::Type {
            ref_format_valid: kani::any(),
            has_ref_meta: kani::any(),
            is_password: kani::any(),
            is_file_input: kani::any(),
            disabled_or_readonly: kani::any(),
            text_empty: kani::any(),
            text_too_long: kani::any(),
            url_valid: kani::any(),
            is_submit: kani::any(),
            has_risky_text: kani::any(),
            cross_origin_form: kani::any(),
            press_enter: kani::any(),
            private_data_read: kani::any(),
            text_over_200: kani::any(),
            site_actions_granted: kani::any(),
            site_typing_granted: kani::any(),
            chat_typing_allowed: kani::any(),
            session,
        },
        3 => BrowserReviewInput::Press {
            key_empty: kani::any(),
            key_invalid: kani::any(),
            key_blocked: kani::any(),
            key_risky: kani::any(),
            key_submits: kani::any(),
            session,
        },
        4 => BrowserReviewInput::Upload {
            images_only: kani::any(),
            cross_origin_form: kani::any(),
            site_uploads_granted: kani::any(),
            session,
        },
        _ => BrowserReviewInput::Pointer {
            action_valid: kani::any(),
            url_valid: kani::any(),
            steps_valid: kani::any(),
            click_has_ref: kani::any(),
            drag_ref_mode: kani::any(),
            drag_has_coords: kani::any(),
            refs_format_valid: kani::any(),
            refs_present: kani::any(),
            ref_disabled: kani::any(),
            ref_password: kani::any(),
            ref_file_input: kani::any(),
            ref_download: kani::any(),
            ref_cross_origin_form: kani::any(),
            ref_cross_origin_href: kani::any(),
            ref_destructive: kani::any(),
            coords_in_bounds: kani::any(),
            site_actions_granted: kani::any(),
            session,
        },
    }
}

/// Makes the browser decision tables exhaustive: every input has a row, and the
/// core decides the input exactly as it decides that row.
#[kani::proof]
fn proof_browser_review_classes_cover_every_input() {
    let input = any_browser_input();
    let class = classify(&input);
    assert!(class.in_domain());
    assert!(evaluate_browser_review_core(&input) == evaluate_browser_review_core(&representative(class)));
}

#[kani::proof]
fn proof_browser_review_password_file_download_disabled_always_refused() {
    let input = any_browser_input();
    let out = evaluate_browser_review_core(&input);
    match input {
        BrowserReviewInput::Click {
            disabled,
            is_file_input,
            is_download_link,
            is_password,
            ..
        } if disabled || is_file_input || is_download_link || is_password => {
            assert!(matches!(out, BrowserReviewDecision::Refuse { .. }));
        }
        BrowserReviewInput::Type {
            is_password,
            is_file_input,
            disabled_or_readonly,
            ..
        } if is_password || is_file_input || disabled_or_readonly => {
            assert!(matches!(out, BrowserReviewDecision::Refuse { .. }));
        }
        BrowserReviewInput::Pointer {
            drag_ref_mode: true,
            ref_disabled,
            ref_password,
            ref_file_input,
            ref_download,
            ..
        } if ref_disabled || ref_password || ref_file_input || ref_download => {
            assert!(matches!(out, BrowserReviewDecision::Refuse { .. }));
        }
        _ => {}
    }
}

#[kani::proof]
fn proof_browser_review_cross_origin_or_destructive_never_auto_allowed() {
    let input = any_browser_input();
    let out = evaluate_browser_review_core(&input);
    match input {
        BrowserReviewInput::Click {
            has_destructive,
            is_submit,
            routine_submit,
            cross_origin_form,
            cross_origin_href,
            ..
        } if cross_origin_form
            || cross_origin_href
            || (has_destructive && !(is_submit && routine_submit)) =>
        {
            assert!(!matches!(out, BrowserReviewDecision::Allow { .. }));
        }
        BrowserReviewInput::Type {
            is_submit,
            has_risky_text,
            cross_origin_form,
            ..
        } if is_submit || has_risky_text || cross_origin_form => {
            assert!(!matches!(out, BrowserReviewDecision::Allow { .. }));
        }
        BrowserReviewInput::Pointer {
            drag_ref_mode: true,
            ref_cross_origin_form,
            ref_cross_origin_href,
            ref_destructive,
            ..
        } if ref_cross_origin_form || ref_cross_origin_href || ref_destructive => {
            assert!(!matches!(out, BrowserReviewDecision::Allow { .. }));
        }
        _ => {}
    }
}

#[kani::proof]
fn proof_browser_review_scheduled_never_uses_session_or_link_grants() {
    let mut input = any_browser_input();
    match &mut input {
        BrowserReviewInput::Open { session, .. }
        | BrowserReviewInput::Click { session, .. }
        | BrowserReviewInput::Type { session, .. }
        | BrowserReviewInput::Press { session, .. }
        | BrowserReviewInput::Upload { session, .. }
        | BrowserReviewInput::Pointer { session, .. } => {
            session.scheduled = true;
        }
    }
    let out = evaluate_browser_review_core(&input);
    assert!(!matches!(
        out,
        BrowserReviewDecision::Allow {
            grant: BrowserAllowGrant::Session
                | BrowserAllowGrant::Links
                | BrowserAllowGrant::SiteActions
                | BrowserAllowGrant::Typing
                | BrowserAllowGrant::SiteUploads
        }
    ));
    if let BrowserReviewDecision::Ask { session_offer, .. } = out {
        assert!(session_offer.is_none());
    }
}

#[kani::proof]
fn proof_browser_review_press_never_uses_site_actions_grant() {
    let input = BrowserReviewInput::Press {
        key_empty: kani::any(),
        key_invalid: kani::any(),
        key_blocked: kani::any(),
        key_risky: kani::any(),
        key_submits: kani::any(),
        session: any_browser_session(),
    };
    let out = evaluate_browser_review_core(&input);
    assert!(!matches!(
        out,
        BrowserReviewDecision::Allow {
            grant: BrowserAllowGrant::SiteActions | BrowserAllowGrant::Typing | BrowserAllowGrant::Links
        }
    ));
}

/// Files go without a card only as images, to the page's own form, under that site's upload choice,
/// and that choice covers nothing else.
#[kani::proof]
fn proof_browser_review_uploads_need_their_own_image_choice() {
    let input = any_browser_input();
    let out = evaluate_browser_review_core(&input);
    let own_choice = matches!(
        out,
        BrowserReviewDecision::Allow {
            grant: BrowserAllowGrant::SiteUploads
        }
    );
    match input {
        BrowserReviewInput::Upload {
            images_only,
            cross_origin_form,
            site_uploads_granted,
            session,
        } => {
            assert!(!matches!(out, BrowserReviewDecision::Allow { .. }) || own_choice);
            assert!(
                !own_choice
                    || (images_only
                        && !cross_origin_form
                        && site_uploads_granted
                        && !session.scheduled
                        && session.origin_in_approved_origins)
            );
        }
        _ => assert!(!own_choice),
    }
}

fn any_phrase_kind() -> PhraseKind {
    match kani::any::<u8>() {
        0 => PhraseKind::None,
        1 => PhraseKind::Send,
        _ => PhraseKind::Delete,
    }
}

fn any_host_platform() -> DesktopHostPlatform {
    match kani::any::<u8>() {
        0 => DesktopHostPlatform::Darwin,
        1 => DesktopHostPlatform::Win32,
        _ => DesktopHostPlatform::Linux,
    }
}

fn any_desktop_input() -> DesktopCommitInput {
    match kani::any::<u8>() {
        0 => DesktopCommitInput::TabSwitchOnly {},
        1 => DesktopCommitInput::RefActivation {
            blocked: kani::any(),
            phrase_kind: any_phrase_kind(),
            button_like: kani::any(),
            label_empty: kani::any(),
        },
        2 => DesktopCommitInput::CoordinateClick {
            host_platform: any_host_platform(),
            has_inspection: kani::any(),
            inspection_ok: kani::any(),
            is_secure: kani::any(),
            blocked: kani::any(),
            phrase_kind: any_phrase_kind(),
            button_like: kani::any(),
            label_empty: kani::any(),
        },
        3 => DesktopCommitInput::DragToRef {
            phrase_kind: any_phrase_kind(),
        },
        4 => DesktopCommitInput::PressCommitChord {},
        5 => DesktopCommitInput::ReturnOrNewline {
            is_newline: kani::any(),
            inspection_ok: kani::any(),
            is_secure: kani::any(),
            blocked_focused: kani::any(),
            focused_phrase: any_phrase_kind(),
            default_btn_phrase: any_phrase_kind(),
            focused_button_like: kani::any(),
            focused_label_empty: kani::any(),
            is_messaging_or_mail: kani::any(),
            is_browser_commit_web: kani::any(),
        },
        6 => DesktopCommitInput::PressSpace {
            inspection_ok: kani::any(),
            blocked_focused: kani::any(),
            focused_button_like: kani::any(),
            focused_phrase: any_phrase_kind(),
            focused_label_empty: kani::any(),
        },
        _ => DesktopCommitInput::Other {},
    }
}

#[kani::proof]
fn proof_desktop_commit_secure_or_blocked_always_refuses() {
    let input = any_desktop_input();
    let out = evaluate_desktop_commit_core(&input);
    match input {
        DesktopCommitInput::RefActivation { blocked: true, .. } => {
            assert!(matches!(out, DesktopCommitDecision::Refuse { .. }));
        }
        DesktopCommitInput::CoordinateClick {
            host_platform,
            has_inspection: true,
            inspection_ok: true,
            is_secure,
            blocked,
            ..
        } if (host_platform == DesktopHostPlatform::Darwin
            || host_platform == DesktopHostPlatform::Win32)
            && (is_secure || blocked) =>
        {
            assert!(matches!(out, DesktopCommitDecision::Refuse { .. }));
        }
        DesktopCommitInput::ReturnOrNewline {
            inspection_ok: true,
            is_secure,
            blocked_focused,
            ..
        } if is_secure || blocked_focused => {
            assert!(matches!(out, DesktopCommitDecision::Refuse { .. }));
        }
        DesktopCommitInput::PressSpace {
            inspection_ok: true,
            blocked_focused: true,
            ..
        } => {
            assert!(matches!(out, DesktopCommitDecision::Refuse { .. }));
        }
        _ => {}
    }
}

#[kani::proof]
fn proof_desktop_commit_uninspected_coord_click_never_allows() {
    let input = DesktopCommitInput::CoordinateClick {
        host_platform: any_host_platform(),
        has_inspection: kani::any(),
        inspection_ok: kani::any(),
        is_secure: kani::any(),
        blocked: kani::any(),
        phrase_kind: any_phrase_kind(),
        button_like: kani::any(),
        label_empty: kani::any(),
    };
    if let DesktopCommitInput::CoordinateClick {
        host_platform,
        has_inspection,
        inspection_ok,
        ..
    } = input
    {
        if host_platform == DesktopHostPlatform::Linux || !has_inspection || !inspection_ok {
            assert_ne!(evaluate_desktop_commit_core(&input), DesktopCommitDecision::Allow);
        }
    }
}

#[kani::proof]
fn proof_desktop_commit_destructive_unlabeled_and_commit_contexts_never_allow() {
    let input = any_desktop_input();
    let out = evaluate_desktop_commit_core(&input);
    match input {
        DesktopCommitInput::PressCommitChord {} => {
            assert_ne!(out, DesktopCommitDecision::Allow);
        }
        DesktopCommitInput::DragToRef { phrase_kind } if phrase_kind != PhraseKind::None => {
            assert_ne!(out, DesktopCommitDecision::Allow);
        }
        DesktopCommitInput::RefActivation {
            phrase_kind,
            button_like,
            label_empty,
            ..
        } if phrase_kind != PhraseKind::None || (button_like && label_empty) => {
            assert_ne!(out, DesktopCommitDecision::Allow);
        }
        DesktopCommitInput::ReturnOrNewline {
            is_messaging_or_mail,
            is_browser_commit_web,
            inspection_ok,
            focused_phrase,
            default_btn_phrase,
            focused_button_like,
            focused_label_empty,
            ..
        } if is_messaging_or_mail
            || is_browser_commit_web
            || (inspection_ok
                && (focused_phrase != PhraseKind::None
                    || default_btn_phrase != PhraseKind::None
                    || (focused_button_like && focused_label_empty))) =>
        {
            assert_ne!(out, DesktopCommitDecision::Allow);
        }
        DesktopCommitInput::PressSpace {
            inspection_ok: true,
            focused_button_like: true,
            focused_phrase,
            focused_label_empty,
            ..
        } if focused_phrase != PhraseKind::None || focused_label_empty => {
            assert_ne!(out, DesktopCommitDecision::Allow);
        }
        _ => {}
    }
}

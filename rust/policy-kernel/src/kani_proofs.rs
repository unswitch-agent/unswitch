//! Kani formal verification proof harnesses for `unswitch-policy`.

use crate::connector_access::{
    decide_builtin_connector_core, decide_other_app_core, discloses_private_context, ActionKind,
    BuiltinVerdictCore, BuiltinVerdictFlags, ConnStatus, ConnectorAccess, OtherAppVerdictCore,
    OtherAppVerdictFlags, ParamCoverage, RestrictiveOtherAccess,
};
use crate::host_permissions::{
    intersect_host_capability_flags, HostCapabilityFlags, LIVE_CONSENT_VERSION,
};
use crate::host_write::{
    decide_host_write_policy_core, HostWriteCoreOutcome, HostWriteFlags, HostWriteOp,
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
    kani::assume(kind < 11);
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
                _ => (b'5', b'C'),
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
        existing_mode: kani::any(),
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
        || (!flags.directory && ((flags.existing_mode & 0o111) != 0 || !flags.ext_allowed))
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

fn kani_any_action_kind() -> Option<ActionKind> {
    let idx: u8 = kani::any();
    kani::assume(idx < 6);
    match idx {
        0 => None,
        1 => Some(ActionKind::Send),
        2 => Some(ActionKind::Share),
        3 => Some(ActionKind::Delete),
        4 => Some(ActionKind::Invite),
        _ => Some(ActionKind::Write),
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
        declared_known: kani::any(),
        declared_is_read: kani::any(),
        coverage: kani_any_coverage(),
        policy_hard_deny: kani::any(),
        policy_mention_warning: kani::any(),
        kind: kani_any_action_kind(),
        reviews_search_text: kani::any(),
        has_any_seen: kani::any(),
        has_cross_source_seen: kani::any(),
        has_sensitive_scopes: kani::any(),
        sensitive_allowed: kani::any(),
        sensitive_publishes: kani::any(),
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
    kani::assume(f.kind.is_some() || !f.declared_known || f.coverage != ParamCoverage::Verified);

    let out = decide_builtin_connector_core(&f);
    assert!(
        !matches!(
            out,
            BuiltinVerdictCore::Allow
                | BuiltinVerdictCore::AllowInspectRead
                | BuiltinVerdictCore::SensitiveAllow
        )
    );
    if !(f.kind.is_none() && f.coverage == ParamCoverage::UnknownContent) {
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
    let mut f = kani_any_builtin_flags();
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
    kani::assume(f.kind.is_some());
    let discloses = discloses_private_context(f.kind, f.has_any_seen, f.has_cross_source_seen, false);
    kani::assume(discloses || (f.has_sensitive_scopes && f.sensitive_publishes && f.has_any_seen));

    let out = decide_builtin_connector_core(&f);
    assert!(!matches!(
        out,
        BuiltinVerdictCore::Allow | BuiltinVerdictCore::SensitiveAllow
    ));
}

#[kani::proof]
fn proof_connector_lasting_or_alt_account_never_auto_allows() {
    let mut f = kani_any_builtin_flags();
    f.has_sensitive_scopes = false;
    kani::assume(f.kind.is_some());
    kani::assume(f.lasting || f.has_alternate_account);

    let out = decide_builtin_connector_core(&f);
    assert!(!matches!(
        out,
        BuiltinVerdictCore::Allow
            | BuiltinVerdictCore::AllowInspectRead
            | BuiltinVerdictCore::SensitiveAllow
    ));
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
        explicit_read: kani::any(),
        has_account_selector: kani::any(),
        web_hard_deny: kani::any(),
        web_mention_warning: kani::any(),
        restrictive_access,
        has_toolkit: kani::any(),
        other_apps_full: kani::any(),
        saved_exists: kani::any(),
        saved_is_ask: kani::any(),
        saved_seen_positive: kani::any(),
        is_composio_search: kani::any(),
        lasting: kani::any(),
        kind: kani_any_action_kind(),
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
    if f.explicit_read && f.has_account_selector {
        assert_eq!(out, OtherAppVerdictCore::RefuseSearchAccountSelector);
    } else if f.web_hard_deny {
        assert_eq!(out, OtherAppVerdictCore::RefuseWebDeny);
    } else if f.restrictive_access == RestrictiveOtherAccess::Off {
        assert_eq!(out, OtherAppVerdictCore::RefuseOtherOff);
    }
    if !f.trusted_disclosure
        && (f.is_composio_search
            || f.lasting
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
    let mut flags = kani_any_builtin_flags();
    flags.has_sensitive_scopes = true;
    if decide_builtin_connector_core(&flags) == BuiltinVerdictCore::SensitiveAllow {
        assert!(flags.sensitive_allowed);
        assert!(flags.kind.is_some());
        assert!(flags.declared_known && flags.coverage == ParamCoverage::Verified);
        assert!(flags.access != ConnectorAccess::Read);
        assert!(flags.conn_status == ConnStatus::Ready);
        assert!(!flags.sensitive_publishes || !flags.has_any_seen || flags.trusted_disclosure);
    }
}

#[kani::proof]
fn proof_current_authorization() {
    use crate::authorization::{current, Mode, Snapshot};
    fn arbitrary() -> Snapshot<u8> {
        Snapshot {
            action: kani::any(),
            target: kani::any(),
            accounts: kani::any(),
            policy: kani::any(),
            disclosure: kani::any(),
            schedule: kani::any(),
            mode: match kani::any::<u8>() {
                0 => Mode::Interactive,
                1 => Mode::ScheduledManual,
                _ => Mode::Unattended,
            },
        }
    }
    let a = arbitrary();
    let b = arbitrary();
    let now = kani::any();
    let expires = kani::any();
    let same = (
        a.action,
        a.target,
        a.accounts,
        a.policy,
        a.disclosure,
        a.schedule,
        a.mode,
    ) == (
        b.action,
        b.target,
        b.accounts,
        b.policy,
        b.disclosure,
        b.schedule,
        b.mode,
    );
    assert_eq!(current(a, b, now, expires), same && now < expires);
}

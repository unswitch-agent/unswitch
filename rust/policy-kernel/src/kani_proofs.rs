//! Kani formal verification proof harnesses for `unswitch-policy`.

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
        evaluate_web_decision_core(false, request_is_read, &rules),
        WebCoreOutcome::UserDeny
    );
}

#[kani::proof]
fn proof_web_policy_connector_overrides_user_allow() {
    let request_is_read: bool = kani::any();
    let rules = [any_rule(), any_rule(), any_rule()];
    assert_eq!(
        evaluate_web_decision_core(true, request_is_read, &rules),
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
        evaluate_web_decision_core(false, request_is_read, &rules),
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

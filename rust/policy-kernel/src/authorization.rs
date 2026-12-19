//! Assemble and compare authorization snapshots. The host observes live provider
//! and task state and passes opaque SHA-256 digests; this module decides which
//! dimensions a call must bind, derives its mode, and compares every dimension.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    Interactive,
    ScheduledManual,
    Unattended,
}

/// What the host observed for one call. Each `requires_*` flag comes from the tool
/// contract, so a dimension that should be bound but was not observed is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthorizationFacts<T> {
    pub action: T,
    pub policy: T,
    pub requires_target: bool,
    pub target: Option<T>,
    pub requires_accounts: bool,
    pub accounts: Option<T>,
    pub requires_disclosure: bool,
    pub disclosure: Option<T>,
    pub scheduled: bool,
    pub unattended: bool,
    pub schedule_scope: Option<T>,
    pub task: Option<T>,
    pub task_revision: Option<T>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot<T> {
    pub action: T,
    pub policy: T,
    pub target: Option<T>,
    pub accounts: Option<T>,
    pub disclosure: Option<T>,
    pub schedule_scope: Option<T>,
    pub task: Option<T>,
    pub task_revision: Option<T>,
    pub mode: Mode,
}

/// Returns `None` when the observed facts contradict the call's requirements.
pub fn assemble<T>(f: AuthorizationFacts<T>) -> Option<Snapshot<T>> {
    if f.requires_target != f.target.is_some()
        || f.requires_accounts != f.accounts.is_some()
        || f.requires_disclosure != f.disclosure.is_some()
        || f.scheduled != f.schedule_scope.is_some()
    {
        return None;
    }
    if (f.unattended && !f.scheduled)
        || (f.task.is_some() && !f.scheduled)
        || (f.task_revision.is_some() && f.task.is_none())
    {
        return None;
    }
    let mode = if f.unattended {
        Mode::Unattended
    } else if f.scheduled {
        Mode::ScheduledManual
    } else {
        Mode::Interactive
    };
    Some(Snapshot {
        action: f.action,
        policy: f.policy,
        target: f.target,
        accounts: f.accounts,
        disclosure: f.disclosure,
        schedule_scope: f.schedule_scope,
        task: f.task,
        task_revision: f.task_revision,
        mode,
    })
}

pub fn current<T: Eq>(approved: &Snapshot<T>, live: &Snapshot<T>, now: u64, expires: u64) -> bool {
    now < expires
        && approved.action == live.action
        && approved.policy == live.policy
        && approved.target == live.target
        && approved.accounts == live.accounts
        && approved.disclosure == live.disclosure
        && approved.schedule_scope == live.schedule_scope
        && approved.task == live.task
        && approved.task_revision == live.task_revision
        && approved.mode == live.mode
}

fn is_digest(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Snapshot<String> {
    fn complete(&self) -> bool {
        is_digest(&self.action)
            && is_digest(&self.policy)
            && [
                &self.target,
                &self.accounts,
                &self.disclosure,
                &self.schedule_scope,
                &self.task,
                &self.task_revision,
            ]
            .into_iter()
            .flatten()
            .all(|s| is_digest(s))
    }
}

/// Assembles a snapshot whose every bound dimension is a SHA-256 digest.
pub fn assemble_digests(facts: AuthorizationFacts<String>) -> Option<Snapshot<String>> {
    assemble(facts).filter(Snapshot::complete)
}

/// The live side arrives as facts, so a caller cannot supply a prebuilt live snapshot.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Check {
    approved: Snapshot<String>,
    live: AuthorizationFacts<String>,
    now: u64,
    expires: u64,
}

impl Check {
    pub fn allowed(self) -> bool {
        let Some(live) = assemble_digests(self.live) else {
            return false;
        };
        current(&self.approved, &live, self.now, self.expires)
    }
}

#[cfg(test)]
fn facts<T: Clone>(v: T) -> AuthorizationFacts<T> {
    AuthorizationFacts {
        action: v.clone(),
        policy: v.clone(),
        requires_target: true,
        target: Some(v.clone()),
        requires_accounts: true,
        accounts: Some(v.clone()),
        requires_disclosure: true,
        disclosure: Some(v.clone()),
        scheduled: true,
        unattended: false,
        schedule_scope: Some(v.clone()),
        task: Some(v.clone()),
        task_revision: Some(v),
    }
}

#[test]
fn exact_snapshot() {
    let a = assemble(facts(1)).unwrap();
    assert!(current(&a, &a, 1, 2));
    assert!(!current(&a, &a, 2, 2));
    for live in [
        Snapshot { action: 2, ..a },
        Snapshot { policy: 2, ..a },
        Snapshot { target: Some(2), ..a },
        Snapshot { accounts: Some(2), ..a },
        Snapshot { disclosure: Some(2), ..a },
        Snapshot { schedule_scope: Some(2), ..a },
        Snapshot { task: Some(2), ..a },
        Snapshot { task_revision: Some(2), ..a },
        Snapshot { mode: Mode::Unattended, ..a },
    ] {
        assert!(!current(&a, &live, 1, 2));
    }
}

#[test]
fn assembly_requires_every_bound_dimension() {
    let f = facts(1);
    assert!(assemble(f).is_some());
    // Required but unobserved, and observed but not required.
    for bad in [
        AuthorizationFacts { target: None, ..f },
        AuthorizationFacts { requires_target: false, ..f },
        AuthorizationFacts { accounts: None, ..f },
        AuthorizationFacts { requires_accounts: false, ..f },
        AuthorizationFacts { disclosure: None, ..f },
        AuthorizationFacts { requires_disclosure: false, ..f },
        AuthorizationFacts { schedule_scope: None, ..f },
        AuthorizationFacts { task: None, ..f },
        AuthorizationFacts { scheduled: false, ..f },
        AuthorizationFacts { scheduled: false, schedule_scope: None, ..f },
    ] {
        assert_eq!(assemble(bad), None, "{bad:?}");
    }
    let plain = AuthorizationFacts {
        scheduled: false,
        schedule_scope: None,
        task: None,
        task_revision: None,
        ..f
    };
    assert!(assemble(AuthorizationFacts { unattended: true, ..plain }).is_none());
    assert!(assemble(AuthorizationFacts { task_revision: None, ..f }).is_some());
}

#[test]
fn assembly_derives_the_mode() {
    let f = facts(1);
    let plain = AuthorizationFacts {
        scheduled: false,
        schedule_scope: None,
        task: None,
        task_revision: None,
        ..f
    };
    assert_eq!(assemble(plain).unwrap().mode, Mode::Interactive);
    assert_eq!(assemble(f).unwrap().mode, Mode::ScheduledManual);
    assert_eq!(
        assemble(AuthorizationFacts { unattended: true, ..f }).unwrap().mode,
        Mode::Unattended
    );
}

#[test]
fn incomplete_snapshot() {
    let good = "a".repeat(64);
    assert!(assemble_digests(facts(good.clone())).is_some());
    let bad_digests = [
        String::new(),
        "a".repeat(63),
        "a".repeat(65),
        format!("{}z", "a".repeat(63)),
    ];
    for bad in bad_digests {
        let f = || facts(good.clone());
        let some = || Some(bad.clone());
        for broken in [
            AuthorizationFacts { action: bad.clone(), ..f() },
            AuthorizationFacts { policy: bad.clone(), ..f() },
            AuthorizationFacts { target: some(), ..f() },
            AuthorizationFacts { accounts: some(), ..f() },
            AuthorizationFacts { disclosure: some(), ..f() },
            AuthorizationFacts { schedule_scope: some(), ..f() },
            AuthorizationFacts { task: some(), ..f() },
            AuthorizationFacts { task_revision: some(), ..f() },
        ] {
            assert!(assemble_digests(broken).is_none());
        }
    }
}

#[test]
fn check_allowed_boundaries() {
    let digest = "a".repeat(64);
    let check = |live: AuthorizationFacts<String>, now, expires| Check {
        approved: assemble_digests(facts(digest.clone())).unwrap(),
        live,
        now,
        expires,
    };
    assert!(check(facts(digest.clone()), 1, 2).allowed());
    assert!(!check(facts(digest.clone()), 2, 2).allowed());
    assert!(!check(facts(digest.clone()), 3, 2).allowed());
    assert!(!check(facts("b".repeat(64)), 1, 2).allowed());
    let missing = AuthorizationFacts { target: None, ..facts(digest.clone()) };
    assert!(!check(missing, 1, 2).allowed());
}

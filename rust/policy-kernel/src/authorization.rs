//! Compare opaque bindings. Only the host can observe live provider and task state.
use serde::Deserialize;

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    Interactive,
    ScheduledManual,
    Unattended,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot<T> {
    pub action: T,
    pub target: T,
    pub accounts: T,
    pub policy: T,
    pub disclosure: T,
    pub schedule: T,
    pub mode: Mode,
}

pub fn current<T: Eq>(approved: Snapshot<T>, live: Snapshot<T>, now: u64, expires: u64) -> bool {
    now < expires
        && approved.action == live.action
        && approved.target == live.target
        && approved.accounts == live.accounts
        && approved.policy == live.policy
        && approved.disclosure == live.disclosure
        && approved.schedule == live.schedule
        && approved.mode == live.mode
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Check {
    approved: Snapshot<String>,
    live: Snapshot<String>,
    now: u64,
    expires: u64,
}

impl Check {
    pub fn allowed(self) -> bool {
        let a = &self.approved;
        let complete = [
            &a.action,
            &a.target,
            &a.accounts,
            &a.policy,
            &a.disclosure,
            &a.schedule,
        ]
        .iter()
        .all(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()));
        complete && current(self.approved, self.live, self.now, self.expires)
    }
}

#[test]
fn exact_snapshot() {
    let a = Snapshot {
        action: 1,
        target: 1,
        accounts: 1,
        policy: 1,
        disclosure: 1,
        schedule: 1,
        mode: Mode::ScheduledManual,
    };
    assert!(current(a, a, 1, 2));
    assert!(!current(a, a, 2, 2));
    assert!(!current(a, Snapshot { action: 2, ..a }, 1, 2));
    assert!(!current(a, Snapshot { target: 2, ..a }, 1, 2));
    assert!(!current(a, Snapshot { accounts: 2, ..a }, 1, 2));
    assert!(!current(a, Snapshot { policy: 2, ..a }, 1, 2));
    assert!(!current(a, Snapshot { disclosure: 2, ..a }, 1, 2));
    assert!(!current(a, Snapshot { schedule: 2, ..a }, 1, 2));
    assert!(!current(
        a,
        Snapshot {
            mode: Mode::Unattended,
            ..a
        },
        1,
        2
    ));
}

#[test]
fn incomplete_snapshot() {
    let empty = Snapshot {
        action: String::new(),
        target: String::new(),
        accounts: String::new(),
        policy: String::new(),
        disclosure: String::new(),
        schedule: String::new(),
        mode: Mode::Interactive,
    };
    let check = Check {
        approved: empty.clone(),
        live: empty,
        now: 1,
        expires: 2,
    };
    assert!(!check.allowed());
}

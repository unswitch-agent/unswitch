//! Pure transition planner for fail-closed permission commits matching `server/security/permission-change.ts`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CommitKeySpec {
    pub had_initial: bool,
    pub has_next: bool,
    pub has_restriction: bool,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum KeyDisposition {
    KeepInitial,
    KeepAbsent,
    Delete,
    ApplyNext,
    ApplyRestriction,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CommitPlanInput {
    pub keys: Vec<CommitKeySpec>,
    pub persist_ok: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct CommitPlanOutput {
    pub committed: bool,
    pub dispositions: Vec<KeyDisposition>,
}

pub fn plan_permission_commit(input: &CommitPlanInput) -> CommitPlanOutput {
    let mut dispositions = Vec::with_capacity(input.keys.len());
    if input.persist_ok {
        for spec in &input.keys {
            let disp = if spec.has_next {
                KeyDisposition::ApplyNext
            } else if spec.had_initial {
                KeyDisposition::KeepInitial
            } else {
                KeyDisposition::KeepAbsent
            };
            dispositions.push(disp);
        }
        return CommitPlanOutput {
            committed: true,
            dispositions,
        };
    }

    for spec in &input.keys {
        let disp = if spec.has_restriction {
            KeyDisposition::ApplyRestriction
        } else if spec.had_initial {
            KeyDisposition::KeepInitial
        } else {
            KeyDisposition::Delete
        };
        dispositions.push(disp);
    }
    CommitPlanOutput {
        committed: false,
        dispositions,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fail_closed_dispositions() {
        let plan = plan_permission_commit(&CommitPlanInput {
            keys: vec![
                CommitKeySpec { had_initial: true, has_next: true, has_restriction: true },
                CommitKeySpec { had_initial: true, has_next: true, has_restriction: false },
                CommitKeySpec { had_initial: false, has_next: true, has_restriction: false },
                CommitKeySpec { had_initial: false, has_next: true, has_restriction: true },
            ],
            persist_ok: false,
        });
        assert!(!plan.committed);
        assert_eq!(
            plan.dispositions,
            vec![
                KeyDisposition::ApplyRestriction,
                KeyDisposition::KeepInitial,
                KeyDisposition::Delete,
                KeyDisposition::ApplyRestriction,
            ]
        );
    }

    #[test]
    fn commit_plan_persist_ok_dispositions() {
        let plan = plan_permission_commit(&CommitPlanInput {
            keys: vec![
                CommitKeySpec { had_initial: true, has_next: true, has_restriction: false },
                CommitKeySpec { had_initial: true, has_next: false, has_restriction: false },
                CommitKeySpec { had_initial: false, has_next: false, has_restriction: false },
                CommitKeySpec { had_initial: false, has_next: true, has_restriction: true },
            ],
            persist_ok: true,
        });
        assert!(plan.committed);
        assert_eq!(
            plan.dispositions,
            vec![
                KeyDisposition::ApplyNext,
                KeyDisposition::KeepInitial,
                KeyDisposition::KeepAbsent,
                KeyDisposition::ApplyNext,
            ]
        );
    }
}

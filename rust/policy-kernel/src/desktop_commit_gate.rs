//! Pure finite commit-gate decider for Full Control desktop actions (`server/broker/desktop-commit-gate.ts`).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DesktopHostPlatform {
    Darwin,
    Win32,
    Linux,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PhraseKind {
    None,
    Send,
    Delete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommitActionKind {
    Send,
    Delete,
    Write,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommitReasonCode {
    DestructiveLabel,
    UnlabeledButton,
    CommitKey,
    CommitNewline,
    CoordinateUninspected,
    InspectionFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommitTargetSource {
    Ref,
    CoordNonmac,
    CoordFailed,
    CoordAx,
    DragTo,
    Chord,
    Focused,
    DefaultButton,
    FocusedUnlabeled,
    MessagingApp,
    CommitWeb,
    SpaceFocused,
    SpaceUnlabeled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommitRefuseCode {
    InvalidInput,
    SecureFieldClick,
    SecureFieldSubmit,
    BlockedMenu,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum DesktopCommitInput {
    TabSwitchOnly {},
    RefActivation {
        blocked: bool,
        phrase_kind: PhraseKind,
        button_like: bool,
        label_empty: bool,
    },
    CoordinateClick {
        host_platform: DesktopHostPlatform,
        has_inspection: bool,
        inspection_ok: bool,
        is_secure: bool,
        blocked: bool,
        phrase_kind: PhraseKind,
        button_like: bool,
        label_empty: bool,
    },
    DragToRef {
        phrase_kind: PhraseKind,
    },
    PressCommitChord {},
    ReturnOrNewline {
        is_newline: bool,
        inspection_ok: bool,
        is_secure: bool,
        blocked_focused: bool,
        focused_phrase: PhraseKind,
        default_btn_phrase: PhraseKind,
        focused_button_like: bool,
        focused_label_empty: bool,
        is_messaging_or_mail: bool,
        is_browser_commit_web: bool,
    },
    PressSpace {
        inspection_ok: bool,
        blocked_focused: bool,
        focused_button_like: bool,
        focused_phrase: PhraseKind,
        focused_label_empty: bool,
    },
    Other {},
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "kebab-case")]
pub enum DesktopCommitDecision {
    Allow,
    Refuse {
        code: CommitRefuseCode,
    },
    Confirm {
        action_kind: CommitActionKind,
        reason_code: CommitReasonCode,
        target_source: CommitTargetSource,
    },
}

const fn phrase_to_action(kind: PhraseKind) -> Option<CommitActionKind> {
    match kind {
        PhraseKind::None => None,
        PhraseKind::Send => Some(CommitActionKind::Send),
        PhraseKind::Delete => Some(CommitActionKind::Delete),
    }
}

pub fn evaluate_desktop_commit_core(input: &DesktopCommitInput) -> DesktopCommitDecision {
    match *input {
        DesktopCommitInput::TabSwitchOnly {} | DesktopCommitInput::Other {} => {
            DesktopCommitDecision::Allow
        }
        DesktopCommitInput::RefActivation {
            blocked,
            phrase_kind,
            button_like,
            label_empty,
        } => {
            if blocked {
                return DesktopCommitDecision::Refuse {
                    code: CommitRefuseCode::BlockedMenu,
                };
            }
            if let Some(action_kind) = phrase_to_action(phrase_kind) {
                return DesktopCommitDecision::Confirm {
                    action_kind,
                    reason_code: CommitReasonCode::DestructiveLabel,
                    target_source: CommitTargetSource::Ref,
                };
            }
            if button_like && label_empty {
                return DesktopCommitDecision::Confirm {
                    action_kind: CommitActionKind::Write,
                    reason_code: CommitReasonCode::UnlabeledButton,
                    target_source: CommitTargetSource::Ref,
                };
            }
            DesktopCommitDecision::Allow
        }
        DesktopCommitInput::CoordinateClick {
            host_platform,
            has_inspection,
            inspection_ok,
            is_secure,
            blocked,
            phrase_kind,
            button_like,
            label_empty,
        } => {
            if host_platform != DesktopHostPlatform::Darwin
                && !(host_platform == DesktopHostPlatform::Win32 && has_inspection)
            {
                return DesktopCommitDecision::Confirm {
                    action_kind: CommitActionKind::Write,
                    reason_code: CommitReasonCode::CoordinateUninspected,
                    target_source: CommitTargetSource::CoordNonmac,
                };
            }
            if !has_inspection || !inspection_ok {
                return DesktopCommitDecision::Confirm {
                    action_kind: CommitActionKind::Write,
                    reason_code: CommitReasonCode::InspectionFailed,
                    target_source: CommitTargetSource::CoordFailed,
                };
            }
            if is_secure {
                return DesktopCommitDecision::Refuse {
                    code: CommitRefuseCode::SecureFieldClick,
                };
            }
            if blocked {
                return DesktopCommitDecision::Refuse {
                    code: CommitRefuseCode::BlockedMenu,
                };
            }
            if let Some(action_kind) = phrase_to_action(phrase_kind) {
                return DesktopCommitDecision::Confirm {
                    action_kind,
                    reason_code: CommitReasonCode::DestructiveLabel,
                    target_source: CommitTargetSource::CoordAx,
                };
            }
            if button_like && label_empty {
                return DesktopCommitDecision::Confirm {
                    action_kind: CommitActionKind::Write,
                    reason_code: CommitReasonCode::UnlabeledButton,
                    target_source: CommitTargetSource::CoordAx,
                };
            }
            DesktopCommitDecision::Allow
        }
        DesktopCommitInput::DragToRef { phrase_kind } => {
            if let Some(action_kind) = phrase_to_action(phrase_kind) {
                DesktopCommitDecision::Confirm {
                    action_kind,
                    reason_code: CommitReasonCode::DestructiveLabel,
                    target_source: CommitTargetSource::DragTo,
                }
            } else {
                DesktopCommitDecision::Allow
            }
        }
        DesktopCommitInput::PressCommitChord {} => DesktopCommitDecision::Confirm {
            action_kind: CommitActionKind::Send,
            reason_code: CommitReasonCode::CommitKey,
            target_source: CommitTargetSource::Chord,
        },
        DesktopCommitInput::ReturnOrNewline {
            is_newline,
            inspection_ok,
            is_secure,
            blocked_focused,
            focused_phrase,
            default_btn_phrase,
            focused_button_like,
            focused_label_empty,
            is_messaging_or_mail,
            is_browser_commit_web,
        } => {
            let reason_code = if is_newline {
                CommitReasonCode::CommitNewline
            } else {
                CommitReasonCode::CommitKey
            };
            if inspection_ok {
                if is_secure {
                    return DesktopCommitDecision::Refuse {
                        code: CommitRefuseCode::SecureFieldSubmit,
                    };
                }
                if blocked_focused {
                    return DesktopCommitDecision::Refuse {
                        code: CommitRefuseCode::BlockedMenu,
                    };
                }
                if let Some(action_kind) = phrase_to_action(focused_phrase) {
                    return DesktopCommitDecision::Confirm {
                        action_kind,
                        reason_code,
                        target_source: CommitTargetSource::Focused,
                    };
                }
                if let Some(action_kind) = phrase_to_action(default_btn_phrase) {
                    return DesktopCommitDecision::Confirm {
                        action_kind,
                        reason_code,
                        target_source: CommitTargetSource::DefaultButton,
                    };
                }
                if focused_button_like && focused_label_empty {
                    return DesktopCommitDecision::Confirm {
                        action_kind: CommitActionKind::Write,
                        reason_code: CommitReasonCode::UnlabeledButton,
                        target_source: CommitTargetSource::FocusedUnlabeled,
                    };
                }
            }
            if is_messaging_or_mail {
                return DesktopCommitDecision::Confirm {
                    action_kind: CommitActionKind::Send,
                    reason_code,
                    target_source: CommitTargetSource::MessagingApp,
                };
            }
            if is_browser_commit_web {
                return DesktopCommitDecision::Confirm {
                    action_kind: CommitActionKind::Send,
                    reason_code,
                    target_source: CommitTargetSource::CommitWeb,
                };
            }
            DesktopCommitDecision::Allow
        }
        DesktopCommitInput::PressSpace {
            inspection_ok,
            blocked_focused,
            focused_button_like,
            focused_phrase,
            focused_label_empty,
        } => {
            if inspection_ok {
                if blocked_focused {
                    return DesktopCommitDecision::Refuse {
                        code: CommitRefuseCode::BlockedMenu,
                    };
                }
                if focused_button_like {
                    if let Some(action_kind) = phrase_to_action(focused_phrase) {
                        return DesktopCommitDecision::Confirm {
                            action_kind,
                            reason_code: CommitReasonCode::CommitKey,
                            target_source: CommitTargetSource::SpaceFocused,
                        };
                    }
                    if focused_label_empty {
                        return DesktopCommitDecision::Confirm {
                            action_kind: CommitActionKind::Write,
                            reason_code: CommitReasonCode::UnlabeledButton,
                            target_source: CommitTargetSource::SpaceUnlabeled,
                        };
                    }
                }
            }
            DesktopCommitDecision::Allow
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluate_desktop_commit_core_all_branches() {
        assert_eq!(
            evaluate_desktop_commit_core(&DesktopCommitInput::TabSwitchOnly {}),
            DesktopCommitDecision::Allow
        );
        assert_eq!(
            evaluate_desktop_commit_core(&DesktopCommitInput::Other {}),
            DesktopCommitDecision::Allow
        );

        // Ref activation.
        assert_eq!(
            evaluate_desktop_commit_core(&DesktopCommitInput::RefActivation {
                blocked: true,
                phrase_kind: PhraseKind::Send,
                button_like: true,
                label_empty: true,
            }),
            DesktopCommitDecision::Refuse {
                code: CommitRefuseCode::BlockedMenu,
            }
        );
        assert_eq!(
            evaluate_desktop_commit_core(&DesktopCommitInput::RefActivation {
                blocked: false,
                phrase_kind: PhraseKind::Delete,
                button_like: false,
                label_empty: false,
            }),
            DesktopCommitDecision::Confirm {
                action_kind: CommitActionKind::Delete,
                reason_code: CommitReasonCode::DestructiveLabel,
                target_source: CommitTargetSource::Ref,
            }
        );
        assert_eq!(
            evaluate_desktop_commit_core(&DesktopCommitInput::RefActivation {
                blocked: false,
                phrase_kind: PhraseKind::None,
                button_like: true,
                label_empty: true,
            }),
            DesktopCommitDecision::Confirm {
                action_kind: CommitActionKind::Write,
                reason_code: CommitReasonCode::UnlabeledButton,
                target_source: CommitTargetSource::Ref,
            }
        );
        assert_eq!(
            evaluate_desktop_commit_core(&DesktopCommitInput::RefActivation {
                blocked: false,
                phrase_kind: PhraseKind::None,
                button_like: true,
                label_empty: false,
            }),
            DesktopCommitDecision::Allow
        );
        assert_eq!(
            evaluate_desktop_commit_core(&DesktopCommitInput::RefActivation {
                blocked: false,
                phrase_kind: PhraseKind::None,
                button_like: false,
                label_empty: true,
            }),
            DesktopCommitDecision::Allow
        );

        // Coordinate click.
        let coord = |host_platform, has_inspection, inspection_ok, is_secure, blocked, phrase_kind, button_like, label_empty| {
            evaluate_desktop_commit_core(&DesktopCommitInput::CoordinateClick {
                host_platform,
                has_inspection,
                inspection_ok,
                is_secure,
                blocked,
                phrase_kind,
                button_like,
                label_empty,
            })
        };
        assert_eq!(
            coord(DesktopHostPlatform::Linux, true, true, false, false, PhraseKind::None, false, false),
            DesktopCommitDecision::Confirm {
                action_kind: CommitActionKind::Write,
                reason_code: CommitReasonCode::CoordinateUninspected,
                target_source: CommitTargetSource::CoordNonmac,
            }
        );
        assert_eq!(
            coord(DesktopHostPlatform::Win32, false, false, false, false, PhraseKind::None, false, false),
            DesktopCommitDecision::Confirm {
                action_kind: CommitActionKind::Write,
                reason_code: CommitReasonCode::CoordinateUninspected,
                target_source: CommitTargetSource::CoordNonmac,
            }
        );
        assert_eq!(
            coord(DesktopHostPlatform::Win32, true, false, false, false, PhraseKind::None, false, false),
            DesktopCommitDecision::Confirm {
                action_kind: CommitActionKind::Write,
                reason_code: CommitReasonCode::InspectionFailed,
                target_source: CommitTargetSource::CoordFailed,
            }
        );
        assert_eq!(
            coord(DesktopHostPlatform::Darwin, false, false, false, false, PhraseKind::None, false, false),
            DesktopCommitDecision::Confirm {
                action_kind: CommitActionKind::Write,
                reason_code: CommitReasonCode::InspectionFailed,
                target_source: CommitTargetSource::CoordFailed,
            }
        );
        assert_eq!(
            coord(DesktopHostPlatform::Darwin, true, false, false, false, PhraseKind::None, false, false),
            DesktopCommitDecision::Confirm {
                action_kind: CommitActionKind::Write,
                reason_code: CommitReasonCode::InspectionFailed,
                target_source: CommitTargetSource::CoordFailed,
            }
        );
        assert_eq!(
            coord(DesktopHostPlatform::Darwin, true, true, true, true, PhraseKind::Send, true, true),
            DesktopCommitDecision::Refuse {
                code: CommitRefuseCode::SecureFieldClick,
            }
        );
        assert_eq!(
            coord(DesktopHostPlatform::Darwin, true, true, false, true, PhraseKind::Send, true, true),
            DesktopCommitDecision::Refuse {
                code: CommitRefuseCode::BlockedMenu,
            }
        );
        assert_eq!(
            coord(DesktopHostPlatform::Win32, true, true, false, false, PhraseKind::Send, false, false),
            DesktopCommitDecision::Confirm {
                action_kind: CommitActionKind::Send,
                reason_code: CommitReasonCode::DestructiveLabel,
                target_source: CommitTargetSource::CoordAx,
            }
        );
        assert_eq!(
            coord(DesktopHostPlatform::Darwin, true, true, false, false, PhraseKind::None, true, true),
            DesktopCommitDecision::Confirm {
                action_kind: CommitActionKind::Write,
                reason_code: CommitReasonCode::UnlabeledButton,
                target_source: CommitTargetSource::CoordAx,
            }
        );
        assert_eq!(
            coord(DesktopHostPlatform::Darwin, true, true, false, false, PhraseKind::None, true, false),
            DesktopCommitDecision::Allow
        );
        assert_eq!(
            coord(DesktopHostPlatform::Darwin, true, true, false, false, PhraseKind::None, false, true),
            DesktopCommitDecision::Allow
        );

        // Drag to ref & commit chord.
        assert_eq!(
            evaluate_desktop_commit_core(&DesktopCommitInput::DragToRef { phrase_kind: PhraseKind::Delete }),
            DesktopCommitDecision::Confirm {
                action_kind: CommitActionKind::Delete,
                reason_code: CommitReasonCode::DestructiveLabel,
                target_source: CommitTargetSource::DragTo,
            }
        );
        assert_eq!(
            evaluate_desktop_commit_core(&DesktopCommitInput::DragToRef { phrase_kind: PhraseKind::None }),
            DesktopCommitDecision::Allow
        );
        assert_eq!(
            evaluate_desktop_commit_core(&DesktopCommitInput::PressCommitChord {}),
            DesktopCommitDecision::Confirm {
                action_kind: CommitActionKind::Send,
                reason_code: CommitReasonCode::CommitKey,
                target_source: CommitTargetSource::Chord,
            }
        );

        // Return or newline.
        let base_ret = DesktopCommitInput::ReturnOrNewline {
            is_newline: false,
            inspection_ok: true,
            is_secure: false,
            blocked_focused: false,
            focused_phrase: PhraseKind::None,
            default_btn_phrase: PhraseKind::None,
            focused_button_like: false,
            focused_label_empty: false,
            is_messaging_or_mail: false,
            is_browser_commit_web: false,
        };
        let ret_with = |f: fn(&mut DesktopCommitInput)| {
            let mut v = base_ret;
            f(&mut v);
            evaluate_desktop_commit_core(&v)
        };
        assert_eq!(evaluate_desktop_commit_core(&base_ret), DesktopCommitDecision::Allow);
        assert_eq!(
            ret_with(|v| if let DesktopCommitInput::ReturnOrNewline { is_secure, .. } = v { *is_secure = true; }),
            DesktopCommitDecision::Refuse { code: CommitRefuseCode::SecureFieldSubmit }
        );
        assert_eq!(
            ret_with(|v| if let DesktopCommitInput::ReturnOrNewline { blocked_focused, .. } = v { *blocked_focused = true; }),
            DesktopCommitDecision::Refuse { code: CommitRefuseCode::BlockedMenu }
        );
        assert_eq!(
            ret_with(|v| if let DesktopCommitInput::ReturnOrNewline { is_newline, focused_phrase, .. } = v { *is_newline = true; *focused_phrase = PhraseKind::Send; }),
            DesktopCommitDecision::Confirm { action_kind: CommitActionKind::Send, reason_code: CommitReasonCode::CommitNewline, target_source: CommitTargetSource::Focused }
        );
        assert_eq!(
            ret_with(|v| if let DesktopCommitInput::ReturnOrNewline { default_btn_phrase, .. } = v { *default_btn_phrase = PhraseKind::Delete; }),
            DesktopCommitDecision::Confirm { action_kind: CommitActionKind::Delete, reason_code: CommitReasonCode::CommitKey, target_source: CommitTargetSource::DefaultButton }
        );
        assert_eq!(
            ret_with(|v| if let DesktopCommitInput::ReturnOrNewline { focused_button_like, focused_label_empty, .. } = v { *focused_button_like = true; *focused_label_empty = true; }),
            DesktopCommitDecision::Confirm { action_kind: CommitActionKind::Write, reason_code: CommitReasonCode::UnlabeledButton, target_source: CommitTargetSource::FocusedUnlabeled }
        );
        assert_eq!(
            ret_with(|v| if let DesktopCommitInput::ReturnOrNewline { focused_button_like, focused_label_empty, .. } = v { *focused_button_like = true; *focused_label_empty = false; }),
            DesktopCommitDecision::Allow
        );
        assert_eq!(
            ret_with(|v| if let DesktopCommitInput::ReturnOrNewline { inspection_ok, is_secure, blocked_focused, is_messaging_or_mail, .. } = v { *inspection_ok = false; *is_secure = true; *blocked_focused = true; *is_messaging_or_mail = true; }),
            DesktopCommitDecision::Confirm { action_kind: CommitActionKind::Send, reason_code: CommitReasonCode::CommitKey, target_source: CommitTargetSource::MessagingApp }
        );
        assert_eq!(
            ret_with(|v| if let DesktopCommitInput::ReturnOrNewline { inspection_ok, is_newline, is_browser_commit_web, .. } = v { *inspection_ok = false; *is_newline = true; *is_browser_commit_web = true; }),
            DesktopCommitDecision::Confirm { action_kind: CommitActionKind::Send, reason_code: CommitReasonCode::CommitNewline, target_source: CommitTargetSource::CommitWeb }
        );

        // PressSpace.
        let base_space = DesktopCommitInput::PressSpace {
            inspection_ok: true,
            blocked_focused: false,
            focused_button_like: true,
            focused_phrase: PhraseKind::None,
            focused_label_empty: false,
        };
        let space_with = |f: fn(&mut DesktopCommitInput)| {
            let mut v = base_space;
            f(&mut v);
            evaluate_desktop_commit_core(&v)
        };
        assert_eq!(evaluate_desktop_commit_core(&base_space), DesktopCommitDecision::Allow);
        assert_eq!(
            space_with(|v| if let DesktopCommitInput::PressSpace { blocked_focused, .. } = v { *blocked_focused = true; }),
            DesktopCommitDecision::Refuse { code: CommitRefuseCode::BlockedMenu }
        );
        assert_eq!(
            space_with(|v| if let DesktopCommitInput::PressSpace { focused_phrase, .. } = v { *focused_phrase = PhraseKind::Send; }),
            DesktopCommitDecision::Confirm { action_kind: CommitActionKind::Send, reason_code: CommitReasonCode::CommitKey, target_source: CommitTargetSource::SpaceFocused }
        );
        assert_eq!(
            space_with(|v| if let DesktopCommitInput::PressSpace { focused_label_empty, .. } = v { *focused_label_empty = true; }),
            DesktopCommitDecision::Confirm { action_kind: CommitActionKind::Write, reason_code: CommitReasonCode::UnlabeledButton, target_source: CommitTargetSource::SpaceUnlabeled }
        );
        assert_eq!(
            space_with(|v| if let DesktopCommitInput::PressSpace { focused_button_like, focused_phrase, .. } = v { *focused_button_like = false; *focused_phrase = PhraseKind::Send; }),
            DesktopCommitDecision::Allow
        );
        assert_eq!(
            space_with(|v| if let DesktopCommitInput::PressSpace { inspection_ok, blocked_focused, .. } = v { *inspection_ok = false; *blocked_focused = true; }),
            DesktopCommitDecision::Allow
        );
    }
}

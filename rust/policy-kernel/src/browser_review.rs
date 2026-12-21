//! Pure finite action-review decider for Hosted Browser (`plugins/browser/review.ts`).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserSessionFacts {
    pub scheduled: bool,
    pub has_snapshot: bool,
    pub snapshot_chat_matches: bool,
    pub snapshot_is_agent_mode: bool,
    pub snapshot_session_actions: bool,
    pub origin_in_approved_origins: bool,
    pub current_url_origin_matches: bool,
    pub current_url_exact_matches_snapshot: bool,
    pub origin_in_resource_origins: bool,
    pub site_resources_granted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", deny_unknown_fields)]
pub enum BrowserReviewInput {
    Open {
        url_valid: bool,
        web_rule_denied: bool,
        site_links_granted: bool,
        can_remember_link: bool,
        site_access_granted: bool,
        is_origin_root: bool,
        session: BrowserSessionFacts,
    },
    Click {
        ref_format_valid: bool,
        has_ref_meta: bool,
        disabled: bool,
        is_file_input: bool,
        is_download_link: bool,
        is_password: bool,
        has_destructive: bool,
        has_consent: bool,
        is_submit: bool,
        routine_submit: bool,
        cross_origin_form: bool,
        cross_origin_href: bool,
        site_actions_granted: bool,
        session: BrowserSessionFacts,
    },
    Type {
        ref_format_valid: bool,
        has_ref_meta: bool,
        is_password: bool,
        is_file_input: bool,
        disabled_or_readonly: bool,
        text_empty: bool,
        text_too_long: bool,
        url_valid: bool,
        is_submit: bool,
        has_risky_text: bool,
        cross_origin_form: bool,
        press_enter: bool,
        private_data_read: bool,
        text_over_200: bool,
        site_actions_granted: bool,
        site_typing_granted: bool,
        chat_typing_allowed: bool,
        session: BrowserSessionFacts,
    },
    Press {
        key_empty: bool,
        key_invalid: bool,
        key_blocked: bool,
        key_risky: bool,
        key_submits: bool,
        session: BrowserSessionFacts,
    },
    Pointer {
        action_valid: bool,
        url_valid: bool,
        steps_valid: bool,
        click_has_ref: bool,
        drag_ref_mode: bool,
        drag_has_coords: bool,
        refs_format_valid: bool,
        refs_present: bool,
        ref_disabled: bool,
        ref_password: bool,
        ref_file_input: bool,
        ref_download: bool,
        ref_cross_origin_form: bool,
        ref_cross_origin_href: bool,
        ref_destructive: bool,
        coords_in_bounds: bool,
        site_actions_granted: bool,
        session: BrowserSessionFacts,
    },
    /// Files for a page's own file input. `images_only` is checked against the file bytes.
    Upload {
        images_only: bool,
        cross_origin_form: bool,
        site_uploads_granted: bool,
        session: BrowserSessionFacts,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BrowserAllowGrant {
    Plain,
    Links,
    Session,
    SiteRoot,
    SiteActions,
    Typing,
    SiteUploads,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BrowserRefuseCode {
    InvalidInput,
    InvalidUrl,
    WebRuleDenied,
    InvalidRef,
    MissingRef,
    Disabled,
    FileInput,
    DownloadDisabled,
    PasswordField,
    ReadonlyOrDisabled,
    EmptyText,
    TextTooLong,
    EmptyKey,
    InvalidKey,
    BlockedKey,
    InvalidPointerAction,
    NoSession,
    OriginNotApproved,
    InvalidSteps,
    ClickUsesRef,
    DragBothRefAndCoords,
    InvalidDragRefs,
    CrossOriginForm,
    CrossOriginLink,
    DestructiveDrag,
    CoordsOutOfBounds,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserSessionOfferFlags {
    pub actions: bool,
    pub resources: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BrowserAskOffer {
    OpenSite,
    SiteActions,
    SiteTyping,
    OneTimeCommitting,
    OneTimeKey,
    SiteUploads,
    OneTimeUpload,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "kebab-case")]
pub enum BrowserReviewDecision {
    Allow {
        grant: BrowserAllowGrant,
    },
    Refuse {
        code: BrowserRefuseCode,
    },
    Ask {
        offer: BrowserAskOffer,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_offer: Option<BrowserSessionOfferFlags>,
    },
}

pub fn evaluate_browser_review_core(input: &BrowserReviewInput) -> BrowserReviewDecision {
    let session_offer = |s: &BrowserSessionFacts, opening: bool| -> Option<BrowserSessionOfferFlags> {
        let snap_approved = s.has_snapshot && s.origin_in_approved_origins;
        let snap_actions = s.has_snapshot && s.snapshot_session_actions;
        let snap_resources = s.has_snapshot && s.origin_in_resource_origins;
        if s.scheduled
            || (s.has_snapshot && !s.snapshot_chat_matches)
            || (!opening && !snap_approved)
        {
            return None;
        }
        let resources = opening && !(snap_resources || s.site_resources_granted);
        if snap_actions && !resources {
            return None;
        }
        Some(BrowserSessionOfferFlags {
            actions: !snap_actions,
            resources,
        })
    };

    let approved_page = |s: &BrowserSessionFacts| -> bool {
        !s.scheduled
            && s.has_snapshot
            && s.snapshot_chat_matches
            && s.snapshot_is_agent_mode
            && s.origin_in_approved_origins
            && s.current_url_origin_matches
    };

    let action_grant =
        |s: &BrowserSessionFacts, site_actions_granted: bool| -> Option<BrowserAllowGrant> {
            if !approved_page(s) {
                return None;
            }
            if s.snapshot_session_actions {
                return Some(BrowserAllowGrant::Session);
            }
            if site_actions_granted {
                return Some(BrowserAllowGrant::SiteActions);
            }
            None
        };

    let action_offer = |s: &BrowserSessionFacts, eligible: bool| -> BrowserReviewDecision {
        let so = if eligible && approved_page(s) {
            session_offer(s, false)
        } else {
            None
        };
        BrowserReviewDecision::Ask {
            offer: if so.is_some() {
                BrowserAskOffer::SiteActions
            } else {
                BrowserAskOffer::OneTimeCommitting
            },
            session_offer: so,
        }
    };

    match input {
        BrowserReviewInput::Open {
            url_valid,
            web_rule_denied,
            site_links_granted,
            can_remember_link,
            site_access_granted,
            is_origin_root,
            session,
        } => {
            if !*url_valid {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::InvalidUrl,
                };
            }
            if *web_rule_denied {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::WebRuleDenied,
                };
            }
            if *site_links_granted && *can_remember_link && !session.scheduled {
                return BrowserReviewDecision::Allow {
                    grant: BrowserAllowGrant::Links,
                };
            }
            let allowed_for_session = !session.scheduled
                && session.has_snapshot
                && session.snapshot_chat_matches
                && session.snapshot_is_agent_mode
                && session.snapshot_session_actions
                && session.origin_in_approved_origins;
            if allowed_for_session {
                return BrowserReviewDecision::Allow {
                    grant: BrowserAllowGrant::Session,
                };
            }
            if *site_access_granted {
                return BrowserReviewDecision::Allow {
                    grant: if *is_origin_root {
                        BrowserAllowGrant::SiteRoot
                    } else {
                        BrowserAllowGrant::Plain
                    },
                };
            }
            if session.has_snapshot && session.origin_in_approved_origins {
                return BrowserReviewDecision::Allow {
                    grant: BrowserAllowGrant::Plain,
                };
            }
            BrowserReviewDecision::Ask {
                offer: BrowserAskOffer::OpenSite,
                session_offer: session_offer(session, true),
            }
        }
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
        } => {
            if !*ref_format_valid {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::InvalidRef,
                };
            }
            if !*has_ref_meta {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::MissingRef,
                };
            }
            if *disabled {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::Disabled,
                };
            }
            if *is_file_input {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::FileInput,
                };
            }
            if *is_download_link {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::DownloadDisabled,
                };
            }
            if *is_password {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::PasswordField,
                };
            }
            let needs_approval =
                *has_destructive || *has_consent || *is_submit || *cross_origin_form || *cross_origin_href;
            let eff_routine_submit = *is_submit && *routine_submit;
            let session_eligible =
                (!*has_destructive || eff_routine_submit) && !*cross_origin_form && !*cross_origin_href;
            if session_eligible {
                if let Some(grant) = action_grant(session, *site_actions_granted) {
                    return BrowserReviewDecision::Allow { grant };
                }
            }
            if !needs_approval {
                return BrowserReviewDecision::Allow {
                    grant: BrowserAllowGrant::Plain,
                };
            }
            action_offer(session, session_eligible)
        }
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
        } => {
            if !*ref_format_valid {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::InvalidRef,
                };
            }
            if !*has_ref_meta {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::MissingRef,
                };
            }
            if *is_password {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::PasswordField,
                };
            }
            if *is_file_input {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::FileInput,
                };
            }
            if *disabled_or_readonly {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::ReadonlyOrDisabled,
                };
            }
            if *text_empty {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::EmptyText,
                };
            }
            if *text_too_long {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::TextTooLong,
                };
            }
            if !*url_valid {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::InvalidUrl,
                };
            }
            let session_eligible = !*is_submit && !*has_risky_text && !*cross_origin_form;
            let can_remember = session_eligible && !*press_enter;
            if session_eligible {
                if let Some(grant) = action_grant(session, *site_actions_granted) {
                    return BrowserReviewDecision::Allow { grant };
                }
            }
            let typing_scope_ok =
                can_remember && !session.scheduled && (!session.has_snapshot || approved_page(session));
            if typing_scope_ok
                && (*site_typing_granted
                    || (session.has_snapshot
                        && session.current_url_exact_matches_snapshot
                        && *chat_typing_allowed))
            {
                return BrowserReviewDecision::Allow {
                    grant: BrowserAllowGrant::Typing,
                };
            }
            let needs_approval = !can_remember || *private_data_read || *text_over_200;
            if !needs_approval {
                return BrowserReviewDecision::Allow {
                    grant: BrowserAllowGrant::Plain,
                };
            }
            if typing_scope_ok {
                BrowserReviewDecision::Ask {
                    offer: BrowserAskOffer::SiteTyping,
                    session_offer: session_offer(session, false),
                }
            } else {
                action_offer(session, session_eligible)
            }
        }
        BrowserReviewInput::Upload {
            images_only,
            cross_origin_form,
            site_uploads_granted,
            session,
        } => {
            // No action, typing or session choice covers files, and no upload choice covers documents.
            if !approved_page(session) || !*images_only || *cross_origin_form {
                BrowserReviewDecision::Ask {
                    offer: BrowserAskOffer::OneTimeUpload,
                    session_offer: None,
                }
            } else if *site_uploads_granted {
                BrowserReviewDecision::Allow {
                    grant: BrowserAllowGrant::SiteUploads,
                }
            } else {
                BrowserReviewDecision::Ask {
                    offer: BrowserAskOffer::SiteUploads,
                    session_offer: None,
                }
            }
        }
        BrowserReviewInput::Press {
            key_empty,
            key_invalid,
            key_blocked,
            key_risky,
            key_submits,
            session,
        } => {
            if *key_empty {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::EmptyKey,
                };
            }
            if *key_invalid {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::InvalidKey,
                };
            }
            if *key_blocked {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::BlockedKey,
                };
            }
            if !*key_risky && !*key_submits {
                return BrowserReviewDecision::Allow {
                    grant: BrowserAllowGrant::Plain,
                };
            }
            if approved_page(session) && session.snapshot_session_actions {
                return BrowserReviewDecision::Allow {
                    grant: BrowserAllowGrant::Session,
                };
            }
            BrowserReviewDecision::Ask {
                offer: BrowserAskOffer::OneTimeKey,
                session_offer: if approved_page(session) {
                    session_offer(session, false)
                } else {
                    None
                },
            }
        }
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
            if !*action_valid {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::InvalidPointerAction,
                };
            }
            if !session.has_snapshot {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::NoSession,
                };
            }
            if !*url_valid {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::InvalidUrl,
                };
            }
            if !session.origin_in_approved_origins {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::OriginNotApproved,
                };
            }
            if !*steps_valid {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::InvalidSteps,
                };
            }
            if *click_has_ref {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::ClickUsesRef,
                };
            }
            if *drag_ref_mode {
                if *drag_has_coords {
                    return BrowserReviewDecision::Refuse {
                        code: BrowserRefuseCode::DragBothRefAndCoords,
                    };
                }
                if !*refs_format_valid {
                    return BrowserReviewDecision::Refuse {
                        code: BrowserRefuseCode::InvalidDragRefs,
                    };
                }
                if !*refs_present {
                    return BrowserReviewDecision::Refuse {
                        code: BrowserRefuseCode::MissingRef,
                    };
                }
                if *ref_disabled {
                    return BrowserReviewDecision::Refuse {
                        code: BrowserRefuseCode::Disabled,
                    };
                }
                if *ref_password {
                    return BrowserReviewDecision::Refuse {
                        code: BrowserRefuseCode::PasswordField,
                    };
                }
                if *ref_file_input {
                    return BrowserReviewDecision::Refuse {
                        code: BrowserRefuseCode::FileInput,
                    };
                }
                if *ref_download {
                    return BrowserReviewDecision::Refuse {
                        code: BrowserRefuseCode::DownloadDisabled,
                    };
                }
                if *ref_cross_origin_form {
                    return BrowserReviewDecision::Refuse {
                        code: BrowserRefuseCode::CrossOriginForm,
                    };
                }
                if *ref_cross_origin_href {
                    return BrowserReviewDecision::Refuse {
                        code: BrowserRefuseCode::CrossOriginLink,
                    };
                }
                if *ref_destructive {
                    return BrowserReviewDecision::Refuse {
                        code: BrowserRefuseCode::DestructiveDrag,
                    };
                }
            } else if !*coords_in_bounds {
                return BrowserReviewDecision::Refuse {
                    code: BrowserRefuseCode::CoordsOutOfBounds,
                };
            }
            if let Some(grant) = action_grant(session, *site_actions_granted) {
                return BrowserReviewDecision::Allow { grant };
            }
            action_offer(session, true)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_session() -> BrowserSessionFacts {
        BrowserSessionFacts {
            scheduled: false,
            has_snapshot: false,
            snapshot_chat_matches: false,
            snapshot_is_agent_mode: false,
            snapshot_session_actions: false,
            origin_in_approved_origins: false,
            current_url_origin_matches: false,
            current_url_exact_matches_snapshot: false,
            origin_in_resource_origins: false,
            site_resources_granted: false,
        }
    }

    fn approved_session() -> BrowserSessionFacts {
        BrowserSessionFacts {
            scheduled: false,
            has_snapshot: true,
            snapshot_chat_matches: true,
            snapshot_is_agent_mode: true,
            snapshot_session_actions: false,
            origin_in_approved_origins: true,
            current_url_origin_matches: true,
            current_url_exact_matches_snapshot: true,
            origin_in_resource_origins: false,
            site_resources_granted: false,
        }
    }

    #[test]
    fn evaluate_browser_review_core_all_branches() {
        // --- OPEN ---
        let mut s = empty_session();
        let open = |url_valid, web_rule_denied, site_links_granted, can_remember_link, site_access_granted, is_origin_root, session| {
            evaluate_browser_review_core(&BrowserReviewInput::Open {
                url_valid,
                web_rule_denied,
                site_links_granted,
                can_remember_link,
                site_access_granted,
                is_origin_root,
                session,
            })
        };
        assert_eq!(open(false, false, true, true, true, true, s), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::InvalidUrl });
        assert_eq!(open(true, true, true, true, true, true, s), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::WebRuleDenied });
        assert_eq!(open(true, false, true, true, false, false, s), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Links });
        // Links blocked when scheduled or cannot remember.
        s.scheduled = true;
        assert_eq!(open(true, false, true, true, false, false, s), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OpenSite, session_offer: None });
        s.scheduled = false;
        assert_eq!(open(true, false, true, false, false, false, s), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OpenSite, session_offer: Some(BrowserSessionOfferFlags { actions: true, resources: true }) });

        // Session actions open.
        let mut a = approved_session();
        a.snapshot_session_actions = true;
        assert_eq!(open(true, false, false, false, false, false, a), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Session });
        // Snapshot chat mismatch or non-agent mode disables session grant.
        a.snapshot_chat_matches = false;
        assert_eq!(open(true, false, false, false, false, false, a), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Plain });
        let mut m = approved_session();
        m.snapshot_is_agent_mode = false;
        m.snapshot_session_actions = true;
        assert_eq!(open(true, false, false, false, false, false, m), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Plain });
        let mut u = approved_session();
        u.origin_in_approved_origins = false;
        u.snapshot_session_actions = true;
        // Session actions with resources already granted -> session_offer None.
        u.origin_in_resource_origins = true;
        assert_eq!(open(true, false, false, false, false, false, u), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OpenSite, session_offer: None });
        // Session actions with site_resources_granted -> session_offer None.
        u.origin_in_resource_origins = false;
        u.site_resources_granted = true;
        assert_eq!(open(true, false, false, false, false, false, u), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OpenSite, session_offer: None });
        // Session actions without resources -> offers resources only.
        u.site_resources_granted = false;
        assert_eq!(open(true, false, false, false, false, false, u), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OpenSite, session_offer: Some(BrowserSessionOfferFlags { actions: false, resources: true }) });
        // Mismatched chat snapshot -> session_offer None.
        let mut c = empty_session();
        c.has_snapshot = true;
        c.snapshot_chat_matches = false;
        assert_eq!(open(true, false, false, false, false, false, c), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OpenSite, session_offer: None });
        // Site access root vs path.
        assert_eq!(open(true, false, false, false, true, true, empty_session()), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::SiteRoot });
        assert_eq!(open(true, false, false, false, true, false, empty_session()), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Plain });
        // Contradictory has_snapshot=false + origin_in_approved_origins=true must not auto-allow.
        let mut bad = empty_session();
        bad.origin_in_approved_origins = true;
        bad.snapshot_session_actions = true;
        assert_eq!(open(true, false, false, false, false, false, bad), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OpenSite, session_offer: Some(BrowserSessionOfferFlags { actions: true, resources: true }) });
        // Open with approved_page and resources already granted.
        let mut r = empty_session();
        r.site_resources_granted = true;
        assert_eq!(open(true, false, false, false, false, false, r), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OpenSite, session_offer: Some(BrowserSessionOfferFlags { actions: true, resources: false }) });

        // --- CLICK ---
        let base_click = BrowserReviewInput::Click {
            ref_format_valid: true,
            has_ref_meta: true,
            disabled: false,
            is_file_input: false,
            is_download_link: false,
            is_password: false,
            has_destructive: false,
            has_consent: false,
            is_submit: false,
            routine_submit: false,
            cross_origin_form: false,
            cross_origin_href: false,
            site_actions_granted: false,
            session: approved_session(),
        };
        let click_with = |f: fn(&mut BrowserReviewInput)| {
            let mut v = base_click;
            f(&mut v);
            evaluate_browser_review_core(&v)
        };
        assert_eq!(click_with(|v| if let BrowserReviewInput::Click { ref_format_valid, .. } = v { *ref_format_valid = false; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::InvalidRef });
        assert_eq!(click_with(|v| if let BrowserReviewInput::Click { has_ref_meta, .. } = v { *has_ref_meta = false; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::MissingRef });
        assert_eq!(click_with(|v| if let BrowserReviewInput::Click { disabled, .. } = v { *disabled = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::Disabled });
        assert_eq!(click_with(|v| if let BrowserReviewInput::Click { is_file_input, .. } = v { *is_file_input = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::FileInput });
        assert_eq!(click_with(|v| if let BrowserReviewInput::Click { is_download_link, .. } = v { *is_download_link = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::DownloadDisabled });
        assert_eq!(click_with(|v| if let BrowserReviewInput::Click { is_password, .. } = v { *is_password = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::PasswordField });
        assert_eq!(evaluate_browser_review_core(&base_click), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Plain });
        assert_eq!(
            click_with(|v| if let BrowserReviewInput::Click { site_actions_granted, .. } = v { *site_actions_granted = true; }),
            BrowserReviewDecision::Allow { grant: BrowserAllowGrant::SiteActions }
        );
        let mut sess_on = approved_session();
        sess_on.snapshot_session_actions = true;
        {
            let mut v = base_click;
            if let BrowserReviewInput::Click { session, .. } = &mut v { *session = sess_on; }
            assert_eq!(evaluate_browser_review_core(&v), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Session });
        }
        // Destructive without routine submit is one-time committing (ignores grant).
        assert_eq!(
            click_with(|v| if let BrowserReviewInput::Click { has_destructive, site_actions_granted, .. } = v { *has_destructive = true; *site_actions_granted = true; }),
            BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeCommitting, session_offer: None }
        );
        // Destructive + routine_submit without is_submit must STILL be ineligible.
        assert_eq!(
            click_with(|v| if let BrowserReviewInput::Click { has_destructive, routine_submit, is_submit, site_actions_granted, .. } = v { *has_destructive = true; *routine_submit = true; *is_submit = false; *site_actions_granted = true; }),
            BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeCommitting, session_offer: None }
        );
        // Destructive + is_submit + routine_submit IS eligible.
        assert_eq!(
            click_with(|v| if let BrowserReviewInput::Click { has_destructive, routine_submit, is_submit, site_actions_granted, .. } = v { *has_destructive = true; *routine_submit = true; *is_submit = true; *site_actions_granted = true; }),
            BrowserReviewDecision::Allow { grant: BrowserAllowGrant::SiteActions }
        );
        // Consent/submit ask with site actions offer when approved_page and no sessionActions.
        assert_eq!(
            click_with(|v| if let BrowserReviewInput::Click { has_consent, .. } = v { *has_consent = true; }),
            BrowserReviewDecision::Ask { offer: BrowserAskOffer::SiteActions, session_offer: Some(BrowserSessionOfferFlags { actions: true, resources: false }) }
        );
        assert_eq!(
            click_with(|v| if let BrowserReviewInput::Click { is_submit, .. } = v { *is_submit = true; }),
            BrowserReviewDecision::Ask { offer: BrowserAskOffer::SiteActions, session_offer: Some(BrowserSessionOfferFlags { actions: true, resources: false }) }
        );
        // Cross-origin form / href are one-time committing.
        assert_eq!(
            click_with(|v| if let BrowserReviewInput::Click { cross_origin_form, site_actions_granted, .. } = v { *cross_origin_form = true; *site_actions_granted = true; }),
            BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeCommitting, session_offer: None }
        );
        assert_eq!(
            click_with(|v| if let BrowserReviewInput::Click { cross_origin_href, site_actions_granted, .. } = v { *cross_origin_href = true; *site_actions_granted = true; }),
            BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeCommitting, session_offer: None }
        );
        // Mismatched current URL origin disables approved_page.
        let mut bad_origin = approved_session();
        bad_origin.current_url_origin_matches = false;
        {
            let mut v = base_click;
            if let BrowserReviewInput::Click { is_submit, site_actions_granted, session, .. } = &mut v { *is_submit = true; *site_actions_granted = true; *session = bad_origin; }
            assert_eq!(evaluate_browser_review_core(&v), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeCommitting, session_offer: None });
        }
        // Scheduled disables approved_page.
        let mut sched = approved_session();
        sched.scheduled = true;
        {
            let mut v = base_click;
            if let BrowserReviewInput::Click { is_submit, site_actions_granted, session, .. } = &mut v { *is_submit = true; *site_actions_granted = true; *session = sched; }
            assert_eq!(evaluate_browser_review_core(&v), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeCommitting, session_offer: None });
        }

        // --- TYPE ---
        let base_type = BrowserReviewInput::Type {
            ref_format_valid: true,
            has_ref_meta: true,
            is_password: false,
            is_file_input: false,
            disabled_or_readonly: false,
            text_empty: false,
            text_too_long: false,
            url_valid: true,
            is_submit: false,
            has_risky_text: false,
            cross_origin_form: false,
            press_enter: false,
            private_data_read: false,
            text_over_200: false,
            site_actions_granted: false,
            site_typing_granted: false,
            chat_typing_allowed: false,
            session: approved_session(),
        };
        let type_with = |f: &dyn Fn(&mut BrowserReviewInput)| {
            let mut v = base_type;
            f(&mut v);
            evaluate_browser_review_core(&v)
        };
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { ref_format_valid, .. } = v { *ref_format_valid = false; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::InvalidRef });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { has_ref_meta, .. } = v { *has_ref_meta = false; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::MissingRef });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { is_password, .. } = v { *is_password = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::PasswordField });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { is_file_input, .. } = v { *is_file_input = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::FileInput });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { disabled_or_readonly, .. } = v { *disabled_or_readonly = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::ReadonlyOrDisabled });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { text_empty, .. } = v { *text_empty = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::EmptyText });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { text_too_long, .. } = v { *text_too_long = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::TextTooLong });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { url_valid, .. } = v { *url_valid = false; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::InvalidUrl });
        assert_eq!(evaluate_browser_review_core(&base_type), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Plain });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { site_actions_granted, .. } = v { *site_actions_granted = true; }), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::SiteActions });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { site_typing_granted, .. } = v { *site_typing_granted = true; }), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Typing });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { chat_typing_allowed, .. } = v { *chat_typing_allowed = true; }), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Typing });
        // Exact URL mismatch blocks chat typing grant.
        let mut diff_url = approved_session();
        diff_url.current_url_exact_matches_snapshot = false;
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { chat_typing_allowed, private_data_read, session, .. } = v { *chat_typing_allowed = true; *private_data_read = true; *session = diff_url; }), BrowserReviewDecision::Ask { offer: BrowserAskOffer::SiteTyping, session_offer: Some(BrowserSessionOfferFlags { actions: true, resources: false }) });
        // No snapshot + site_typing_granted allows; without grant asks with SiteTyping and no session_offer.
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { site_typing_granted, session, .. } = v { *site_typing_granted = true; *session = empty_session(); }), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Typing });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { text_over_200, session, .. } = v { *text_over_200 = true; *session = empty_session(); }), BrowserReviewDecision::Ask { offer: BrowserAskOffer::SiteTyping, session_offer: None });
        // Contradictory has_snapshot=false + origin_in_approved_origins=true must still not emit a session_offer.
        let mut stale_approved = empty_session();
        stale_approved.origin_in_approved_origins = true;
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { text_over_200, session, .. } = v { *text_over_200 = true; *session = stale_approved; }), BrowserReviewDecision::Ask { offer: BrowserAskOffer::SiteTyping, session_offer: None });
        // Scheduled disables typing grant and falls back to action_offer.
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { site_typing_granted, private_data_read, session, .. } = v { *site_typing_granted = true; *private_data_read = true; *session = sched; }), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeCommitting, session_offer: None });
        // press_enter disables can_remember (typing grant) but keeps session_eligible (site_actions).
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { press_enter, site_typing_granted, .. } = v { *press_enter = true; *site_typing_granted = true; }), BrowserReviewDecision::Ask { offer: BrowserAskOffer::SiteActions, session_offer: Some(BrowserSessionOfferFlags { actions: true, resources: false }) });
        // is_submit / has_risky_text / cross_origin_form are ineligible.
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { is_submit, site_actions_granted, .. } = v { *is_submit = true; *site_actions_granted = true; }), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeCommitting, session_offer: None });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { has_risky_text, site_actions_granted, .. } = v { *has_risky_text = true; *site_actions_granted = true; }), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeCommitting, session_offer: None });
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { cross_origin_form, site_actions_granted, .. } = v { *cross_origin_form = true; *site_actions_granted = true; }), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeCommitting, session_offer: None });
        // Typing allowed with no snapshot only when not scheduled.
        assert_eq!(type_with(&|v| if let BrowserReviewInput::Type { chat_typing_allowed, session, .. } = v { *chat_typing_allowed = true; *session = empty_session(); }), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Plain });

        // --- PRESS ---
        let base_press = BrowserReviewInput::Press {
            key_empty: false,
            key_invalid: false,
            key_blocked: false,
            key_risky: false,
            key_submits: false,
            session: approved_session(),
        };
        let press_with = |f: &dyn Fn(&mut BrowserReviewInput)| {
            let mut v = base_press;
            f(&mut v);
            evaluate_browser_review_core(&v)
        };
        assert_eq!(press_with(&|v| if let BrowserReviewInput::Press { key_empty, .. } = v { *key_empty = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::EmptyKey });
        assert_eq!(press_with(&|v| if let BrowserReviewInput::Press { key_invalid, .. } = v { *key_invalid = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::InvalidKey });
        assert_eq!(press_with(&|v| if let BrowserReviewInput::Press { key_blocked, .. } = v { *key_blocked = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::BlockedKey });
        assert_eq!(evaluate_browser_review_core(&base_press), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Plain });
        assert_eq!(press_with(&|v| if let BrowserReviewInput::Press { key_risky, session, .. } = v { *key_risky = true; *session = sess_on; }), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::Session });
        assert_eq!(press_with(&|v| if let BrowserReviewInput::Press { key_submits, .. } = v { *key_submits = true; }), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeKey, session_offer: Some(BrowserSessionOfferFlags { actions: true, resources: false }) });
        assert_eq!(press_with(&|v| if let BrowserReviewInput::Press { key_risky, session, .. } = v { *key_risky = true; *session = empty_session(); }), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeKey, session_offer: None });
        assert_eq!(press_with(&|v| if let BrowserReviewInput::Press { key_risky, session, .. } = v { *key_risky = true; *session = sched; }), BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeKey, session_offer: None });

        // --- UPLOAD ---
        let upload = |images_only, cross_origin_form, site_uploads_granted, session| {
            evaluate_browser_review_core(&BrowserReviewInput::Upload {
                images_only,
                cross_origin_form,
                site_uploads_granted,
                session,
            })
        };
        let once = BrowserReviewDecision::Ask { offer: BrowserAskOffer::OneTimeUpload, session_offer: None };
        assert_eq!(upload(true, false, true, approved_session()), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::SiteUploads });
        assert_eq!(upload(true, false, false, approved_session()), BrowserReviewDecision::Ask { offer: BrowserAskOffer::SiteUploads, session_offer: None });
        assert_eq!(upload(true, false, false, sess_on), BrowserReviewDecision::Ask { offer: BrowserAskOffer::SiteUploads, session_offer: None });
        assert_eq!(upload(false, false, true, approved_session()), once);
        assert_eq!(upload(true, true, true, approved_session()), once);
        assert_eq!(upload(true, false, true, empty_session()), once);
        assert_eq!(upload(true, false, true, sched), once);

        // --- POINTER ---
        let base_ptr = BrowserReviewInput::Pointer {
            action_valid: true,
            url_valid: true,
            steps_valid: true,
            click_has_ref: false,
            drag_ref_mode: true,
            drag_has_coords: false,
            refs_format_valid: true,
            refs_present: true,
            ref_disabled: false,
            ref_password: false,
            ref_file_input: false,
            ref_download: false,
            ref_cross_origin_form: false,
            ref_cross_origin_href: false,
            ref_destructive: false,
            coords_in_bounds: true,
            site_actions_granted: false,
            session: approved_session(),
        };
        let ptr_with = |f: &dyn Fn(&mut BrowserReviewInput)| {
            let mut v = base_ptr;
            f(&mut v);
            evaluate_browser_review_core(&v)
        };
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { action_valid, .. } = v { *action_valid = false; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::InvalidPointerAction });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { session, .. } = v { *session = empty_session(); }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::NoSession });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { url_valid, .. } = v { *url_valid = false; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::InvalidUrl });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { session, .. } = v { *session = u; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::OriginNotApproved });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { steps_valid, .. } = v { *steps_valid = false; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::InvalidSteps });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { click_has_ref, .. } = v { *click_has_ref = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::ClickUsesRef });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { drag_has_coords, .. } = v { *drag_has_coords = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::DragBothRefAndCoords });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { refs_format_valid, .. } = v { *refs_format_valid = false; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::InvalidDragRefs });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { refs_present, .. } = v { *refs_present = false; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::MissingRef });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { ref_disabled, .. } = v { *ref_disabled = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::Disabled });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { ref_password, .. } = v { *ref_password = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::PasswordField });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { ref_file_input, .. } = v { *ref_file_input = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::FileInput });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { ref_download, .. } = v { *ref_download = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::DownloadDisabled });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { ref_cross_origin_form, .. } = v { *ref_cross_origin_form = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::CrossOriginForm });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { ref_cross_origin_href, .. } = v { *ref_cross_origin_href = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::CrossOriginLink });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { ref_destructive, .. } = v { *ref_destructive = true; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::DestructiveDrag });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { drag_ref_mode, coords_in_bounds, .. } = v { *drag_ref_mode = false; *coords_in_bounds = false; }), BrowserReviewDecision::Refuse { code: BrowserRefuseCode::CoordsOutOfBounds });
        assert_eq!(ptr_with(&|v| if let BrowserReviewInput::Pointer { drag_ref_mode, site_actions_granted, .. } = v { *drag_ref_mode = false; *site_actions_granted = true; }), BrowserReviewDecision::Allow { grant: BrowserAllowGrant::SiteActions });
        assert_eq!(evaluate_browser_review_core(&base_ptr), BrowserReviewDecision::Ask { offer: BrowserAskOffer::SiteActions, session_offer: Some(BrowserSessionOfferFlags { actions: true, resources: false }) });
    }
}

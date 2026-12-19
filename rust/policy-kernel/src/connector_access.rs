//! Pure connector action classification, standing/sensitive grant evaluation,
//! and verdict algebra matching `server/connectors/access.ts` and `shared/standing-grants.ts`.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActionKind {
    Send,
    Share,
    Delete,
    Invite,
    Write,
}

include!("connector_rules.generated.rs");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectorAccess {
    Read,
    Ask,
    Write,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConnStatus {
    NotInstalled,
    Disabled,
    Disconnected,
    Ready,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ParamCoverage {
    Verified,
    UnknownField,
    UnknownContent,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RestrictiveOtherAccess {
    None,
    Off,
    Read,
}

pub fn is_catalog_read_slug(slug: &str) -> bool {
    CATALOG_READ_SLUGS.contains(&slug)
}

pub fn catalog_action_kind(slug: &str) -> Option<ActionKind> {
    CATALOG_ACTION_SLUGS
        .iter()
        .find_map(|&(s, kind)| if s == slug { Some(kind) } else { None })
}

pub fn is_verified_search_read(slug: &str) -> bool {
    VERIFIED_SEARCH_READ_SLUGS.contains(&slug.to_uppercase().as_str())
}

/// Splits snake_case, kebab-case, camelCase, and PascalCase names into uppercase ASCII words.
pub fn words_of(slug: &str) -> Vec<String> {
    let bytes = slug.as_bytes();
    let mut spaced = String::with_capacity(bytes.len() + 8);
    let chars: Vec<char> = slug.chars().collect();
    for i in 0..chars.len() {
        let ch = chars[i];
        spaced.push(ch);
        if i + 1 < chars.len() {
            let next = chars[i + 1];
            let rule1 = (ch.is_ascii_lowercase() || ch.is_ascii_digit()) && next.is_ascii_uppercase();
            let rule2 = i + 2 < chars.len()
                && ch.is_ascii_uppercase()
                && next.is_ascii_uppercase()
                && chars[i + 2].is_ascii_lowercase();
            if rule1 || rule2 {
                spaced.push('_');
            }
        }
    }
    spaced
        .to_uppercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

fn is_all_verb(word: &str) -> bool {
    VERB_DELETE.contains(&word)
        || VERB_SEND.contains(&word)
        || VERB_SHARE.contains(&word)
        || VERB_INVITE.contains(&word)
        || VERB_READ.contains(&word)
        || VERB_CHANGE.contains(&word)
}

fn base_verb(word: &str) -> Option<String> {
    if is_all_verb(word) {
        return Some(word.to_string());
    }
    if let Some(stem) = word.strip_suffix("IES") {
        let cand = format!("{stem}Y");
        if is_all_verb(&cand) {
            return Some(cand);
        }
    }
    if let Some(stem) = word.strip_suffix("ES") {
        if is_all_verb(stem) {
            return Some(stem.to_string());
        }
    }
    if let Some(stem) = word.strip_suffix('S') {
        if is_all_verb(stem) {
            return Some(stem.to_string());
        }
    }
    None
}

fn name_as_written(slug: &str, known_app: Option<bool>) -> String {
    if known_app.is_some() {
        slug.to_uppercase()
    } else {
        slug.to_string()
    }
}

/// Exact name-based classifier matching `reviewKind` fallback logic in `server/connectors/access.ts`.
pub fn classify_action_name(
    slug: &str,
    known_app: Option<bool>,
    prefix: usize,
    args_mention_guests: bool,
) -> Option<ActionKind> {
    if prefix == 2 && is_verified_search_read(slug) {
        return None;
    }
    let list = words_of(&name_as_written(slug, known_app));
    let mut words: HashSet<String> = HashSet::new();
    for (i, w) in list.iter().enumerate() {
        if w == "SEND" && list.get(i + 1).map(String::as_str) == Some("AS") {
            continue;
        }
        words.insert(w.clone());
    }
    let lead = list.get(prefix).and_then(|w| base_verb(w));
    let snapshot: Vec<String> = words.iter().cloned().collect();
    for w in snapshot {
        if let Some(base) = base_verb(&w) {
            words.insert(base);
        }
    }
    let has = |verbs: &[&str]| -> bool {
        verbs.iter().any(|&v| words.contains(v))
            || lead
                .as_deref()
                .is_some_and(|l| l != "SEND" && verbs.contains(&l))
    };
    let changes = has(VERB_CHANGE);
    if has(VERB_DELETE) {
        return Some(ActionKind::Delete);
    }
    if has(VERB_SEND) {
        return Some(ActionKind::Send);
    }
    if has(VERB_SHARE) || (has(VERB_SHARE_THING) && changes) {
        return Some(ActionKind::Share);
    }
    if has(VERB_INVITE) || (has(VERB_INVITE_THING) && changes) {
        return Some(ActionKind::Invite);
    }
    if (words.contains("EVENT") || words.contains("EVENTS") || words.contains("MEETING"))
        && changes
        && args_mention_guests
    {
        return Some(ActionKind::Invite);
    }
    let reads = lead.as_deref().is_some_and(|l| VERB_READ.contains(&l));
    let paired = list
        .iter()
        .enumerate()
        .any(|(i, w)| w == "CHECK" && matches!(list.get(i + 1).map(String::as_str), Some("OUT" | "IN")));
    let joined = list.iter().any(|w| WORD_JOINERS.contains(&w.as_str()));
    if known_app != Some(true) && reads && !changes && !paired && !joined {
        return None;
    }
    Some(ActionKind::Write)
}

/// Exact parity with `isLasting` in `server/connectors/access.ts`.
pub fn is_lasting_action(slug: &str, known_app: Option<bool>, resolved_kind_is_read: bool) -> bool {
    if resolved_kind_is_read {
        return false;
    }
    let list = words_of(&name_as_written(slug, known_app));
    let send_as = list
        .iter()
        .enumerate()
        .any(|(i, w)| w == "SEND" && list.get(i + 1).map(String::as_str) == Some("AS"));
    send_as || list.iter().any(|w| WORD_LASTING.contains(&w.as_str()))
}

/// True when an action can disclose private context gathered in the chat to another destination.
pub fn discloses_private_context(
    kind: Option<ActionKind>,
    has_any_seen: bool,
    has_cross_source_seen: bool,
    private_data_read: bool,
) -> bool {
    let Some(k) = kind else {
        return false;
    };
    if !private_data_read && !has_any_seen {
        return false;
    }
    match k {
        ActionKind::Send | ActionKind::Share => true,
        ActionKind::Invite | ActionKind::Write => has_cross_source_seen,
        ActionKind::Delete => false,
    }
}

fn find_sensitive_meta(effect: &str) -> Option<&'static SensitiveChangeMeta> {
    SENSITIVE_CHANGES.iter().find(|m| m.effect == effect)
}

fn is_placeholder_account_id(id: &str) -> bool {
    id.starts_with("default:") || id.starts_with("acct:") || id.starts_with("alias:")
}

fn is_mail_local_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'.' | b'!'
                | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'/'
                | b'='
                | b'?'
                | b'^'
                | b'_'
                | b'`'
                | b'{'
                | b'|'
                | b'}'
                | b'~'
                | b'-'
        )
}

fn is_domain_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-'
}

/// Matches `normalizeRecipientEmail(raw) === raw` from `shared/mail-address.ts`.
pub fn is_normalized_recipient_email(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > 320 {
        return false;
    }
    if raw.trim() != raw {
        return false;
    }
    if raw.bytes().any(|b| b.is_ascii_uppercase()) {
        return false;
    }
    let Some((local, domain)) = raw.split_once('@') else {
        return false;
    };
    if local.is_empty() || domain.is_empty() || domain.contains('@') {
        return false;
    }
    if !local.bytes().all(is_mail_local_byte) {
        return false;
    }
    let mut labels = domain.split('.');
    let mut count = 0usize;
    for label in &mut labels {
        if label.is_empty() || !label.bytes().all(is_domain_byte) {
            return false;
        }
        count += 1;
    }
    count >= 2
}

pub fn valid_sensitive_scope(app: &str, effect: &str, target: Option<&str>) -> bool {
    let Some(meta) = find_sensitive_meta(effect) else {
        return false;
    };
    if !meta.apps.contains(&app) {
        return false;
    }
    let Some(t) = target else {
        return !meta.target_required;
    };
    if !meta.targeted || t.encode_utf16().count() > 2048 || t.trim().is_empty() {
        return false;
    }
    if t.chars().any(is_control_or_format_char) {
        return false;
    }
    if effect == "sendMail" {
        return is_normalized_recipient_email(t);
    }
    true
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SensitiveScopeInput {
    pub effect: String,
    pub target: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct AccountSpec {
    pub id: String,
    pub composio_id: Option<String>,
    pub status: String,
    pub connected_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct StandingGrantSpec {
    pub kind: ActionKind,
    pub account_id: String,
    pub connected_at: i64,
    pub sensitive_effect: Option<String>,
    pub sensitive_target: Option<String>,
}

fn same_standing_grant(a: &StandingGrantSpec, b: &StandingGrantSpec) -> bool {
    a.kind == b.kind
        && a.account_id == b.account_id
        && a.connected_at == b.connected_at
        && a.sensitive_effect == b.sensitive_effect
        && a.sensitive_target == b.sensitive_target
}

fn has_standing_grant(saved: &[StandingGrantSpec], grant: &StandingGrantSpec) -> bool {
    saved.iter().any(|s| same_standing_grant(s, grant))
}

fn resolve_standing_grant(
    app: &str,
    connector: &str,
    conn_status: ConnStatus,
    access: ConnectorAccess,
    review_actions: &[ActionKind],
    accounts: &[AccountSpec],
    kind: ActionKind,
    selector: Option<&str>,
    sensitive: Option<(&str, Option<&str>)>,
) -> Option<StandingGrantSpec> {
    if conn_status != ConnStatus::Ready || access == ConnectorAccess::Read {
        return None;
    }
    if let Some((effect, target)) = sensitive {
        let meta = find_sensitive_meta(effect)?;
        if !valid_sensitive_scope(app, effect, target) || meta.kind != kind {
            return None;
        }
    } else {
        if !STANDING_GRANT_KINDS.contains(&kind) {
            return None;
        }
        if kind == ActionKind::Invite && CALENDAR_INVITE_SENSITIVE_ONLY_APPS.contains(&app) {
            return None;
        }
        if access != ConnectorAccess::Ask || !review_actions.contains(&kind) {
            return None;
        }
    }
    let mut matched: Option<&AccountSpec> = None;
    for acct in accounts {
        if acct.status != "active" {
            continue;
        }
        let sel_ok = match selector {
            None | Some("") => true,
            Some(sel) => acct.id == sel || acct.composio_id.as_deref() == Some(sel),
        };
        if !sel_ok {
            continue;
        }
        if matched.is_some() {
            return None;
        }
        matched = Some(acct);
    }
    let acct = matched?;
    let connected_at = acct.connected_at?;
    if connected_at <= 0 || connected_at > 9_007_199_254_740_991 {
        return None;
    }
    let account_id = if connector == "direct" {
        acct.id.as_str()
    } else {
        acct.composio_id.as_deref().unwrap_or("")
    };
    if account_id.is_empty() || is_placeholder_account_id(account_id) {
        return None;
    }
    Some(StandingGrantSpec {
        kind,
        account_id: account_id.to_string(),
        connected_at,
        sensitive_effect: sensitive.map(|(e, _)| e.to_string()),
        sensitive_target: sensitive.and_then(|(_, t)| t.map(str::to_string)),
    })
}

fn evaluate_sensitive_decision(
    app: &str,
    connector: &str,
    conn_status: ConnStatus,
    access: ConnectorAccess,
    review_actions: &[ActionKind],
    accounts: &[AccountSpec],
    saved_standing: &[StandingGrantSpec],
    account_selector: Option<&str>,
    scopes: &[SensitiveScopeInput],
    has_alternate_account: bool,
) -> (bool, Vec<StandingGrantSpec>, bool) {
    let publishes = scopes
        .iter()
        .any(|s| find_sensitive_meta(&s.effect).is_some_and(|m| m.publishes));
    if has_alternate_account || scopes.is_empty() {
        return (false, Vec::new(), publishes);
    }
    let mut missing: Vec<StandingGrantSpec> = Vec::new();
    for scope in scopes {
        let Some(meta) = find_sensitive_meta(&scope.effect) else {
            return (false, Vec::new(), publishes);
        };
        let target_opt = scope.target.as_deref();
        let Some(grant) = resolve_standing_grant(
            app,
            connector,
            conn_status,
            access,
            review_actions,
            accounts,
            meta.kind,
            account_selector,
            Some((&scope.effect, target_opt)),
        ) else {
            return (false, Vec::new(), publishes);
        };
        if meta.targeted && target_opt.is_none() {
            return (false, Vec::new(), publishes);
        }
        let exact_ok = has_standing_grant(saved_standing, &grant);
        let whole_ok = !meta.target_required
            && has_standing_grant(
                saved_standing,
                &StandingGrantSpec {
                    kind: grant.kind,
                    account_id: grant.account_id.clone(),
                    connected_at: grant.connected_at,
                    sensitive_effect: Some(scope.effect.clone()),
                    sensitive_target: None,
                },
            );
        if exact_ok || whole_ok {
            continue;
        }
        if !missing.iter().any(|m| same_standing_grant(m, &grant)) {
            missing.push(grant);
        }
    }
    (missing.is_empty(), missing, publishes)
}

fn change_allowed_without_review(
    app: &str,
    connector: &str,
    conn_status: ConnStatus,
    access: ConnectorAccess,
    review_actions: &[ActionKind],
    accounts: &[AccountSpec],
    saved_standing: &[StandingGrantSpec],
    kind: ActionKind,
    account_selector: Option<&str>,
) -> bool {
    if !STANDING_GRANT_KINDS.contains(&kind) {
        return false;
    }
    if kind == ActionKind::Write && access == ConnectorAccess::Write {
        return true;
    }
    resolve_standing_grant(
        app,
        connector,
        conn_status,
        access,
        review_actions,
        accounts,
        kind,
        account_selector,
        None,
    )
    .is_some_and(|grant| has_standing_grant(saved_standing, &grant))
}

// ============================================================================
// Pure primitive-flag verdict cores (directly verified by Kani proofs)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BuiltinVerdictFlags {
    pub conn_status: ConnStatus,
    pub access: ConnectorAccess,
    pub trusted_disclosure: bool,
    pub declared_known: bool,
    pub declared_is_read: bool,
    pub coverage: ParamCoverage,
    pub policy_hard_deny: bool,
    pub policy_mention_warning: bool,
    pub kind: Option<ActionKind>,
    pub reviews_search_text: bool,
    pub has_any_seen: bool,
    pub has_cross_source_seen: bool,
    pub has_sensitive_scopes: bool,
    pub sensitive_allowed: bool,
    pub sensitive_publishes: bool,
    pub lasting: bool,
    pub has_alternate_account: bool,
    pub standing_allowed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BuiltinVerdictCore {
    RefuseNotInstalled,
    RefuseDisabled,
    RefuseDisconnected,
    RefusePolicyDeny,
    RefuseUnknownField,
    AskUnverifiedUnknownContent,
    RefuseReadOnlyUnverified,
    AskUnverified { outbound: bool },
    AskSearchTextOutbound,
    AllowInspectRead,
    Allow,
    RefuseReadOnly,
    SensitiveAllow,
    SensitiveAsk { outbound: bool },
    AskOutbound,
    Ask,
}

pub fn decide_builtin_connector_core(f: &BuiltinVerdictFlags) -> BuiltinVerdictCore {
    match f.conn_status {
        ConnStatus::NotInstalled => return BuiltinVerdictCore::RefuseNotInstalled,
        ConnStatus::Disabled => return BuiltinVerdictCore::RefuseDisabled,
        ConnStatus::Disconnected => return BuiltinVerdictCore::RefuseDisconnected,
        ConnStatus::Ready => {}
    }

    if !f.declared_known || f.coverage != ParamCoverage::Verified {
        if f.policy_hard_deny {
            return BuiltinVerdictCore::RefusePolicyDeny;
        }
        if f.kind.is_none() && f.declared_is_read && f.coverage == ParamCoverage::UnknownField {
            return BuiltinVerdictCore::RefuseUnknownField;
        }
        if f.kind.is_none() && f.coverage == ParamCoverage::UnknownContent {
            return BuiltinVerdictCore::AskUnverifiedUnknownContent;
        }
        if f.access == ConnectorAccess::Read {
            return BuiltinVerdictCore::RefuseReadOnlyUnverified;
        }
        return BuiltinVerdictCore::AskUnverified {
            outbound: f.policy_mention_warning,
        };
    }

    if f.kind.is_none() && !f.trusted_disclosure && f.reviews_search_text {
        return if f.has_cross_source_seen {
            BuiltinVerdictCore::AskSearchTextOutbound
        } else {
            BuiltinVerdictCore::AllowInspectRead
        };
    }

    if f.kind.is_none() {
        return BuiltinVerdictCore::Allow;
    }

    if f.access == ConnectorAccess::Read {
        return BuiltinVerdictCore::RefuseReadOnly;
    }

    let discloses = discloses_private_context(f.kind, f.has_any_seen, f.has_cross_source_seen, false);
    if f.has_sensitive_scopes {
        let outbound = !f.trusted_disclosure && (discloses || (f.sensitive_publishes && f.has_any_seen));
        return if f.sensitive_allowed && !outbound {
            BuiltinVerdictCore::SensitiveAllow
        } else {
            BuiltinVerdictCore::SensitiveAsk { outbound }
        };
    }

    if discloses && !f.trusted_disclosure {
        return BuiltinVerdictCore::AskOutbound;
    }
    if f.lasting || f.has_alternate_account {
        return BuiltinVerdictCore::Ask;
    }
    if f.standing_allowed {
        BuiltinVerdictCore::Allow
    } else {
        BuiltinVerdictCore::Ask
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OtherAppVerdictFlags {
    pub explicit_read: bool,
    pub has_account_selector: bool,
    pub web_hard_deny: bool,
    pub web_mention_warning: bool,
    pub restrictive_access: RestrictiveOtherAccess,
    pub has_toolkit: bool,
    pub other_apps_full: bool,
    pub saved_exists: bool,
    pub saved_is_ask: bool,
    pub saved_seen_positive: bool,
    pub is_composio_search: bool,
    pub lasting: bool,
    pub kind: Option<ActionKind>,
    pub trusted_disclosure: bool,
    pub unprompted_addr: bool,
    pub cross_source: bool,
    pub carries_private_data: bool,
    pub live_delegation: bool,
    pub has_chat_grant: bool,
    pub reviews_search_text: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OtherAppVerdictCore {
    RefuseSearchAccountSelector,
    RefuseWebDeny,
    RefuseOtherOff,
    RefuseOtherReadOnly,
    AskUnknownToolkit { outbound: bool },
    RefuseOtherAppsFull,
    AllowOtherChat,
    AskUnverifiedOther { outbound: bool },
    AskSearchOutbound,
    AllowSearch { inspect_read: bool },
}

pub fn decide_other_app_core(f: &OtherAppVerdictFlags) -> OtherAppVerdictCore {
    if f.explicit_read && f.has_account_selector {
        return OtherAppVerdictCore::RefuseSearchAccountSelector;
    }
    if f.web_hard_deny {
        return OtherAppVerdictCore::RefuseWebDeny;
    }
    match f.restrictive_access {
        RestrictiveOtherAccess::Off => return OtherAppVerdictCore::RefuseOtherOff,
        RestrictiveOtherAccess::Read => return OtherAppVerdictCore::RefuseOtherReadOnly,
        RestrictiveOtherAccess::None => {}
    }
    if !f.has_toolkit {
        return OtherAppVerdictCore::AskUnknownToolkit {
            outbound: f.web_mention_warning,
        };
    }
    if !f.saved_exists && f.other_apps_full {
        return OtherAppVerdictCore::RefuseOtherAppsFull;
    }
    if !f.explicit_read {
        let outbound = f.web_mention_warning
            || (!f.trusted_disclosure && (f.unprompted_addr || f.cross_source));
        let kind_ok = f.kind.is_none() || f.kind == Some(ActionKind::Write);
        let eligible_for_chat = f.saved_exists
            && f.saved_is_ask
            && f.saved_seen_positive
            && !f.is_composio_search
            && !f.lasting
            && kind_ok
            && !outbound;
        return if eligible_for_chat && f.has_chat_grant {
            OtherAppVerdictCore::AllowOtherChat
        } else {
            OtherAppVerdictCore::AskUnverifiedOther { outbound }
        };
    }
    if f.web_mention_warning {
        return OtherAppVerdictCore::AskSearchOutbound;
    }
    if (f.live_delegation || !f.trusted_disclosure) && f.unprompted_addr {
        return OtherAppVerdictCore::AskSearchOutbound;
    }
    if !f.trusted_disclosure && f.carries_private_data {
        return OtherAppVerdictCore::AskSearchOutbound;
    }
    OtherAppVerdictCore::AllowSearch {
        inspect_read: !f.trusted_disclosure && f.reviews_search_text,
    }
}

// ============================================================================
// JSON entrypoints for WASM ABI
// ============================================================================

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BuiltinConnectorInput {
    pub app: String,
    pub connector: String,
    pub conn_status: ConnStatus,
    pub access: ConnectorAccess,
    pub trusted_disclosure: bool,
    pub review_actions: Vec<ActionKind>,
    pub accounts: Vec<AccountSpec>,
    pub saved_standing: Vec<StandingGrantSpec>,
    pub account_selector: Option<String>,
    pub declared_known: bool,
    pub declared_is_read: bool,
    pub coverage: ParamCoverage,
    pub policy_hard_deny: bool,
    pub policy_mention_warning: bool,
    pub kind: Option<ActionKind>,
    pub reviews_search_text: bool,
    pub has_any_seen: bool,
    pub has_cross_source_seen: bool,
    pub sensitive_scopes: Option<Vec<SensitiveScopeInput>>,
    pub lasting: bool,
    pub has_alternate_account: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BuiltinConnectorOutput {
    pub outcome: BuiltinVerdictCore,
    pub sensitive_allowed: bool,
    pub sensitive_missing: Vec<StandingGrantSpec>,
}

pub fn evaluate_builtin_connector(input: &BuiltinConnectorInput) -> BuiltinConnectorOutput {
    let (has_sensitive_scopes, sensitive_allowed, sensitive_missing, sensitive_publishes) =
        match &input.sensitive_scopes {
            Some(scopes) => {
                let (allowed, missing, publishes) = evaluate_sensitive_decision(
                    &input.app,
                    &input.connector,
                    input.conn_status,
                    input.access,
                    &input.review_actions,
                    &input.accounts,
                    &input.saved_standing,
                    input.account_selector.as_deref(),
                    scopes,
                    input.has_alternate_account,
                );
                (true, allowed, missing, publishes)
            }
            None => (false, false, Vec::new(), false),
        };

    let standing_allowed = input.kind.is_some_and(|k| {
        change_allowed_without_review(
            &input.app,
            &input.connector,
            input.conn_status,
            input.access,
            &input.review_actions,
            &input.accounts,
            &input.saved_standing,
            k,
            input.account_selector.as_deref(),
        )
    });

    let flags = BuiltinVerdictFlags {
        conn_status: input.conn_status,
        access: input.access,
        trusted_disclosure: input.trusted_disclosure,
        declared_known: input.declared_known,
        declared_is_read: input.declared_is_read,
        coverage: input.coverage,
        policy_hard_deny: input.policy_hard_deny,
        policy_mention_warning: input.policy_mention_warning,
        kind: input.kind,
        reviews_search_text: input.reviews_search_text,
        has_any_seen: input.has_any_seen,
        has_cross_source_seen: input.has_cross_source_seen,
        has_sensitive_scopes,
        sensitive_allowed,
        sensitive_publishes,
        lasting: input.lasting,
        has_alternate_account: input.has_alternate_account,
        standing_allowed,
    };

    BuiltinConnectorOutput {
        outcome: decide_builtin_connector_core(&flags),
        sensitive_allowed,
        sensitive_missing,
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct OtherAppInput {
    pub explicit_read: bool,
    pub has_account_selector: bool,
    pub web_hard_deny: bool,
    pub web_mention_warning: bool,
    pub restrictive_access: RestrictiveOtherAccess,
    pub has_toolkit: bool,
    pub other_apps_full: bool,
    pub saved_exists: bool,
    pub saved_is_ask: bool,
    pub saved_seen_positive: bool,
    pub is_composio_search: bool,
    pub lasting: bool,
    pub kind: Option<ActionKind>,
    pub trusted_disclosure: bool,
    pub unprompted_addr: bool,
    pub cross_source: bool,
    pub carries_private_data: bool,
    pub live_delegation: bool,
    pub has_chat_grant: bool,
    pub reviews_search_text: bool,
}

pub fn evaluate_other_app(input: &OtherAppInput) -> OtherAppVerdictCore {
    decide_other_app_core(&OtherAppVerdictFlags {
        explicit_read: input.explicit_read,
        has_account_selector: input.has_account_selector,
        web_hard_deny: input.web_hard_deny,
        web_mention_warning: input.web_mention_warning,
        restrictive_access: input.restrictive_access,
        has_toolkit: input.has_toolkit,
        other_apps_full: input.other_apps_full,
        saved_exists: input.saved_exists,
        saved_is_ask: input.saved_is_ask,
        saved_seen_positive: input.saved_seen_positive,
        is_composio_search: input.is_composio_search,
        lasting: input.lasting,
        kind: input.kind,
        trusted_disclosure: input.trusted_disclosure,
        unprompted_addr: input.unprompted_addr,
        cross_source: input.cross_source,
        carries_private_data: input.carries_private_data,
        live_delegation: input.live_delegation,
        has_chat_grant: input.has_chat_grant,
        reviews_search_text: input.reviews_search_text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn action_name_and_lasting_rules() {
        assert_eq!(classify_action_name("GMAIL_LIST_SEND_AS", Some(true), 1, false), Some(ActionKind::Write));
        assert!(!is_lasting_action("GMAIL_LIST_SEND_AS", Some(true), true));
        assert!(is_lasting_action("GMAIL_CREATE_FILTER", Some(true), false));
        assert!(is_lasting_action("GMAIL_UPDATE_SEND_AS", Some(true), false));
        assert_eq!(classify_action_name("getPage", None, 0, false), None);
        assert_eq!(classify_action_name("check_out_branch", None, 0, false), Some(ActionKind::Write));
        assert_eq!(classify_action_name("find_and_kill", None, 0, false), Some(ActionKind::Write));
        assert_eq!(classify_action_name("GMAIL_rEPLY_TO_ThREAD", Some(false), 1, false), Some(ActionKind::Send));
        assert_eq!(classify_action_name("COMPOSIO_SEARCH_WEB", Some(false), 2, false), None);
        assert_eq!(classify_action_name("CUSTOM_CREATE_EVENT", None, 1, true), Some(ActionKind::Invite));
        assert_eq!(classify_action_name("CUSTOM_CREATE_EVENT", None, 1, false), Some(ActionKind::Write));
    }

    #[test]
    fn sensitive_sendmail_requires_exact_target() {
        assert!(is_normalized_recipient_email("alice@example.test"));
        assert!(!is_normalized_recipient_email("Alice@example.test"));
        assert!(!is_normalized_recipient_email("alice@localhost"));

        let mut input = BuiltinConnectorInput {
            app: "gmail".to_string(),
            connector: "composio".to_string(),
            conn_status: ConnStatus::Ready,
            access: ConnectorAccess::Ask,
            trusted_disclosure: true,
            review_actions: vec![ActionKind::Send, ActionKind::Write],
            accounts: vec![AccountSpec {
                id: "ca_gmail_primary".to_string(),
                composio_id: Some("ca_gmail_primary".to_string()),
                status: "active".to_string(),
                connected_at: Some(1000),
            }],
            saved_standing: vec![StandingGrantSpec {
                kind: ActionKind::Send,
                account_id: "ca_gmail_primary".to_string(),
                connected_at: 1000,
                sensitive_effect: Some("sendMail".to_string()),
                sensitive_target: None,
            }],
            account_selector: Some("ca_gmail_primary".to_string()),
            declared_known: true,
            declared_is_read: false,
            coverage: ParamCoverage::Verified,
            policy_hard_deny: false,
            policy_mention_warning: false,
            kind: Some(ActionKind::Send),
            reviews_search_text: false,
            has_any_seen: false,
            has_cross_source_seen: false,
            sensitive_scopes: Some(vec![SensitiveScopeInput {
                effect: "sendMail".to_string(),
                target: Some("alice@example.test".to_string()),
            }]),
            lasting: false,
            has_alternate_account: false,
        };
        let out = evaluate_builtin_connector(&input);
        assert!(!out.sensitive_allowed);
        assert_eq!(out.sensitive_missing.len(), 1);
        assert_eq!(out.outcome, BuiltinVerdictCore::SensitiveAsk { outbound: false });
        input.saved_standing[0].sensitive_target = Some("alice@example.test".into());
        assert_eq!(evaluate_builtin_connector(&input).outcome, BuiltinVerdictCore::SensitiveAllow);
        input.accounts[0].connected_at = Some(1001);
        assert!(!evaluate_builtin_connector(&input).sensitive_allowed);
        input.accounts[0].connected_at = Some(1000);
        input.accounts.push(input.accounts[0].clone());
        assert!(!evaluate_builtin_connector(&input).sensitive_allowed);
        input.accounts.pop();
        input.has_alternate_account = true;
        assert!(!evaluate_builtin_connector(&input).sensitive_allowed);
        input.has_alternate_account = false;
        input.sensitive_scopes.as_mut().unwrap().push(SensitiveScopeInput {
            effect: "sendMail".into(), target: Some("bob@example.test".into()),
        });
        let mixed = evaluate_builtin_connector(&input);
        assert!(!mixed.sensitive_allowed);
        assert_eq!(mixed.sensitive_missing.len(), 1);
        assert_eq!(mixed.sensitive_missing[0].sensitive_target.as_deref(), Some("bob@example.test"));
    }

    #[test]
    fn calendar_invite_rejects_blanket_standing_grant() {
        assert!(!change_allowed_without_review(
            "google-calendar",
            "composio",
            ConnStatus::Ready,
            ConnectorAccess::Ask,
            &[ActionKind::Invite],
            &[AccountSpec {
                id: "ca_cal".to_string(),
                composio_id: Some("ca_cal".to_string()),
                status: "active".to_string(),
                connected_at: Some(100),
            }],
            &[StandingGrantSpec {
                kind: ActionKind::Invite,
                account_id: "ca_cal".to_string(),
                connected_at: 100,
                sensitive_effect: None,
                sensitive_target: None,
            }],
            ActionKind::Invite,
            Some("ca_cal"),
        ));
    }

    #[test]
    fn catalog_lookup_matches_generated_tables() {
        assert!(is_catalog_read_slug("GMAIL_FETCH_EMAILS"));
        assert!(!is_catalog_read_slug("GMAIL_SEND_EMAIL"));
        assert_eq!(catalog_action_kind("GMAIL_SEND_EMAIL"), Some(ActionKind::Send));
    }

    #[test]
    fn unknown_field_refuses_declared_catalog_read() {
        let out = decide_builtin_connector_core(&BuiltinVerdictFlags {
            conn_status: ConnStatus::Ready,
            access: ConnectorAccess::Ask,
            trusted_disclosure: false,
            declared_known: true,
            declared_is_read: true,
            coverage: ParamCoverage::UnknownField,
            policy_hard_deny: false,
            policy_mention_warning: false,
            kind: None,
            reviews_search_text: false,
            has_any_seen: false,
            has_cross_source_seen: false,
            has_sensitive_scopes: false,
            sensitive_allowed: false,
            sensitive_publishes: false,
            lasting: false,
            has_alternate_account: false,
            standing_allowed: false,
        });
        assert_eq!(out, BuiltinVerdictCore::RefuseUnknownField);
    }
}

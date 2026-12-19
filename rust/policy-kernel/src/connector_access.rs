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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectorBackend {
    Composio,
    Direct,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AccountStatus {
    Active,
    Inactive,
    NeedsAttention,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PrivateContextSeen {
    None,
    SameSourceOnly,
    CrossSource,
}

impl PrivateContextSeen {
    pub const fn has_any(self) -> bool {
        !matches!(self, Self::None)
    }

    pub const fn has_cross_source(self) -> bool {
        matches!(self, Self::CrossSource)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BuiltinAction {
    DeclaredRead,
    DeclaredChange(ActionKind),
    Unclassified(ActionKind),
}

impl BuiltinAction {
    pub const fn kind(self) -> Option<ActionKind> {
        match self {
            Self::DeclaredRead => None,
            Self::DeclaredChange(k) | Self::Unclassified(k) => Some(k),
        }
    }

    pub const fn is_declared(self) -> bool {
        matches!(self, Self::DeclaredRead | Self::DeclaredChange(_))
    }

    pub const fn is_declared_read(self) -> bool {
        matches!(self, Self::DeclaredRead)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SensitiveState {
    None,
    Present { allowed: bool, publishes: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum DynamicArgEffect {
    Declared(ActionKind),
    Unverified(ActionKind),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum OtherToolkitState {
    Unknown,
    Unsaved {
        other_apps_full: bool,
    },
    Saved {
        is_ask: bool,
        seen_positive: bool,
        is_composio_search: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OtherAppAction {
    ExplicitSearchRead,
    UnverifiedRead,
    UnverifiedChange { kind: ActionKind, lasting: bool },
}

pub fn catalog_read_app(slug: &str) -> Option<&'static str> {
    CATALOG_READ_SLUGS
        .iter()
        .find_map(|&(app, s)| if s == slug { Some(app) } else { None })
}

pub fn is_catalog_read_slug(slug: &str) -> bool {
    catalog_read_app(slug).is_some()
}

pub fn catalog_action_entry(slug: &str) -> Option<(&'static str, ActionKind)> {
    CATALOG_ACTION_SLUGS
        .iter()
        .find_map(|&(app, s, kind)| if s == slug { Some((app, kind)) } else { None })
}

pub fn catalog_action_kind(slug: &str) -> Option<ActionKind> {
    catalog_action_entry(slug).map(|(_, kind)| kind)
}

fn find_dynamic_slug_meta(slug: &str) -> Option<&'static DynamicCatalogSlugMeta> {
    DYNAMIC_CATALOG_SLUGS.iter().find(|m| m.slug == slug)
}

pub fn resolve_builtin_action(
    app: &str,
    slug: &str,
    prefix: usize,
    args_mention_guests: bool,
    arg_effect: Option<DynamicArgEffect>,
) -> Result<BuiltinAction, &'static str> {
    if slug.trim().is_empty() {
        return Err("Empty action slug.");
    }
    let upper = slug.to_uppercase();
    if is_verified_search_read(&upper) {
        return Err("Search read slug cannot be evaluated as a built-in connector action.");
    }
    if let Some(owner_app) = catalog_read_app(&upper) {
        if owner_app != app {
            return Err("Catalog read slug does not belong to the requested app.");
        }
        if arg_effect.is_some() {
            return Err("Catalog read slug cannot specify arg_effect.");
        }
        return Ok(BuiltinAction::DeclaredRead);
    }
    if let Some((owner_app, static_kind)) = catalog_action_entry(&upper) {
        if owner_app != app {
            return Err("Catalog action slug does not belong to the requested app.");
        }
        if let Some(dyn_meta) = find_dynamic_slug_meta(&upper) {
            return match arg_effect {
                Some(DynamicArgEffect::Declared(k)) if dyn_meta.declared_kinds.contains(&k) => {
                    Ok(BuiltinAction::DeclaredChange(k))
                }
                Some(DynamicArgEffect::Unverified(k)) if dyn_meta.unverified_kinds.contains(&k) => {
                    Ok(BuiltinAction::Unclassified(k))
                }
                _ => Err("Dynamic catalog slug requires an allowed arg_effect."),
            };
        }
        if arg_effect.is_some() {
            return Err("Static catalog action slug cannot specify arg_effect.");
        }
        return Ok(BuiltinAction::DeclaredChange(static_kind));
    }
    if arg_effect.is_some() {
        return Err("Unclassified built-in slug cannot specify arg_effect.");
    }
    let kind = classify_action_name(slug, Some(true), prefix, args_mention_guests)
        .unwrap_or(ActionKind::Write);
    Ok(BuiltinAction::Unclassified(kind))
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

#[allow(clippy::too_many_arguments)]
pub const fn classify_action_flags(
    known_app: Option<bool>,
    has_delete: bool,
    has_send: bool,
    has_share: bool,
    has_share_thing: bool,
    has_invite: bool,
    has_invite_thing: bool,
    has_event_word: bool,
    changes: bool,
    args_mention_guests: bool,
    reads: bool,
    paired: bool,
    joined: bool,
) -> Option<ActionKind> {
    if has_delete {
        return Some(ActionKind::Delete);
    }
    if has_send {
        return Some(ActionKind::Send);
    }
    if has_share || (has_share_thing && changes) {
        return Some(ActionKind::Share);
    }
    if has_invite || (has_invite_thing && changes) {
        return Some(ActionKind::Invite);
    }
    if has_event_word && changes && args_mention_guests {
        return Some(ActionKind::Invite);
    }
    if !matches!(known_app, Some(true)) && reads && !changes && !paired && !joined {
        return None;
    }
    Some(ActionKind::Write)
}

pub const fn is_lasting_flags(
    resolved_kind_is_read: bool,
    has_send_as: bool,
    has_lasting_word: bool,
) -> bool {
    !resolved_kind_is_read && (has_send_as || has_lasting_word)
}

/// Classifies an action outside the catalog by the words in its name.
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
    let has_delete = has(VERB_DELETE);
    let has_send = has(VERB_SEND);
    let has_share = has(VERB_SHARE);
    let has_share_thing = has(VERB_SHARE_THING);
    let has_invite = has(VERB_INVITE);
    let has_invite_thing = has(VERB_INVITE_THING);
    let has_event_word =
        words.contains("EVENT") || words.contains("EVENTS") || words.contains("MEETING");
    let reads = lead.as_deref().is_some_and(|l| VERB_READ.contains(&l));
    let paired = list
        .iter()
        .enumerate()
        .any(|(i, w)| w == "CHECK" && matches!(list.get(i + 1).map(String::as_str), Some("OUT" | "IN")));
    let joined = list.iter().any(|w| WORD_JOINERS.contains(&w.as_str()));
    classify_action_flags(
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
    )
}

/// Whether the action sets up something that keeps working afterwards.
pub fn is_lasting_action(slug: &str, known_app: Option<bool>, resolved_kind_is_read: bool) -> bool {
    let list = words_of(&name_as_written(slug, known_app));
    let send_as = list
        .iter()
        .enumerate()
        .any(|(i, w)| w == "SEND" && list.get(i + 1).map(String::as_str) == Some("AS"));
    let has_lasting_word = list.iter().any(|w| WORD_LASTING.contains(&w.as_str()));
    is_lasting_flags(resolved_kind_is_read, send_as, has_lasting_word)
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
#[serde(deny_unknown_fields)]
pub struct SensitiveScopeInput {
    pub effect: String,
    pub target: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AccountSpec {
    pub id: String,
    pub composio_id: Option<String>,
    pub status: AccountStatus,
    pub connected_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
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
    connector: ConnectorBackend,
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
        if acct.status != AccountStatus::Active {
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
    let account_id = match connector {
        ConnectorBackend::Direct => acct.id.as_str(),
        ConnectorBackend::Composio => acct.composio_id.as_deref().unwrap_or(""),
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
    connector: ConnectorBackend,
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
    connector: ConnectorBackend,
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
    pub action: BuiltinAction,
    pub coverage: ParamCoverage,
    pub policy_hard_deny: bool,
    pub policy_mention_warning: bool,
    pub reviews_search_text: bool,
    pub private_context: PrivateContextSeen,
    pub sensitive: SensitiveState,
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

    if !f.action.is_declared() || f.coverage != ParamCoverage::Verified {
        if f.policy_hard_deny {
            return BuiltinVerdictCore::RefusePolicyDeny;
        }
        if f.action.is_declared_read() && f.coverage == ParamCoverage::UnknownField {
            return BuiltinVerdictCore::RefuseUnknownField;
        }
        if f.action.is_declared_read() && f.coverage == ParamCoverage::UnknownContent {
            return BuiltinVerdictCore::AskUnverifiedUnknownContent;
        }
        if f.access == ConnectorAccess::Read {
            return BuiltinVerdictCore::RefuseReadOnlyUnverified;
        }
        return BuiltinVerdictCore::AskUnverified {
            outbound: f.policy_mention_warning,
        };
    }

    let kind = match f.action {
        BuiltinAction::DeclaredRead => {
            if !f.trusted_disclosure && f.reviews_search_text {
                return if f.private_context.has_cross_source() {
                    BuiltinVerdictCore::AskSearchTextOutbound
                } else {
                    BuiltinVerdictCore::AllowInspectRead
                };
            }
            return BuiltinVerdictCore::Allow;
        }
        BuiltinAction::DeclaredChange(k) => k,
        BuiltinAction::Unclassified(_) => unreachable!(),
    };

    if f.access == ConnectorAccess::Read {
        return BuiltinVerdictCore::RefuseReadOnly;
    }

    let discloses = discloses_private_context(
        Some(kind),
        f.private_context.has_any(),
        f.private_context.has_cross_source(),
        false,
    );
    if let SensitiveState::Present { allowed, publishes } = f.sensitive {
        let outbound =
            !f.trusted_disclosure && (discloses || (publishes && f.private_context.has_any()));
        return if allowed && !outbound && !f.has_alternate_account {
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
    pub action: OtherAppAction,
    pub has_account_selector: bool,
    pub web_hard_deny: bool,
    pub web_mention_warning: bool,
    pub restrictive_access: RestrictiveOtherAccess,
    pub toolkit: OtherToolkitState,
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
    let explicit_read = matches!(f.action, OtherAppAction::ExplicitSearchRead);
    if explicit_read && f.has_account_selector {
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
    let saved = match f.toolkit {
        OtherToolkitState::Unknown => {
            return OtherAppVerdictCore::AskUnknownToolkit {
                outbound: f.web_mention_warning,
            };
        }
        OtherToolkitState::Unsaved { other_apps_full } => {
            if other_apps_full {
                return OtherAppVerdictCore::RefuseOtherAppsFull;
            }
            None
        }
        OtherToolkitState::Saved {
            is_ask,
            seen_positive,
            is_composio_search,
        } => Some((is_ask, seen_positive, is_composio_search)),
    };
    match f.action {
        OtherAppAction::ExplicitSearchRead => {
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
        OtherAppAction::UnverifiedRead => {
            let outbound = f.web_mention_warning
                || (!f.trusted_disclosure && (f.unprompted_addr || f.cross_source));
            let eligible_for_chat =
                matches!(saved, Some((true, true, false))) && !outbound;
            if eligible_for_chat && f.has_chat_grant {
                OtherAppVerdictCore::AllowOtherChat
            } else {
                OtherAppVerdictCore::AskUnverifiedOther { outbound }
            }
        }
        OtherAppAction::UnverifiedChange { kind, lasting } => {
            let outbound = f.web_mention_warning
                || (!f.trusted_disclosure && (f.unprompted_addr || f.cross_source));
            let eligible_for_chat = matches!(saved, Some((true, true, false)))
                && !lasting
                && kind == ActionKind::Write
                && !outbound;
            if eligible_for_chat && f.has_chat_grant {
                OtherAppVerdictCore::AllowOtherChat
            } else {
                OtherAppVerdictCore::AskUnverifiedOther { outbound }
            }
        }
    }
}

// ============================================================================
// JSON entrypoints for WASM ABI
// ============================================================================

/// How an action is classified before any connector state is known.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ActionEffectInput {
    pub slug: String,
    /// `None` is an unknown author, such as a custom MCP server.
    pub known_app: Option<bool>,
    pub prefix: usize,
    pub args_mention_guests: bool,
    pub arg_effect: Option<DynamicArgEffect>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActionEffectOutput {
    pub kind: Option<ActionKind>,
    pub lasting: bool,
}

fn builtin_action_effect(slug: &str, action: BuiltinAction) -> ActionEffectOutput {
    ActionEffectOutput {
        kind: action.kind(),
        lasting: is_lasting_action(slug, Some(true), action.is_declared_read()),
    }
}

fn named_action_effect(
    slug: &str,
    known_app: Option<bool>,
    prefix: usize,
    args_mention_guests: bool,
) -> ActionEffectOutput {
    let kind = if known_app == Some(false) && is_verified_search_read(slug) {
        None
    } else {
        classify_action_name(slug, known_app, prefix, args_mention_guests)
    };
    ActionEffectOutput {
        kind,
        lasting: is_lasting_action(slug, known_app, kind.is_none()),
    }
}

/// The only action classifier. Connector verdicts use the same two helpers, so a
/// caller that asks for an effect cannot disagree with the verdict for that call.
pub fn resolve_action_effect(
    input: &ActionEffectInput,
) -> Result<ActionEffectOutput, &'static str> {
    if input.slug.trim().is_empty() {
        return Err("Empty action slug.");
    }
    if input.known_app == Some(true) {
        let upper = input.slug.to_uppercase();
        let owner = catalog_read_app(&upper)
            .or_else(|| catalog_action_entry(&upper).map(|(app, _)| app))
            .unwrap_or_default();
        let action = resolve_builtin_action(
            owner,
            &input.slug,
            input.prefix,
            input.args_mention_guests,
            input.arg_effect,
        )?;
        return Ok(builtin_action_effect(&input.slug, action));
    }
    if input.arg_effect.is_some() {
        return Err("Only a built-in catalog action can specify arg_effect.");
    }
    Ok(named_action_effect(
        &input.slug,
        input.known_app,
        input.prefix,
        input.args_mention_guests,
    ))
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BuiltinConnectorInput {
    pub app: String,
    pub connector: ConnectorBackend,
    pub slug: String,
    pub prefix: usize,
    pub args_mention_guests: bool,
    pub arg_effect: Option<DynamicArgEffect>,
    pub conn_status: ConnStatus,
    pub access: ConnectorAccess,
    pub trusted_disclosure: bool,
    pub review_actions: Vec<ActionKind>,
    pub accounts: Vec<AccountSpec>,
    pub saved_standing: Vec<StandingGrantSpec>,
    pub account_selector: Option<String>,
    pub coverage: ParamCoverage,
    pub policy_hard_deny: bool,
    pub policy_mention_warning: bool,
    pub reviews_search_text: bool,
    pub private_context: PrivateContextSeen,
    pub sensitive_scopes: Option<Vec<SensitiveScopeInput>>,
    pub has_alternate_account: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BuiltinConnectorOutput {
    pub outcome: BuiltinVerdictCore,
    pub resolved_kind: Option<ActionKind>,
    pub lasting: bool,
    pub sensitive_allowed: bool,
    pub sensitive_missing: Vec<StandingGrantSpec>,
}

pub fn evaluate_builtin_connector(
    input: &BuiltinConnectorInput,
) -> Result<BuiltinConnectorOutput, &'static str> {
    let action = resolve_builtin_action(
        &input.app,
        &input.slug,
        input.prefix,
        input.args_mention_guests,
        input.arg_effect,
    )?;
    let ActionEffectOutput { kind, lasting } = builtin_action_effect(&input.slug, action);
    let sensitive_scopes = match input.conn_status {
        ConnStatus::Ready
            if action.is_declared()
                && !action.is_declared_read()
                && input.coverage == ParamCoverage::Verified
                && input.access != ConnectorAccess::Read =>
        {
            input.sensitive_scopes.as_deref()
        }
        _ => None,
    };
    let (sensitive, sensitive_allowed, sensitive_missing) = match sensitive_scopes {
        Some(scopes) => {
            let (allowed, missing, publishes) = evaluate_sensitive_decision(
                &input.app,
                input.connector,
                input.conn_status,
                input.access,
                &input.review_actions,
                &input.accounts,
                &input.saved_standing,
                input.account_selector.as_deref(),
                scopes,
                input.has_alternate_account,
            );
            (
                SensitiveState::Present { allowed, publishes },
                allowed,
                missing,
            )
        }
        None => (SensitiveState::None, false, Vec::new()),
    };

    let standing_allowed = kind.is_some_and(|k| {
        change_allowed_without_review(
            &input.app,
            input.connector,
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
        action,
        coverage: input.coverage,
        policy_hard_deny: input.policy_hard_deny,
        policy_mention_warning: input.policy_mention_warning,
        reviews_search_text: input.reviews_search_text,
        private_context: input.private_context,
        sensitive,
        lasting,
        has_alternate_account: input.has_alternate_account,
        standing_allowed,
    };

    Ok(BuiltinConnectorOutput {
        outcome: decide_builtin_connector_core(&flags),
        resolved_kind: kind,
        lasting,
        sensitive_allowed,
        sensitive_missing,
    })
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct OtherAppInput {
    pub slug: String,
    pub prefix: usize,
    pub args_mention_guests: bool,
    pub has_account_selector: bool,
    pub web_hard_deny: bool,
    pub web_mention_warning: bool,
    pub restrictive_access: RestrictiveOtherAccess,
    pub toolkit: OtherToolkitState,
    pub trusted_disclosure: bool,
    pub unprompted_addr: bool,
    pub cross_source: bool,
    pub carries_private_data: bool,
    pub live_delegation: bool,
    pub has_chat_grant: bool,
    pub reviews_search_text: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OtherAppOutput {
    pub outcome: OtherAppVerdictCore,
    pub resolved_kind: Option<ActionKind>,
    pub lasting: bool,
}

pub fn evaluate_other_app(input: &OtherAppInput) -> Result<OtherAppOutput, &'static str> {
    if input.slug.trim().is_empty() {
        return Err("Empty action slug.");
    }
    let explicit_read = is_verified_search_read(&input.slug);
    let ActionEffectOutput {
        kind: resolved_kind,
        lasting,
    } = named_action_effect(
        &input.slug,
        Some(false),
        input.prefix,
        input.args_mention_guests,
    );
    let action = if explicit_read {
        OtherAppAction::ExplicitSearchRead
    } else {
        match resolved_kind {
            None => OtherAppAction::UnverifiedRead,
            Some(kind) => OtherAppAction::UnverifiedChange { kind, lasting },
        }
    };
    let outcome = decide_other_app_core(&OtherAppVerdictFlags {
        action,
        has_account_selector: input.has_account_selector,
        web_hard_deny: input.web_hard_deny,
        web_mention_warning: input.web_mention_warning,
        restrictive_access: input.restrictive_access,
        toolkit: input.toolkit,
        trusted_disclosure: input.trusted_disclosure,
        unprompted_addr: input.unprompted_addr,
        cross_source: input.cross_source,
        carries_private_data: input.carries_private_data,
        live_delegation: input.live_delegation,
        has_chat_grant: input.has_chat_grant,
        reviews_search_text: input.reviews_search_text,
    });
    Ok(OtherAppOutput {
        outcome,
        resolved_kind,
        lasting,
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
            connector: ConnectorBackend::Composio,
            slug: "GMAIL_SEND_EMAIL".to_string(),
            prefix: 1,
            args_mention_guests: false,
            arg_effect: None,
            conn_status: ConnStatus::Ready,
            access: ConnectorAccess::Ask,
            trusted_disclosure: true,
            review_actions: vec![ActionKind::Send, ActionKind::Write],
            accounts: vec![AccountSpec {
                id: "ca_gmail_primary".to_string(),
                composio_id: Some("ca_gmail_primary".to_string()),
                status: AccountStatus::Active,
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
            coverage: ParamCoverage::Verified,
            policy_hard_deny: false,
            policy_mention_warning: false,
            reviews_search_text: false,
            private_context: PrivateContextSeen::None,
            sensitive_scopes: Some(vec![SensitiveScopeInput {
                effect: "sendMail".to_string(),
                target: Some("alice@example.test".to_string()),
            }]),
            has_alternate_account: false,
        };
        let out = evaluate_builtin_connector(&input).unwrap();
        assert!(!out.sensitive_allowed);
        assert_eq!(out.sensitive_missing.len(), 1);
        assert_eq!(out.outcome, BuiltinVerdictCore::SensitiveAsk { outbound: false });
        assert_eq!(out.resolved_kind, Some(ActionKind::Send));
        assert!(!out.lasting);
        input.saved_standing[0].sensitive_target = Some("alice@example.test".into());
        assert_eq!(evaluate_builtin_connector(&input).unwrap().outcome, BuiltinVerdictCore::SensitiveAllow);
        input.accounts[0].connected_at = Some(1001);
        assert!(!evaluate_builtin_connector(&input).unwrap().sensitive_allowed);
        input.accounts[0].connected_at = Some(1000);
        input.accounts.push(input.accounts[0].clone());
        assert!(!evaluate_builtin_connector(&input).unwrap().sensitive_allowed);
        input.accounts.pop();
        input.has_alternate_account = true;
        assert!(!evaluate_builtin_connector(&input).unwrap().sensitive_allowed);
        input.has_alternate_account = false;
        input.sensitive_scopes.as_mut().unwrap().push(SensitiveScopeInput {
            effect: "sendMail".into(), target: Some("bob@example.test".into()),
        });
        let mixed = evaluate_builtin_connector(&input).unwrap();
        assert!(!mixed.sensitive_allowed);
        assert_eq!(mixed.sensitive_missing.len(), 1);
        assert_eq!(mixed.sensitive_missing[0].sensitive_target.as_deref(), Some("bob@example.test"));
    }

    #[test]
    fn core_blocks_sensitive_allow_on_alternate_account() {
        let out = decide_builtin_connector_core(&BuiltinVerdictFlags {
            conn_status: ConnStatus::Ready,
            access: ConnectorAccess::Ask,
            trusted_disclosure: true,
            action: BuiltinAction::DeclaredChange(ActionKind::Send),
            coverage: ParamCoverage::Verified,
            policy_hard_deny: false,
            policy_mention_warning: false,
            reviews_search_text: false,
            private_context: PrivateContextSeen::None,
            sensitive: SensitiveState::Present {
                allowed: true,
                publishes: false,
            },
            lasting: false,
            has_alternate_account: true,
            standing_allowed: false,
        });
        assert_eq!(out, BuiltinVerdictCore::SensitiveAsk { outbound: false });
    }

    #[test]
    fn resolve_builtin_action_rejects_contradictory_inputs() {
        assert_eq!(
            resolve_builtin_action("gmail", "GMAIL_FETCH_EMAILS", 1, false, None),
            Ok(BuiltinAction::DeclaredRead)
        );
        // Cross-app slug must fail.
        assert!(resolve_builtin_action("gmail", "OUTLOOK_LIST_MESSAGES", 1, false, None).is_err());
        // Read or static action with arg_effect must fail.
        assert!(resolve_builtin_action(
            "gmail",
            "GMAIL_FETCH_EMAILS",
            1,
            false,
            Some(DynamicArgEffect::Declared(ActionKind::Write))
        )
        .is_err());
        assert!(resolve_builtin_action(
            "gmail",
            "GMAIL_SEND_EMAIL",
            1,
            false,
            Some(DynamicArgEffect::Declared(ActionKind::Send))
        )
        .is_err());
        // Dynamic action requires an allowed arg_effect.
        assert!(resolve_builtin_action("gmail", "GMAIL_BATCH_MODIFY_MESSAGES", 1, false, None).is_err());
        assert!(resolve_builtin_action(
            "gmail",
            "GMAIL_BATCH_MODIFY_MESSAGES",
            1,
            false,
            Some(DynamicArgEffect::Declared(ActionKind::Send))
        )
        .is_err());
        assert_eq!(
            resolve_builtin_action(
                "gmail",
                "GMAIL_BATCH_MODIFY_MESSAGES",
                1,
                false,
                Some(DynamicArgEffect::Declared(ActionKind::Delete))
            ),
            Ok(BuiltinAction::DeclaredChange(ActionKind::Delete))
        );
        assert_eq!(
            resolve_builtin_action(
                "gmail",
                "GMAIL_BATCH_MODIFY_MESSAGES",
                1,
                false,
                Some(DynamicArgEffect::Unverified(ActionKind::Write))
            ),
            Ok(BuiltinAction::Unclassified(ActionKind::Write))
        );
        // Verified search read cannot be evaluated as a built-in connector op.
        assert!(resolve_builtin_action("gmail", "COMPOSIO_SEARCH_WEB", 2, false, None).is_err());
        // Empty slug must fail.
        assert!(resolve_builtin_action("gmail", "   ", 1, false, None).is_err());
    }

    #[test]
    fn resolve_action_effect_uses_the_verdict_resolution() {
        let resolve = |slug: &str, known_app, arg_effect| {
            resolve_action_effect(&ActionEffectInput {
                slug: slug.to_string(),
                known_app,
                prefix: 1,
                args_mention_guests: false,
                arg_effect,
            })
            .map(|e| (e.kind, e.lasting))
        };
        let (read, write) = (None, Some(ActionKind::Write));
        assert_eq!(resolve("GMAIL_FETCH_EMAILS", Some(true), None), Ok((read, false)));
        assert_eq!(resolve("GMAIL_LIST_FILTERS", Some(true), None), Ok((read, false)));
        assert_eq!(resolve("GMAIL_CREATE_FILTER", Some(true), None).unwrap().1, true);
        assert_eq!(resolve("GMAIL_FROBNICATE", Some(true), None), Ok((write, false)));
        // Arguments decide a dynamic slug, and only a catalog slug may carry their effect.
        let delete = Some(DynamicArgEffect::Declared(ActionKind::Delete));
        assert_eq!(
            resolve("GMAIL_BATCH_MODIFY_MESSAGES", Some(true), delete),
            Ok((Some(ActionKind::Delete), false))
        );
        assert!(resolve("GMAIL_BATCH_MODIFY_MESSAGES", Some(true), None).is_err());
        assert!(resolve("GMAIL_BATCH_MODIFY_MESSAGES", Some(false), delete).is_err());
        assert!(resolve(" ", None, None).is_err());
        // A listed search read is trusted whatever its prefix, but not from an unknown author.
        assert_eq!(named_action_effect("COMPOSIO_SEARCH_WEB", Some(false), 0, false).kind, read);
        assert_eq!(named_action_effect("COMPOSIO_SEARCH_WEB", None, 0, false).kind, write);
        assert_eq!(resolve("ACME_CREATE_WEBHOOK", Some(false), None).unwrap().1, true);
        assert_eq!(resolve("ACME_LIST_WEBHOOKS", Some(false), None), Ok((read, false)));
    }

    #[test]
    fn lasting_label_filter_allows_only_with_sensitive_grant() {
        let mut input = BuiltinConnectorInput {
            app: "gmail".to_string(),
            connector: ConnectorBackend::Composio,
            slug: "GMAIL_CREATE_FILTER".to_string(),
            prefix: 1,
            args_mention_guests: false,
            arg_effect: None,
            conn_status: ConnStatus::Ready,
            access: ConnectorAccess::Write,
            trusted_disclosure: false,
            review_actions: vec![ActionKind::Write],
            accounts: vec![AccountSpec {
                id: "ca_gmail_primary".to_string(),
                composio_id: Some("ca_gmail_primary".to_string()),
                status: AccountStatus::Active,
                connected_at: Some(1000),
            }],
            saved_standing: vec![],
            account_selector: Some("ca_gmail_primary".to_string()),
            coverage: ParamCoverage::Verified,
            policy_hard_deny: false,
            policy_mention_warning: false,
            reviews_search_text: false,
            private_context: PrivateContextSeen::None,
            sensitive_scopes: Some(vec![SensitiveScopeInput {
                effect: "labelFilter".to_string(),
                target: None,
            }]),
            has_alternate_account: false,
        };
        let without_grant = evaluate_builtin_connector(&input).unwrap();
        assert!(without_grant.lasting);
        assert_eq!(without_grant.outcome, BuiltinVerdictCore::SensitiveAsk { outbound: false });

        input.saved_standing.push(StandingGrantSpec {
            kind: ActionKind::Write,
            account_id: "ca_gmail_primary".to_string(),
            connected_at: 1000,
            sensitive_effect: Some("labelFilter".to_string()),
            sensitive_target: None,
        });
        let with_grant = evaluate_builtin_connector(&input).unwrap();
        assert!(with_grant.lasting);
        assert_eq!(with_grant.outcome, BuiltinVerdictCore::SensitiveAllow);

        input.has_alternate_account = true;
        let with_alt = evaluate_builtin_connector(&input).unwrap();
        assert_eq!(with_alt.outcome, BuiltinVerdictCore::SensitiveAsk { outbound: false });
    }

    #[test]
    fn calendar_invite_rejects_blanket_standing_grant() {
        assert!(!change_allowed_without_review(
            "google-calendar",
            ConnectorBackend::Composio,
            ConnStatus::Ready,
            ConnectorAccess::Ask,
            &[ActionKind::Invite],
            &[AccountSpec {
                id: "ca_cal".to_string(),
                composio_id: Some("ca_cal".to_string()),
                status: AccountStatus::Active,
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
            action: BuiltinAction::DeclaredRead,
            coverage: ParamCoverage::UnknownField,
            policy_hard_deny: false,
            policy_mention_warning: false,
            reviews_search_text: false,
            private_context: PrivateContextSeen::None,
            sensitive: SensitiveState::None,
            lasting: false,
            has_alternate_account: false,
            standing_allowed: false,
        });
        assert_eq!(out, BuiltinVerdictCore::RefuseUnknownField);
    }

    #[test]
    fn classify_action_flags_all_branches() {
        assert_eq!(classify_action_flags(None, true, true, true, true, true, true, true, true, true, true, false, false), Some(ActionKind::Delete));
        assert_eq!(classify_action_flags(None, false, true, true, true, true, true, true, true, true, true, false, false), Some(ActionKind::Send));
        assert_eq!(classify_action_flags(None, false, false, true, false, false, false, false, false, false, true, false, false), Some(ActionKind::Share));
        assert_eq!(classify_action_flags(None, false, false, false, true, false, false, false, true, false, true, false, false), Some(ActionKind::Share));
        assert_eq!(classify_action_flags(None, false, false, false, true, false, false, false, false, false, true, false, false), None);
        assert_eq!(classify_action_flags(None, false, false, false, false, true, false, false, false, false, true, false, false), Some(ActionKind::Invite));
        assert_eq!(classify_action_flags(None, false, false, false, false, false, true, false, true, false, true, false, false), Some(ActionKind::Invite));
        assert_eq!(classify_action_flags(None, false, false, false, false, false, true, false, false, false, true, false, false), None);
        assert_eq!(classify_action_flags(None, false, false, false, false, false, false, true, true, true, true, false, false), Some(ActionKind::Invite));
        assert_eq!(classify_action_flags(None, false, false, false, false, false, false, true, true, false, true, false, false), Some(ActionKind::Write));
        assert_eq!(classify_action_flags(None, false, false, false, false, false, false, true, false, true, true, false, false), None);
        assert_eq!(classify_action_flags(Some(false), false, false, false, false, false, false, false, false, false, true, false, false), None);
        assert_eq!(classify_action_flags(Some(true), false, false, false, false, false, false, false, false, false, true, false, false), Some(ActionKind::Write));
        assert_eq!(classify_action_flags(None, false, false, false, false, false, false, false, false, false, false, false, false), Some(ActionKind::Write));
        assert_eq!(classify_action_flags(None, false, false, false, false, false, false, false, true, false, true, false, false), Some(ActionKind::Write));
        assert_eq!(classify_action_flags(None, false, false, false, false, false, false, false, false, false, true, true, false), Some(ActionKind::Write));
        assert_eq!(classify_action_flags(None, false, false, false, false, false, false, false, false, false, true, false, true), Some(ActionKind::Write));
    }

    #[test]
    fn is_lasting_flags_all_branches() {
        assert!(!is_lasting_flags(true, true, true));
        assert!(!is_lasting_flags(true, false, false));
        assert!(!is_lasting_flags(false, false, false));
        assert!(is_lasting_flags(false, true, false));
        assert!(is_lasting_flags(false, false, true));
        assert!(is_lasting_flags(false, true, true));
    }

    #[test]
    fn decide_builtin_connector_core_all_branches() {
        let base = BuiltinVerdictFlags {
            conn_status: ConnStatus::Ready,
            access: ConnectorAccess::Ask,
            trusted_disclosure: false,
            action: BuiltinAction::DeclaredChange(ActionKind::Write),
            coverage: ParamCoverage::Verified,
            policy_hard_deny: false,
            policy_mention_warning: false,
            reviews_search_text: false,
            private_context: PrivateContextSeen::None,
            sensitive: SensitiveState::None,
            lasting: false,
            has_alternate_account: false,
            standing_allowed: false,
        };
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { conn_status: ConnStatus::NotInstalled, ..base }), BuiltinVerdictCore::RefuseNotInstalled);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { conn_status: ConnStatus::Disabled, ..base }), BuiltinVerdictCore::RefuseDisabled);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { conn_status: ConnStatus::Disconnected, ..base }), BuiltinVerdictCore::RefuseDisconnected);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::Unclassified(ActionKind::Write), policy_hard_deny: true, ..base }), BuiltinVerdictCore::RefusePolicyDeny);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { coverage: ParamCoverage::Other, policy_hard_deny: true, ..base }), BuiltinVerdictCore::RefusePolicyDeny);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::DeclaredRead, coverage: ParamCoverage::UnknownField, ..base }), BuiltinVerdictCore::RefuseUnknownField);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::DeclaredRead, coverage: ParamCoverage::UnknownContent, ..base }), BuiltinVerdictCore::AskUnverifiedUnknownContent);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::Unclassified(ActionKind::Write), access: ConnectorAccess::Read, ..base }), BuiltinVerdictCore::RefuseReadOnlyUnverified);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::Unclassified(ActionKind::Write), policy_mention_warning: true, ..base }), BuiltinVerdictCore::AskUnverified { outbound: true });
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::DeclaredRead, coverage: ParamCoverage::Other, ..base }), BuiltinVerdictCore::AskUnverified { outbound: false });
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::DeclaredRead, reviews_search_text: true, private_context: PrivateContextSeen::CrossSource, ..base }), BuiltinVerdictCore::AskSearchTextOutbound);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::DeclaredRead, reviews_search_text: true, private_context: PrivateContextSeen::SameSourceOnly, ..base }), BuiltinVerdictCore::AllowInspectRead);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::DeclaredRead, trusted_disclosure: true, reviews_search_text: true, private_context: PrivateContextSeen::CrossSource, ..base }), BuiltinVerdictCore::Allow);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::DeclaredRead, ..base }), BuiltinVerdictCore::Allow);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { access: ConnectorAccess::Read, ..base }), BuiltinVerdictCore::RefuseReadOnly);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { sensitive: SensitiveState::Present { allowed: true, publishes: true }, private_context: PrivateContextSeen::SameSourceOnly, ..base }), BuiltinVerdictCore::SensitiveAsk { outbound: true });
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { sensitive: SensitiveState::Present { allowed: true, publishes: true }, private_context: PrivateContextSeen::SameSourceOnly, trusted_disclosure: true, ..base }), BuiltinVerdictCore::SensitiveAllow);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { sensitive: SensitiveState::Present { allowed: true, publishes: false }, private_context: PrivateContextSeen::SameSourceOnly, ..base }), BuiltinVerdictCore::SensitiveAllow);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { sensitive: SensitiveState::Present { allowed: true, publishes: false }, has_alternate_account: true, ..base }), BuiltinVerdictCore::SensitiveAsk { outbound: false });
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { sensitive: SensitiveState::Present { allowed: false, publishes: false }, ..base }), BuiltinVerdictCore::SensitiveAsk { outbound: false });
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::DeclaredChange(ActionKind::Send), private_context: PrivateContextSeen::SameSourceOnly, ..base }), BuiltinVerdictCore::AskOutbound);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { action: BuiltinAction::DeclaredChange(ActionKind::Send), private_context: PrivateContextSeen::SameSourceOnly, trusted_disclosure: true, standing_allowed: true, ..base }), BuiltinVerdictCore::Allow);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { lasting: true, standing_allowed: true, ..base }), BuiltinVerdictCore::Ask);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { has_alternate_account: true, standing_allowed: true, ..base }), BuiltinVerdictCore::Ask);
        assert_eq!(decide_builtin_connector_core(&BuiltinVerdictFlags { standing_allowed: true, ..base }), BuiltinVerdictCore::Allow);
        assert_eq!(decide_builtin_connector_core(&base), BuiltinVerdictCore::Ask);
    }

    #[test]
    fn decide_other_app_core_all_branches() {
        let saved = OtherToolkitState::Saved { is_ask: true, seen_positive: true, is_composio_search: false };
        let base = OtherAppVerdictFlags {
            action: OtherAppAction::ExplicitSearchRead,
            has_account_selector: false,
            web_hard_deny: false,
            web_mention_warning: false,
            restrictive_access: RestrictiveOtherAccess::None,
            toolkit: saved,
            trusted_disclosure: false,
            unprompted_addr: false,
            cross_source: false,
            carries_private_data: false,
            live_delegation: false,
            has_chat_grant: false,
            reviews_search_text: false,
        };
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { has_account_selector: true, ..base }), OtherAppVerdictCore::RefuseSearchAccountSelector);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { action: OtherAppAction::UnverifiedRead, has_account_selector: true, ..base }), OtherAppVerdictCore::AskUnverifiedOther { outbound: false });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { web_hard_deny: true, ..base }), OtherAppVerdictCore::RefuseWebDeny);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { restrictive_access: RestrictiveOtherAccess::Off, ..base }), OtherAppVerdictCore::RefuseOtherOff);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { restrictive_access: RestrictiveOtherAccess::Read, ..base }), OtherAppVerdictCore::RefuseOtherReadOnly);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { toolkit: OtherToolkitState::Unknown, web_mention_warning: true, ..base }), OtherAppVerdictCore::AskUnknownToolkit { outbound: true });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { toolkit: OtherToolkitState::Unsaved { other_apps_full: true }, ..base }), OtherAppVerdictCore::RefuseOtherAppsFull);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { toolkit: OtherToolkitState::Unsaved { other_apps_full: false }, ..base }), OtherAppVerdictCore::AllowSearch { inspect_read: false });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { web_mention_warning: true, ..base }), OtherAppVerdictCore::AskSearchOutbound);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { live_delegation: true, trusted_disclosure: true, unprompted_addr: true, ..base }), OtherAppVerdictCore::AskSearchOutbound);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { live_delegation: false, trusted_disclosure: false, unprompted_addr: true, ..base }), OtherAppVerdictCore::AskSearchOutbound);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { live_delegation: false, trusted_disclosure: true, unprompted_addr: true, ..base }), OtherAppVerdictCore::AllowSearch { inspect_read: false });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { carries_private_data: true, ..base }), OtherAppVerdictCore::AskSearchOutbound);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { carries_private_data: true, trusted_disclosure: true, ..base }), OtherAppVerdictCore::AllowSearch { inspect_read: false });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { reviews_search_text: true, ..base }), OtherAppVerdictCore::AllowSearch { inspect_read: true });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { reviews_search_text: true, trusted_disclosure: true, ..base }), OtherAppVerdictCore::AllowSearch { inspect_read: false });

        // UnverifiedRead branches.
        let ur = OtherAppVerdictFlags { action: OtherAppAction::UnverifiedRead, has_chat_grant: true, ..base };
        assert_eq!(decide_other_app_core(&ur), OtherAppVerdictCore::AllowOtherChat);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { has_chat_grant: false, ..ur }), OtherAppVerdictCore::AskUnverifiedOther { outbound: false });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { web_mention_warning: true, ..ur }), OtherAppVerdictCore::AskUnverifiedOther { outbound: true });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { unprompted_addr: true, ..ur }), OtherAppVerdictCore::AskUnverifiedOther { outbound: true });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { cross_source: true, ..ur }), OtherAppVerdictCore::AskUnverifiedOther { outbound: true });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { cross_source: true, trusted_disclosure: true, ..ur }), OtherAppVerdictCore::AllowOtherChat);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { toolkit: OtherToolkitState::Saved { is_ask: false, seen_positive: true, is_composio_search: false }, ..ur }), OtherAppVerdictCore::AskUnverifiedOther { outbound: false });

        // UnverifiedChange branches.
        let uc = OtherAppVerdictFlags { action: OtherAppAction::UnverifiedChange { kind: ActionKind::Write, lasting: false }, has_chat_grant: true, ..base };
        assert_eq!(decide_other_app_core(&uc), OtherAppVerdictCore::AllowOtherChat);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { has_chat_grant: false, ..uc }), OtherAppVerdictCore::AskUnverifiedOther { outbound: false });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { action: OtherAppAction::UnverifiedChange { kind: ActionKind::Write, lasting: true }, ..uc }), OtherAppVerdictCore::AskUnverifiedOther { outbound: false });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { action: OtherAppAction::UnverifiedChange { kind: ActionKind::Send, lasting: false }, ..uc }), OtherAppVerdictCore::AskUnverifiedOther { outbound: false });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { web_mention_warning: true, ..uc }), OtherAppVerdictCore::AskUnverifiedOther { outbound: true });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { unprompted_addr: true, ..uc }), OtherAppVerdictCore::AskUnverifiedOther { outbound: true });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { cross_source: true, ..uc }), OtherAppVerdictCore::AskUnverifiedOther { outbound: true });
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { cross_source: true, trusted_disclosure: true, ..uc }), OtherAppVerdictCore::AllowOtherChat);
        assert_eq!(decide_other_app_core(&OtherAppVerdictFlags { toolkit: OtherToolkitState::Saved { is_ask: true, seen_positive: true, is_composio_search: true }, ..uc }), OtherAppVerdictCore::AskUnverifiedOther { outbound: false });
    }
}

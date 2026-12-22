//! Pure finite card-consent validator mirroring `resolveCardConsent`.
//! Keeps the canonical web-connector, browser-tool, and plugin-read tables inside the kernel.

use serde::{Deserialize, Serialize};

include!("card_rules.generated.rs");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WebPermKind {
    Searches,
    Query,
    Domain,
    Page,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WebDestinationOnly {
    Domain,
    Searches,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BrowserSitePerm {
    Access,
    Links,
    Resources,
    Typing,
    Actions,
    Uploads,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OneTimeReason {
    UnverifiedTool,
    DesktopAction,
    DesktopCommitAction,
    DesktopLiveStream,
    DestructiveDelete,
    GuestHostWrite,
    SensitiveFileWrite,
    MemoryMutation,
    ScheduleMutation,
    TodayGoal,
    CustomHttpRequest,
    OneTimeUpload,
    UngrantableAction,
    ReadDisclosure,
    HighRiskDisclosure,
    AccountReadPolicy,
    UnverifiedScope,
    UnknownModelSource,
    BrowserModelSwitch,
    BrowserOriginNavigation,
    BrowserUpload,
    BrowserKey,
    BrowserCommittingAction,
    BrowserTakeover,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum DisclosureTrustSpec {
    Connection { app: String },
    OtherApp {},
    Web { connector: String },
    Plugin { plugin_id: String },
    Mcp {},
    Composio {},
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "proposal", rename_all = "kebab-case", deny_unknown_fields)]
pub enum CardConsentProposal {
    Standing {},
    Sensitive {},
    FolderWrite {},
    ModelDisclosure {},
    OtherAppChat {},
    WebScope {
        primary: WebPermKind,
        alternatives: Vec<WebPermKind>,
    },
    BrowserSite {
        permission: BrowserSitePerm,
        origin_valid: bool,
    },
    PluginReadAuto {
        plugin_id: String,
        policy_key: String,
    },
    HealthReadAuto {
        provider: String,
    },
    AccountReadAuto {
        app: String,
    },
    AttachmentStorage {
        app: String,
    },
    DisclosureTrust {
        target: DisclosureTrustSpec,
    },
    OneTime {
        one_time_reason: OneTimeReason,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CardConsentInput {
    pub proposal: CardConsentProposal,
    pub app: String,
    pub kind: String,
    #[serde(default)]
    pub card_reason: Option<String>,
    pub tool: String,
    pub multiple_destinations: bool,
    pub verified_read: bool,
    pub has_reusable_target: bool,
    #[serde(default)]
    pub unverified_lookup: bool,
    #[serde(default)]
    pub destination_only: Option<WebDestinationOnly>,
    #[serde(default)]
    pub private_origin: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CardConsentDecision {
    AllowRemember,
    AllowOneTime,
    Reject,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CardContext {
    WebSearch,
    WebFetch,
    WebRequest,
    BrowserOpen,
    BrowserAction,
    BrowserTyping,
    BrowserKey,
    BrowserUpload,
    BrowserTakeover,
    BrowserOther,
    Desktop,
    NotesOrFiles,
    Memory,
    Schedules,
    Today,
    ModelOnlineOcr,
    ModelBrowserSwitch,
    ModelOther,
    Composio,
    Mcp,
    OtherApp,
}

impl CardContext {
    pub const ALL: [CardContext; 21] = [
        CardContext::WebSearch,
        CardContext::WebFetch,
        CardContext::WebRequest,
        CardContext::BrowserOpen,
        CardContext::BrowserAction,
        CardContext::BrowserTyping,
        CardContext::BrowserKey,
        CardContext::BrowserUpload,
        CardContext::BrowserTakeover,
        CardContext::BrowserOther,
        CardContext::Desktop,
        CardContext::NotesOrFiles,
        CardContext::Memory,
        CardContext::Schedules,
        CardContext::Today,
        CardContext::ModelOnlineOcr,
        CardContext::ModelBrowserSwitch,
        CardContext::ModelOther,
        CardContext::Composio,
        CardContext::Mcp,
        CardContext::OtherApp,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            CardContext::WebSearch => "web-search",
            CardContext::WebFetch => "web-fetch",
            CardContext::WebRequest => "web-request",
            CardContext::BrowserOpen => "browser-open",
            CardContext::BrowserAction => "browser-action",
            CardContext::BrowserTyping => "browser-typing",
            CardContext::BrowserKey => "browser-key",
            CardContext::BrowserUpload => "browser-upload",
            CardContext::BrowserTakeover => "browser-takeover",
            CardContext::BrowserOther => "browser-other",
            CardContext::Desktop => "desktop",
            CardContext::NotesOrFiles => "notes-or-files",
            CardContext::Memory => "memory",
            CardContext::Schedules => "schedules",
            CardContext::Today => "today",
            CardContext::ModelOnlineOcr => "model-online-ocr",
            CardContext::ModelBrowserSwitch => "model-browser-switch",
            CardContext::ModelOther => "model-other",
            CardContext::Composio => "composio",
            CardContext::Mcp => "mcp",
            CardContext::OtherApp => "other-app",
        }
    }

    pub const fn is_builtin_web(self) -> bool {
        matches!(self, CardContext::WebSearch | CardContext::WebFetch)
    }

    pub const fn is_browser(self) -> bool {
        matches!(
            self,
            CardContext::BrowserOpen
                | CardContext::BrowserAction
                | CardContext::BrowserTyping
                | CardContext::BrowserKey
                | CardContext::BrowserUpload
                | CardContext::BrowserTakeover
                | CardContext::BrowserOther
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CardKind {
    Read,
    Send,
    Delete,
    Other,
}

impl CardKind {
    pub const ALL: [CardKind; 4] = [
        CardKind::Read,
        CardKind::Send,
        CardKind::Delete,
        CardKind::Other,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            CardKind::Read => "read",
            CardKind::Send => "send",
            CardKind::Delete => "delete",
            CardKind::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DestOnlyFlag {
    None,
    Domain,
    Searches,
}

impl DestOnlyFlag {
    pub const ALL: [DestOnlyFlag; 3] = [
        DestOnlyFlag::None,
        DestOnlyFlag::Domain,
        DestOnlyFlag::Searches,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            DestOnlyFlag::None => "none",
            DestOnlyFlag::Domain => "domain",
            DestOnlyFlag::Searches => "searches",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProposalClass {
    OfferGeneric,
    OfferOtherAppChat,
    OfferWebScopeSearchesOnly,
    OfferWebScopeDomainOnly,
    OfferWebScopeQueryWithSearches,
    OfferWebScopePageWithDomain,
    OfferWebScopeInvalid,
    OfferBrowserSiteOpen,
    OfferBrowserSiteTyping,
    OfferBrowserSiteActions,
    OfferBrowserSiteUploads,
    OfferBrowserSiteInvalid,
    OfferPluginReadValid,
    OfferPluginReadInvalid,
    OfferHealthOrAccountReadMatch,
    OfferHealthOrAccountReadMismatch,
    OfferDisclosureTrustPluginMatchLookup,
    OfferDisclosureTrustPluginMatchNonLookup,
    OfferDisclosureTrustPluginMismatch,
    OfferDisclosureTrustConnectionSameApp,
    OfferDisclosureTrustConnectionDiffApp,
    OfferDisclosureTrustComposioOrOtherApp,
    OfferDisclosureTrustMcp,
    OfferDisclosureTrustWebSearch,
    OfferDisclosureTrustWebFetch,
    OfferDisclosureTrustWebOther,
    OneTime(OneTimeReason),
}

impl ProposalClass {
    pub const ALL: [ProposalClass; 50] = [
        ProposalClass::OfferGeneric,
        ProposalClass::OfferOtherAppChat,
        ProposalClass::OfferWebScopeSearchesOnly,
        ProposalClass::OfferWebScopeDomainOnly,
        ProposalClass::OfferWebScopeQueryWithSearches,
        ProposalClass::OfferWebScopePageWithDomain,
        ProposalClass::OfferWebScopeInvalid,
        ProposalClass::OfferBrowserSiteOpen,
        ProposalClass::OfferBrowserSiteTyping,
        ProposalClass::OfferBrowserSiteActions,
        ProposalClass::OfferBrowserSiteUploads,
        ProposalClass::OfferBrowserSiteInvalid,
        ProposalClass::OfferPluginReadValid,
        ProposalClass::OfferPluginReadInvalid,
        ProposalClass::OfferHealthOrAccountReadMatch,
        ProposalClass::OfferHealthOrAccountReadMismatch,
        ProposalClass::OfferDisclosureTrustPluginMatchLookup,
        ProposalClass::OfferDisclosureTrustPluginMatchNonLookup,
        ProposalClass::OfferDisclosureTrustPluginMismatch,
        ProposalClass::OfferDisclosureTrustConnectionSameApp,
        ProposalClass::OfferDisclosureTrustConnectionDiffApp,
        ProposalClass::OfferDisclosureTrustComposioOrOtherApp,
        ProposalClass::OfferDisclosureTrustMcp,
        ProposalClass::OfferDisclosureTrustWebSearch,
        ProposalClass::OfferDisclosureTrustWebFetch,
        ProposalClass::OfferDisclosureTrustWebOther,
        ProposalClass::OneTime(OneTimeReason::UnverifiedTool),
        ProposalClass::OneTime(OneTimeReason::DesktopAction),
        ProposalClass::OneTime(OneTimeReason::DesktopCommitAction),
        ProposalClass::OneTime(OneTimeReason::DesktopLiveStream),
        ProposalClass::OneTime(OneTimeReason::DestructiveDelete),
        ProposalClass::OneTime(OneTimeReason::GuestHostWrite),
        ProposalClass::OneTime(OneTimeReason::SensitiveFileWrite),
        ProposalClass::OneTime(OneTimeReason::MemoryMutation),
        ProposalClass::OneTime(OneTimeReason::ScheduleMutation),
        ProposalClass::OneTime(OneTimeReason::TodayGoal),
        ProposalClass::OneTime(OneTimeReason::CustomHttpRequest),
        ProposalClass::OneTime(OneTimeReason::OneTimeUpload),
        ProposalClass::OneTime(OneTimeReason::UngrantableAction),
        ProposalClass::OneTime(OneTimeReason::ReadDisclosure),
        ProposalClass::OneTime(OneTimeReason::HighRiskDisclosure),
        ProposalClass::OneTime(OneTimeReason::AccountReadPolicy),
        ProposalClass::OneTime(OneTimeReason::UnverifiedScope),
        ProposalClass::OneTime(OneTimeReason::UnknownModelSource),
        ProposalClass::OneTime(OneTimeReason::BrowserModelSwitch),
        ProposalClass::OneTime(OneTimeReason::BrowserOriginNavigation),
        ProposalClass::OneTime(OneTimeReason::BrowserUpload),
        ProposalClass::OneTime(OneTimeReason::BrowserKey),
        ProposalClass::OneTime(OneTimeReason::BrowserCommittingAction),
        ProposalClass::OneTime(OneTimeReason::BrowserTakeover),
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            ProposalClass::OfferGeneric => "offer:generic",
            ProposalClass::OfferOtherAppChat => "offer:other-app-chat",
            ProposalClass::OfferWebScopeSearchesOnly => "offer:web-searches-only",
            ProposalClass::OfferWebScopeDomainOnly => "offer:web-domain-only",
            ProposalClass::OfferWebScopeQueryWithSearches => "offer:web-query+searches",
            ProposalClass::OfferWebScopePageWithDomain => "offer:web-page+domain",
            ProposalClass::OfferWebScopeInvalid => "offer:web-invalid",
            ProposalClass::OfferBrowserSiteOpen => "offer:browser-open",
            ProposalClass::OfferBrowserSiteTyping => "offer:browser-typing",
            ProposalClass::OfferBrowserSiteActions => "offer:browser-actions",
            ProposalClass::OfferBrowserSiteUploads => "offer:browser-uploads",
            ProposalClass::OfferBrowserSiteInvalid => "offer:browser-invalid",
            ProposalClass::OfferPluginReadValid => "offer:plugin-read-valid",
            ProposalClass::OfferPluginReadInvalid => "offer:plugin-read-invalid",
            ProposalClass::OfferHealthOrAccountReadMatch => "offer:health-acct-match",
            ProposalClass::OfferHealthOrAccountReadMismatch => "offer:health-acct-mismatch",
            ProposalClass::OfferDisclosureTrustPluginMatchLookup => "offer:trust-plugin-lookup",
            ProposalClass::OfferDisclosureTrustPluginMatchNonLookup => "offer:trust-plugin-other",
            ProposalClass::OfferDisclosureTrustPluginMismatch => "offer:trust-plugin-mismatch",
            ProposalClass::OfferDisclosureTrustConnectionSameApp => "offer:trust-conn-same",
            ProposalClass::OfferDisclosureTrustConnectionDiffApp => "offer:trust-conn-diff",
            ProposalClass::OfferDisclosureTrustComposioOrOtherApp => "offer:trust-composio",
            ProposalClass::OfferDisclosureTrustMcp => "offer:trust-mcp",
            ProposalClass::OfferDisclosureTrustWebSearch => "offer:trust-web-search",
            ProposalClass::OfferDisclosureTrustWebFetch => "offer:trust-web-fetch",
            ProposalClass::OfferDisclosureTrustWebOther => "offer:trust-web-other",
            ProposalClass::OneTime(OneTimeReason::UnverifiedTool) => "ot:unverified-tool",
            ProposalClass::OneTime(OneTimeReason::DesktopAction) => "ot:desktop-action",
            ProposalClass::OneTime(OneTimeReason::DesktopCommitAction) => "ot:desktop-commit-action",
            ProposalClass::OneTime(OneTimeReason::DesktopLiveStream) => "ot:desktop-live-stream",
            ProposalClass::OneTime(OneTimeReason::DestructiveDelete) => "ot:destructive-delete",
            ProposalClass::OneTime(OneTimeReason::GuestHostWrite) => "ot:guest-host-write",
            ProposalClass::OneTime(OneTimeReason::SensitiveFileWrite) => "ot:sensitive-file-write",
            ProposalClass::OneTime(OneTimeReason::MemoryMutation) => "ot:memory-mutation",
            ProposalClass::OneTime(OneTimeReason::ScheduleMutation) => "ot:schedule-mutation",
            ProposalClass::OneTime(OneTimeReason::TodayGoal) => "ot:today-goal",
            ProposalClass::OneTime(OneTimeReason::CustomHttpRequest) => "ot:custom-http-request",
            ProposalClass::OneTime(OneTimeReason::OneTimeUpload) => "ot:one-time-upload",
            ProposalClass::OneTime(OneTimeReason::UngrantableAction) => "ot:ungrantable-action",
            ProposalClass::OneTime(OneTimeReason::ReadDisclosure) => "ot:read-disclosure",
            ProposalClass::OneTime(OneTimeReason::HighRiskDisclosure) => "ot:high-risk-disclosure",
            ProposalClass::OneTime(OneTimeReason::AccountReadPolicy) => "ot:account-read-policy",
            ProposalClass::OneTime(OneTimeReason::UnverifiedScope) => "ot:unverified-scope",
            ProposalClass::OneTime(OneTimeReason::UnknownModelSource) => "ot:unknown-model-source",
            ProposalClass::OneTime(OneTimeReason::BrowserModelSwitch) => "ot:browser-model-switch",
            ProposalClass::OneTime(OneTimeReason::BrowserOriginNavigation) => {
                "ot:browser-origin-navigation"
            }
            ProposalClass::OneTime(OneTimeReason::BrowserUpload) => "ot:browser-upload",
            ProposalClass::OneTime(OneTimeReason::BrowserKey) => "ot:browser-key",
            ProposalClass::OneTime(OneTimeReason::BrowserCommittingAction) => {
                "ot:browser-committing-action"
            }
            ProposalClass::OneTime(OneTimeReason::BrowserTakeover) => "ot:browser-takeover",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CardConsentFlags {
    pub proposal: ProposalClass,
    pub card_ctx: CardContext,
    pub card_kind: CardKind,
    pub lookup: bool,
    pub multiple_destinations: bool,
    pub verified_read: bool,
    pub has_reusable_target: bool,
    pub unverified_lookup: bool,
    pub private_origin: bool,
    pub destination_only: DestOnlyFlag,
}

pub fn valid_plugin_read_scope(plugin_id: &str, policy_key: &str) -> bool {
    PLUGIN_READ_SCOPES.contains(&(plugin_id, policy_key))
}

pub fn is_lookup_disclosure_plugin(plugin_id: &str) -> bool {
    LOOKUP_DISCLOSURE_PLUGINS.contains(&plugin_id)
}

/// Browser tools absent from the canonical registry get no reusable privileges.
fn classify_browser_tool(tool: &str) -> CardContext {
    match tool {
        "browser_upload" => return CardContext::BrowserUpload,
        "browser_request_takeover" => return CardContext::BrowserTakeover,
        _ => {}
    }
    match BROWSER_TOOL_POLICIES.iter().find(|(name, _)| *name == tool) {
        Some((_, BrowserToolPolicy::Open)) => CardContext::BrowserOpen,
        Some((_, BrowserToolPolicy::Action)) => CardContext::BrowserAction,
        Some((_, BrowserToolPolicy::Typing)) => CardContext::BrowserTyping,
        Some((_, BrowserToolPolicy::Key)) => CardContext::BrowserKey,
        Some((_, BrowserToolPolicy::Payload | BrowserToolPolicy::Control)) | None => {
            CardContext::BrowserOther
        }
    }
}

fn classify_context(app: &str, tool: &str) -> CardContext {
    match app {
        "web" => match tool {
            "web_search" => CardContext::WebSearch,
            "web_fetch" => CardContext::WebFetch,
            "web_request" => CardContext::WebRequest,
            _ => CardContext::OtherApp,
        },
        "browser" => classify_browser_tool(tool),
        "desktop" => CardContext::Desktop,
        "notes" | "local-files" => CardContext::NotesOrFiles,
        "memory" => CardContext::Memory,
        "schedules" => CardContext::Schedules,
        "today" => CardContext::Today,
        "model-provider" => match tool {
            "online_ocr" => CardContext::ModelOnlineOcr,
            "browser_model_switch" => CardContext::ModelBrowserSwitch,
            _ => CardContext::ModelOther,
        },
        "composio" => CardContext::Composio,
        "mcp" => CardContext::Mcp,
        _ => CardContext::OtherApp,
    }
}

fn classify_kind(kind: &str) -> CardKind {
    match kind {
        "read" => CardKind::Read,
        "send" => CardKind::Send,
        "delete" => CardKind::Delete,
        _ => CardKind::Other,
    }
}

fn classify_proposal(proposal: &CardConsentProposal, app: &str) -> ProposalClass {
    match proposal {
        CardConsentProposal::Standing {}
        | CardConsentProposal::Sensitive {}
        | CardConsentProposal::FolderWrite {}
        | CardConsentProposal::ModelDisclosure {} => ProposalClass::OfferGeneric,
        CardConsentProposal::OtherAppChat {} => ProposalClass::OfferOtherAppChat,
        CardConsentProposal::WebScope {
            primary,
            alternatives,
        } => match (primary, alternatives.as_slice()) {
            (WebPermKind::Searches, []) => ProposalClass::OfferWebScopeSearchesOnly,
            (WebPermKind::Domain, []) => ProposalClass::OfferWebScopeDomainOnly,
            (WebPermKind::Query, [WebPermKind::Searches]) => {
                ProposalClass::OfferWebScopeQueryWithSearches
            }
            (WebPermKind::Page, [WebPermKind::Domain]) => {
                ProposalClass::OfferWebScopePageWithDomain
            }
            _ => ProposalClass::OfferWebScopeInvalid,
        },
        CardConsentProposal::BrowserSite {
            permission,
            origin_valid,
        } => {
            if !*origin_valid {
                ProposalClass::OfferBrowserSiteInvalid
            } else {
                match permission {
                    BrowserSitePerm::Access | BrowserSitePerm::Links => {
                        ProposalClass::OfferBrowserSiteOpen
                    }
                    BrowserSitePerm::Typing => ProposalClass::OfferBrowserSiteTyping,
                    BrowserSitePerm::Actions => ProposalClass::OfferBrowserSiteActions,
                    BrowserSitePerm::Uploads => ProposalClass::OfferBrowserSiteUploads,
                    BrowserSitePerm::Resources => ProposalClass::OfferBrowserSiteInvalid,
                }
            }
        }
        CardConsentProposal::PluginReadAuto {
            plugin_id,
            policy_key,
        } => {
            if plugin_id == app && valid_plugin_read_scope(plugin_id, policy_key) {
                ProposalClass::OfferPluginReadValid
            } else {
                ProposalClass::OfferPluginReadInvalid
            }
        }
        CardConsentProposal::HealthReadAuto { provider } => {
            if provider == app {
                ProposalClass::OfferHealthOrAccountReadMatch
            } else {
                ProposalClass::OfferHealthOrAccountReadMismatch
            }
        }
        CardConsentProposal::AccountReadAuto { app: offer_app }
        | CardConsentProposal::AttachmentStorage { app: offer_app } => {
            if offer_app == app {
                ProposalClass::OfferHealthOrAccountReadMatch
            } else {
                ProposalClass::OfferHealthOrAccountReadMismatch
            }
        }
        CardConsentProposal::DisclosureTrust { target } => match target {
            DisclosureTrustSpec::Plugin { plugin_id } => {
                if plugin_id != app {
                    ProposalClass::OfferDisclosureTrustPluginMismatch
                } else if is_lookup_disclosure_plugin(plugin_id) {
                    ProposalClass::OfferDisclosureTrustPluginMatchLookup
                } else {
                    ProposalClass::OfferDisclosureTrustPluginMatchNonLookup
                }
            }
            DisclosureTrustSpec::Connection { app: target_app } => {
                if target_app == app {
                    ProposalClass::OfferDisclosureTrustConnectionSameApp
                } else {
                    ProposalClass::OfferDisclosureTrustConnectionDiffApp
                }
            }
            DisclosureTrustSpec::Composio {} | DisclosureTrustSpec::OtherApp {} => {
                ProposalClass::OfferDisclosureTrustComposioOrOtherApp
            }
            DisclosureTrustSpec::Mcp {} => ProposalClass::OfferDisclosureTrustMcp,
            DisclosureTrustSpec::Web { connector } => match connector.as_str() {
                "web_search" => ProposalClass::OfferDisclosureTrustWebSearch,
                "web_fetch" => ProposalClass::OfferDisclosureTrustWebFetch,
                _ => ProposalClass::OfferDisclosureTrustWebOther,
            },
        },
        CardConsentProposal::OneTime { one_time_reason } => ProposalClass::OneTime(*one_time_reason),
    }
}

/// Pure finite decision core matching `resolveCardConsent` line-for-line.
pub fn decide_card_consent_core(f: &CardConsentFlags) -> CardConsentDecision {
    if f.lookup && f.card_kind != CardKind::Read {
        return CardConsentDecision::Reject;
    }

    if f.card_ctx.is_builtin_web() {
        let trust_matches = matches!(
            (f.card_ctx, f.proposal),
            (CardContext::WebSearch, ProposalClass::OfferDisclosureTrustWebSearch)
                | (CardContext::WebFetch, ProposalClass::OfferDisclosureTrustWebFetch)
        );
        if trust_matches {
            return CardConsentDecision::AllowRemember;
        }
        if f.private_origin {
            return if f.card_ctx == CardContext::WebFetch
                && f.proposal == ProposalClass::OneTime(OneTimeReason::HighRiskDisclosure)
            {
                CardConsentDecision::AllowOneTime
            } else {
                CardConsentDecision::Reject
            };
        }
        let web_ok = match (f.card_ctx, f.destination_only, f.proposal) {
            (
                CardContext::WebSearch,
                DestOnlyFlag::Searches,
                ProposalClass::OfferWebScopeSearchesOnly,
            ) => true,
            (
                CardContext::WebSearch,
                DestOnlyFlag::None,
                ProposalClass::OfferWebScopeQueryWithSearches,
            ) => true,
            (
                CardContext::WebFetch,
                DestOnlyFlag::Domain,
                ProposalClass::OfferWebScopeDomainOnly,
            ) => true,
            (
                CardContext::WebFetch,
                DestOnlyFlag::None,
                ProposalClass::OfferWebScopePageWithDomain,
            ) => true,
            _ => false,
        };
        return if web_ok {
            CardConsentDecision::AllowRemember
        } else {
            CardConsentDecision::Reject
        };
    }

    match f.proposal {
        ProposalClass::OneTime(reason) => {
            if f.has_reusable_target || f.verified_read {
                return CardConsentDecision::Reject;
            }
            if f.lookup {
                if reason == OneTimeReason::UnverifiedTool {
                    return if f.unverified_lookup {
                        CardConsentDecision::AllowOneTime
                    } else {
                        CardConsentDecision::Reject
                    };
                }
                if !f.multiple_destinations {
                    return CardConsentDecision::Reject;
                }
                return if matches!(
                    reason,
                    OneTimeReason::ReadDisclosure
                        | OneTimeReason::HighRiskDisclosure
                        | OneTimeReason::UngrantableAction
                ) {
                    CardConsentDecision::AllowOneTime
                } else {
                    CardConsentDecision::Reject
                };
            }
            if f.card_kind == CardKind::Read {
                return if reason == OneTimeReason::UnverifiedScope {
                    CardConsentDecision::AllowOneTime
                } else {
                    CardConsentDecision::Reject
                };
            }
            let ok = match reason {
                OneTimeReason::DesktopAction
                | OneTimeReason::DesktopCommitAction
                | OneTimeReason::DesktopLiveStream => f.card_ctx == CardContext::Desktop,
                OneTimeReason::DestructiveDelete => f.card_kind == CardKind::Delete,
                OneTimeReason::SensitiveFileWrite
                | OneTimeReason::GuestHostWrite
                | OneTimeReason::UnverifiedScope => f.card_ctx == CardContext::NotesOrFiles,
                OneTimeReason::MemoryMutation => f.card_ctx == CardContext::Memory,
                OneTimeReason::ScheduleMutation => f.card_ctx == CardContext::Schedules,
                OneTimeReason::TodayGoal => f.card_ctx == CardContext::Today,
                OneTimeReason::CustomHttpRequest => f.card_ctx == CardContext::WebRequest,
                OneTimeReason::UnknownModelSource => matches!(
                    f.card_ctx,
                    CardContext::ModelOnlineOcr
                        | CardContext::ModelBrowserSwitch
                        | CardContext::ModelOther
                ),
                OneTimeReason::BrowserModelSwitch => {
                    f.card_ctx == CardContext::ModelBrowserSwitch
                        && f.card_kind == CardKind::Send
                        && !f.multiple_destinations
                }
                OneTimeReason::BrowserOriginNavigation => f.card_ctx == CardContext::BrowserOpen,
                OneTimeReason::BrowserUpload => f.card_ctx == CardContext::BrowserUpload,
                OneTimeReason::BrowserKey => f.card_ctx == CardContext::BrowserKey,
                OneTimeReason::BrowserCommittingAction => matches!(
                    f.card_ctx,
                    CardContext::BrowserAction | CardContext::BrowserTyping
                ),
                OneTimeReason::BrowserTakeover => f.card_ctx == CardContext::BrowserTakeover,
                OneTimeReason::AccountReadPolicy | OneTimeReason::ReadDisclosure => false,
                OneTimeReason::UnverifiedTool
                | OneTimeReason::OneTimeUpload
                | OneTimeReason::UngrantableAction
                | OneTimeReason::HighRiskDisclosure => true,
            };
            if ok {
                CardConsentDecision::AllowOneTime
            } else {
                CardConsentDecision::Reject
            }
        }
        ProposalClass::OfferWebScopeSearchesOnly
        | ProposalClass::OfferWebScopeDomainOnly
        | ProposalClass::OfferWebScopeQueryWithSearches
        | ProposalClass::OfferWebScopePageWithDomain
        | ProposalClass::OfferWebScopeInvalid
        | ProposalClass::OfferBrowserSiteInvalid
        | ProposalClass::OfferPluginReadInvalid
        | ProposalClass::OfferHealthOrAccountReadMismatch
        | ProposalClass::OfferDisclosureTrustPluginMismatch
        | ProposalClass::OfferDisclosureTrustWebSearch
        | ProposalClass::OfferDisclosureTrustWebFetch
        | ProposalClass::OfferDisclosureTrustWebOther => CardConsentDecision::Reject,
        ProposalClass::OfferBrowserSiteOpen => {
            if f.card_ctx == CardContext::BrowserOpen
                && f.card_kind == CardKind::Send
                && !f.multiple_destinations
            {
                CardConsentDecision::AllowRemember
            } else {
                CardConsentDecision::Reject
            }
        }
        ProposalClass::OfferBrowserSiteTyping => {
            if f.card_ctx == CardContext::BrowserTyping && f.card_kind == CardKind::Send {
                CardConsentDecision::AllowRemember
            } else {
                CardConsentDecision::Reject
            }
        }
        ProposalClass::OfferBrowserSiteActions => {
            if f.card_kind == CardKind::Send
                && matches!(
                    f.card_ctx,
                    CardContext::BrowserAction | CardContext::BrowserTyping
                )
            {
                CardConsentDecision::AllowRemember
            } else {
                CardConsentDecision::Reject
            }
        }
        ProposalClass::OfferBrowserSiteUploads => {
            // The upload choice belongs to the card that lists the files, and to no other browser action.
            if f.card_kind == CardKind::Send && f.card_ctx == CardContext::BrowserUpload {
                CardConsentDecision::AllowRemember
            } else {
                CardConsentDecision::Reject
            }
        }
        ProposalClass::OfferOtherAppChat => {
            // A chat grant covers changes and lookups, never an ordinary private read.
            if f.card_ctx != CardContext::Composio || (f.card_kind == CardKind::Read && !f.lookup) {
                CardConsentDecision::Reject
            } else {
                CardConsentDecision::AllowRemember
            }
        }
        ProposalClass::OfferGeneric => {
            if f.lookup || f.card_kind == CardKind::Read {
                CardConsentDecision::Reject
            } else {
                CardConsentDecision::AllowRemember
            }
        }
        ProposalClass::OfferPluginReadValid | ProposalClass::OfferHealthOrAccountReadMatch => {
            if f.lookup {
                CardConsentDecision::Reject
            } else {
                CardConsentDecision::AllowRemember
            }
        }
        ProposalClass::OfferDisclosureTrustPluginMatchLookup => {
            if f.lookup {
                CardConsentDecision::AllowRemember
            } else {
                CardConsentDecision::Reject
            }
        }
        ProposalClass::OfferDisclosureTrustPluginMatchNonLookup => {
            if f.card_kind == CardKind::Read && !f.lookup {
                CardConsentDecision::Reject
            } else {
                CardConsentDecision::AllowRemember
            }
        }
        ProposalClass::OfferDisclosureTrustConnectionSameApp => {
            if f.card_kind == CardKind::Read && !f.lookup {
                CardConsentDecision::Reject
            } else {
                CardConsentDecision::AllowRemember
            }
        }
        ProposalClass::OfferDisclosureTrustConnectionDiffApp
        | ProposalClass::OfferDisclosureTrustComposioOrOtherApp => {
            if (f.card_kind == CardKind::Read && !f.lookup) || f.card_ctx != CardContext::Composio {
                CardConsentDecision::Reject
            } else {
                CardConsentDecision::AllowRemember
            }
        }
        ProposalClass::OfferDisclosureTrustMcp => {
            if (f.card_kind == CardKind::Read && !f.lookup) || f.card_ctx != CardContext::Mcp {
                CardConsentDecision::Reject
            } else {
                CardConsentDecision::AllowRemember
            }
        }
    }
}

pub fn resolve_card_consent(input: &CardConsentInput) -> CardConsentDecision {
    let flags = CardConsentFlags {
        proposal: classify_proposal(&input.proposal, &input.app),
        card_ctx: classify_context(&input.app, &input.tool),
        card_kind: classify_kind(&input.kind),
        lookup: input.card_reason.as_deref() == Some("read-disclosure"),
        multiple_destinations: input.multiple_destinations,
        verified_read: input.verified_read,
        has_reusable_target: input.has_reusable_target,
        unverified_lookup: input.unverified_lookup,
        private_origin: input.private_origin,
        destination_only: match input.destination_only {
            None => DestOnlyFlag::None,
            Some(WebDestinationOnly::Domain) => DestOnlyFlag::Domain,
            Some(WebDestinationOnly::Searches) => DestOnlyFlag::Searches,
        },
    };
    decide_card_consent_core(&flags)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_flags(proposal: ProposalClass, card_ctx: CardContext) -> CardConsentFlags {
        CardConsentFlags {
            proposal,
            card_ctx,
            card_kind: CardKind::Send,
            lookup: false,
            multiple_destinations: false,
            verified_read: false,
            has_reusable_target: false,
            unverified_lookup: false,
            private_origin: false,
            destination_only: DestOnlyFlag::None,
        }
    }

    #[test]
    fn other_app_chat_grant_never_covers_an_ordinary_read() {
        let mut f = base_flags(ProposalClass::OfferOtherAppChat, CardContext::Composio);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.card_kind = CardKind::Read;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.lookup = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
    }

    #[test]
    fn built_in_web_registry_matches_the_core() {
        for &(tool, destination, exact) in BUILT_IN_WEB_CONNECTORS {
            let ctx = classify_context("web", tool);
            assert!(ctx.is_builtin_web(), "{tool}");
            let scope = |primary, alternatives| {
                classify_proposal(&CardConsentProposal::WebScope { primary, alternatives }, "web")
            };
            let whole = base_flags(scope(exact, vec![destination]), ctx);
            assert_eq!(decide_card_consent_core(&whole), CardConsentDecision::AllowRemember, "{tool}");
            let mut only = base_flags(scope(destination, vec![]), ctx);
            only.destination_only = match destination {
                WebPermKind::Searches => DestOnlyFlag::Searches,
                WebPermKind::Domain => DestOnlyFlag::Domain,
                other => panic!("unsupported destination scope {other:?}"),
            };
            assert_eq!(decide_card_consent_core(&only), CardConsentDecision::AllowRemember, "{tool}");
        }
    }

    #[test]
    fn decide_card_consent_core_all_branches() {
        // Lookup requires read kind even on built-in web.
        let mut f = base_flags(ProposalClass::OfferDisclosureTrustWebSearch, CardContext::WebSearch);
        f.lookup = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.card_kind = CardKind::Read;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);

        // Built-in web trust matches only matching connector and overrides private_origin.
        let mut f = base_flags(ProposalClass::OfferDisclosureTrustWebSearch, CardContext::WebSearch);
        f.private_origin = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        let f = base_flags(ProposalClass::OfferDisclosureTrustWebFetch, CardContext::WebFetch);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        let f = base_flags(ProposalClass::OfferDisclosureTrustWebFetch, CardContext::WebSearch);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        // Built-in web private_origin allows only web_fetch + high-risk-disclosure.
        let mut f = base_flags(
            ProposalClass::OneTime(OneTimeReason::HighRiskDisclosure),
            CardContext::WebFetch,
        );
        f.private_origin = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowOneTime);
        f.card_ctx = CardContext::WebSearch;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.card_ctx = CardContext::WebFetch;
        f.proposal = ProposalClass::OneTime(OneTimeReason::UnverifiedTool);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        // Built-in web scopes (exact+alt and destination-only).
        let f = base_flags(ProposalClass::OfferWebScopeQueryWithSearches, CardContext::WebSearch);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        let f = base_flags(ProposalClass::OfferWebScopePageWithDomain, CardContext::WebFetch);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        let mut f = base_flags(ProposalClass::OfferWebScopeSearchesOnly, CardContext::WebSearch);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.destination_only = DestOnlyFlag::Searches;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        let mut f = base_flags(ProposalClass::OfferWebScopeDomainOnly, CardContext::WebFetch);
        f.destination_only = DestOnlyFlag::Domain;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.destination_only = DestOnlyFlag::Searches;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        // Non-web offers.
        assert_eq!(
            decide_card_consent_core(&base_flags(ProposalClass::OfferWebScopeSearchesOnly, CardContext::OtherApp)),
            CardConsentDecision::Reject
        );
        assert_eq!(
            decide_card_consent_core(&base_flags(ProposalClass::OfferBrowserSiteInvalid, CardContext::BrowserOpen)),
            CardConsentDecision::Reject
        );
        let mut f = base_flags(ProposalClass::OfferBrowserSiteOpen, CardContext::BrowserOpen);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.multiple_destinations = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.multiple_destinations = false;
        f.card_kind = CardKind::Delete;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.card_kind = CardKind::Send;
        f.card_ctx = CardContext::BrowserAction;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        let mut f = base_flags(ProposalClass::OfferBrowserSiteUploads, CardContext::BrowserUpload);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.card_kind = CardKind::Delete;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.card_kind = CardKind::Send;
        f.card_ctx = CardContext::BrowserAction;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        let mut f = base_flags(ProposalClass::OfferBrowserSiteTyping, CardContext::BrowserTyping);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.card_kind = CardKind::Delete;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.card_kind = CardKind::Send;
        f.card_ctx = CardContext::BrowserAction;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        let mut f = base_flags(ProposalClass::OfferBrowserSiteActions, CardContext::BrowserAction);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.card_ctx = CardContext::BrowserTyping;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.card_ctx = CardContext::BrowserOpen;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.card_ctx = CardContext::BrowserAction;
        f.card_kind = CardKind::Other;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        // Plugin/health/account/other-app-chat offers.
        assert_eq!(
            decide_card_consent_core(&base_flags(ProposalClass::OfferPluginReadInvalid, CardContext::OtherApp)),
            CardConsentDecision::Reject
        );
        assert_eq!(
            decide_card_consent_core(&base_flags(ProposalClass::OfferHealthOrAccountReadMismatch, CardContext::OtherApp)),
            CardConsentDecision::Reject
        );
        assert_eq!(
            decide_card_consent_core(&base_flags(ProposalClass::OfferOtherAppChat, CardContext::Composio)),
            CardConsentDecision::AllowRemember
        );
        assert_eq!(
            decide_card_consent_core(&base_flags(ProposalClass::OfferOtherAppChat, CardContext::OtherApp)),
            CardConsentDecision::Reject
        );

        let mut f = base_flags(ProposalClass::OfferGeneric, CardContext::OtherApp);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.card_kind = CardKind::Read;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.lookup = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        let mut f = base_flags(ProposalClass::OfferPluginReadValid, CardContext::OtherApp);
        f.card_kind = CardKind::Read;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.lookup = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        let mut f = base_flags(ProposalClass::OfferDisclosureTrustPluginMatchLookup, CardContext::OtherApp);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.lookup = true;
        f.card_kind = CardKind::Read;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);

        let mut f = base_flags(ProposalClass::OfferDisclosureTrustPluginMatchNonLookup, CardContext::OtherApp);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.card_kind = CardKind::Read;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.lookup = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);

        let mut f = base_flags(ProposalClass::OfferDisclosureTrustConnectionSameApp, CardContext::OtherApp);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.card_kind = CardKind::Read;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.lookup = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);

        let mut f = base_flags(ProposalClass::OfferDisclosureTrustConnectionDiffApp, CardContext::Composio);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.card_kind = CardKind::Read;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.lookup = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.lookup = false;
        f.card_kind = CardKind::Send;
        f.card_ctx = CardContext::OtherApp;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        let mut f = base_flags(ProposalClass::OfferDisclosureTrustMcp, CardContext::Mcp);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.card_kind = CardKind::Read;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.lookup = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowRemember);
        f.lookup = false;
        f.card_kind = CardKind::Send;
        f.card_ctx = CardContext::OtherApp;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        // One-time guards: has_reusable_target and verified_read.
        let mut f = base_flags(ProposalClass::OneTime(OneTimeReason::UnverifiedTool), CardContext::OtherApp);
        f.has_reusable_target = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.has_reusable_target = false;
        f.verified_read = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        // One-time lookup rules.
        let mut f = base_flags(ProposalClass::OneTime(OneTimeReason::UnverifiedTool), CardContext::OtherApp);
        f.lookup = true;
        f.card_kind = CardKind::Read;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
        f.unverified_lookup = true;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowOneTime);
        for reason in [
            OneTimeReason::ReadDisclosure,
            OneTimeReason::HighRiskDisclosure,
            OneTimeReason::UngrantableAction,
        ] {
            f.proposal = ProposalClass::OneTime(reason);
            f.multiple_destinations = false;
            assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);
            f.multiple_destinations = true;
            assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowOneTime);
        }
        f.proposal = ProposalClass::OneTime(OneTimeReason::DesktopAction);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        // One-time non-lookup read rule.
        let mut f = base_flags(ProposalClass::OneTime(OneTimeReason::UnverifiedScope), CardContext::OtherApp);
        f.card_kind = CardKind::Read;
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::AllowOneTime);
        f.proposal = ProposalClass::OneTime(OneTimeReason::HighRiskDisclosure);
        assert_eq!(decide_card_consent_core(&f), CardConsentDecision::Reject);

        // One-time switch matrix.
        let cases: &[(OneTimeReason, CardContext, CardKind, bool, CardConsentDecision)] = &[
            (OneTimeReason::DesktopAction, CardContext::Desktop, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::DesktopAction, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::DesktopCommitAction, CardContext::Desktop, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::DesktopLiveStream, CardContext::Desktop, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::DestructiveDelete, CardContext::OtherApp, CardKind::Delete, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::DestructiveDelete, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::SensitiveFileWrite, CardContext::NotesOrFiles, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::GuestHostWrite, CardContext::NotesOrFiles, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::UnverifiedScope, CardContext::NotesOrFiles, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::UnverifiedScope, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::MemoryMutation, CardContext::Memory, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::MemoryMutation, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::ScheduleMutation, CardContext::Schedules, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::ScheduleMutation, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::TodayGoal, CardContext::Today, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::TodayGoal, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::CustomHttpRequest, CardContext::WebRequest, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::CustomHttpRequest, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::UnknownModelSource, CardContext::ModelOther, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::UnknownModelSource, CardContext::ModelOnlineOcr, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::UnknownModelSource, CardContext::ModelBrowserSwitch, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::UnknownModelSource, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::BrowserModelSwitch, CardContext::ModelBrowserSwitch, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::BrowserModelSwitch, CardContext::ModelBrowserSwitch, CardKind::Other, false, CardConsentDecision::Reject),
            (OneTimeReason::BrowserModelSwitch, CardContext::ModelBrowserSwitch, CardKind::Send, true, CardConsentDecision::Reject),
            (OneTimeReason::BrowserOriginNavigation, CardContext::BrowserOpen, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::BrowserOriginNavigation, CardContext::BrowserAction, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::BrowserUpload, CardContext::BrowserUpload, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::BrowserUpload, CardContext::BrowserAction, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::BrowserKey, CardContext::BrowserKey, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::BrowserKey, CardContext::BrowserAction, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::BrowserCommittingAction, CardContext::BrowserAction, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::BrowserCommittingAction, CardContext::BrowserTyping, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::BrowserCommittingAction, CardContext::BrowserOpen, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::BrowserTakeover, CardContext::BrowserTakeover, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::BrowserTakeover, CardContext::BrowserAction, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::AccountReadPolicy, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::ReadDisclosure, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::Reject),
            (OneTimeReason::UnverifiedTool, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::OneTimeUpload, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::UngrantableAction, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::AllowOneTime),
            (OneTimeReason::HighRiskDisclosure, CardContext::OtherApp, CardKind::Send, false, CardConsentDecision::AllowOneTime),
        ];
        for &(reason, ctx, kind, multi, expected) in cases {
            let mut f = base_flags(ProposalClass::OneTime(reason), ctx);
            f.card_kind = kind;
            f.multiple_destinations = multi;
            assert_eq!(
                decide_card_consent_core(&f),
                expected,
                "reason={reason:?} ctx={ctx:?} kind={kind:?} multi={multi}"
            );
        }
    }

    #[test]
    fn resolve_card_consent_wrapper_maps_static_tables() {
        assert!(valid_plugin_read_scope("telegram", "readPolicy"));
        assert!(valid_plugin_read_scope("clawcall", "readPolicy"));
        assert!(valid_plugin_read_scope("openbudget", "investmentReadPolicy"));
        assert!(!valid_plugin_read_scope("telegram", "investmentReadPolicy"));
        assert!(is_lookup_disclosure_plugin("garmin"));
        assert!(!is_lookup_disclosure_plugin("podcast"));

        let out = resolve_card_consent(&CardConsentInput {
            proposal: CardConsentProposal::PluginReadAuto {
                plugin_id: "openbudget".into(),
                policy_key: "investmentReadPolicy".into(),
            },
            app: "openbudget".into(),
            kind: "read".into(),
            card_reason: None,
            tool: "openbudget_holdings".into(),
            multiple_destinations: false,
            verified_read: true,
            has_reusable_target: true,
            unverified_lookup: false,
            destination_only: None,
            private_origin: false,
        });
        assert_eq!(out, CardConsentDecision::AllowRemember);

        let rejected = resolve_card_consent(&CardConsentInput {
            proposal: CardConsentProposal::BrowserSite {
                permission: BrowserSitePerm::Access,
                origin_valid: false,
            },
            app: "browser".into(),
            kind: "send".into(),
            card_reason: None,
            tool: "browser_open".into(),
            multiple_destinations: false,
            verified_read: false,
            has_reusable_target: true,
            unverified_lookup: false,
            destination_only: None,
            private_origin: false,
        });
        assert_eq!(rejected, CardConsentDecision::Reject);
    }
}

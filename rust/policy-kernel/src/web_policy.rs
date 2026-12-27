//! Web policy rule evaluation matching `server/security/web-policy-eval.ts`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WebRuleScope {
    Site,
    Url,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WebRuleAccess {
    Read,
    Write,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WebRuleDecision {
    Allow,
    Deny,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WebRuleInput {
    pub target: String,
    pub scope: WebRuleScope,
    pub access: WebRuleAccess,
    pub decision: WebRuleDecision,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ServiceTargetInput {
    pub app: String,
    pub target: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WebEvalInput {
    pub origin: String,
    pub href: String,
    pub hostname: String,
    pub pathname: String,
    pub method: String,
    pub rules: Vec<WebRuleInput>,
    pub services: Vec<ServiceTargetInput>,
    pub removed: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum WebDenySource {
    Connector,
    UserRule,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "decision", rename_all = "lowercase")]
pub enum WebEvalDecision {
    Allow,
    Review,
    Deny { reason: String, source: WebDenySource },
}

fn is_glob_host_char(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'
}

/// Linear non-backtracking wildcard matcher where `*` matches `[a-z0-9-]*`, case-insensitively.
fn matches_glob_alnum_dash(hostname: &str, pattern: &str) -> bool {
    let h = hostname.as_bytes();
    let p = pattern.as_bytes();
    let mut hi = 0usize;
    let mut pi = 0usize;
    let mut star_pi: Option<usize> = None;
    let mut star_hi = 0usize;

    while hi < h.len() {
        let hc = h[hi].to_ascii_lowercase();
        if pi < p.len() && p[pi] == b'*' {
            star_pi = Some(pi);
            star_hi = hi;
            pi += 1;
        } else if pi < p.len() && p[pi].to_ascii_lowercase() == hc {
            hi += 1;
            pi += 1;
        } else if let Some(sp) = star_pi {
            let skipped = h[star_hi].to_ascii_lowercase();
            if !is_glob_host_char(skipped) {
                return false;
            }
            star_hi += 1;
            hi = star_hi;
            pi = sp + 1;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

pub fn matches_host_pattern(hostname: &str, pattern: &str) -> bool {
    if let Some(rest) = pattern.strip_prefix("*.") {
        return hostname == rest || hostname.ends_with(&pattern[1..]);
    }
    if pattern.contains('*') {
        return matches_glob_alnum_dash(hostname, pattern);
    }
    hostname == pattern
}

pub fn has_tricky_path_encoding_bytes(bytes: &[u8]) -> bool {
    for i in 0..bytes.len() {
        let b = bytes[i];
        if b == b';' {
            return true;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            return true;
        }
        if b == b'%' && i + 2 < bytes.len() {
            let h1 = bytes[i + 1].to_ascii_lowercase();
            let h2 = bytes[i + 2].to_ascii_lowercase();
            // An encoded separator or control character can end a name early on some servers.
            if matches!(
                (h1, h2),
                (b'0' | b'1', _) | (b'2', b'5' | b'e' | b'f') | (b'3', b'b' | b'f') | (b'5', b'c') | (b'7', b'f')
            ) {
                return true;
            }
            // So can a space at either end of a name. One in the middle is an ordinary address.
            if (h1, h2) == (b'2', b'0')
                && (matches!(bytes[..i].last(), None | Some(b'/')) || matches!(bytes.get(i + 3), None | Some(b'/')))
            {
                return true;
            }
        }
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebCoreOutcome {
    ConnectorDeny,
    UserDeny,
    Allow,
    Review,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WebRuleMatch {
    pub target_matches: bool,
    pub is_read: bool,
    pub is_deny: bool,
}

pub fn evaluate_web_decision_core(
    connector_matched: bool,
    request_is_read: bool,
    rules: impl IntoIterator<Item = WebRuleMatch>,
) -> WebCoreOutcome {
    if connector_matched {
        return WebCoreOutcome::ConnectorDeny;
    }
    let mut matched_any = false;
    for rule in rules {
        if rule.is_read != request_is_read || !rule.target_matches {
            continue;
        }
        matched_any = true;
        if rule.is_deny {
            return WebCoreOutcome::UserDeny;
        }
    }
    if matched_any {
        WebCoreOutcome::Allow
    } else {
        WebCoreOutcome::Review
    }
}

fn decode_uri_component(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn fold_lower(s: &str) -> String {
    if s.is_ascii() {
        s.to_ascii_lowercase()
    } else {
        s.to_lowercase()
    }
}

pub fn matches_service(hostname: &str, pathname: &str, target: &str) -> bool {
    let mut iter = target.split('/');
    let host = iter.next().unwrap_or("");
    if !matches_host_pattern(hostname, host) {
        return false;
    }
    let parts: Vec<&str> = iter.collect();
    if parts.is_empty() {
        return true;
    }
    if has_tricky_path_encoding_bytes(pathname.as_bytes()) {
        return true;
    }
    let decoded = match decode_uri_component(pathname) {
        Some(s) => fold_lower(&s),
        None => return true,
    };
    let segments: Vec<&str> = decoded.split('/').filter(|s| !s.is_empty()).collect();
    if parts[0] == "**" {
        let target_seg = fold_lower(parts.get(1).copied().unwrap_or(""));
        return segments.iter().any(|segment| {
            let before_paren = segment.split('(').next().unwrap_or("");
            before_paren.split('.').last().unwrap_or("") == target_seg
        });
    }
    let parts_lower: Vec<String> = parts.iter().map(|p| fold_lower(p)).collect();
    let matches_prefix = |segs: &[&str]| -> bool {
        segs.len() >= parts_lower.len()
            && parts_lower.iter().enumerate().all(|(i, p)| segs[i] == p)
    };
    if matches_prefix(&segments) {
        return true;
    }
    let mut stripped: &[&str] = &segments;
    if stripped.len() >= 2 && stripped[0] == "a" && !stripped[1].is_empty() {
        stripped = &stripped[2..];
    }
    if stripped.len() >= 2
        && stripped[0] == "u"
        && !stripped[1].is_empty()
        && stripped[1].bytes().all(|b| b.is_ascii_digit())
    {
        stripped = &stripped[2..];
    }
    stripped.len() != segments.len() && matches_prefix(stripped)
}

pub fn evaluate_web_rules(input: &WebEvalInput) -> WebEvalDecision {
    let connector = input.services.iter().find(|service| {
        let removed_match = input.removed.iter().any(|item| {
            item.strip_prefix(service.app.as_str())
                .and_then(|rest| rest.strip_prefix(':'))
                == Some(service.target.as_str())
        });
        !removed_match && matches_service(&input.hostname, &input.pathname, &service.target)
    });

    let request_is_read = input.method == "GET" || input.method == "HEAD";
    // Leave matching lazy so connector denials skip user rules entirely.
    let rule_matches = input
        .rules
        .iter()
        .map(|rule| {
            let expected_target = match rule.scope {
                WebRuleScope::Site => &input.origin,
                WebRuleScope::Url => &input.href,
            };
            WebRuleMatch {
                target_matches: &rule.target == expected_target,
                is_read: rule.access == WebRuleAccess::Read,
                is_deny: rule.decision == WebRuleDecision::Deny,
            }
        });

    match evaluate_web_decision_core(connector.is_some(), request_is_read, rule_matches) {
        WebCoreOutcome::ConnectorDeny => WebEvalDecision::Deny {
            reason: ["Use the ", connector.map_or("configured", |s| &s.name), " connector for this destination."].concat(),
            source: WebDenySource::Connector,
        },
        WebCoreOutcome::UserDeny => WebEvalDecision::Deny {
            reason: "Web Policies blocks this destination.".to_string(),
            source: WebDenySource::UserRule,
        },
        WebCoreOutcome::Allow => WebEvalDecision::Allow,
        WebCoreOutcome::Review => WebEvalDecision::Review,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_globs_and_service_paths() {
        assert!(matches_host_pattern("p12-mailws.icloud.com", "p*-mailws.icloud.com"));
        assert!(!matches_host_pattern("p12.evil-mailws.icloud.com", "p*-mailws.icloud.com"));
        assert!(matches_host_pattern("example.test", "*.example.test"));
        assert!(matches_host_pattern("sub.example.test", "*.example.test"));
        assert!(!matches_host_pattern("bad-example.test", "*.example.test"));

        assert!(matches_service("docs.example.test", "/u/0/document/d/1", "docs.example.test/document"));
        assert!(matches_service("docs.example.test", "/a/example.test/document", "docs.example.test/document"));
        assert!(matches_service("docs.example.test", "/safe/%2e/document", "docs.example.test/document"));
        assert!(matches_service("graph.example.test", "/v1.0/me/mailFolders('inbox')/messages", "graph.example.test/**/messages"));
    }

    #[test]
    fn web_decision_core_rules() {
        let allow_read = WebRuleMatch { target_matches: true, is_read: true, is_deny: false };
        let deny_read = WebRuleMatch { target_matches: true, is_read: true, is_deny: true };
        let allow_write = WebRuleMatch { target_matches: true, is_read: false, is_deny: false };
        let wrong_target = WebRuleMatch { target_matches: false, is_read: true, is_deny: true };

        assert_eq!(
            evaluate_web_decision_core(true, true, [allow_read]),
            WebCoreOutcome::ConnectorDeny
        );
        assert_eq!(
            evaluate_web_decision_core(true, false, [deny_read]),
            WebCoreOutcome::ConnectorDeny
        );
        assert_eq!(
            evaluate_web_decision_core(false, true, [allow_read, deny_read]),
            WebCoreOutcome::UserDeny
        );
        assert_eq!(
            evaluate_web_decision_core(false, true, [deny_read, allow_read]),
            WebCoreOutcome::UserDeny
        );
        assert_eq!(
            evaluate_web_decision_core(false, true, [allow_write, wrong_target]),
            WebCoreOutcome::Review
        );
        assert_eq!(
            evaluate_web_decision_core(false, true, []),
            WebCoreOutcome::Review
        );
        assert_eq!(
            evaluate_web_decision_core(false, true, [allow_read]),
            WebCoreOutcome::Allow
        );
        assert_eq!(
            evaluate_web_decision_core(false, false, [allow_write]),
            WebCoreOutcome::Allow
        );

        for tricky in [
            "/a;b",
            "/a//b",
            "/%25",
            "/%2e",
            "/%2E",
            "/%2f",
            "/%3f",
            "/%5c",
            "/%3b",
            "/%3B",
            "/a%00b",
            "/a%09b",
            "/a%1fb",
            "/a%7Fb",
            "//",
            "%20a",
            "/%20a",
            "/a%20",
            "/a%20/b",
        ] {
            assert!(has_tricky_path_encoding_bytes(tricky.as_bytes()), "{tricky}");
        }
        for clean in ["/", "/a/b/", "/a%20b", "/a%20b/c", "/%2", "/%2g", "/%3e", "/%5d", "/%7e", ""] {
            assert!(!has_tricky_path_encoding_bytes(clean.as_bytes()), "{clean}");
        }
    }
}

//! Web policy rule evaluation matching `server/security/web-policy-eval.ts`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct WebRuleInput {
    pub target: String,
    pub scope: String,
    pub access: String,
    pub decision: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct ServiceTargetInput {
    pub app: String,
    pub target: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "decision", rename_all = "lowercase")]
pub enum WebEvalDecision {
    Allow,
    Review,
    Deny { reason: String, source: String },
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
    let mut i = 0usize;
    while i < bytes.len() {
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
            if matches!((h1, h2), (b'2', b'5' | b'e' | b'f') | (b'3', b'f') | (b'5', b'c')) {
                return true;
            }
        }
        i += 1;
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
    rules: &[WebRuleMatch],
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
    let parts: Vec<&str> = iter.collect();
    if !matches_host_pattern(hostname, host) {
        return false;
    }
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
    for service in &input.services {
        let removed_match = input.removed.iter().any(|item| {
            item.strip_prefix(service.app.as_str())
                .and_then(|rest| rest.strip_prefix(':'))
                == Some(service.target.as_str())
        });
        if removed_match {
            continue;
        }
        if matches_service(&input.hostname, &input.pathname, &service.target) {
            return WebEvalDecision::Deny {
                reason: ["Use the ", &service.name, " connector for this destination."].concat(),
                source: "connector".to_string(),
            };
        }
    }

    let request_is_read = input.method == "GET" || input.method == "HEAD";
    let rule_matches: Vec<WebRuleMatch> = input
        .rules
        .iter()
        .filter(|rule| rule.access == "read" || rule.access == "write")
        .map(|rule| {
            let expected_target = if rule.scope == "site" {
                &input.origin
            } else {
                &input.href
            };
            WebRuleMatch {
                target_matches: &rule.target == expected_target,
                is_read: rule.access == "read",
                is_deny: rule.decision == "deny",
            }
        })
        .collect();

    match evaluate_web_decision_core(false, request_is_read, &rule_matches) {
        WebCoreOutcome::ConnectorDeny => WebEvalDecision::Deny {
            reason: "Use the configured connector for this destination.".to_string(),
            source: "connector".to_string(),
        },
        WebCoreOutcome::UserDeny => WebEvalDecision::Deny {
            reason: "Web Policies blocks this destination.".to_string(),
            source: "user-rule".to_string(),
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
}

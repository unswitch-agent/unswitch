//! Pure path, secret-file, auto-run/script, and host-write rules matching `server/files/rules.mjs`.

use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use unicode_normalization::UnicodeNormalization;

include!("host_rules.generated.rs");

pub fn has_unsafe_path_chars(p: &str) -> bool {
    p.chars().any(is_unsafe_path_char)
}

fn path_parts(p: &str, is_win32: bool) -> impl DoubleEndedIterator<Item = &str> {
    p.split(move |c| c == '/' || (is_win32 && c == '\\'))
        .filter(|s| !s.is_empty())
}

pub fn fold_name(name: &str) -> Cow<'_, str> {
    // Ordinary lower-case ASCII filenames can borrow the input without allocating.
    if name.bytes().all(|b| b.is_ascii() && !b.is_ascii_control()) {
        return if name.bytes().any(|b| b.is_ascii_uppercase()) {
            Cow::Owned(name.to_ascii_lowercase())
        } else {
            Cow::Borrowed(name)
        };
    }
    let s1: String = name.nfkc().filter(|&ch| !is_unsafe_path_char(ch)).collect();
    let s2 = s1.to_lowercase().to_uppercase().to_lowercase();
    Cow::Owned(s2.nfkc().collect())
}

pub fn folded_segments(p: &str, is_win32: bool) -> Vec<Cow<'_, str>> {
    path_parts(p, is_win32).map(fold_name).collect()
}

fn strip_one_backup_suffix(s: &str) -> &str {
    if let Some(stem) = s.strip_suffix('~') {
        return stem;
    }
    for ext in SECRET_BACKUP_EXTENSIONS {
        if let Some(rest) = s.strip_suffix(ext) {
            if let Some(stem) = rest.strip_suffix('.') {
                return stem;
            }
        }
    }
    if let Some(stem) = s.strip_suffix(" copy") {
        return stem;
    }
    // Check ` copy <digits>`, ` (<digits>)`, or ` <digits>`.
    let trimmed_digits = s.trim_end_matches(|c: char| c.is_ascii_digit());
    if trimmed_digits.len() < s.len() {
        if let Some(stem) = trimmed_digits.strip_suffix(" copy ") {
            return stem;
        }
        if let Some(stem) = trimmed_digits.strip_suffix(' ') {
            return stem;
        }
    }
    if let Some(without_paren) = s.strip_suffix(')') {
        let before_digits = without_paren.trim_end_matches(|c: char| c.is_ascii_digit());
        if before_digits.len() < without_paren.len() {
            if let Some(stem) = before_paren_prefix(before_digits) {
                return stem;
            }
        }
    }
    s
}

fn before_paren_prefix(s: &str) -> Option<&str> {
    s.strip_suffix(" (")
}

fn strip_backup_suffixes(name: &str) -> &str {
    let mut cur = name;
    for _ in 0..4 {
        let next = strip_one_backup_suffix(cur);
        if next.len() == cur.len() {
            break;
        }
        cur = next;
    }
    cur
}

fn contains_path(segments: &[Cow<'_, str>], patterns: &[&[&str]]) -> bool {
    patterns.iter().any(|pattern| {
        segments
            .windows(pattern.len())
            .any(|window| window == *pattern)
    })
}

fn matches_nested_file(segments: &[Cow<'_, str>], stripped: &str) -> bool {
    let directories = &segments[..segments.len() - 1];
    SECRET_NESTED_FILES.iter().any(|&(parents, file)| {
        stripped == file
            && directories.len() >= parents.len()
            && directories
                .iter()
                .rev()
                .zip(parents.iter().rev())
                .all(|(segment, &parent)| parent == "*" || segment == parent)
    })
}

pub(crate) fn matches_env_file_bytes(bytes: &[u8]) -> bool {
    if bytes.len() >= 6 && &bytes[..6] == b".envrc" && (bytes.len() == 6 || bytes[6] == b'.') {
        return true;
    }
    if bytes.len() < 4 {
        return false;
    }
    for i in 0..=bytes.len() - 4 {
        if &bytes[i..i + 4] == b".env" {
            let after = i + 4;
            if after == bytes.len() || matches!(bytes[after], b'.' | b'_' | b'~' | b'-') {
                return true;
            }
        }
    }
    false
}

fn matches_env_file(name: &str) -> bool {
    matches_env_file_bytes(name.as_bytes())
}

fn matches_wireguard_conf(name: &str) -> bool {
    if let Some(rest) = name.strip_prefix("wg") {
        if let Some(digits) = rest.strip_suffix(".conf") {
            return digits.bytes().all(|b| b.is_ascii_digit());
        }
    }
    false
}

fn matches_private_key_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("id_") else {
        return false;
    };
    for &alg in PRIVATE_KEY_ALGORITHMS {
        if let Some(after) = rest.strip_prefix(alg) {
            if after.is_empty() || matches!(after.as_bytes()[0], b'.' | b'~' | b'_' | b'-') {
                return true;
            }
        }
    }
    // `.*_sk([.~_-].*)?$`
    let mut search_from = 0usize;
    while let Some(pos) = rest[search_from..].find("_sk") {
        let after = &rest[search_from + pos + 3..];
        if after.is_empty() || matches!(after.as_bytes()[0], b'.' | b'~' | b'_' | b'-') {
            return true;
        }
        search_from += pos + 1;
    }
    false
}

fn matches_any_sk_name(name: &str) -> bool {
    // `/^[^/]+_sk([.~_-].*)?$/`
    let mut search_from = 0usize;
    while let Some(pos) = name[search_from..].find("_sk") {
        let idx = search_from + pos;
        if idx > 0 && !name[..idx].contains('/') {
            let after = &name[idx + 3..];
            if after.is_empty() || matches!(after.as_bytes()[0], b'.' | b'~' | b'_' | b'-') {
                return true;
            }
        }
        search_from = idx + 1;
    }
    false
}

fn matches_secret_key_with_suffix(name: &str) -> bool {
    // `/\.(?:key|pem|p12|pfx|ppk|p8|jks|jceks|der)(?:[.~_-].*)$/i`
    let mut idx = 0usize;
    while let Some(dot) = name[idx..].find('.') {
        let after_dot = &name[idx + dot + 1..];
        for ext in SECRET_KEY_SUFFIX_EXTENSIONS {
            if let Some(after_ext) = after_dot.strip_prefix(ext) {
                if !after_ext.is_empty()
                    && matches!(after_ext.as_bytes()[0], b'.' | b'~' | b'_' | b'-')
                {
                    return true;
                }
            }
        }
        idx += dot + 1;
    }
    false
}

fn matches_secret_ext(name: &str) -> bool {
    if let Some((_, ext)) = name.rsplit_once('.') {
        return SECRET_EXTENSIONS.contains(&ext);
    }
    false
}

fn matches_secret_json(name: &str) -> bool {
    if SECRET_JSON_EXACT_SUFFIXES
        .iter()
        .any(|suffix| name.ends_with(suffix))
    {
        return true;
    }
    let Some(stem) = name.strip_suffix(".json") else {
        return false;
    };
    SECRET_JSON_PREFIXES
        .iter()
        .any(|prefix| stem.starts_with(prefix))
        || SECRET_JSON_FRAGMENTS
            .iter()
            .any(|fragment| stem.contains(fragment))
}

pub fn is_secret_file_pure(target: &str, is_win32: bool, inside_git_storage: bool) -> bool {
    has_unsafe_path_chars(target)
        || is_secret_path(&folded_segments(target, is_win32), inside_git_storage)
}

fn is_secret_path(segments: &[Cow<'_, str>], inside_git_storage: bool) -> bool {
    let Some(base) = segments.last().map(AsRef::as_ref) else {
        return false;
    };
    let stripped = strip_backup_suffixes(base);
    let is_backup = stripped != base;

    if segments
        .iter()
        .any(|segment| SECRET_DIRS.contains(&segment.as_ref()))
        || contains_path(segments, SECRET_NESTED_DIRS)
    {
        return true;
    }
    if SECRET_GIT_BASENAMES.contains(&stripped)
        && (inside_git_storage
            || segments[..segments.len() - 1]
                .iter()
                .any(|s| s.ends_with(".git")))
    {
        return true;
    }
    if matches_nested_file(segments, stripped) {
        return true;
    }
    if (matches_env_file(base) || (is_backup && matches_env_file(stripped)))
        && !SAFE_ENV_TEMPLATES.contains(&base)
    {
        return true;
    }
    if SECRET_PREFIX_BASENAMES
        .iter()
        .any(|prefix| stripped.starts_with(prefix))
    {
        return true;
    }
    if SECRET_BASENAMES.contains(&base) || (is_backup && SECRET_BASENAMES.contains(&stripped)) {
        return true;
    }
    if matches_wireguard_conf(stripped) {
        return true;
    }
    if (matches_private_key_name(base) || (is_backup && matches_private_key_name(stripped)))
        && !base.ends_with(".pub")
        && !stripped.ends_with(".pub")
    {
        return true;
    }
    if (matches_any_sk_name(base) || (is_backup && matches_any_sk_name(stripped)))
        && !base.ends_with(".pub")
        && !stripped.ends_with(".pub")
    {
        return true;
    }
    if matches_secret_key_with_suffix(stripped) {
        return true;
    }
    if matches_secret_ext(base) || (is_backup && matches_secret_ext(stripped)) {
        return true;
    }
    if matches_secret_json(base) || (is_backup && matches_secret_json(stripped)) {
        return true;
    }
    false
}

fn is_requirements_or_constraints_txt(base: &str) -> bool {
    let Some(stem) = base.strip_suffix(".txt") else {
        return false;
    };
    for kw in ["requirements", "constraints"] {
        let mut idx = 0usize;
        while let Some(pos) = stem[idx..].find(kw) {
            let start = idx + pos;
            let before_ok = start == 0 || matches!(stem.as_bytes()[start - 1], b'-' | b'_' | b'.');
            let end = start + kw.len();
            let after_ok = end == stem.len() || matches!(stem.as_bytes()[end], b'-' | b'_' | b'.');
            if before_ok && after_ok {
                return true;
            }
            idx = start + 1;
        }
    }
    false
}

fn is_dotted_suffix_segments(s: &str) -> bool {
    if s.is_empty() {
        return true;
    }
    let Some(rest) = s.strip_prefix('.') else {
        return false;
    };
    rest.split('.').all(|part| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    })
}

fn matches_agent_notes(base: &str) -> bool {
    let Some(stem) = base.strip_suffix(".md") else {
        return false;
    };
    for &p in AGENT_NOTE_PREFIXES {
        if let Some(rest) = stem.strip_prefix(p) {
            if is_dotted_suffix_segments(rest) {
                return true;
            }
        }
    }
    false
}

fn matches_compose(base: &str) -> bool {
    let stem = if let Some(s) = base.strip_suffix(".yml") {
        s
    } else if let Some(s) = base.strip_suffix(".yaml") {
        s
    } else {
        return false;
    };
    let rest = stem.strip_prefix("docker-").unwrap_or(stem);
    if let Some(after) = rest.strip_prefix("compose") {
        return is_dotted_suffix_segments(after);
    }
    false
}

fn matches_containerfile(base: &str) -> bool {
    for prefix in ["dockerfile.", "containerfile."] {
        if let Some(after) = base.strip_prefix(prefix) {
            return !after.is_empty()
                && after.bytes().all(|b| {
                    b.is_ascii_lowercase()
                        || b.is_ascii_digit()
                        || b == b'.'
                        || b == b'_'
                        || b == b'-'
                });
        }
    }
    false
}

fn matches_tool_config(base: &str) -> bool {
    for &tool in TOOL_CONFIG_NAMES {
        if let Some(after_tool) = base.strip_prefix(tool) {
            if let Some(ext) = after_tool.strip_prefix(".config.") {
                return !ext.is_empty()
                    && ext
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
            }
        }
    }
    false
}

pub(crate) fn last_dot_ext(bytes: &[u8]) -> Option<&[u8]> {
    let mut dot: Option<usize> = None;
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'.' {
            dot = Some(i);
        }
    }
    dot.map(|i| &bytes[i + 1..])
}

fn matches_script_ext(base: &str) -> bool {
    let Some(ext) = last_dot_ext(base.as_bytes()) else {
        return false;
    };
    SCRIPT_EXTENSIONS.iter().any(|s| s.as_bytes() == ext)
}

fn is_bundle_dir(seg: &str) -> bool {
    seg.rsplit_once('.')
        .is_some_and(|(_, ext)| BUNDLE_EXTENSIONS.contains(&ext))
}

pub fn is_auto_run_or_script(target: &str, is_win32: bool) -> bool {
    has_unsafe_path_chars(target) || is_auto_run_path(&folded_segments(target, is_win32))
}

fn is_auto_run_path(segments: &[Cow<'_, str>]) -> bool {
    let base = segments.last().map(AsRef::as_ref).unwrap_or("");
    if base == "activate" && segments.len() >= 2 && segments[segments.len() - 2] == "bin" {
        return true;
    }
    if is_requirements_or_constraints_txt(base) || AUTO_RUN_BASENAMES.contains(&base) {
        return true;
    }
    if matches_agent_notes(base) || matches_compose(base) || matches_containerfile(base) {
        return true;
    }
    if segments.len() > 1 && segments[segments.len() - 2] == "hooks" {
        let hook_name = base.strip_suffix(".sample").unwrap_or(base);
        if GIT_HOOKS.contains(&hook_name) {
            return true;
        }
    }
    if matches_tool_config(base) || matches_script_ext(base) {
        return true;
    }
    if segments.iter().any(|s| AUTO_RUN_DIRS.contains(&s.as_ref())) {
        return true;
    }
    contains_path(segments, AUTO_RUN_NESTED_PATHS)
        || segments[..segments.len().saturating_sub(1)]
            .iter()
            .any(|s| is_bundle_dir(s))
}

fn is_windows_reserved(seg: &str) -> bool {
    let stem = seg.split('.').next().unwrap_or("");
    WINDOWS_RESERVED_STEMS.contains(&stem)
}

fn is_drive_prefix(seg: &str) -> bool {
    let b = seg.as_bytes();
    b.len() == 2 && b[0].is_ascii_lowercase() && b[1] == b':'
}

fn path_ext_lower(seg: &str) -> &str {
    // Matches `path.extname(seg).slice(1)`: leading-dot filenames without another dot have no extension.
    match seg.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => ext,
        _ => "",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FolderGrantMode {
    Read,
    Write,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostWritePolicy {
    Ask,
    Never,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HostWriteInput {
    pub target: String,
    pub relative_name: String,
    pub is_win32: bool,
    pub grant_mode: FolderGrantMode,
    pub write_policy: Option<HostWritePolicy>,
    pub allow_untrusted_updates: bool,
    pub operation: HostWriteOp,
    pub directory: bool,
    pub empty: bool,
    pub existing_mode: u32,
    pub notes: bool,
    pub allow_office_binary: bool,
    pub source_path: Option<String>,
    pub external_untrusted_read: bool,
    pub existing_target: bool,
    pub inside_git_storage: bool,
    pub has_content: bool,
    pub note_content_safe: bool,
    pub has_active_or_remote_markup: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "lowercase")]
pub enum HostWriteDecision {
    Allow,
    Ask,
    Refuse { reason: String },
}

fn sandbox_only() -> HostWriteDecision {
    HostWriteDecision::Refuse {
        reason: "This kind of file can only be changed inside the code sandbox.".to_string(),
    }
}

/// `decideHostWrite` replaces this text with what the inspector found.
fn unsafe_office() -> HostWriteDecision {
    HostWriteDecision::Refuse {
        reason: "This Office file could not be checked, so it was not saved.".to_string(),
    }
}

fn office_tool_only() -> HostWriteDecision {
    HostWriteDecision::Refuse {
        reason: "Use files_save_artifact with a PDF or Office file from this chat.".to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostWriteOp {
    Write,
    Rename,
    Delete,
    Mkdir,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostWriteCoreOutcome {
    Allow,
    Ask,
    RefuseReadOnly,
    RefuseSandboxOnly,
    RefuseOfficeToolOnly,
    RefuseNonEmptyDir,
    RefuseUnsafeNote,
    RefuseUnsafeOffice,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostWriteFlags {
    pub grant_is_write: bool,
    pub write_policy_is_never: bool,
    pub allow_untrusted_updates: bool,
    pub op: HostWriteOp,
    pub directory: bool,
    pub empty: bool,
    pub existing_is_executable: bool,
    pub notes: bool,
    pub allow_office_binary: bool,
    pub ext_allowed: bool,
    pub ext_is_office_binary: bool,
    pub rename_changes_ext_to_office: bool,
    pub ext_is_text_markup: bool,
    pub has_unsafe_or_blocked_path: bool,
    pub dir_ends_with_git: bool,
    pub has_content: bool,
    pub note_content_safe: bool,
    pub has_active_or_remote_markup: bool,
    pub external_untrusted_read: bool,
    pub existing_target: bool,
}

pub fn decide_host_write_policy_core(f: &HostWriteFlags) -> HostWriteCoreOutcome {
    if !f.grant_is_write {
        return HostWriteCoreOutcome::RefuseReadOnly;
    }
    if f.has_unsafe_or_blocked_path {
        return HostWriteCoreOutcome::RefuseSandboxOnly;
    }
    let mut force_ask = false;
    if f.directory {
        if f.dir_ends_with_git {
            return HostWriteCoreOutcome::RefuseSandboxOnly;
        }
        if f.op != HostWriteOp::Mkdir && !f.empty {
            return HostWriteCoreOutcome::RefuseNonEmptyDir;
        }
    } else {
        if f.existing_is_executable || !f.ext_allowed {
            return HostWriteCoreOutcome::RefuseSandboxOnly;
        }
        if f.op == HostWriteOp::Write && !f.allow_office_binary && f.ext_is_office_binary {
            return HostWriteCoreOutcome::RefuseOfficeToolOnly;
        }
        if f.op == HostWriteOp::Rename && f.rename_changes_ext_to_office {
            return HostWriteCoreOutcome::RefuseOfficeToolOnly;
        }
        if f.has_content && !f.note_content_safe {
            if f.notes {
                return HostWriteCoreOutcome::RefuseUnsafeNote;
            }
            // Outside Notes, the flag carries the result of inspecting an Office file.
            if f.ext_is_office_binary {
                return HostWriteCoreOutcome::RefuseUnsafeOffice;
            }
        }
        if !f.notes && f.has_content && f.ext_is_text_markup && f.has_active_or_remote_markup {
            force_ask = true;
        }
    }
    if f.external_untrusted_read
        && (f.op == HostWriteOp::Delete
            || f.op == HostWriteOp::Rename
            || (f.op == HostWriteOp::Write && f.existing_target && !f.allow_untrusted_updates))
    {
        force_ask = true;
    }
    if f.write_policy_is_never && !force_ask {
        HostWriteCoreOutcome::Allow
    } else {
        HostWriteCoreOutcome::Ask
    }
}

pub fn decide_host_write_core(input: &HostWriteInput) -> HostWriteDecision {
    if input.grant_mode != FolderGrantMode::Write {
        return HostWriteDecision::Refuse {
            reason: "This folder is shared for reading only.".to_string(),
        };
    }

    if has_unsafe_path_chars(&input.target) || has_unsafe_path_chars(&input.relative_name) {
        return sandbox_only();
    }

    // Fold each path once. All path predicates inspect the same segments.
    let target_segments = folded_segments(&input.target, input.is_win32);
    let relative_segments = (input.relative_name != input.target)
        .then(|| folded_segments(&input.relative_name, input.is_win32));
    let segments = relative_segments.as_deref().unwrap_or(&target_segments);
    let bad_segment = segments.iter().enumerate().any(|(i, s)| {
        s.starts_with('.')
            || s.ends_with('.')
            || s.ends_with(' ')
            || is_windows_reserved(s)
            || (s.contains(':') && !(i == 0 && is_drive_prefix(s)))
            || is_bundle_dir(s)
    });

    let in_git_folder = input.inside_git_storage
        || target_segments.iter().any(|s| s == ".git")
        || target_segments[..target_segments.len().saturating_sub(1)]
            .iter()
            .any(|s| s.ends_with(".git"));

    let has_unsafe_or_blocked_path = segments.is_empty()
        || bad_segment
        || in_git_folder
        || is_auto_run_path(&target_segments)
        || (relative_segments.is_some() && is_auto_run_path(segments))
        || is_secret_path(&target_segments, input.inside_git_storage);

    let last = segments.last().map(AsRef::as_ref).unwrap_or("");
    let ext = path_ext_lower(last);
    let allowed_types = if input.notes {
        NOTE_FILE_TYPES
    } else {
        HOST_WRITE_TYPES
    };
    let ext_is_office_binary = OFFICE_BINARY_TYPES.contains(&ext);
    let rename_changes_ext_to_office = ext_is_office_binary
        && input.operation == HostWriteOp::Rename
        && input.source_path.as_deref().is_some_and(|src| {
            let base = path_parts(src, input.is_win32).next_back().unwrap_or("");
            path_ext_lower(&fold_name(base)) != ext
        });

    let flags = HostWriteFlags {
        grant_is_write: true,
        write_policy_is_never: input.write_policy == Some(HostWritePolicy::Never),
        allow_untrusted_updates: input.allow_untrusted_updates,
        op: input.operation,
        directory: input.directory,
        empty: input.empty,
        existing_is_executable: (input.existing_mode & 0o111) != 0,
        notes: input.notes,
        allow_office_binary: input.allow_office_binary,
        ext_allowed: allowed_types.contains(&ext),
        ext_is_office_binary,
        rename_changes_ext_to_office,
        ext_is_text_markup: TEXT_MARKUP_TYPES.contains(&ext),
        has_unsafe_or_blocked_path,
        dir_ends_with_git: last.ends_with(".git"),
        has_content: input.has_content,
        note_content_safe: input.note_content_safe,
        has_active_or_remote_markup: input.has_active_or_remote_markup,
        external_untrusted_read: input.external_untrusted_read,
        existing_target: input.existing_target,
    };

    match decide_host_write_policy_core(&flags) {
        HostWriteCoreOutcome::Allow => HostWriteDecision::Allow,
        HostWriteCoreOutcome::Ask => HostWriteDecision::Ask,
        HostWriteCoreOutcome::RefuseReadOnly => HostWriteDecision::Refuse {
            reason: "This folder is shared for reading only.".to_string(),
        },
        HostWriteCoreOutcome::RefuseSandboxOnly => sandbox_only(),
        HostWriteCoreOutcome::RefuseOfficeToolOnly => office_tool_only(),
        HostWriteCoreOutcome::RefuseNonEmptyDir => HostWriteDecision::Refuse {
            reason: "Only empty folders can be moved or deleted.".to_string(),
        },
        HostWriteCoreOutcome::RefuseUnsafeNote => HostWriteDecision::Refuse {
            reason: "Notes can contain supported documents, images and plain text. Executable content is refused.".to_string(),
        },
        HostWriteCoreOutcome::RefuseUnsafeOffice => unsafe_office(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_and_autorun_rules() {
        assert!(is_secret_file_pure("/tmp/shared/.env", false, false));
        assert!(!is_secret_file_pure(
            "/tmp/shared/.env.example",
            false,
            false
        ));
        assert!(is_secret_file_pure(
            "/tmp/shared/.env.example.bak",
            false,
            false
        ));
        assert!(is_secret_file_pure("/tmp/shared/id_rsa", false, false));
        assert!(!is_secret_file_pure("/tmp/shared/id_rsa.pub", false, false));
        assert!(is_secret_file_pure(
            "/tmp/shared/service-account-prod.json",
            false,
            false
        ));
        assert!(is_auto_run_or_script("/tmp/shared/CLAUDE.local.md", false));
        assert!(is_auto_run_or_script("/tmp/shared/deploy.sh", false));
        assert!(is_auto_run_or_script("/tmp/shared/ﬂake.nix", false));
        assert!(is_auto_run_or_script("/tmp/shared/.curſor/rules.md", false));
        assert!(matches!(
            decide_host_write_core(&HostWriteInput {
                target: "/tmp/shared/.ﬁ/x.md".to_string(),
                relative_name: ".ﬁ/x.md".to_string(),
                is_win32: false,
                grant_mode: FolderGrantMode::Write,
                write_policy: Some(HostWritePolicy::Never),
                allow_untrusted_updates: false,
                operation: HostWriteOp::Write,
                directory: false,
                empty: true,
                existing_mode: 0o644,
                notes: false,
                allow_office_binary: false,
                source_path: None,
                external_untrusted_read: false,
                existing_target: false,
                inside_git_storage: false,
                has_content: false,
                note_content_safe: true,
                has_active_or_remote_markup: false,
            }),
            HostWriteDecision::Refuse { .. }
        ));
    }

    #[test]
    fn auto_run_script_rules() {
        assert!(is_auto_run_or_script("/tmp/shared/deploy.sh", false));
        assert!(is_auto_run_or_script("/tmp/shared/CLAUDE.local.md", false));
        assert!(is_auto_run_or_script("/tmp/shared/ﬂake.nix", false));
        assert!(!is_auto_run_or_script("/tmp/shared/notes.md", false));
    }

    #[test]
    fn host_write_policy_core_covers_all_branches() {
        let base = HostWriteFlags {
            grant_is_write: true,
            write_policy_is_never: true,
            allow_untrusted_updates: false,
            op: HostWriteOp::Write,
            directory: false,
            empty: true,
            existing_is_executable: false,
            notes: false,
            allow_office_binary: false,
            ext_allowed: true,
            ext_is_office_binary: false,
            rename_changes_ext_to_office: false,
            ext_is_text_markup: false,
            has_unsafe_or_blocked_path: false,
            dir_ends_with_git: false,
            has_content: false,
            note_content_safe: true,
            has_active_or_remote_markup: false,
            external_untrusted_read: false,
            existing_target: false,
        };
        assert_eq!(decide_host_write_policy_core(&base), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { grant_is_write: false, ..base }), HostWriteCoreOutcome::RefuseReadOnly);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { has_unsafe_or_blocked_path: true, ..base }), HostWriteCoreOutcome::RefuseSandboxOnly);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { directory: true, dir_ends_with_git: true, ..base }), HostWriteCoreOutcome::RefuseSandboxOnly);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { directory: true, empty: false, op: HostWriteOp::Delete, ..base }), HostWriteCoreOutcome::RefuseNonEmptyDir);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { directory: true, empty: false, op: HostWriteOp::Rename, ..base }), HostWriteCoreOutcome::RefuseNonEmptyDir);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { directory: true, empty: false, op: HostWriteOp::Mkdir, ..base }), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { directory: true, empty: true, op: HostWriteOp::Delete, ..base }), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { existing_is_executable: true, ..base }), HostWriteCoreOutcome::RefuseSandboxOnly);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { ext_allowed: false, ..base }), HostWriteCoreOutcome::RefuseSandboxOnly);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { op: HostWriteOp::Write, ext_is_office_binary: true, ..base }), HostWriteCoreOutcome::RefuseOfficeToolOnly);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { op: HostWriteOp::Write, ext_is_office_binary: true, allow_office_binary: true, ..base }), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { op: HostWriteOp::Rename, rename_changes_ext_to_office: true, ..base }), HostWriteCoreOutcome::RefuseOfficeToolOnly);
        let office = HostWriteFlags { ext_is_office_binary: true, allow_office_binary: true, has_content: true, ..base };
        assert_eq!(decide_host_write_policy_core(&office), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { note_content_safe: false, ..office }), HostWriteCoreOutcome::RefuseUnsafeOffice);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { note_content_safe: false, notes: true, ..office }), HostWriteCoreOutcome::RefuseUnsafeNote);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { note_content_safe: false, ext_is_office_binary: false, ..office }), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { notes: true, has_content: true, note_content_safe: false, ..base }), HostWriteCoreOutcome::RefuseUnsafeNote);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { notes: true, has_content: true, note_content_safe: true, ..base }), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { notes: true, has_content: false, note_content_safe: false, ..base }), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { has_content: true, ext_is_text_markup: true, has_active_or_remote_markup: true, ..base }), HostWriteCoreOutcome::Ask);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { has_content: false, ext_is_text_markup: true, has_active_or_remote_markup: true, ..base }), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { has_content: true, ext_is_text_markup: false, has_active_or_remote_markup: true, ..base }), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { external_untrusted_read: true, op: HostWriteOp::Delete, ..base }), HostWriteCoreOutcome::Ask);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { external_untrusted_read: true, op: HostWriteOp::Rename, ..base }), HostWriteCoreOutcome::Ask);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { external_untrusted_read: true, op: HostWriteOp::Write, existing_target: true, allow_untrusted_updates: false, ..base }), HostWriteCoreOutcome::Ask);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { external_untrusted_read: true, op: HostWriteOp::Write, existing_target: true, allow_untrusted_updates: true, ..base }), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { external_untrusted_read: true, op: HostWriteOp::Write, existing_target: false, ..base }), HostWriteCoreOutcome::Allow);
        assert_eq!(decide_host_write_policy_core(&HostWriteFlags { write_policy_is_never: false, ..base }), HostWriteCoreOutcome::Ask);
    }
}

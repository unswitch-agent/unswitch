//! Pure path, secret-file, auto-run/script, and host-write rules matching `server/files/rules.mjs`.

use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

/// Exact Unicode `\p{Cc}` and `\p{Default_Ignorable_Code_Point}` ranges from Node 24 ICU.
pub fn is_unsafe_path_char(ch: char) -> bool {
    let cp = ch as u32;
    matches!(
        cp,
        0x0000..=0x001f
            | 0x007f..=0x009f
            | 0x00ad
            | 0x034f
            | 0x061c
            | 0x115f..=0x1160
            | 0x17b4..=0x17b5
            | 0x180b..=0x180f
            | 0x200b..=0x200f
            | 0x202a..=0x202e
            | 0x2060..=0x206f
            | 0x3164
            | 0xfe00..=0xfe0f
            | 0xfeff
            | 0xffa0
            | 0xfff0..=0xfff8
            | 0x1bca0..=0x1bca3
            | 0x1d173..=0x1d17a
            | 0xe0000..=0xe0fff
    )
}

pub fn has_unsafe_path_chars(p: &str) -> bool {
    p.chars().any(is_unsafe_path_char)
}

fn slashes(p: &str, is_win32: bool) -> String {
    if is_win32 {
        p.replace('\\', "/")
    } else {
        p.to_string()
    }
}

pub fn fold_name(name: &str) -> String {
    if name.is_ascii() {
        return name
            .bytes()
            .filter(|&b| b > 0x1f && b != 0x7f)
            .map(|b| b.to_ascii_lowercase() as char)
            .collect();
    }
    let s1: String = name.nfkc().filter(|&ch| !is_unsafe_path_char(ch)).collect();
    let s2 = s1.to_lowercase().to_uppercase().to_lowercase();
    s2.nfkc().collect()
}

pub fn folded_segments(p: &str, is_win32: bool) -> Vec<String> {
    let slashed = slashes(p, is_win32);
    slashed
        .split('/')
        .filter(|s| !s.is_empty())
        .map(fold_name)
        .collect()
}

const SAFE_ENV_TEMPLATES: &[&str] = &[
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.dist",
    ".env.defaults",
];

const SECRET_DIRS: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".azure",
    ".1password",
    ".docker",
    ".password-store",
];

const SECRET_BACKUP_EXTENSIONS: &[&str] = &[
    "bak", "old", "orig", "backup", "save", "tmp", "copy", "swp", "swo",
];

const SECRET_KEY_SUFFIX_EXTENSIONS: &[&str] = &[
    "key", "pem", "p12", "pfx", "ppk", "p8", "jks", "jceks", "der",
];

const SECRET_EXTENSIONS: &[&str] = &[
    "pem", "key", "p12", "pfx", "jks", "jceks", "der", "keystore", "kdbx", "kdb", "pkcs12",
    "pkcs8", "bks", "tfvars", "tfstate", "ppk", "p8", "age", "gpg", "asc", "ovpn", "keytab",
];

const SECRET_PREFIX_BASENAMES: &[&str] = &["terraform.tfstate", "kubeconfig"];

const SECRET_BASENAMES: &[&str] = &[
    ".envrc",
    ".vault-token",
    ".npmrc",
    ".netrc",
    ".pypirc",
    ".git-credentials",
    ".htpasswd",
    ".htdigest",
    ".pgpass",
    ".pg_service.conf",
    ".my.cnf",
    ".s3cfg",
    ".boto",
    ".dockercfg",
    ".terraformrc",
    "terraform.rc",
    ".rclone.conf",
    "rclone.conf",
    ".smbcredentials",
    "gradle.properties",
    "keystore.properties",
    "pip.conf",
    "nuget.config",
    "wg0.conf",
    "_netrc",
    "fish_history",
    "env.production",
    "sftp-config.json",
    ".secrets",
    ".credentials",
    ".token",
    ".tokens",
    ".bash_history",
    ".zsh_history",
    ".sh_history",
    ".python_history",
    ".psql_history",
    ".mysql_history",
    ".node_repl_history",
    ".rediscli_history",
    "credentials",
    "credentials.json",
    "credentials.csv",
    "credentials.yml",
    "credentials.yaml",
    "credentials.yml.enc",
    "credentials.yaml.enc",
    "credentials.ini",
    "credentials.properties",
    "credentials.xml",
    "credentials.toml",
    ".yarnrc.yml",
    "config.worktree",
    ".dev.vars",
    "service-account.json",
    "service_account.json",
    "key.json",
    "sa.json",
    "secrets.json",
    "secret.json",
    "secrets.yml",
    "secret.yml",
    "secrets.yaml",
    "secret.yaml",
    "secrets.toml",
    "secrets.ini",
    "secrets.env",
    "auth.json",
    "token.json",
    "tokens.json",
    "kubeconfig",
    "terraform.tfstate",
    "terraform.tfstate.backup",
    "vault.enc",
    "vault.key",
    "vault.key.dpapi",
    "composio-connect.json",
    "session-secret",
    ".dockerconfigjson",
];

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

fn strip_backup_suffixes(name: &str) -> String {
    let mut cur = name;
    for _ in 0..4 {
        let next = strip_one_backup_suffix(cur);
        if next.len() == cur.len() {
            break;
        }
        cur = next;
    }
    cur.to_string()
}

fn matches_nested_file(segments: &[String], stripped: &str) -> bool {
    let len = segments.len();
    if stripped == "data.json"
        && len > 3
        && segments[len - 4] == ".obsidian"
        && segments[len - 3] == "plugins"
    {
        return true;
    }
    if stripped == "hosts.yml" && len > 1 && segments[len - 2] == "gh" {
        return true;
    }
    if stripped == "settings.xml" && len > 1 && segments[len - 2] == ".m2" {
        return true;
    }
    if stripped == "credentials" && len > 1 && segments[len - 2] == ".gem" {
        return true;
    }
    false
}

fn matches_env_file(name: &str) -> bool {
    if let Some(rest) = name.strip_prefix(".envrc") {
        if rest.is_empty() || rest.starts_with('.') {
            return true;
        }
    }
    let bytes = name.as_bytes();
    let mut idx = 0usize;
    while let Some(pos) = name[idx..].find(".env") {
        let after = idx + pos + 4;
        if after == bytes.len() || matches!(bytes[after], b'.' | b'_' | b'~' | b'-') {
            return true;
        }
        idx += pos + 1;
    }
    false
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
    for alg in ["rsa", "ed25519", "ecdsa", "dsa"] {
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
    if name.ends_with(".tfvars.json") {
        return true;
    }
    let Some(stem) = name.strip_suffix(".json") else {
        return false;
    };
    stem.starts_with("service-account")
        || stem.starts_with("service_account")
        || stem.contains("credentials")
        || stem.starts_with("client_secret")
        || stem.contains("firebase-adminsdk")
        || stem.contains("firebase_adminsdk")
}

pub fn is_secret_file_pure(target: &str, is_win32: bool, inside_git_storage: bool) -> bool {
    if has_unsafe_path_chars(target) {
        return true;
    }
    let segments = folded_segments(target, is_win32);
    if segments.is_empty() {
        return false;
    }
    let base = &segments[segments.len() - 1];
    let stripped = strip_backup_suffixes(base);

    if SECRET_DIRS.contains(&base.as_str()) {
        return true;
    }
    for i in 0..segments.len().saturating_sub(1) {
        if SECRET_DIRS.contains(&segments[i].as_str()) {
            return true;
        }
        if (segments[i] == ".git" || segments[i].ends_with(".git"))
            && (stripped == "config" || stripped == "credentials")
        {
            return true;
        }
        if i + 2 <= segments.len() && segments[i] == ".config" && segments[i + 1] == "gcloud" {
            return true;
        }
    }
    if (stripped == "config" || stripped == "credentials") && inside_git_storage {
        return true;
    }
    if matches_nested_file(&segments, &stripped) {
        return true;
    }
    if (matches_env_file(base) || matches_env_file(&stripped))
        && !SAFE_ENV_TEMPLATES.contains(&base.as_str())
    {
        return true;
    }
    if SECRET_PREFIX_BASENAMES
        .iter()
        .any(|prefix| stripped.starts_with(prefix))
    {
        return true;
    }
    if SECRET_BASENAMES.contains(&base.as_str()) || SECRET_BASENAMES.contains(&stripped.as_str()) {
        return true;
    }
    if matches_wireguard_conf(&stripped) {
        return true;
    }
    if (matches_private_key_name(base) || matches_private_key_name(&stripped))
        && !base.ends_with(".pub")
        && !stripped.ends_with(".pub")
    {
        return true;
    }
    if (matches_any_sk_name(base) || matches_any_sk_name(&stripped))
        && !base.ends_with(".pub")
        && !stripped.ends_with(".pub")
    {
        return true;
    }
    if matches_secret_key_with_suffix(&stripped) {
        return true;
    }
    if matches_secret_ext(base) || matches_secret_ext(&stripped) {
        return true;
    }
    if matches_secret_json(base) || matches_secret_json(&stripped) {
        return true;
    }
    false
}

const AUTO_RUN_DIRS: &[&str] = &[
    ".husky",
    ".vscode",
    ".claude",
    ".cursor",
    ".idea",
    ".obsidian",
    ".devcontainer",
    ".githooks",
    ".circleci",
    ".zed",
    ".windsurf",
    ".codex",
    ".gemini",
    ".direnv",
    ".clinerules",
    ".continue",
    ".roo",
    ".kiro",
    ".amazonq",
    ".aider",
    ".opencode",
    ".goose",
    ".gitlab",
];

const AUTO_RUN_BASENAMES: &[&str] = &[
    ".envrc",
    ".gitattributes",
    ".gitmodules",
    ".mcp.json",
    "claude.md",
    "agents.md",
    "gemini.md",
    ".cursorrules",
    ".windsurfrules",
    ".clinerules",
    "jenkinsfile",
    "flake.nix",
    "project.pbxproj",
    "package.json",
    "makefile",
    "gnumakefile",
    "bsdmakefile",
    "justfile",
    ".justfile",
    "procfile",
    "rakefile",
    "gemfile",
    "pyproject.toml",
    "setup.py",
    "cargo.toml",
    "build.rs",
    "cmakelists.txt",
    "dockerfile",
    "docker-compose.yml",
    "docker-compose.yaml",
    "compose.yml",
    "compose.yaml",
    "mise.toml",
    ".mise.toml",
    "mise.local.toml",
    ".mise.local.toml",
    "taskfile.yml",
    "taskfile.yaml",
    "deno.json",
    "deno.jsonc",
    "bunfig.toml",
    ".pre-commit-config.yaml",
    ".yarnrc",
    ".yarnrc.yml",
    ".gitconfig",
    ".bashrc",
    ".bash_profile",
    ".zshrc",
    ".zshenv",
    ".zprofile",
    ".zlogin",
    ".profile",
    ".gitlab-ci.yml",
    ".gdbinit",
    ".lldbinit",
    ".vimrc",
    ".exrc",
    ".rprofile",
    "agents.override.md",
    "opencode.json",
    "opencode.jsonc",
    ".aider.conf.yml",
    ".aider.conf.yaml",
    ".goosehints",
    ".rules",
    "tox.ini",
    "setup.cfg",
    "lefthook.yml",
    ".lefthook.yml",
    "lefthook-local.yml",
    ".overcommit.yml",
    "turbo.json",
    "nx.json",
    "pnpm-workspace.yaml",
    "brewfile",
    "vagrantfile",
    "tiltfile",
    "earthfile",
    "containerfile",
    "skaffold.yaml",
    "devbox.json",
    ".devcontainer.json",
    "shell.nix",
    "default.nix",
    ".bazelrc",
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle",
    "settings.gradle.kts",
    "pom.xml",
    "gradlew",
    "mvnw",
    "composer.json",
    "azure-pipelines.yml",
    "bitbucket-pipelines.yml",
    ".travis.yml",
    "netlify.toml",
    "vercel.json",
    "fly.toml",
    "head",
    "config",
    "packed-refs",
    "fetch_head",
    "orig_head",
];

const GIT_HOOKS: &[&str] = &[
    "applypatch-msg",
    "pre-applypatch",
    "post-applypatch",
    "pre-commit",
    "pre-merge-commit",
    "prepare-commit-msg",
    "commit-msg",
    "post-commit",
    "pre-rebase",
    "post-checkout",
    "post-merge",
    "pre-push",
    "pre-receive",
    "update",
    "proc-receive",
    "post-receive",
    "post-update",
    "reference-transaction",
    "push-to-checkout",
    "pre-auto-gc",
    "post-rewrite",
    "sendemail-validate",
    "fsmonitor-watchman",
    "post-index-change",
];

const SCRIPT_EXTENSIONS: &[&str] = &[
    "sh", "bash", "zsh", "fish", "command", "tool", "plist", "bat", "cmd", "ps1", "psm1", "psd1",
    "vbs", "vbe", "jse", "wsh", "scr", "url", "applescript", "scpt", "py", "pth", "rb", "pl", "js",
    "mjs", "cjs", "ts", "mts", "cts", "php", "lua", "jar", "desktop", "service", "reg", "hta",
    "wsf", "lnk", "code-workspace", "mk", "exe", "msi", "dll", "msc", "chm", "xll", "xlsm", "docm",
    "terminal", "mobileconfig", "action",
];

fn is_requirements_or_constraints_txt(base: &str) -> bool {
    let Some(stem) = base.strip_suffix(".txt") else {
        return false;
    };
    for kw in ["requirements", "constraints"] {
        let mut idx = 0usize;
        while let Some(pos) = stem[idx..].find(kw) {
            let start = idx + pos;
            let before_ok =
                start == 0 || matches!(stem.as_bytes()[start - 1], b'-' | b'_' | b'.');
            let end = start + kw.len();
            let after_ok =
                end == stem.len() || matches!(stem.as_bytes()[end], b'-' | b'_' | b'.');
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
    const PREFIXES: &[&str] = &[
        "claude",
        "agents",
        "agent",
        "gemini",
        "qwen",
        "crush",
        "warp",
        "opencode",
        "iflow",
        "codebuddy",
        "replit",
        "copilot-instructions",
        "skill",
        "instructions",
    ];
    for p in PREFIXES {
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
    const TOOLS: &[&str] = &[
        "vite", "webpack", "next", "nuxt", "rollup", "esbuild", "vitest", "jest", "eslint",
        "prettier", "babel", "postcss", "tailwind",
    ];
    for tool in TOOLS {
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

fn matches_script_ext(base: &str) -> bool {
    if let Some((_, ext)) = base.rsplit_once('.') {
        return SCRIPT_EXTENSIONS.contains(&ext);
    }
    false
}

fn is_bundle_dir(seg: &str) -> bool {
    seg.ends_with(".workflow") || seg.ends_with(".app") || seg.ends_with(".action")
}

pub fn is_auto_run_or_script(target: &str, is_win32: bool) -> bool {
    if has_unsafe_path_chars(target) {
        return true;
    }
    let segments = folded_segments(target, is_win32);
    let base = segments.last().map(String::as_str).unwrap_or("");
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
    if segments.iter().any(|s| AUTO_RUN_DIRS.contains(&s.as_str())) {
        return true;
    }
    for i in 0..segments.len().saturating_sub(1) {
        let cur = segments[i].as_str();
        let next = segments[i + 1].as_str();
        if cur == ".github"
            && (next == "workflows" || next == "actions" || next == "copilot-instructions.md")
        {
            return true;
        }
        if cur == ".cargo" && (next == "config.toml" || next == "config") {
            return true;
        }
        if is_bundle_dir(cur) {
            return true;
        }
    }
    false
}

const HOST_WRITE_TYPES: &[&str] = &[
    "md", "txt", "csv", "tsv", "pdf", "docx", "xlsx", "pptx", "png", "jpg", "jpeg", "gif", "webp",
    "heic", "avif", "bmp", "tiff", "mp3", "m4a", "wav", "mp4", "mov",
];

const NOTE_FILE_TYPES: &[&str] = &[
    "md", "txt", "canvas", "png", "jpg", "jpeg", "gif", "webp", "heic", "avif", "pdf", "docx",
    "xlsx", "pptx", "csv",
];

const OFFICE_BINARY_TYPES: &[&str] = &["docx", "xlsx", "pptx", "pdf"];

const WINDOWS_RESERVED_STEMS: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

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

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct HostWriteInput {
    pub target: String,
    pub relative_name: String,
    pub is_win32: bool,
    pub grant_mode: String,
    pub write_policy: Option<String>,
    pub allow_untrusted_updates: bool,
    pub operation: String,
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

fn office_tool_only() -> HostWriteDecision {
    HostWriteDecision::Refuse {
        reason: "Use files_save_artifact with a PDF or Office file from this chat.".to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostWriteFlags {
    pub grant_is_write: bool,
    pub write_policy_is_never: bool,
    pub allow_untrusted_updates: bool,
    pub op: HostWriteOp,
    pub directory: bool,
    pub empty: bool,
    pub existing_mode: u32,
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
        if (f.existing_mode & 0o111) != 0 || !f.ext_allowed {
            return HostWriteCoreOutcome::RefuseSandboxOnly;
        }
        if f.op == HostWriteOp::Write && !f.allow_office_binary && f.ext_is_office_binary {
            return HostWriteCoreOutcome::RefuseOfficeToolOnly;
        }
        if f.op == HostWriteOp::Rename && f.rename_changes_ext_to_office {
            return HostWriteCoreOutcome::RefuseOfficeToolOnly;
        }
        if f.notes && f.has_content && !f.note_content_safe {
            return HostWriteCoreOutcome::RefuseUnsafeNote;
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
    if input.grant_mode != "write" {
        return HostWriteDecision::Refuse {
            reason: "This folder is shared for reading only.".to_string(),
        };
    }

    if has_unsafe_path_chars(&input.target) || has_unsafe_path_chars(&input.relative_name) {
        return sandbox_only();
    }

    let segments = folded_segments(&input.relative_name, input.is_win32);
    let bad_segment = segments.iter().enumerate().any(|(i, s)| {
        s.starts_with('.')
            || s.ends_with('.')
            || s.ends_with(' ')
            || is_windows_reserved(s)
            || (s.contains(':') && !(i == 0 && is_drive_prefix(s)))
            || is_bundle_dir(s)
    });

    let target_segments = folded_segments(&input.target, input.is_win32);
    let in_git_folder = input.inside_git_storage
        || target_segments.iter().any(|s| s == ".git")
        || target_segments[..target_segments.len().saturating_sub(1)]
            .iter()
            .any(|s| s.ends_with(".git"));

    let has_unsafe_or_blocked_path = segments.is_empty()
        || bad_segment
        || is_auto_run_or_script(&input.relative_name, input.is_win32)
        || is_auto_run_or_script(&input.target, input.is_win32)
        || is_secret_file_pure(&input.target, input.is_win32, input.inside_git_storage)
        || in_git_folder;

    let last = segments.last().map(String::as_str).unwrap_or("");
    let ext = path_ext_lower(last);
    let allowed_types = if input.notes {
        NOTE_FILE_TYPES
    } else {
        HOST_WRITE_TYPES
    };
    let ext_is_office_binary = OFFICE_BINARY_TYPES.contains(&ext);
    let rename_changes_ext_to_office = if input.operation == "rename" {
        if let Some(src) = &input.source_path {
            let src_segs = folded_segments(src, input.is_win32);
            let src_ext = path_ext_lower(src_segs.last().map(String::as_str).unwrap_or(""));
            ext_is_office_binary && ext != src_ext
        } else {
            false
        }
    } else {
        false
    };

    let op = match input.operation.as_str() {
        "rename" => HostWriteOp::Rename,
        "delete" => HostWriteOp::Delete,
        "mkdir" => HostWriteOp::Mkdir,
        _ => HostWriteOp::Write,
    };

    let flags = HostWriteFlags {
        grant_is_write: true,
        write_policy_is_never: input.write_policy.as_deref() == Some("never"),
        allow_untrusted_updates: input.allow_untrusted_updates,
        op,
        directory: input.directory,
        empty: input.empty,
        existing_mode: input.existing_mode,
        notes: input.notes,
        allow_office_binary: input.allow_office_binary,
        ext_allowed: allowed_types.contains(&ext),
        ext_is_office_binary,
        rename_changes_ext_to_office,
        ext_is_text_markup: ext == "md" || ext == "txt" || ext == "csv",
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
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_and_autorun_rules() {
        assert!(is_secret_file_pure("/tmp/shared/.env", false, false));
        assert!(!is_secret_file_pure("/tmp/shared/.env.example", false, false));
        assert!(is_secret_file_pure("/tmp/shared/.env.example.bak", false, false));
        assert!(is_secret_file_pure("/tmp/shared/id_rsa", false, false));
        assert!(!is_secret_file_pure("/tmp/shared/id_rsa.pub", false, false));
        assert!(is_secret_file_pure("/tmp/shared/service-account-prod.json", false, false));
        assert!(is_auto_run_or_script("/tmp/shared/CLAUDE.local.md", false));
        assert!(is_auto_run_or_script("/tmp/shared/deploy.sh", false));
        assert!(is_auto_run_or_script("/tmp/shared/ﬂake.nix", false));
        assert!(is_auto_run_or_script("/tmp/shared/.curſor/rules.md", false));
        assert!(matches!(
            decide_host_write_core(&HostWriteInput {
                target: "/tmp/shared/.ﬁ/x.md".to_string(),
                relative_name: ".ﬁ/x.md".to_string(),
                is_win32: false,
                grant_mode: "write".to_string(),
                write_policy: Some("never".to_string()),
                allow_untrusted_updates: false,
                operation: "write".to_string(),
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
}

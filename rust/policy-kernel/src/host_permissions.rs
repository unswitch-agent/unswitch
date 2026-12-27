//! Pure monotonic host-permission intersection matching `restrictedHostPolicy`
//! in `server/broker/host-permissions.ts`.

use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

use crate::host_write::is_unsafe_path_char;

pub const LIVE_CONSENT_VERSION: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostCapabilityFlags {
    pub paused: bool,
    pub desktop: bool,
    pub read_only: bool,
    pub full_control: bool,
    pub full_control_explicit_true: bool,
    pub commit_gate: bool,
    pub physical: bool,
    pub live_streaming: bool,
    pub live_consent_version: Option<u32>,
    pub observer_prompt: bool,
    pub observer_typed: bool,
    pub observer_ghost: bool,
}

/// Strictly non-widening, commutative meet over host capability flags.
pub fn intersect_host_capability_flags(
    prev: &HostCapabilityFlags,
    next: &HostCapabilityFlags,
) -> HostCapabilityFlags {
    let read_only = prev.read_only || next.read_only;
    let full_control = !read_only && prev.full_control && next.full_control;
    let commit_gate = prev.commit_gate || next.commit_gate;
    let physical = !read_only && prev.physical && next.physical;
    let live_streaming = !read_only
        && prev.full_control_explicit_true
        && next.full_control_explicit_true
        && prev.live_streaming
        && next.live_streaming
        && prev.live_consent_version == Some(LIVE_CONSENT_VERSION)
        && next.live_consent_version == Some(LIVE_CONSENT_VERSION);
    HostCapabilityFlags {
        paused: prev.paused || next.paused,
        desktop: prev.desktop && next.desktop,
        read_only,
        full_control,
        full_control_explicit_true: full_control && prev.full_control_explicit_true && next.full_control_explicit_true,
        commit_gate,
        physical,
        live_streaming,
        live_consent_version: Some(LIVE_CONSENT_VERSION),
        observer_prompt: prev.observer_prompt && next.observer_prompt,
        observer_typed: prev.observer_typed && next.observer_typed,
        observer_ghost: prev.observer_ghost && next.observer_ghost,
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FolderGrantMode {
    Read,
    Write,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FolderGrantSource {
    Shared,
    Icloud,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FolderGrantInput {
    pub path: String,
    pub mode: FolderGrantMode,
    pub dev: String,
    pub ino: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume_uuid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inactive: Option<bool>,
    pub source: FolderGrantSource,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(deny_unknown_fields)]
pub struct ObserverPermissionsValue {
    pub prompt: bool,
    pub typed: bool,
    pub ghost: bool,
    pub endpoint: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct HostPermissionsValue {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_consent_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observer: Option<ObserverPermissionsValue>,
    pub folders: Vec<FolderGrantInput>,
    pub desktop: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_control: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_gate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub physical: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_streaming: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HostPermissionsIntersectInput {
    pub previous: HostPermissionsValue,
    pub next: HostPermissionsValue,
    pub is_win32: bool,
    pub case_insensitive_fs: bool,
}

fn same_pin(a: &FolderGrantInput, b: &FolderGrantInput) -> bool {
    a.dev == b.dev && a.ino == b.ino && a.volume_uuid == b.volume_uuid
}

fn norm_path(p: &str, is_win32: bool, case_insensitive: bool) -> String {
    let cleaned: String = p
        .nfc()
        .filter(|&ch| !is_unsafe_path_char(ch))
        .map(|ch| if is_win32 && ch == '\\' { '/' } else { ch })
        .collect();
    if case_insensitive {
        cleaned.to_lowercase()
    } else {
        cleaned
    }
}

fn inside_path(root: &str, target: &str, is_win32: bool, case_insensitive: bool) -> bool {
    let r = norm_path(root, is_win32, case_insensitive);
    let t = norm_path(target, is_win32, case_insensitive);
    if t == r {
        return true;
    }
    if r.ends_with('/') {
        t.starts_with(&r)
    } else {
        t.len() > r.len() && t.starts_with(&r) && t.as_bytes()[r.len()] == b'/'
    }
}

fn flags_of(p: &HostPermissionsValue) -> HostCapabilityFlags {
    let obs = p.observer.as_ref();
    HostCapabilityFlags {
        paused: p.paused.unwrap_or(false),
        desktop: p.desktop,
        read_only: p.read_only.unwrap_or(false),
        full_control: p.full_control != Some(false),
        full_control_explicit_true: p.full_control == Some(true),
        commit_gate: p.commit_gate != Some(false),
        physical: p.physical.unwrap_or(false),
        live_streaming: p.live_streaming.unwrap_or(false),
        live_consent_version: p.live_consent_version,
        observer_prompt: obs.is_some_and(|o| o.prompt),
        observer_typed: obs.is_some_and(|o| o.typed),
        observer_ghost: obs.is_some_and(|o| o.ghost),
    }
}

pub fn intersect_host_permissions(input: &HostPermissionsIntersectInput) -> HostPermissionsValue {
    let prev = &input.previous;
    let next = &input.next;

    let mut folders: Vec<FolderGrantInput> = Vec::new();
    for old in &prev.folders {
        if let Some(matched) = next
            .folders
            .iter()
            .find(|g| g.source == old.source && g.path == old.path && same_pin(g, old))
        {
            let mode = if old.mode == FolderGrantMode::Read {
                FolderGrantMode::Read
            } else {
                matched.mode
            };
            folders.push(FolderGrantInput {
                path: old.path.clone(),
                mode,
                dev: old.dev.clone(),
                ino: old.ino.clone(),
                volume_uuid: old.volume_uuid.clone(),
                inactive: if old.inactive == Some(true) {
                    Some(true)
                } else {
                    matched.inactive
                },
                source: old.source,
            });
        }
    }

    // Preserve nested read-only fences from either side whenever an active writable ancestor survives.
    // A folder that one side turned off keeps its inactive entry beside the fence. The inactive entry closes
    // the folder to file tools and the fence stops changes through the ancestor, so neither may replace the other.
    for candidate in prev.folders.iter().chain(next.folders.iter()) {
        if candidate.inactive.unwrap_or(false) || candidate.mode != FolderGrantMode::Read {
            continue;
        }
        let restricts_parent = folders.iter().any(|p| {
            !p.inactive.unwrap_or(false)
                && p.mode == FolderGrantMode::Write
                && inside_path(&p.path, &candidate.path, input.is_win32, input.case_insensitive_fs)
        });
        let already_present = folders.iter().any(|p| {
            !p.inactive.unwrap_or(false)
                && p.mode == FolderGrantMode::Read
                && p.path == candidate.path
                && same_pin(p, candidate)
        });
        if restricts_parent && !already_present {
            folders.push(candidate.clone());
        }
    }

    let mut blocked: Vec<String> = Vec::new();
    for item in prev
        .blocked
        .iter()
        .flat_map(|v| v.iter())
        .chain(next.blocked.iter().flat_map(|v| v.iter()))
    {
        if !blocked.contains(item) {
            blocked.push(item.clone());
        }
    }

    let f = intersect_host_capability_flags(&flags_of(prev), &flags_of(next));
    let prev_ep = prev.observer.as_ref().map(|o| o.endpoint.as_str()).unwrap_or("");
    let next_ep = next.observer.as_ref().map(|o| o.endpoint.as_str()).unwrap_or("");

    HostPermissionsValue {
        live_consent_version: Some(LIVE_CONSENT_VERSION),
        paused: Some(f.paused),
        observer: Some(ObserverPermissionsValue {
            prompt: f.observer_prompt,
            typed: f.observer_typed,
            ghost: f.observer_ghost,
            endpoint: if prev_ep == next_ep {
                prev_ep.to_string()
            } else {
                String::new()
            },
        }),
        folders,
        desktop: f.desktop,
        read_only: Some(f.read_only),
        full_control: Some(f.full_control),
        commit_gate: Some(f.commit_gate),
        physical: Some(f.physical),
        live_streaming: Some(f.live_streaming),
        blocked: Some(blocked),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(path: &str, mode: FolderGrantMode, ino: &str) -> FolderGrantInput {
        FolderGrantInput {
            path: path.to_string(),
            mode,
            dev: "1".to_string(),
            ino: ino.to_string(),
            volume_uuid: Some("vol-1".to_string()),
            inactive: Some(false),
            source: FolderGrantSource::Shared,
        }
    }

    #[test]
    fn preserves_nested_ro_fence_and_legacy_defaults() {
        let out = intersect_host_permissions(&HostPermissionsIntersectInput {
            previous: HostPermissionsValue {
                live_consent_version: Some(2),
                paused: Some(false),
                observer: Some(ObserverPermissionsValue {
                    prompt: true,
                    typed: false,
                    ghost: true,
                    endpoint: "https://a.example.test".to_string(),
                }),
                folders: vec![
                    folder("/Users/alice/work", FolderGrantMode::Write, "10"),
                    folder("/Users/alice/work/secrets", FolderGrantMode::Read, "11"),
                ],
                desktop: true,
                read_only: None,
                full_control: None, // legacy undefined -> true for fullControl, false for explicit liveStreaming
                commit_gate: None,  // legacy undefined -> true
                physical: Some(true),
                live_streaming: Some(true),
                blocked: Some(vec!["app.one".to_string()]),
            },
            next: HostPermissionsValue {
                live_consent_version: Some(2),
                paused: Some(false),
                observer: Some(ObserverPermissionsValue {
                    prompt: true,
                    typed: true,
                    ghost: true,
                    endpoint: "https://b.example.test".to_string(),
                }),
                folders: vec![folder("/Users/alice/work", FolderGrantMode::Write, "10")],
                desktop: true,
                read_only: Some(false),
                full_control: Some(true),
                commit_gate: Some(false),
                physical: Some(true),
                live_streaming: Some(true),
                blocked: Some(vec!["app.two".to_string(), "app.one".to_string()]),
            },
            is_win32: false,
            case_insensitive_fs: true,
        });

        assert_eq!(out.folders.len(), 2);
        assert_eq!(out.folders[1].path, "/Users/alice/work/secrets");
        assert_eq!(out.folders[1].mode, FolderGrantMode::Read);
        assert_eq!(out.full_control, Some(true));
        assert_eq!(out.commit_gate, Some(true));
        assert_eq!(out.live_streaming, Some(false));
        assert_eq!(out.blocked, Some(vec!["app.one".to_string(), "app.two".to_string()]));
        assert_eq!(out.observer.unwrap().endpoint, "");
    }

    #[test]
    fn intersect_host_capability_flags_all_fields() {
        let base = HostCapabilityFlags {
            paused: false,
            desktop: true,
            read_only: false,
            full_control: true,
            full_control_explicit_true: true,
            commit_gate: false,
            physical: true,
            live_streaming: true,
            live_consent_version: Some(LIVE_CONSENT_VERSION),
            observer_prompt: true,
            observer_typed: true,
            observer_ghost: true,
        };
        let full = intersect_host_capability_flags(&base, &base);
        assert!(full.desktop && full.full_control && full.full_control_explicit_true && full.physical && full.live_streaming);
        assert!(!full.paused && !full.read_only && !full.commit_gate);
        assert!(full.observer_prompt && full.observer_typed && full.observer_ghost);
        assert_eq!(full.live_consent_version, Some(LIVE_CONSENT_VERSION));

        // OR-fields widen restrictions from either side.
        assert!(intersect_host_capability_flags(&HostCapabilityFlags { paused: true, ..base }, &base).paused);
        assert!(intersect_host_capability_flags(&base, &HostCapabilityFlags { paused: true, ..base }).paused);
        let ro_left = intersect_host_capability_flags(&HostCapabilityFlags { read_only: true, ..base }, &base);
        assert!(ro_left.read_only && !ro_left.full_control && !ro_left.full_control_explicit_true && !ro_left.physical && !ro_left.live_streaming);
        let ro_right = intersect_host_capability_flags(&base, &HostCapabilityFlags { read_only: true, ..base });
        assert!(ro_right.read_only && !ro_right.full_control && !ro_right.physical && !ro_right.live_streaming);
        assert!(intersect_host_capability_flags(&HostCapabilityFlags { commit_gate: true, ..base }, &base).commit_gate);
        assert!(intersect_host_capability_flags(&base, &HostCapabilityFlags { commit_gate: true, ..base }).commit_gate);

        // AND-fields require both sides.
        assert!(!intersect_host_capability_flags(&HostCapabilityFlags { desktop: false, ..base }, &base).desktop);
        assert!(!intersect_host_capability_flags(&base, &HostCapabilityFlags { desktop: false, ..base }).desktop);
        assert!(!intersect_host_capability_flags(&HostCapabilityFlags { full_control: false, ..base }, &base).full_control);
        assert!(!intersect_host_capability_flags(&base, &HostCapabilityFlags { full_control: false, ..base }).full_control);
        assert!(!intersect_host_capability_flags(&HostCapabilityFlags { full_control_explicit_true: false, ..base }, &base).full_control_explicit_true);
        assert!(!intersect_host_capability_flags(&base, &HostCapabilityFlags { full_control_explicit_true: false, ..base }).full_control_explicit_true);
        assert!(!intersect_host_capability_flags(&HostCapabilityFlags { full_control_explicit_true: false, ..base }, &base).live_streaming);
        assert!(!intersect_host_capability_flags(&base, &HostCapabilityFlags { full_control_explicit_true: false, ..base }).live_streaming);
        assert!(!intersect_host_capability_flags(&HostCapabilityFlags { physical: false, ..base }, &base).physical);
        assert!(!intersect_host_capability_flags(&base, &HostCapabilityFlags { physical: false, ..base }).physical);
        assert!(!intersect_host_capability_flags(&HostCapabilityFlags { live_streaming: false, ..base }, &base).live_streaming);
        assert!(!intersect_host_capability_flags(&base, &HostCapabilityFlags { live_streaming: false, ..base }).live_streaming);
        assert!(!intersect_host_capability_flags(&HostCapabilityFlags { live_consent_version: Some(1), ..base }, &base).live_streaming);
        assert!(!intersect_host_capability_flags(&base, &HostCapabilityFlags { live_consent_version: None, ..base }).live_streaming);
        assert!(!intersect_host_capability_flags(&HostCapabilityFlags { observer_prompt: false, ..base }, &base).observer_prompt);
        assert!(!intersect_host_capability_flags(&base, &HostCapabilityFlags { observer_prompt: false, ..base }).observer_prompt);
        assert!(!intersect_host_capability_flags(&HostCapabilityFlags { observer_typed: false, ..base }, &base).observer_typed);
        assert!(!intersect_host_capability_flags(&base, &HostCapabilityFlags { observer_typed: false, ..base }).observer_typed);
        assert!(!intersect_host_capability_flags(&HostCapabilityFlags { observer_ghost: false, ..base }, &base).observer_ghost);
        assert!(!intersect_host_capability_flags(&base, &HostCapabilityFlags { observer_ghost: false, ..base }).observer_ghost);
    }
}

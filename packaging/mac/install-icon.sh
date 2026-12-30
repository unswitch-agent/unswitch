#!/usr/bin/env bash
# Creates /Applications/Unswitch.app (when writable) or ~/Applications/Unswitch.app locally on macOS (avoids Gatekeeper quarantine).
set -euo pipefail

INSTALL_ROOT="${1:-${UNSWITCH_HOME:-$HOME/.local/lib/unswitch}}"
SYS_APPS_DIR="${UNSWITCH_SYSTEM_APPS_DIR:-/Applications}"
AUTO_DEST=0
INSTALLED_TO_SYSTEM=0
if [ -n "${2:-}" ]; then
  DEST_APP="$2"
else
  AUTO_DEST=1
  SYS_APP="$SYS_APPS_DIR/Unswitch.app"
  if [ -d "$SYS_APPS_DIR" ] && [ -w "$SYS_APPS_DIR" ] && { [ ! -e "$SYS_APP" ] || { [ -O "$SYS_APP" ] && [ -w "$SYS_APP" ]; }; }; then
    DEST_APP="$SYS_APP"
    INSTALLED_TO_SYSTEM=1
  else
    DEST_APP="$HOME/Applications/Unswitch.app"
  fi
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_FALLBACK="$(cd "$SCRIPT_DIR/../.." && pwd)"
APP_ROOT="$INSTALL_ROOT/current"
if [ ! -f "$APP_ROOT/package.json" ]; then
  APP_ROOT="$REPO_FALLBACK"
fi

[ -f "$APP_ROOT/package.json" ] || { echo "install-icon.sh: cannot find Unswitch files under $APP_ROOT" >&2; exit 1; }

BUNDLE_LIB="$SCRIPT_DIR/bundle-lib.sh"
if [ ! -f "$BUNDLE_LIB" ]; then
  BUNDLE_LIB="$APP_ROOT/packaging/mac/bundle-lib.sh"
fi
# shellcheck source=packaging/mac/bundle-lib.sh
. "$BUNDLE_LIB"

VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$APP_ROOT/package.json" | head -n 1)"
VERSION="${VERSION:-0.1.17}"

# An installation from before runtime/node was always there can run on a Node.js from the PATH. An update from the app's
# menu has a shorter PATH that does not lead to it, so keep the one the app already uses.
RECORDED_NODE=""
RECORDED_PATHS="$DEST_APP/Contents/Resources/install-root.txt"
if [ -f "$RECORDED_PATHS" ] && [ "$(sed -n 1p "$RECORDED_PATHS")" = "$INSTALL_ROOT" ]; then
  RECORDED_NODE="$(sed -n 2p "$RECORDED_PATHS")"
fi
NODE_BIN=""
for candidate in \
  "$INSTALL_ROOT/runtime/node/bin/node" \
  "$INSTALL_ROOT/runtime/node" \
  "$RECORDED_NODE" \
  "$(command -v node 2>/dev/null || true)"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    NODE_BIN="$candidate"
    break
  fi
done

LOGO="$APP_ROOT/public/logo-symbol.png"
AGENT_DESKTOP_BIN=""
for ad_cand in \
  "${UNSWITCH_AGENT_DESKTOP_PATH:-}" \
  "$HOME/.local/bin/agent-desktop"; do
  if [ -n "$ad_cand" ] && [ -f "$ad_cand" ] && [ ! -L "$ad_cand" ] && [ -x "$ad_cand" ]; then
    AGENT_DESKTOP_BIN="$ad_cand"
    break
  fi
done

# Resolve code-signing identity BEFORE computing the input fingerprint so an older ad-hoc bundle
# upgrades once to the persistent local signing identity, while subsequent updates reuse the exact
# same signing certificate and preserve macOS Accessibility / Input Monitoring / Screen Recording grants.
SIGN_MODE="adhoc"
EFFECTIVE_SIGN_KEY="adhoc"
SIGN_ARGS=(--force --sign "-")
LOCAL_SIGNING_KEYCHAIN=""
LOCAL_SIGNING_SHA1=""
SCRATCH=""

cleanup_install_icon() {
  lock_local_mac_signing_keychain
  if [ -n "${SCRATCH:-}" ] && [ -d "$SCRATCH" ]; then
    rm -rf "$SCRATCH"
  fi
}
trap cleanup_install_icon EXIT

if [ -n "${SIGN_IDENTITY:-}" ]; then
  SIGN_MODE="developer-id"
  EFFECTIVE_SIGN_KEY="$SIGN_IDENTITY"
  SIGN_ARGS=(--force --sign "$SIGN_IDENTITY" --options runtime --timestamp)
elif ensure_local_mac_signing_identity; then
  SIGN_MODE="local-cert"
  EFFECTIVE_SIGN_KEY="local:$LOCAL_SIGNING_SHA1"
  SIGN_ARGS=(--force --keychain "$LOCAL_SIGNING_KEYCHAIN" --sign "$LOCAL_SIGNING_SHA1")
elif [ "${LOCAL_SIGNING_REQUIRED:-0}" = 1 ]; then
  echo "Unlock the login Keychain or recover the existing Unswitch signing identity before updating." >&2
  exit 1
fi

hash_file_or_absent() {
  if [ -f "$1" ]; then
    shasum -a 256 "$1" | awk '{print tolower($1)}'
  else
    printf 'absent\n'
  fi
}

compute_bundle_input_digest() {
  {
    printf 'version=%s\n' "$VERSION"
    printf 'install_root=%s\n' "$INSTALL_ROOT"
    printf 'node_bin=%s\n' "$NODE_BIN"
    printf 'arch=%s\n' "$(uname -m)"
    printf 'sign_identity=%s\n' "$EFFECTIVE_SIGN_KEY"
    printf 'skip_swiftc=%s\n' "${UNSWITCH_SKIP_SWIFTC:-0}"
    if has_mac_swiftc; then printf 'has_swiftc=1\n'; else printf 'has_swiftc=0\n'; fi
    printf 'bin_path=%s\n' "${UNSWITCH_BIN_PATH:-}"
    printf 'launcher=%s\n' "$(hash_file_or_absent "$APP_ROOT/packaging/mac/Launcher.swift")"
    printf 'launcher_proof=%s\n' "$(hash_file_or_absent "$APP_ROOT/packaging/mac/LauncherProof.swift")"
    printf 'finder_menu=%s\n' "$(hash_file_or_absent "$APP_ROOT/packaging/mac/FinderMenu.swift")"
    printf 'finder_menu_signing=%s\n' "$(hash_file_or_absent "$APP_ROOT/packaging/mac/finder-menu.entitlements")"
    printf 'finder_menu_builder=%s\n' "$(hash_file_or_absent "$APP_ROOT/packaging/mac/build-finder-menu.sh")"
    printf 'calendar=%s\n' "$(hash_file_or_absent "$APP_ROOT/packaging/mac/Calendar.swift")"
    printf 'calendar_plist=%s\n' "$(hash_file_or_absent "$APP_ROOT/packaging/mac/Calendar-Info.plist")"
    printf 'calendar_signing=%s\n' "$(hash_file_or_absent "$APP_ROOT/packaging/mac/calendar.entitlements")"
    printf 'calendar_builder=%s\n' "$(hash_file_or_absent "$APP_ROOT/packaging/mac/build-calendar.sh")"
    printf 'prebuilt_launcher=%s\n' "$(hash_file_or_absent "$APP_ROOT/server/mac-helpers/build/Unswitch")"
    printf 'prebuilt_finder_menu=%s\n' "$(hash_file_or_absent "$APP_ROOT/server/mac-helpers/build/unswitch-finder-menu")"
    printf 'prebuilt_observer=%s\n' "$(hash_file_or_absent "$APP_ROOT/server/mac-helpers/build/unswitch-observer")"
    printf 'prebuilt_input=%s\n' "$(hash_file_or_absent "$APP_ROOT/server/mac-helpers/build/unswitch-input")"
    printf 'prebuilt_mac_manifest=%s\n' "$(hash_file_or_absent "$APP_ROOT/server/mac-helpers/build/sources.sha256")"
    printf 'prebuilt_calendar=%s\n' "$(hash_file_or_absent "$APP_ROOT/server/calendar/build/unswitch-calendar")"
    printf 'prebuilt_calendar_manifest=%s\n' "$(hash_file_or_absent "$APP_ROOT/server/calendar/build/sources.sha256")"
    printf 'bundle_lib=%s\n' "$(hash_file_or_absent "$BUNDLE_LIB")"
    printf 'logo=%s\n' "$(hash_file_or_absent "$LOGO")"
    if [ -d "$APP_ROOT/plugins/fastforward/native" ]; then
      for swift_file in "$APP_ROOT/plugins/fastforward/native"/*.swift; do
        [ -f "$swift_file" ] || continue
        printf 'native:%s=%s\n' "$(basename "$swift_file")" "$(hash_file_or_absent "$swift_file")"
      done
    fi
    if [ -d "$APP_ROOT/plugins/fastforward/native/input-helper" ]; then
      for swift_file in "$APP_ROOT/plugins/fastforward/native/input-helper"/*.swift; do
        [ -f "$swift_file" ] || continue
        printf 'input-helper:%s=%s\n' "$(basename "$swift_file")" "$(hash_file_or_absent "$swift_file")"
      done
    fi
    printf 'disclosure_reviewer=%s\n' "$(hash_file_or_absent "$APP_ROOT/server/disclosure/build/disclosure-reviewer")"
    printf 'llama_server=%s\n' "$(hash_file_or_absent "$APP_ROOT/server/local-llm/build/llama-server")"
    printf 'agent_desktop=%s\n' "$(hash_file_or_absent "${AGENT_DESKTOP_BIN:-}")"
  } | shasum -a 256 | awk '{print tolower($1)}'
}

INPUT_DIGEST="$(compute_bundle_input_digest)"
if [ "${UNSWITCH_FORCE_REBUILD_APP:-0}" != "1" ] && [ -d "$DEST_APP" ] && [ -f "$DEST_APP/Contents/Resources/bundle-inputs.sha256" ]; then
  EXISTING_DIGEST="$(cat "$DEST_APP/Contents/Resources/bundle-inputs.sha256" 2>/dev/null || true)"
  if [ "$EXISTING_DIGEST" = "$INPUT_DIGEST" ]; then
    SIGNATURES_OK=1
    if command -v codesign >/dev/null 2>&1; then
      if ! codesign --verify --strict "$DEST_APP" >/dev/null 2>&1; then
        SIGNATURES_OK=0
      fi
      if [ -x "$DEST_APP/Contents/Resources/runtime/unswitch-observer" ] && ! codesign --verify --strict "$DEST_APP/Contents/Resources/runtime/unswitch-observer" >/dev/null 2>&1; then
        SIGNATURES_OK=0
      fi
    fi
    if [ "$SIGNATURES_OK" -eq 1 ]; then
      if [ "$AUTO_DEST" -eq 1 ] && [ "$INSTALLED_TO_SYSTEM" -eq 1 ] && [ "$DEST_APP" != "$HOME/Applications/Unswitch.app" ] && [ -f "$HOME/Applications/Unswitch.app/Contents/Resources/install-root.txt" ]; then
        rm -rf "$HOME/Applications/Unswitch.app"
      fi
      echo "macOS app bundle at $DEST_APP is up to date (preserving macOS permissions)."
      exit 0
    fi
  fi
fi

mkdir -p "$(dirname "$DEST_APP")"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/unswitch-icon.XXXXXX")"

STAGE_APP="$SCRATCH/Unswitch.app"
RES="$STAGE_APP/Contents/Resources"
mkdir -p "$STAGE_APP/Contents/MacOS" "$RES"

# Build AppIcon.icns and Info.plist using shared macOS bundle helpers.
if [ -f "$LOGO" ]; then
  build_mac_icns "$LOGO" "$RES" "$SCRATCH" 1
fi
write_mac_info_plist "$STAGE_APP/Contents/Info.plist" "$VERSION" "com.unswitch.app" "14.0"
write_mac_service_names "$RES"

# Record per-user install root (outside .app bundle) and Node path.
{
  printf '%s\n' "$INSTALL_ROOT"
  [ -n "$NODE_BIN" ] && printf '%s\n' "$NODE_BIN"
} > "$RES/install-root.txt"
chmod 0644 "$RES/install-root.txt"

ARCH="$(uname -m)"
SWIFT_TARGET="arm64-apple-macos14.0"
if [ "$ARCH" = "x86_64" ]; then
  SWIFT_TARGET="x86_64-apple-macos14.0"
fi

HAS_SWIFTC=0
if has_mac_swiftc; then
  HAS_SWIFTC=1
fi
MAC_HELPERS_DIR="$APP_ROOT/server/mac-helpers/build"
MAC_HELPERS_MANIFEST="$MAC_HELPERS_DIR/sources.sha256"
CALENDAR_PREBUILT_DIR="$APP_ROOT/server/calendar/build"
CALENDAR_PREBUILT_MANIFEST="$CALENDAR_PREBUILT_DIR/sources.sha256"

if [ "${UNSWITCH_SKIP_SWIFTC:-0}" != "1" ]; then
  # 1. Menu-bar launcher (`Unswitch`): prefer prebuilt helper, else compile if real swiftc exists, else shell wrapper.
  if prebuilt_mac_helper_valid launcher "$MAC_HELPERS_DIR/Unswitch" "$MAC_HELPERS_MANIFEST" "$APP_ROOT" "$ARCH"; then
    cp "$MAC_HELPERS_DIR/Unswitch" "$STAGE_APP/Contents/MacOS/Unswitch"
    chmod 0755 "$STAGE_APP/Contents/MacOS/Unswitch"
  elif [ "$HAS_SWIFTC" -eq 1 ]; then
    swiftc -O -target "$SWIFT_TARGET" \
      -o "$STAGE_APP/Contents/MacOS/Unswitch" \
      "$APP_ROOT/packaging/mac/Launcher.swift" \
      "$APP_ROOT/packaging/mac/LauncherProof.swift" \
      -framework AppKit -framework ApplicationServices
    chmod 0755 "$STAGE_APP/Contents/MacOS/Unswitch"
  else
    CLI_BIN="${UNSWITCH_BIN_PATH:-$HOME/.local/bin/unswitch}"
    CLI_BIN_QUOTED="$(sh_single_quote "$CLI_BIN")"
    cat > "$STAGE_APP/Contents/MacOS/Unswitch" <<SH
#!/bin/sh
export UNSWITCH_FROM_APP_WRAPPER=1
exec ${CLI_BIN_QUOTED} open
SH
    chmod 0755 "$STAGE_APP/Contents/MacOS/Unswitch"
    # A script can't answer Finder, so it offers nothing there.
    /usr/bin/plutil -remove NSServices "$STAGE_APP/Contents/Info.plist"
    echo "Note: Xcode Command Line Tools (swiftc) not found; created a shell-backed Unswitch.app." >&2
    echo "Run 'xcode-select --install' then 'unswitch icon install' for the native macOS menu bar icon." >&2
  fi

  # The Unswitch menu of Finder. It hands files to the native launcher, so an app without one leaves it out.
  if [ -f "$APP_ROOT/packaging/mac/finder-menu.entitlements" ] && [ -f "$LOGO" ] && command -v codesign >/dev/null 2>&1; then
    FINDER_MENU=""
    if prebuilt_mac_helper_valid finder "$MAC_HELPERS_DIR/unswitch-finder-menu" "$MAC_HELPERS_MANIFEST" "$APP_ROOT" "$ARCH"; then
      FINDER_MENU="$MAC_HELPERS_DIR/unswitch-finder-menu"
    elif [ "$HAS_SWIFTC" -eq 1 ]; then
      if bash "$APP_ROOT/packaging/mac/build-finder-menu.sh" "$SCRATCH/unswitch-finder-menu" "$ARCH" 2>"$SCRATCH/finder-menu-swiftc.log"; then
        FINDER_MENU="$SCRATCH/unswitch-finder-menu"
      else
        echo "Warning: could not compile the Unswitch menu for Finder:" >&2
        tail -n 10 "$SCRATCH/finder-menu-swiftc.log" >&2 || true
      fi
    fi
    if [ -n "$FINDER_MENU" ]; then
      add_mac_finder_menu "$STAGE_APP" "$FINDER_MENU" "$LOGO" "$VERSION" "14.0"
      codesign "${SIGN_ARGS[@]}" --entitlements "$APP_ROOT/packaging/mac/finder-menu.entitlements" "$STAGE_APP/Contents/PlugIns/UnswitchFinder.appex"
    fi
  fi

  mkdir -p "$RES/runtime"
  # 2. Fast-Forward observer helper (`unswitch-observer`)
  if prebuilt_mac_helper_valid observer "$MAC_HELPERS_DIR/unswitch-observer" "$MAC_HELPERS_MANIFEST" "$APP_ROOT" "$ARCH"; then
    cp "$MAC_HELPERS_DIR/unswitch-observer" "$RES/runtime/unswitch-observer"
    chmod 0755 "$RES/runtime/unswitch-observer"
  elif [ "$HAS_SWIFTC" -eq 1 ] && [ -d "$APP_ROOT/plugins/fastforward/native" ]; then
    if swiftc -O -target "$SWIFT_TARGET" \
      "$APP_ROOT/plugins/fastforward/native"/*.swift \
      -o "$RES/runtime/unswitch-observer.tmp" \
      -framework AppKit -framework ApplicationServices -framework ScreenCaptureKit \
      -framework Vision -framework Carbon -framework CoreImage -framework ImageIO 2>"$SCRATCH/observer-swiftc.log"; then
      mv "$RES/runtime/unswitch-observer.tmp" "$RES/runtime/unswitch-observer"
    else
      echo "Warning: could not compile macOS Fast-Forward observer helper:" >&2
      tail -n 10 "$SCRATCH/observer-swiftc.log" >&2 || true
      rm -f "$RES/runtime/unswitch-observer.tmp"
    fi
  fi
  if [ -x "$RES/runtime/unswitch-observer" ]; then
    chmod 0755 "$RES/runtime/unswitch-observer"
    if command -v codesign >/dev/null 2>&1; then
      codesign "${SIGN_ARGS[@]}" --identifier com.unswitch.observer "$RES/runtime/unswitch-observer"
    fi
    shasum -a 256 "$RES/runtime/unswitch-observer" | awk '{print tolower($1)}' > "$RES/observer.sha256"
    chmod 0644 "$RES/observer.sha256"
  fi

  # 3. Broker-only fast input helper (`unswitch-input`)
  if prebuilt_mac_helper_valid input "$MAC_HELPERS_DIR/unswitch-input" "$MAC_HELPERS_MANIFEST" "$APP_ROOT" "$ARCH"; then
    cp "$MAC_HELPERS_DIR/unswitch-input" "$RES/runtime/unswitch-input"
    chmod 0755 "$RES/runtime/unswitch-input"
  elif [ "$HAS_SWIFTC" -eq 1 ] && [ -d "$APP_ROOT/plugins/fastforward/native/input-helper" ]; then
    if swiftc -O -target "$SWIFT_TARGET" \
      "$APP_ROOT/plugins/fastforward/native/input-helper"/*.swift \
      -o "$RES/runtime/unswitch-input.tmp" \
      -framework AppKit -framework ApplicationServices -framework Carbon 2>"$SCRATCH/input-helper-swiftc.log"; then
      mv "$RES/runtime/unswitch-input.tmp" "$RES/runtime/unswitch-input"
    else
      echo "Warning: could not compile macOS fast input helper:" >&2
      tail -n 10 "$SCRATCH/input-helper-swiftc.log" >&2 || true
      rm -f "$RES/runtime/unswitch-input.tmp"
    fi
  fi
  if [ -x "$RES/runtime/unswitch-input" ]; then
    chmod 0755 "$RES/runtime/unswitch-input"
    if command -v codesign >/dev/null 2>&1; then
      codesign "${SIGN_ARGS[@]}" --identifier com.unswitch.input-helper "$RES/runtime/unswitch-input"
    fi
    shasum -a 256 "$RES/runtime/unswitch-input" | awk '{print tolower($1)}' > "$RES/input-helper.sha256"
    chmod 0644 "$RES/input-helper.sha256"
  fi

  # 4. Mac Calendar helper (`unswitch-calendar`)
  if prebuilt_mac_helper_valid calendar "$CALENDAR_PREBUILT_DIR/unswitch-calendar" "$CALENDAR_PREBUILT_MANIFEST" "$APP_ROOT" "$ARCH"; then
    cp "$CALENDAR_PREBUILT_DIR/unswitch-calendar" "$RES/runtime/unswitch-calendar"
    chmod 0755 "$RES/runtime/unswitch-calendar"
  elif [ "$HAS_SWIFTC" -eq 1 ] && [ -f "$APP_ROOT/packaging/mac/build-calendar.sh" ]; then
    bash "$APP_ROOT/packaging/mac/build-calendar.sh" "$SCRATCH/calendar" "$ARCH"
    cp "$SCRATCH/calendar/unswitch-calendar" "$RES/runtime/unswitch-calendar"
    chmod 0755 "$RES/runtime/unswitch-calendar"
  fi
  if [ -x "$RES/runtime/unswitch-calendar" ]; then
    chmod 0755 "$RES/runtime/unswitch-calendar"
    if command -v codesign >/dev/null 2>&1; then
      codesign "${SIGN_ARGS[@]}" --identifier com.unswitch.calendar --entitlements "$APP_ROOT/packaging/mac/calendar.entitlements" "$RES/runtime/unswitch-calendar"
    fi
    shasum -a 256 "$RES/runtime/unswitch-calendar" | awk '{print tolower($1)}' > "$RES/calendar.sha256"
    chmod 0644 "$RES/calendar.sha256"
  fi

  # 5. Prebuilt native C++ helpers (signed and sealed with base-OS codesign; no swiftc needed).
  for pair in \
    "disclosure/build/disclosure-reviewer:com.unswitch.disclosure-reviewer:disclosure-reviewer.sha256" \
    "local-llm/build/llama-server:com.unswitch.local-llm:local-llm.sha256"; do
    rel_bin="${pair%%:*}"
    rest="${pair#*:}"
    ident="${rest%%:*}"
    digest_name="${rest#*:}"
    src_bin="$APP_ROOT/server/$rel_bin"
    if [ -x "$src_bin" ] && [ -f "$src_bin" ]; then
      dst_bin="$RES/app/server/$rel_bin"
      mkdir -p "$(dirname "$dst_bin")"
      cp "$src_bin" "$dst_bin"
      chmod 0755 "$dst_bin"
      if command -v codesign >/dev/null 2>&1; then
        codesign "${SIGN_ARGS[@]}" --identifier "$ident" "$dst_bin"
      fi
      shasum -a 256 "$dst_bin" | awk '{print tolower($1)}' > "$RES/$digest_name"
      chmod 0644 "$RES/$digest_name"
    fi
  done
else
  CLI_BIN="${UNSWITCH_BIN_PATH:-$HOME/.local/bin/unswitch}"
  CLI_BIN_QUOTED="$(sh_single_quote "$CLI_BIN")"
  cat > "$STAGE_APP/Contents/MacOS/Unswitch" <<SH
#!/bin/sh
export UNSWITCH_FROM_APP_WRAPPER=1
exec ${CLI_BIN_QUOTED} open
SH
  chmod 0755 "$STAGE_APP/Contents/MacOS/Unswitch"
fi

if [ -n "${AGENT_DESKTOP_BIN:-}" ] && [ -f "$AGENT_DESKTOP_BIN" ] && [ ! -L "$AGENT_DESKTOP_BIN" ]; then
  mkdir -p "$RES/runtime"
  cp "$AGENT_DESKTOP_BIN" "$RES/runtime/agent-desktop"
  chmod 0755 "$RES/runtime/agent-desktop"
  if [ "${UNSWITCH_SKIP_SWIFTC:-0}" != "1" ] && command -v codesign >/dev/null 2>&1; then
    codesign "${SIGN_ARGS[@]}" --identifier com.unswitch.agent-desktop "$RES/runtime/agent-desktop"
  fi
fi

# Record bundle input fingerprint inside the sealed app before signing.
printf '%s\n' "$INPUT_DIGEST" > "$RES/bundle-inputs.sha256"
chmod 0644 "$RES/bundle-inputs.sha256"

if command -v codesign >/dev/null 2>&1; then
  codesign "${SIGN_ARGS[@]}" --identifier com.unswitch.app "$STAGE_APP"
  codesign --verify --strict "$STAGE_APP"
  if [ -x "$RES/runtime/unswitch-observer" ]; then
    codesign --verify --strict "$RES/runtime/unswitch-observer"
  fi
fi

REPLACED_EXISTING=0
PREV_DR=""
PREV_ADHOC=0
if [ -d "$DEST_APP" ]; then
  REPLACED_EXISTING=1
  PREV_DR="$(mac_app_designated_req "$DEST_APP" || true)"
  if mac_app_is_adhoc "$DEST_APP"; then
    PREV_ADHOC=1
  fi
fi
NEW_DR="$(mac_app_designated_req "$STAGE_APP" || true)"

DEST_PARENT="$(dirname "$DEST_APP")"
STAGED_SIBLING="$DEST_PARENT/.Unswitch.app.staging.$$"
BACKUP_APP="$DEST_PARENT/.Unswitch.app.backup.$$"
rm -rf "$STAGED_SIBLING" "$BACKUP_APP"
mv "$STAGE_APP" "$STAGED_SIBLING"
if [ -e "$DEST_APP" ]; then
  mv "$DEST_APP" "$BACKUP_APP"
fi
if mv "$STAGED_SIBLING" "$DEST_APP"; then
  rm -rf "$BACKUP_APP"
else
  if [ ! -e "$DEST_APP" ] && [ -e "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$DEST_APP" || true
  fi
  rm -rf "$STAGED_SIBLING"
  exit 1
fi

if [ "$AUTO_DEST" -eq 1 ] && [ "$INSTALLED_TO_SYSTEM" -eq 1 ] && [ "$DEST_APP" != "$HOME/Applications/Unswitch.app" ] && [ -f "$HOME/Applications/Unswitch.app/Contents/Resources/install-root.txt" ]; then
  rm -rf "$HOME/Applications/Unswitch.app"
fi

if [ "$REPLACED_EXISTING" -eq 1 ] && [ -n "$PREV_DR" ] && [ "$PREV_DR" = "$NEW_DR" ]; then
  echo "Installed macOS app icon at $DEST_APP (code-signing identity unchanged; macOS permissions preserved)."
elif [ "$SIGN_MODE" = "local-cert" ] && [ "$REPLACED_EXISTING" -eq 1 ] && [ "$PREV_ADHOC" -eq 1 ]; then
  echo "Installed macOS app icon at $DEST_APP (upgraded to a persistent local signing identity — future updates will preserve macOS permissions automatically)."
  echo "One-time note: if you previously granted Computer Use / Fast-Forward permissions to an older ad-hoc build, remove (−) and re-add Unswitch once in System Settings -> Privacy & Security."
else
  echo "Installed macOS app icon at $DEST_APP"
  if [ "$SIGN_MODE" = "adhoc" ] && [ "$REPLACED_EXISTING" -eq 1 ]; then
    echo "Note: ad-hoc reinstall updates the app signature. If you use Computer Use / Fast-Forward, remove (−) and re-add Unswitch in System Settings -> Privacy & Security."
  fi
fi

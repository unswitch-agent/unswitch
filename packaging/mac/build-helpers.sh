#!/usr/bin/env bash
# Precompiles the macOS Swift launcher, the menu for Finder and the Fast-Forward helpers (Unswitch,
# unswitch-finder-menu, unswitch-observer, unswitch-input) with minos <= 14.0 and writes a source-digest manifest so end users on stock
# Macs can install without Xcode Command Line Tools.
set -euo pipefail

mac="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$mac/../.." && pwd)"
out="${1:-$repo/server/mac-helpers/build}"
arch="${2:-$(uname -m)}"
case "$arch" in
  arm64|x86_64) ;;
  *) echo "Unsupported macOS helper architecture: $arch" >&2; exit 1 ;;
esac

MIN_OS="14.0"
export MACOSX_DEPLOYMENT_TARGET="$MIN_OS"
# shellcheck source=packaging/mac/check-minos.sh
. "$mac/check-minos.sh"
# shellcheck source=packaging/mac/bundle-lib.sh
. "$mac/bundle-lib.sh"

mkdir -p "$out"
tmp="$(mktemp -d "$out/.mac-helpers.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

target="$arch-apple-macos14.0"

# 1. Menu-bar launcher (`Unswitch`)
/usr/bin/swiftc -O -target "$target" \
  -o "$tmp/Unswitch" \
  "$mac/Launcher.swift" "$mac/LauncherProof.swift" \
  -framework AppKit -framework ApplicationServices
chmod 0755 "$tmp/Unswitch"
check_macho_minos "$tmp/Unswitch" "$MIN_OS"
lipo -archs "$tmp/Unswitch" | grep -qw "$arch"

# 2. Fast-Forward observer helper (`unswitch-observer`)
observer_sources=()
while IFS= read -r file; do
  observer_sources+=("$file")
done < <(find "$repo/plugins/fastforward/native" -maxdepth 1 -type f -name '*.swift' | LC_ALL=C sort)
[ "${#observer_sources[@]}" -gt 0 ] || { echo "Missing observer Swift sources." >&2; exit 1; }
/usr/bin/swiftc -O -target "$target" \
  "${observer_sources[@]}" \
  -o "$tmp/unswitch-observer" \
  -framework AppKit -framework ApplicationServices -framework ScreenCaptureKit \
  -framework Vision -framework Carbon -framework CoreImage -framework ImageIO
chmod 0755 "$tmp/unswitch-observer"
check_macho_minos "$tmp/unswitch-observer" "$MIN_OS"
lipo -archs "$tmp/unswitch-observer" | grep -qw "$arch"

# 3. Broker-only fast input helper (`unswitch-input`)
input_sources=()
while IFS= read -r file; do
  input_sources+=("$file")
done < <(find "$repo/plugins/fastforward/native/input-helper" -maxdepth 1 -type f -name '*.swift' | LC_ALL=C sort)
[ "${#input_sources[@]}" -gt 0 ] || { echo "Missing input-helper Swift sources." >&2; exit 1; }
/usr/bin/swiftc -O -target "$target" \
  "${input_sources[@]}" \
  -o "$tmp/unswitch-input" \
  -framework AppKit -framework ApplicationServices -framework Carbon
chmod 0755 "$tmp/unswitch-input"
check_macho_minos "$tmp/unswitch-input" "$MIN_OS"
lipo -archs "$tmp/unswitch-input" | grep -qw "$arch"

# 4. The Unswitch menu of Finder (`unswitch-finder-menu`)
bash "$mac/build-finder-menu.sh" "$tmp/unswitch-finder-menu" "$arch"
check_macho_minos "$tmp/unswitch-finder-menu" "$MIN_OS"
lipo -archs "$tmp/unswitch-finder-menu" | grep -qw "$arch"

{
  printf 'arch=%s\n' "$arch"
  printf 'launcher=%s\n' "$(mac_swift_sources_digest launcher "$repo")"
  printf 'finder=%s\n' "$(mac_swift_sources_digest finder "$repo")"
  printf 'observer=%s\n' "$(mac_swift_sources_digest observer "$repo")"
  printf 'input=%s\n' "$(mac_swift_sources_digest input "$repo")"
} > "$tmp/sources.sha256"
chmod 0644 "$tmp/sources.sha256"

mv -f "$tmp/Unswitch" "$out/Unswitch"
mv -f "$tmp/unswitch-finder-menu" "$out/unswitch-finder-menu"
mv -f "$tmp/unswitch-observer" "$out/unswitch-observer"
mv -f "$tmp/unswitch-input" "$out/unswitch-input"
mv -f "$tmp/sources.sha256" "$out/sources.sha256"

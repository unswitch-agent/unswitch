#!/usr/bin/env bash
# Build a standalone helper for CLI installs (including --no-icon). App bundles
# sign it again with their own identity and seal those final bytes separately.
set -euo pipefail
mac="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$mac/../.." && pwd)"
out="${1:-$mac/../../server/calendar/build}"
arch="${2:-$(uname -m)}"
case "$arch" in
  arm64|x86_64) ;;
  *) echo "Unsupported Mac calendar architecture." >&2; exit 1 ;;
esac
MIN_OS="14.0"
export MACOSX_DEPLOYMENT_TARGET="$MIN_OS"
# shellcheck source=packaging/mac/check-minos.sh
. "$mac/check-minos.sh"
# shellcheck source=packaging/mac/bundle-lib.sh
. "$mac/bundle-lib.sh"
mkdir -p "$out"
tmp="$(mktemp -d "$out/.calendar.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
binary="$tmp/unswitch-calendar"
/usr/bin/swiftc -O -target "$arch-apple-macos14.0" "$mac/Calendar.swift" \
  -framework EventKit -framework AppKit -framework CryptoKit \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$mac/Calendar-Info.plist" -o "$binary"
chmod 0755 "$binary"
check_macho_minos "$binary" "$MIN_OS"
/usr/bin/codesign --force --sign - --identifier com.unswitch.calendar --entitlements "$mac/calendar.entitlements" "$binary"
/usr/bin/codesign --verify --strict -R '=identifier "com.unswitch.calendar"' "$binary"
/usr/bin/shasum -a 256 "$binary" | awk '{print tolower($1)}' > "$tmp/calendar.sha256"
chmod 0644 "$tmp/calendar.sha256"
{
  printf 'arch=%s\n' "$arch"
  printf 'calendar=%s\n' "$(mac_swift_sources_digest calendar "$repo")"
} > "$tmp/sources.sha256"
chmod 0644 "$tmp/sources.sha256"
mv -f "$binary" "$out/unswitch-calendar"
mv -f "$tmp/calendar.sha256" "$out/calendar.sha256"
mv -f "$tmp/sources.sha256" "$out/sources.sha256"

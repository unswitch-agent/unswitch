#!/usr/bin/env bash
# Compiles the program of the Finder menu (FinderMenu.swift). bundle-lib.sh puts it into Unswitch.app as an extension.
# Usage: build-finder-menu.sh <output_file> [arch]
set -euo pipefail

mac="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="$1"
arch="${2:-$(uname -m)}"
case "$arch" in
  arm64|x86_64) ;;
  *) echo "Unsupported macOS Finder menu architecture: $arch" >&2; exit 1 ;;
esac

# An extension has no main function of its own: macOS starts it at _NSExtensionMain.
/usr/bin/swiftc -O -target "$arch-apple-macos14.0" -parse-as-library -application-extension -module-name UnswitchFinder \
  -Xlinker -e -Xlinker _NSExtensionMain \
  -o "$out" \
  "$mac/FinderMenu.swift" "$mac/LauncherProof.swift" \
  -framework AppKit -framework FinderSync
chmod 0755 "$out"

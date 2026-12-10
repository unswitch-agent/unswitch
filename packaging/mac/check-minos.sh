#!/bin/bash
# Shared Mach-O LC_BUILD_VERSION / LC_VERSION_MIN_MACOSX minimum macOS version checks.

macho_min_os() {
  otool -l "$1" | awk '
    /cmd LC_BUILD_VERSION/ { mode = "build"; next }
    /cmd LC_VERSION_MIN_MACOSX/ { mode = "legacy"; next }
    /cmd / { mode = ""; next }
    mode == "build" && $1 == "minos" { print $2; exit }
    mode == "legacy" && $1 == "version" { print $2; exit }
  '
}

check_macho_minos() {
  local bin="$1"
  local max_minos="${2:-${MIN_OS:-${MACOSX_DEPLOYMENT_TARGET:-14.0}}}"
  local min_os
  min_os="$(macho_min_os "$bin")"
  if ! [[ "$min_os" =~ ^[0-9]+(\.[0-9]+)*$ ]]; then
    printf 'error: could not read a macOS deployment target from %s\n' "$bin" >&2
    return 1
  fi
  if [ "$(printf '%s\n' "$max_minos" "$min_os" | sort -V | tail -n 1)" != "$max_minos" ]; then
    printf 'error: %s requires macOS %s, which exceeds %s. Rebuild it for macOS %s.\n' \
      "$bin" "$min_os" "$max_minos" "$max_minos" >&2
    return 1
  fi
}

#!/bin/bash
# Build the Apple Silicon VM monitor used in the signed application.
set -euo pipefail
cd "$(dirname "$0")"
here=$PWD
missing=()
for tool in cmake meson ninja pkg-config python3 patch make curl tar shasum node; do
  command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
done
if [ "${#missing[@]}" -gt 0 ]; then
  printf 'Missing required QEMU build tool(s): %s\n' "${missing[*]}" >&2
  printf 'On macOS with Homebrew, install them with:\n  brew install cmake meson ninja pkgconf\n' >&2
  exit 1
fi
work=$(mktemp -d)
cleanup() {
  if [ "$1" -ne 0 ] && [ "${QEMU_KEEP_FAILED_WORK:-0}" = 1 ]; then
    printf 'QEMU build failed. Private build directory retained at %s\n' "$work" >&2
  else
    rm -rf "$work"
  fi
}
trap 'cleanup $?' EXIT
version=11.1.3
tarball_sha256=5a8289c7940dc77d3873c81a6c29ba3afe1446fc9d36e77fa1658cdbecb84b22
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-14.0}"
source_url="https://download.qemu.org/qemu-$version.tar.xz"
# Optional cache contains source archives only. Verify every archive, including cached ones.
fetch_source() {
  local url="$1" checksum="$2" destination="$3" archive="$work/${1##*/}"
  if [ -n "${QEMU_SOURCE_CACHE:-}" ] && [ -f "$QEMU_SOURCE_CACHE/${url##*/}" ]; then
    cp "$QEMU_SOURCE_CACHE/${url##*/}" "$archive"
  else
    curl --fail --location --retry 2 --output "$archive" "$url"
  fi
  printf '%s  %s\n' "$checksum" "$archive" | shasum -a 256 -c -
  tar -xf "$archive" -C "$destination"
}
fetch_source "$source_url" "$tarball_sha256" "$work"
. "$here/build-deps.sh"
mkdir "$work/build"
cd "$work/build"
dtc="$native/dtc"
"$work/qemu-$version/configure" --prefix=/usr/local --target-list=aarch64-softmmu --without-default-features \
  --enable-system --enable-hvf --enable-fdt=system \
  --extra-cflags="-I$dtc/include -I$native/gettext/include -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" \
  --extra-ldflags="-L$dtc/lib -L$native/gettext/lib -L$native/pcre2/lib -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" \
  --disable-tcg --disable-user --disable-slirp --disable-tools --disable-docs --audio-drv-list= --disable-werror
ninja -j4 qemu-system-aarch64
mkdir -p "$work/bundle/qemu-bundle/usr/local/share/qemu"
cp "$work/qemu-$version/pc-bios/efi-virtio.rom" "$work/bundle/qemu-bundle/usr/local/share/qemu/"
PYTHONDONTWRITEBYTECODE=1 python3 "$here/bundle.py" \
  "$PWD/qemu-system-aarch64" "$work/bundle" "$work/qemu-$version" "$source_url" \
  "$version" "$tarball_sha256" "$MACOSX_DEPLOYMENT_TARGET"
# shellcheck source=../mac/check-minos.sh
. "$here/../mac/check-minos.sh"
for binary in "$work/bundle/qemu-system-aarch64" "$work/bundle"/*.dylib; do
  check_macho_minos "$binary" "$MACOSX_DEPLOYMENT_TARGET"
done
node "$here/verify-bundle.mjs" "$work/bundle"
mkdir -p "$here/build"
previous="$work/previous"
if [ -e "$here/build/qemu" ]; then mv "$here/build/qemu" "$previous"; fi
if ! mv "$work/bundle" "$here/build/qemu"; then
  if [ -e "$previous" ]; then mv "$previous" "$here/build/qemu"; fi
  exit 1
fi

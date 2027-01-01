#!/usr/bin/env bash
# Builds the full Windows WSL 2 runtime rootfs archive (`unswitch-wsl-<arch>.tar.gz`)
# on a Linux builder with the pinned Linux Gondolin guest bundle present.
set -euo pipefail
cd "$(dirname "$0")/../.."
arch=$(node -p 'process.arch')
bundle="server/guest/build/linux-$arch"
test -x "$bundle/gondolind" && test -f "$bundle/release.json" && test -s "$bundle/Gondolin-LICENSE"
node server/guest/verify-bundle.mjs "$bundle"

out="packaging/windows/build"
mkdir -p "$out"
work=$(mktemp -d "$out/.wsl-runtime-XXXXXXXX")
container=
cleanup() {
  if [ -n "$container" ]; then docker rm "$container" >/dev/null; fi
  rm -rf "$work"
}
trap cleanup EXIT

mkdir -p "$work/context/licenses"
node_version=$(node -p 'require("./packaging/toolchain-pins.json").node.version')
node_file=$(node -p 'require("./packaging/toolchain-pins.json").node.tarballs["linux-" + process.arch].file')
node_sha=$(node -p 'require("./packaging/toolchain-pins.json").node.tarballs["linux-" + process.arch].sha256')
curl --fail --location --proto '=https' --retry 3 --output "$work/context/node.tar.xz" "https://nodejs.org/dist/v$node_version/$node_file"
printf '%s  %s\n' "$node_sha" "$work/context/node.tar.xz" | sha256sum --check -
cp packaging/windows/wsl-controller "$work/context/"
cp packaging/windows/unswitch-wsl-start "$work/context/"
cp server/guest/verify-bundle.mjs "$work/context/verify-bundle.mjs"
cp -a "$bundle" "$work/context/bundle"
cp LICENSE "$work/context/licenses/Unswitch-LICENSE"
cp packaging/mac/licenses/GPL-2.0.txt packaging/mac/licenses/GPL-3.0.txt packaging/mac/licenses/LGPL-3.0.txt "$work/context/licenses/"
cp packaging/guest/THIRD_PARTY_NOTICES.txt "$work/context/licenses/GUEST_THIRD_PARTY_NOTICES.txt"
cat > "$work/context/licenses/THIRD_PARTY_NOTICES.txt" <<NOTICES
Unswitch WSL2 Runtime Distribution — Third-Party Licenses and Notices

This WSL2 rootfs distribution bundles open-source components whose full licenses are included in /opt/unswitch/licenses/:

- Unswitch (MIT): /opt/unswitch/licenses/Unswitch-LICENSE
- Ubuntu 24.04 LTS base packages, Bubblewrap (LGPL-2.0-or-later), Git (GPL-2.0-only), curl, GNU tar (GPL-3.0-or-later), xz-utils,
  e2fsprogs (GPL-2.0-only and component licenses), lz4 (GPL-2.0-or-later and BSD-2-Clause), cpio (GPL-3.0-or-later), kmod (GPL-2.0-or-later and LGPL-2.1-or-later), iPXE firmware,
  and host-architecture QEMU system emulator (qemu-system-arm or qemu-system-x86, qemu-utils — GPL-2.0-only / GPL-2.0-or-later
  and component licenses; OpenSSL — Apache-2.0; ca-certificates):
  Complete installed package & source-package version manifest: /opt/unswitch/licenses/ubuntu-packages.txt
  Debian/Ubuntu copyright files: /opt/unswitch/licenses/*-copyright, /opt/unswitch/licenses/LGPL-2.0.txt
  Corresponding Ubuntu source packages and build metadata: https://archive.ubuntu.com/ubuntu/pool/
  Upstream QEMU source releases: https://download.qemu.org/
  Upstream Bubblewrap source releases: https://github.com/containers/bubblewrap
- Node.js $node_version (MIT and bundled dependencies): /opt/unswitch/licenses/Node-LICENSE (https://nodejs.org/)
- Gondolin guest sandbox runtime (Apache-2.0; modified by Unswitch, patches in packaging/guest/*.patch): /opt/unswitch/guest/Gondolin-LICENSE
- libkrunfw v5.2.1 (GPL-2.0-only; upstream source: https://github.com/containers/libkrunfw): /opt/unswitch/licenses/GPL-2.0.txt
- Alpine Linux 3.23.7 guest VM image (Linux kernel linux-virt GPL-2.0-only, BusyBox GPL-2.0-only, apk-tools/scanelf/alpine-baselayout GPL-2.0-only,
  musl-utils GPL-2.0-or-later, GNU Bash GPL-3.0-or-later, GCC/binutils/make/patch GPL-3.0-or-later with GCC Runtime Library Exception
  for runtime libraries, ca-certificates-bundle MPL-2.0 AND MIT): see GUEST_THIRD_PARTY_NOTICES.txt, GPL-2.0.txt, GPL-3.0.txt,
  and LGPL-3.0.txt. Alpine 3.23 corresponding sources: https://dl-cdn.alpinelinux.org/alpine/v3.23/
NOTICES

qemu_pkg="qemu-system-x86"
if [ "$arch" = "arm64" ]; then qemu_pkg="qemu-system-arm"; fi
docker build -f packaging/windows/wsl-runtime.Dockerfile --iidfile "$work/image" "$work/context"
image=$(cat "$work/image")
docker run --rm --user unswitch "$image" /bin/sh -ec "
  test \"\$(/usr/bin/node --version)\" = \"v$node_version\" &&
  test -s /usr/include/node/node_api.h &&
  /usr/bin/bwrap --version &&
  /usr/bin/pkill --version &&
  command -v mke2fs debugfs lz4 cpio modprobe &&
  /opt/unswitch/guest/gondolind --version &&
  test -s /usr/lib/ipxe/qemu/efi-virtio.rom &&
  /usr/bin/node --disable-sigusr1 /usr/local/libexec/unswitch-verify-bundle.mjs --sealed /opt/unswitch/guest &&
  test ! -w /opt/unswitch/guest &&
  test -s /opt/unswitch/guest/Gondolin-LICENSE &&
  test -s /opt/unswitch/licenses/Node-LICENSE &&
  test -s /opt/unswitch/licenses/LGPL-2.0.txt &&
  test -s /opt/unswitch/licenses/THIRD_PARTY_NOTICES.txt &&
  test -s /opt/unswitch/licenses/GUEST_THIRD_PARTY_NOTICES.txt &&
  test -s /opt/unswitch/licenses/ubuntu-packages.txt &&
  for pkg in qemu-system-common $qemu_pkg ipxe-qemu qemu-utils openssl ca-certificates bubblewrap git curl tar xz-utils procps e2fsprogs lz4 cpio kmod; do
    test -s \"/opt/unswitch/licenses/\$pkg-copyright\"
  done &&
  printf '%s\\n' '[automount]' 'enabled=false' 'mountFsTab=false' '[interop]' 'enabled=false' 'appendWindowsPath=false' '[network]' 'generateResolvConf=true' '[user]' 'default=unswitch' | cmp -s - /etc/wsl.conf
"
container=$(docker create "$image")
docker export "$container" | gzip -1 > "$work/wsl.tar.gz"
mv "$work/wsl.tar.gz" "$out/unswitch-wsl-$arch.tar.gz"
(cd "$out" && sha256sum "unswitch-wsl-$arch.tar.gz" > "unswitch-wsl-$arch.tar.gz.sha256")

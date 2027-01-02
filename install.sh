#!/bin/sh
# Unswitch single-command installer & updater for macOS and Linux.
# Zero OS installer packages (.pkg/.dmg/.deb); downloads SHA-256-verified release archives
# (or builds from source with --from-source) and creates a local native app icon.
set -eu

REPO_URL="https://github.com/unswitch-agent/unswitch.git"
# BEGIN generated Node pins
PINNED_NODE_VERSION="22.24.0"
PINNED_DARWIN_X64_NODE_SHA256="69056ebc84cffca68420333923a49f5add99040b42d3245d72d55f21b0f09322"
PINNED_DARWIN_ARM64_NODE_SHA256="f9ae3f7a1f6b2824904a30a5c9bb0b9cd9ef0d8fbc1f1c9545adaa5bc8f071b8"
PINNED_LINUX_X64_NODE_SHA256="d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2"
PINNED_LINUX_ARM64_NODE_SHA256="2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152"
# END generated Node pins
PINNED_AGENT_DESKTOP_VERSION="v1.4.0"
PINNED_AD_SHA256_DARWIN_ARM64="39f611c44c6e1b3619356bc081f535030b3e096df7e8a39994eb9667417a6fb2"
PINNED_AD_SHA256_DARWIN_X64="4ebddfbb7f0bb46d6ae08a46f30a02a14943cef0a6bbdefcc5aa9508018c59f6"
PINNED_AD_SHA256_LINUX_X64="f602cc8c33374a99bdb03d9af3ebe1abc36b0216d18c6914cb780960139cf6f3"
PINNED_AD_SHA256_LINUX_ARM64="40132c7eb6d9e4393137ba6a6700848c3114966cd75fea45618bbd72e0be898d"

FROM_SOURCE=0
NO_ICON=0
AUTO_APPROVE_DEPS=0
SKIP_DEP_INSTALL=0
TARGET_VERSION=""
LOCAL_REPO=""
UNSWITCH_HOME="${UNSWITCH_HOME:-$HOME/.local/lib/unswitch}"
BIN_DIR="$HOME/.local/bin"
RELEASE_BASE=""
GONDOLIN_SOURCE_DIR=""
GUEST_RUSTUP_TOOLCHAIN=""
DEFERRED_ZIG_INSTALL=0

usage() {
  cat <<'USAGE'
Install or update Unswitch (macOS & Linux)

Options:
  --version <tag>       Install a specific release tag (e.g. v0.1.0)
  --from-source         Clone and build locally instead of downloading release tarballs
  --local-repo <path>   Install directly from a local clone without pulling from GitHub
  -y, --yes             Install missing system/build dependencies without prompting
  --no-install-deps     Do not install missing system/build dependencies automatically
  --no-icon             Skip creating the native OS application icon
  --dir <path>          Install root (default: ~/.local/lib/unswitch)
  --release-base <uri>  Override release base URL or local directory (for testing)
  -h, --help            Show this help message
USAGE
}

validate_semver() {
  case "$1" in
    *[!0-9A-Za-z.+-]*) return 1 ;;
  esac
  printf '%s\n' "$1" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
}

sh_single_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --from-source) FROM_SOURCE=1 ;;
    --no-icon) NO_ICON=1 ;;
    -y|--yes) AUTO_APPROVE_DEPS=1 ;;
    --no-install-deps) SKIP_DEP_INSTALL=1 ;;
    --version) shift; [ "$#" -gt 0 ] && [ -n "${1:-}" ] || { echo "Missing value for --version" >&2; exit 1; }; TARGET_VERSION="$1" ;;
    --version=*) TARGET_VERSION="${1#--version=}"; [ -n "$TARGET_VERSION" ] || { echo "Missing value for --version" >&2; exit 1; } ;;
    --local-repo) shift; [ "$#" -gt 0 ] && [ -n "${1:-}" ] || { echo "Missing value for --local-repo" >&2; exit 1; }; LOCAL_REPO="$1" ;;
    --local-repo=*) LOCAL_REPO="${1#--local-repo=}"; [ -n "$LOCAL_REPO" ] || { echo "Missing value for --local-repo" >&2; exit 1; } ;;
    --dir) shift; [ "$#" -gt 0 ] && [ -n "${1:-}" ] || { echo "Missing value for --dir" >&2; exit 1; }; UNSWITCH_HOME="$1" ;;
    --dir=*) UNSWITCH_HOME="${1#--dir=}"; [ -n "$UNSWITCH_HOME" ] || { echo "Missing value for --dir" >&2; exit 1; } ;;
    --release-base) shift; [ "$#" -gt 0 ] || { echo "Missing value for --release-base" >&2; exit 1; }; RELEASE_BASE="$1" ;;
    --release-base=*) RELEASE_BASE="${1#--release-base=}" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
  shift
done

if [ -n "$TARGET_VERSION" ] && ! validate_semver "$TARGET_VERSION"; then
  echo "Invalid --version value (expected SemVer like v0.1.0): $TARGET_VERSION" >&2
  exit 1
fi
if [ -z "$UNSWITCH_HOME" ] || printf '%s' "$UNSWITCH_HOME" | LC_ALL=C grep -q '[[:cntrl:]]'; then
  echo "Invalid --dir path." >&2
  exit 1
fi

resolve_abs_path() {
  target="$1"
  suffix=""
  probe="$target"
  while [ ! -d "$probe" ]; do
    if [ -L "$probe" ]; then echo "Unresolved link in installation path." >&2; exit 1; fi
    parent="$(dirname "$probe")"
    base="$(basename "$probe")"
    if [ -n "$suffix" ]; then
      suffix="$base/$suffix"
    else
      suffix="$base"
    fi
    if [ "$parent" = "$probe" ]; then
      break
    fi
    probe="$parent"
  done
  resolved_base="$(cd "$probe" 2>/dev/null && pwd -P)" || exit 1
  if [ -n "$suffix" ]; then
    printf '%s/%s\n' "${resolved_base%/}" "$suffix"
  else
    printf '%s\n' "$resolved_base"
  fi
}

if [ -n "$LOCAL_REPO" ]; then
  [ -z "$RELEASE_BASE" ] || { echo "--local-repo cannot be combined with --release-base." >&2; exit 1; }
  [ -z "$TARGET_VERSION" ] || { echo "--version cannot be used with --local-repo (the local folder is installed as-is without running git checkout/pull)." >&2; exit 1; }
  [ -d "$LOCAL_REPO" ] || { echo "Local repo directory not found: $LOCAL_REPO" >&2; exit 1; }
  LOCAL_REPO="$(cd "$LOCAL_REPO" && pwd -P)"
  if [ ! -f "$LOCAL_REPO/package.json" ] || [ ! -f "$LOCAL_REPO/cli/unswitch.mjs" ]; then
    echo "Directory does not look like an Unswitch repository: $LOCAL_REPO" >&2
    exit 1
  fi
  UNSWITCH_HOME_ABS="$(resolve_abs_path "$UNSWITCH_HOME")"
  case "$UNSWITCH_HOME_ABS" in
    "$LOCAL_REPO"|"$LOCAL_REPO"/*)
      echo "Install root (--dir) cannot be inside --local-repo." >&2
      exit 1
      ;;
  esac
fi

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"
case "$OS_RAW" in
  Darwin) PLAT="darwin" ;;
  Linux) PLAT="linux" ;;
  *) echo "install.sh supports macOS and Linux. On Windows PowerShell, use install.ps1." >&2; exit 1 ;;
esac
case "$ARCH_RAW" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x64" ;;
  *) echo "Unsupported CPU architecture: $ARCH_RAW" >&2; exit 1 ;;
esac

# Node may itself need installing. Protect user storage before creating,
# chmodding or replacing anything under the install path.
check_install_path() {
  case "/$1/" in */../*) echo "Choose an unambiguous installation or storage path." >&2; exit 1 ;; esac
  resolved="$(resolve_abs_path "$1")" || exit 1
  if [ "$PLAT" = darwin ]; then printf '%s\n' "$resolved" | LC_ALL=C tr '[:upper:]' '[:lower:]'
  else printf '%s\n' "$resolved"; fi
}
install_path="$(check_install_path "$UNSWITCH_HOME")"
if [ "$PLAT" = darwin ]; then default_data="$HOME/Library/Application Support/Unswitch"
else default_data="${XDG_DATA_HOME:-$HOME/.local/share}/unswitch"; fi
for store in "$default_data" "${UNSWITCH_DATA_DIR:-$default_data}"; do
  data_path="$(check_install_path "$store")"
  case "$install_path/" in "$data_path/"*) echo "Installation and data directories overlap." >&2; exit 1 ;; esac
  case "$data_path/" in "$install_path/"*) echo "Installation and data directories overlap." >&2; exit 1 ;; esac
done
if [ "$install_path" = / ] || [ -e "$UNSWITCH_HOME/broker-private" ]; then
  echo "Refusing unsafe installation directory." >&2; exit 1
fi
for managed in runtime releases src; do
  if [ -L "$UNSWITCH_HOME/$managed" ]; then echo "Refusing linked installation directory." >&2; exit 1; fi
done

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print tolower($1)}'
  else
    echo "Neither sha256sum nor shasum is installed." >&2
    exit 1
  fi
}

fetch_file() {
  src="$1"
  dst="$2"
  case "$src" in
    https://*)
      if command -v curl >/dev/null 2>&1; then
        curl --proto '=https' --tlsv1.2 -fsSL --retry 2 --output "$dst" "$src"
      elif command -v wget >/dev/null 2>&1; then
        wget --https-only --secure-protocol=TLSv1_2 -qO "$dst" "$src"
      else
        echo "Please install curl or wget first." >&2
        exit 1
      fi
      ;;
    file://*)
      cp "${src#file://}" "$dst"
      ;;
    /*|./*|../*)
      cp "$src" "$dst"
      ;;
    http://127.0.0.1:*|http://localhost:*)
      curl -fsSL --output "$dst" "$src"
      ;;
    *)
      echo "Refusing unsupported URL scheme: $src" >&2
      exit 1
      ;;
  esac
}

# Everything installed here runs on the pinned official Node.js in runtime/node, also with --local-repo and
# --from-source. A Node.js from the PATH can change underneath the app, for example with `brew upgrade`.
ensure_node() {
  installed_node="$UNSWITCH_HOME/runtime/node"
  if [ ! -L "$installed_node" ] && [ -x "$installed_node/bin/npm" ] &&
    [ "$("$installed_node/bin/node" -p 'process.versions.node' 2>/dev/null || true)" = "$PINNED_NODE_VERSION" ]; then
    NODE_BIN="$installed_node/bin/node"
    return 0
  fi

  case "$PLAT-$ARCH" in
    darwin-arm64) expected_node="$PINNED_DARWIN_ARM64_NODE_SHA256" ;;
    darwin-x64) expected_node="$PINNED_DARWIN_X64_NODE_SHA256" ;;
    linux-x64) expected_node="$PINNED_LINUX_X64_NODE_SHA256" ;;
    linux-arm64) expected_node="$PINNED_LINUX_ARM64_NODE_SHA256" ;;
    *) echo "Unsupported Node.js platform $PLAT-$ARCH" >&2; exit 1 ;;
  esac
  if [ "$PLAT" = linux ] && ! command -v xz >/dev/null 2>&1; then
    echo "Install xz first, to unpack Node.js. The package is xz-utils on Debian and Ubuntu, and xz on Fedora and Arch." >&2
    exit 1
  fi
  node_tarball="node-v${PINNED_NODE_VERSION}-${PLAT}-${ARCH}.tar.xz"
  echo "==> Downloading verified Node.js v${PINNED_NODE_VERSION} (${PLAT}-${ARCH})"
  node_archive="$SCRATCH/$node_tarball"
  fetch_file "https://nodejs.org/dist/v${PINNED_NODE_VERSION}/${node_tarball}" "$node_archive"
  actual_node="$(sha256_file "$node_archive")"
  [ "$actual_node" = "$expected_node" ] || { echo "Node SHA-256 mismatch: expected $expected_node, got $actual_node" >&2; exit 1; }

  # It takes its place together with the app, so an install that fails leaves both as they were.
  mkdir -p "$UNSWITCH_HOME/releases"
  NODE_WORK="$(mktemp -d "$UNSWITCH_HOME/releases/.download-XXXXXX")"
  NODE_STAGED="$NODE_WORK/node"
  mkdir -m 0755 "$NODE_STAGED"
  tar -xJf "$node_archive" --strip-components=1 -C "$NODE_STAGED"
  NODE_BIN="$NODE_STAGED/bin/node"
  [ "$("$NODE_BIN" -p 'process.versions.node')" = "$PINNED_NODE_VERSION" ] || {
    echo "Downloaded Node.js runtime failed its version check." >&2; exit 1;
  }
}

augment_tool_path() {
  if [ -d "$HOME/.cargo/bin" ]; then
    case ":${PATH:-}:" in
      *":$HOME/.cargo/bin:"*) ;;
      *) PATH="$HOME/.cargo/bin:$PATH" ;;
    esac
  fi
  if [ "$PLAT" = "darwin" ]; then
    for extra_dir in /opt/homebrew/bin /usr/local/bin; do
      if [ -x "$extra_dir/brew" ]; then
        case ":${PATH:-}:" in
          *":$extra_dir:"*) ;;
          *) PATH="$PATH:$extra_dir" ;;
        esac
      fi
    done
  else
    for extra_dir in /usr/sbin /sbin; do
      if [ -x "$extra_dir/mke2fs" ] || [ -x "$extra_dir/mkfs.ext4" ]; then
        case ":${PATH:-}:" in
          *":$extra_dir:"*) ;;
          *) PATH="$PATH:$extra_dir" ;;
        esac
      fi
    done
  fi
  export PATH
}

has_cmd_in_dirs() {
  probe_cmd="$1"
  shift
  if command -v "$probe_cmd" >/dev/null 2>&1; then
    return 0
  fi
  for probe_dir in "$@"; do
    if [ -x "$probe_dir/$probe_cmd" ]; then
      return 0
    fi
  done
  return 1
}

# Without efi-virtio.rom, QEMU refuses to start a guest that has a virtio PCI network card.
# Its folder differs between distributions and their releases, so ask the QEMU that
# Unswitch would start. If QEMU cannot say, do not report anything missing.
has_qemu_net_firmware() {
  firmware_qemu="$(command -v "$1" 2>/dev/null || true)"
  for probe_dir in /usr/bin /usr/local/bin; do
    if [ -x "$probe_dir/$1" ]; then firmware_qemu="$probe_dir/$1"; fi
  done
  firmware_dirs="$("$firmware_qemu" -L help 2>/dev/null </dev/null || true)"
  [ -n "$firmware_dirs" ] || return 0
  printf '%s\n' "$firmware_dirs" | (
    while IFS= read -r firmware_dir; do
      if [ -r "$firmware_dir/efi-virtio.rom" ]; then exit 0; fi
    done
    exit 1
  )
}

has_e2fsprogs() {
  if ! has_cmd_in_dirs mke2fs /usr/sbin /sbin /opt/homebrew/opt/e2fsprogs/sbin /opt/homebrew/opt/e2fsprogs/bin /usr/local/opt/e2fsprogs/sbin /usr/local/opt/e2fsprogs/bin && \
     ! has_cmd_in_dirs mkfs.ext4 /usr/sbin /sbin /opt/homebrew/opt/e2fsprogs/sbin /opt/homebrew/opt/e2fsprogs/bin /usr/local/opt/e2fsprogs/sbin /usr/local/opt/e2fsprogs/bin; then
    return 1
  fi
  has_cmd_in_dirs debugfs /usr/sbin /sbin /opt/homebrew/opt/e2fsprogs/sbin /opt/homebrew/opt/e2fsprogs/bin /usr/local/opt/e2fsprogs/sbin /usr/local/opt/e2fsprogs/bin
}

has_c_compiler() {
  command -v cc >/dev/null 2>&1 || command -v gcc >/dev/null 2>&1 || command -v clang >/dev/null 2>&1
}

has_cxx_compiler() {
  command -v c++ >/dev/null 2>&1 || command -v g++ >/dev/null 2>&1 || command -v clang++ >/dev/null 2>&1
}

version_at_least() {
  ver_str="$1"
  req_major="$2"
  req_minor="$3"
  clean_ver="$(printf '%s\n' "$ver_str" | sed -n 's/[^0-9]*\([0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1)"
  [ -n "$clean_ver" ] || return 1
  v_maj="${clean_ver%%.*}"
  v_min="${clean_ver#*.}"
  if [ "$v_maj" -gt "$req_major" ] 2>/dev/null; then
    return 0
  fi
  if [ "$v_maj" -eq "$req_major" ] 2>/dev/null && [ "$v_min" -ge "$req_minor" ] 2>/dev/null; then
    return 0
  fi
  return 1
}

has_modern_rust() {
  if command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1; then
    rustc_out="$(rustc --version 2>/dev/null || true)"
    if version_at_least "$rustc_out" 1 85; then
      return 0
    fi
  fi
  if command -v rustup >/dev/null 2>&1; then
    rustc_out="$(RUSTUP_TOOLCHAIN=1.95.0 rustc --version 2>/dev/null || true)"
    if version_at_least "$rustc_out" 1 85; then
      GUEST_RUSTUP_TOOLCHAIN="1.95.0"
      return 0
    fi
  fi
  return 1
}

has_zig_017() {
  if [ "$ARCH" = "arm64" ]; then
    zig_arch="aarch64"
  else
    zig_arch="x86_64"
  fi
  if [ "$PLAT" = "darwin" ]; then
    zig_os="macos"
  else
    zig_os="linux"
  fi
  zig_root="${ZIG_INSTALL_ROOT:-$HOME/.cache/gondolin/zig}"
  zig_cached="$zig_root/0.17.0/${zig_arch}-${zig_os}/zig"
  if [ -x "$zig_cached" ]; then
    return 0
  fi
  if command -v zig >/dev/null 2>&1; then
    zig_out="$(zig version 2>/dev/null || true)"
    if version_at_least "$zig_out" 0 17; then
      return 0
    fi
  fi
  return 1
}

detect_pkg_manager() {
  PKG_MGR="none"
  PKG_MGR_BIN=""
  ELEVATE_CMD=""
  if [ "$PLAT" = "darwin" ]; then
    if command -v brew >/dev/null 2>&1; then
      PKG_MGR="brew"
      PKG_MGR_BIN="$(command -v brew)"
    elif [ -x /opt/homebrew/bin/brew ]; then
      PKG_MGR="brew"
      PKG_MGR_BIN="/opt/homebrew/bin/brew"
    elif [ -x /usr/local/bin/brew ]; then
      PKG_MGR="brew"
      PKG_MGR_BIN="/usr/local/bin/brew"
    fi
    return 0
  fi

  if [ "$(id -u)" -ne 0 ]; then
    if command -v sudo >/dev/null 2>&1; then
      ELEVATE_CMD="sudo"
    elif command -v doas >/dev/null 2>&1; then
      ELEVATE_CMD="doas"
    fi
  fi

  if command -v pacman >/dev/null 2>&1; then
    PKG_MGR="pacman"
  elif command -v apt-get >/dev/null 2>&1; then
    PKG_MGR="apt"
  elif command -v dnf >/dev/null 2>&1; then
    PKG_MGR="dnf"
  elif command -v zypper >/dev/null 2>&1; then
    PKG_MGR="zypper"
  fi
}

append_unique_pkgs() {
  for candidate_pkg in "$@"; do
    [ -n "$candidate_pkg" ] || continue
    case " $PKGS_TO_INSTALL " in
      *" $candidate_pkg "*) ;;
      *)
        if [ -n "$PKGS_TO_INSTALL" ]; then
          PKGS_TO_INSTALL="$PKGS_TO_INSTALL $candidate_pkg"
        else
          PKGS_TO_INSTALL="$candidate_pkg"
        fi
        ;;
    esac
  done
}

join_label() {
  if [ -n "$1" ]; then
    printf '%s, %s' "$1" "$2"
  else
    printf '%s' "$2"
  fi
}

add_dep_pkgs() {
  dep_key="$1"
  case "$PKG_MGR:$dep_key" in
    pacman:gocryptfs|apt:gocryptfs|dnf:gocryptfs|zypper:gocryptfs) append_unique_pkgs gocryptfs fuse3 ;;
    pacman:bwrap) append_unique_pkgs bubblewrap ;;
    pacman:qemu)
      if [ "$ARCH" = "arm64" ]; then
        append_unique_pkgs qemu-system-aarch64
      else
        append_unique_pkgs qemu-system-x86
      fi
      ;;
    pacman:qemu-net-firmware) append_unique_pkgs qemu-common ;;
    pacman:secret-tool) append_unique_pkgs libsecret ;;
    pacman:python3) append_unique_pkgs python ;;
    pacman:zenity) append_unique_pkgs zenity ;;
    pacman:git) append_unique_pkgs git ;;
    pacman:tar) append_unique_pkgs tar ;;
    pacman:patch) append_unique_pkgs patch ;;
    pacman:cpio) append_unique_pkgs cpio ;;
    pacman:lz4) append_unique_pkgs lz4 ;;
    pacman:e2fsprogs) append_unique_pkgs e2fsprogs ;;
    pacman:cc|pacman:cxx) append_unique_pkgs base-devel ;;
    pacman:cmake) append_unique_pkgs cmake ;;
    pacman:rust) append_unique_pkgs rust ;;
    pacman:curl) append_unique_pkgs curl ;;
    pacman:xz) append_unique_pkgs xz ;;
    pacman:bash) append_unique_pkgs bash ;;

    apt:bwrap) append_unique_pkgs bubblewrap ;;
    apt:qemu)
      if [ "$ARCH" = "arm64" ]; then
        # Only a recommended package of qemu-system-arm, so it may be left out.
        append_unique_pkgs qemu-system-arm ipxe-qemu
      else
        append_unique_pkgs qemu-system-x86
      fi
      ;;
    apt:qemu-net-firmware) append_unique_pkgs ipxe-qemu ;;
    apt:secret-tool) append_unique_pkgs libsecret-tools ;;
    apt:python3) append_unique_pkgs python3 ;;
    apt:zenity) append_unique_pkgs zenity ;;
    apt:git) append_unique_pkgs git ;;
    apt:tar) append_unique_pkgs tar ;;
    apt:patch) append_unique_pkgs patch ;;
    apt:cpio) append_unique_pkgs cpio ;;
    apt:lz4) append_unique_pkgs lz4 ;;
    apt:e2fsprogs) append_unique_pkgs e2fsprogs ;;
    apt:cc|apt:cxx) append_unique_pkgs build-essential ;;
    apt:cmake) append_unique_pkgs cmake ;;
    apt:rustup) append_unique_pkgs rustup ;;
    apt:curl) append_unique_pkgs curl ;;
    apt:xz) append_unique_pkgs xz-utils ;;
    apt:bash) append_unique_pkgs bash ;;

    dnf:bwrap) append_unique_pkgs bubblewrap ;;
    dnf:qemu)
      if [ "$ARCH" = "arm64" ]; then
        append_unique_pkgs qemu-system-aarch64
      else
        append_unique_pkgs qemu-system-x86
      fi
      ;;
    dnf:qemu-net-firmware) append_unique_pkgs ipxe-roms-qemu ;;
    dnf:secret-tool) append_unique_pkgs libsecret ;;
    dnf:python3) append_unique_pkgs python3 ;;
    dnf:zenity) append_unique_pkgs zenity ;;
    dnf:git) append_unique_pkgs git ;;
    dnf:tar) append_unique_pkgs tar ;;
    dnf:patch) append_unique_pkgs patch ;;
    dnf:cpio) append_unique_pkgs cpio ;;
    dnf:lz4) append_unique_pkgs lz4 ;;
    dnf:e2fsprogs) append_unique_pkgs e2fsprogs ;;
    dnf:cc) append_unique_pkgs gcc make ;;
    dnf:cxx) append_unique_pkgs gcc-c++ make ;;
    dnf:cmake) append_unique_pkgs cmake ;;
    dnf:rust) append_unique_pkgs rust cargo ;;
    dnf:curl) append_unique_pkgs curl ;;
    dnf:xz) append_unique_pkgs xz ;;
    dnf:bash) append_unique_pkgs bash ;;

    zypper:bwrap) append_unique_pkgs bubblewrap ;;
    zypper:qemu)
      if [ "$ARCH" = "arm64" ]; then
        # Leap 15.6 only recommends the firmware. Newer releases provide it under this name too.
        append_unique_pkgs qemu-arm qemu-ipxe
      else
        append_unique_pkgs qemu-x86
      fi
      ;;
    zypper:qemu-net-firmware) append_unique_pkgs qemu-ipxe ;;
    zypper:secret-tool) append_unique_pkgs libsecret-tools ;;
    zypper:python3) append_unique_pkgs python3 ;;
    zypper:zenity) append_unique_pkgs zenity ;;
    zypper:git) append_unique_pkgs git ;;
    zypper:tar) append_unique_pkgs tar ;;
    zypper:patch) append_unique_pkgs patch ;;
    zypper:cpio) append_unique_pkgs cpio ;;
    zypper:lz4) append_unique_pkgs lz4 ;;
    zypper:e2fsprogs) append_unique_pkgs e2fsprogs ;;
    zypper:cc) append_unique_pkgs gcc make ;;
    zypper:cxx) append_unique_pkgs gcc-c++ make ;;
    zypper:cmake) append_unique_pkgs cmake ;;
    zypper:rust) append_unique_pkgs rust cargo ;;
    zypper:curl) append_unique_pkgs curl ;;
    zypper:xz) append_unique_pkgs xz ;;
    zypper:bash) append_unique_pkgs bash ;;

    brew:lz4) append_unique_pkgs lz4 ;;
    brew:e2fsprogs) append_unique_pkgs e2fsprogs ;;
    brew:cmake) append_unique_pkgs cmake ;;
    brew:rust) append_unique_pkgs rust ;;
    brew:meson) append_unique_pkgs meson ;;
    brew:ninja) append_unique_pkgs ninja ;;
    brew:pkg-config) append_unique_pkgs pkgconf ;;
    brew:xz) append_unique_pkgs xz ;;
    brew:git) append_unique_pkgs git ;;
  esac
}

format_pkg_cmd() {
  prefix=""
  if [ "$PLAT" != "darwin" ] && [ "$(id -u)" -ne 0 ]; then
    prefix="${ELEVATE_CMD:-sudo} "
  fi
  case "$PKG_MGR" in
    pacman) printf '%spacman -S --needed --noconfirm %s' "$prefix" "$PKGS_TO_INSTALL" ;;
    apt) printf '%sapt-get update && %sapt-get install -y %s' "$prefix" "$prefix" "$PKGS_TO_INSTALL" ;;
    dnf) printf '%sdnf install -y %s' "$prefix" "$PKGS_TO_INSTALL" ;;
    zypper) printf '%szypper --non-interactive install %s' "$prefix" "$PKGS_TO_INSTALL" ;;
    brew) printf 'brew install %s' "$PKGS_TO_INSTALL" ;;
    *) printf '' ;;
  esac
}

has_controlling_tty() {
  ( : < /dev/tty && : > /dev/tty ) 2>/dev/null
}

run_privileged() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif [ -n "$ELEVATE_CMD" ]; then
    if [ ! -t 0 ] && [ -t 1 ] && has_controlling_tty; then
      "$ELEVATE_CMD" "$@" < /dev/tty
    else
      "$ELEVATE_CMD" "$@"
    fi
  else
    return 1
  fi
}

can_prompt_user() {
  [ -t 0 ] || { [ -t 1 ] && has_controlling_tty; }
}

confirm_dep_install() {
  if [ "$SKIP_DEP_INSTALL" -eq 1 ]; then
    return 1
  fi
  if [ "$AUTO_APPROVE_DEPS" -eq 1 ]; then
    return 0
  fi
  if ! can_prompt_user; then
    return 1
  fi
  dep_reply=""
  if [ -t 0 ]; then
    printf 'Install missing dependencies now? [Y/n] ' >&2
    IFS= read -r dep_reply || dep_reply="n"
  else
    printf 'Install missing dependencies now? [Y/n] ' > /dev/tty
    IFS= read -r dep_reply < /dev/tty || dep_reply="n"
  fi
  case "$dep_reply" in
    ""|y|Y|yes|YES|Yes) return 0 ;;
    *) return 1 ;;
  esac
}

install_zig_017() {
  zig_repo_root="$1"
  [ -f "$zig_repo_root/packaging/guest/revision.mjs" ] || {
    echo "Cannot locate packaging/guest/revision.mjs to install pinned Zig 0.17.0." >&2
    return 1
  }
  zig_rev="$("$NODE_BIN" --input-type=module - "$zig_repo_root/packaging/guest/revision.mjs" <<'JS'
    import { pathToFileURL } from "node:url";
    const mod = await import(pathToFileURL(process.argv[2]).href);
    console.log(mod.revision);
JS
)"
  [ -n "$zig_rev" ] || { echo "Could not resolve pinned Gondolin revision for Zig install." >&2; return 1; }

  zig_gondolin_src=""
  if [ -n "${GONDOLIN_BUILD_SOURCE:-}" ] && [ -f "$GONDOLIN_BUILD_SOURCE/scripts/install-zig.sh" ]; then
    existing_rev="$(git -C "$GONDOLIN_BUILD_SOURCE" rev-parse HEAD 2>/dev/null || true)"
    if [ "$existing_rev" = "$zig_rev" ]; then
      zig_gondolin_src="$GONDOLIN_BUILD_SOURCE"
    fi
  fi
  if [ -z "$zig_gondolin_src" ]; then
    zig_gondolin_src="$SCRATCH/gondolin-src"
    rm -rf "$zig_gondolin_src"
    mkdir -p "$zig_gondolin_src"
    echo "==> Fetching pinned Gondolin tooling ($zig_rev)"
    git -C "$zig_gondolin_src" init --quiet
    git -C "$zig_gondolin_src" fetch --depth 1 https://github.com/earendil-works/gondolin.git "$zig_rev"
    git -C "$zig_gondolin_src" checkout --detach --quiet "$zig_rev"
    GONDOLIN_SOURCE_DIR="$zig_gondolin_src"
  fi

  echo "==> Installing verified Zig 0.17.0 into ${ZIG_INSTALL_ROOT:-$HOME/.cache/gondolin/zig}"
  PATH="$NODE_DIR:$PATH" bash "$zig_gondolin_src/scripts/install-zig.sh" 0.17.0
}

ensure_dependencies() {
  need_guest_build="${1:-0}"
  need_qemu_build="${2:-0}"
  need_helper_build="${3:-0}"
  guest_repo_root="${4:-}"

  augment_tool_path
  detect_pkg_manager

  PKGS_TO_INSTALL=""
  REQ_MISSING=""
  RUNTIME_MISSING=""
  OPT_MISSING=""
  BROWSER_MISSING=""
  NEED_RUSTUP_SETUP=0
  NEED_ZIG_SETUP=0
  NEED_XCODE_CLT=0
  MANUAL_RUST_HINT=0

  # 1. Linux runtime dependencies (recommended in all install modes)
  linux_qemu_bin=""
  QEMU_NET_FIRMWARE_LABEL="QEMU network firmware (efi-virtio.rom)"
  if [ "$PLAT" = "linux" ]; then
    if ! command -v bwrap >/dev/null 2>&1; then
      RUNTIME_MISSING="$(join_label "$RUNTIME_MISSING" "bwrap")"
      add_dep_pkgs bwrap
    fi
    if ! has_cmd_in_dirs gocryptfs /usr/bin || ! has_cmd_in_dirs fusermount3 /usr/bin; then
      RUNTIME_MISSING="$(join_label "$RUNTIME_MISSING" "gocryptfs and fuse3 for private tools")"
      add_dep_pkgs gocryptfs
    fi
    if [ "$ARCH" = "arm64" ]; then
      linux_qemu_bin="qemu-system-aarch64"
    else
      linux_qemu_bin="qemu-system-x86_64"
    fi
    if ! has_cmd_in_dirs "$linux_qemu_bin" /usr/local/bin /usr/bin; then
      RUNTIME_MISSING="$(join_label "$RUNTIME_MISSING" "$linux_qemu_bin")"
      add_dep_pkgs qemu
    elif [ "$ARCH" = "arm64" ] && ! has_qemu_net_firmware "$linux_qemu_bin"; then
      RUNTIME_MISSING="$(join_label "$RUNTIME_MISSING" "$QEMU_NET_FIRMWARE_LABEL")"
      add_dep_pkgs qemu-net-firmware
    fi
    # The desktop keyring helper calls libsecret with replacement disabled.
    # Headless installations use their operator-provided key directly.
    linux_desktop="${DISPLAY:-}${WAYLAND_DISPLAY:-}${XDG_CURRENT_DESKTOP:-}${DBUS_SESSION_BUS_ADDRESS:-}"
    if [ -n "$linux_desktop" ] && [ ! -x /usr/bin/python3 ]; then
      RUNTIME_MISSING="$(join_label "$RUNTIME_MISSING" "python3")"
      add_dep_pkgs python3
    fi
    if ! has_cmd_in_dirs secret-tool /usr/bin /bin; then
      RUNTIME_MISSING="$(join_label "$RUNTIME_MISSING" "secret-tool")"
      add_dep_pkgs secret-tool
    fi
    if [ ! -x /usr/bin/zenity ] && ! command -v zenity >/dev/null 2>&1; then
      RUNTIME_MISSING="$(join_label "$RUNTIME_MISSING" "zenity")"
      add_dep_pkgs zenity
    fi
  fi

  # Hosted Browser is on by default and builds its image with these. Everything else works without them.
  if [ "$need_guest_build" -ne 1 ]; then
    if ! command -v lz4 >/dev/null 2>&1; then
      BROWSER_MISSING="$(join_label "$BROWSER_MISSING" "lz4")"
      add_dep_pkgs lz4
    fi
    if ! command -v cpio >/dev/null 2>&1; then
      BROWSER_MISSING="$(join_label "$BROWSER_MISSING" "cpio")"
      add_dep_pkgs cpio
    fi
    if ! has_e2fsprogs; then
      BROWSER_MISSING="$(join_label "$BROWSER_MISSING" "e2fsprogs")"
      add_dep_pkgs e2fsprogs
    fi
  fi

  # 2. Required guest VM build dependencies (only when building the guest bundle)
  if [ "$need_guest_build" -eq 1 ]; then
    if ! command -v git >/dev/null 2>&1; then
      REQ_MISSING="$(join_label "$REQ_MISSING" "git")"
      add_dep_pkgs git
      [ "$PLAT" = "darwin" ] && [ "$PKG_MGR" = "none" ] && NEED_XCODE_CLT=1
    fi
    if ! command -v tar >/dev/null 2>&1; then
      REQ_MISSING="$(join_label "$REQ_MISSING" "tar")"
      add_dep_pkgs tar
    fi
    if ! command -v patch >/dev/null 2>&1; then
      REQ_MISSING="$(join_label "$REQ_MISSING" "patch")"
      add_dep_pkgs patch
    fi
    if ! command -v cpio >/dev/null 2>&1; then
      REQ_MISSING="$(join_label "$REQ_MISSING" "cpio")"
      add_dep_pkgs cpio
    fi
    if ! command -v lz4 >/dev/null 2>&1; then
      REQ_MISSING="$(join_label "$REQ_MISSING" "lz4")"
      add_dep_pkgs lz4
    fi
    if ! has_e2fsprogs; then
      REQ_MISSING="$(join_label "$REQ_MISSING" "e2fsprogs (mke2fs/debugfs)")"
      add_dep_pkgs e2fsprogs
    fi
    if ! has_c_compiler; then
      REQ_MISSING="$(join_label "$REQ_MISSING" "C compiler (cc/gcc/clang)")"
      add_dep_pkgs cc
      [ "$PLAT" = "darwin" ] && NEED_XCODE_CLT=1
    fi
    if ! has_modern_rust; then
      REQ_MISSING="$(join_label "$REQ_MISSING" "cargo/rustc (>= 1.85)")"
      if command -v rustup >/dev/null 2>&1; then
        NEED_RUSTUP_SETUP=1
      elif [ "$PKG_MGR" = "apt" ]; then
        if apt-cache show rustup >/dev/null 2>&1; then
          add_dep_pkgs rustup
          NEED_RUSTUP_SETUP=1
        else
          MANUAL_RUST_HINT=1
        fi
      elif [ "$PKG_MGR" = "pacman" ] || [ "$PKG_MGR" = "dnf" ] || [ "$PKG_MGR" = "zypper" ] || [ "$PKG_MGR" = "brew" ]; then
        add_dep_pkgs rust
      else
        MANUAL_RUST_HINT=1
      fi
    fi
    if ! has_zig_017; then
      REQ_MISSING="$(join_label "$REQ_MISSING" "zig (>= 0.17.0)")"
      NEED_ZIG_SETUP=1
      if ! command -v bash >/dev/null 2>&1; then
        add_dep_pkgs bash
      fi
      if ! command -v curl >/dev/null 2>&1; then
        add_dep_pkgs curl
      fi
      if ! command -v xz >/dev/null 2>&1; then
        add_dep_pkgs xz
      fi
    fi
  fi

  # 3. macOS bundled QEMU build dependencies
  if [ "$PLAT" = "darwin" ] && [ "$need_qemu_build" -eq 1 ]; then
    for qtool in cmake meson ninja pkg-config; do
      if ! command -v "$qtool" >/dev/null 2>&1; then
        REQ_MISSING="$(join_label "$REQ_MISSING" "$qtool (for QEMU build)")"
        add_dep_pkgs "$qtool"
      fi
    done
    if ! has_c_compiler || ! command -v make >/dev/null 2>&1; then
      NEED_XCODE_CLT=1
    fi
  fi

  # 4. Optional native helpers (disclosure-reviewer & llama-server)
  if [ "$need_helper_build" -eq 1 ]; then
    if ! command -v cmake >/dev/null 2>&1; then
      OPT_MISSING="$(join_label "$OPT_MISSING" "cmake")"
      add_dep_pkgs cmake
    fi
    if ! has_cxx_compiler; then
      OPT_MISSING="$(join_label "$OPT_MISSING" "C++ compiler")"
      add_dep_pkgs cxx
      [ "$PLAT" = "darwin" ] && NEED_XCODE_CLT=1
    fi
  fi

  if [ -z "$REQ_MISSING" ] && [ -z "$RUNTIME_MISSING" ] && [ -z "$OPT_MISSING" ] && [ -z "$BROWSER_MISSING" ]; then
    return 0
  fi

  can_run_pkgs=0
  pkg_cmd=""
  if [ -n "$PKGS_TO_INSTALL" ] && [ "$PKG_MGR" != "none" ]; then
    pkg_cmd="$(format_pkg_cmd)"
    if [ "$PKG_MGR" = "brew" ] || [ "$(id -u)" -eq 0 ] || [ -n "$ELEVATE_CMD" ]; then
      can_run_pkgs=1
    fi
  fi

  has_actions=0
  if [ "$can_run_pkgs" -eq 1 ] || [ "$NEED_RUSTUP_SETUP" -eq 1 ] || [ "$NEED_ZIG_SETUP" -eq 1 ]; then
    has_actions=1
  fi

  echo "" >&2
  echo "Missing dependencies detected for Unswitch:" >&2
  [ -n "$REQ_MISSING" ] && echo "  Required build tools:  $REQ_MISSING" >&2
  [ -n "$RUNTIME_MISSING" ] && echo "  Linux runtime tools:   $RUNTIME_MISSING" >&2
  [ -n "$OPT_MISSING" ] && echo "  Optional helper tools: $OPT_MISSING (local privacy check & offline models)" >&2
  [ -n "$BROWSER_MISSING" ] && echo "  Hosted Browser tools:  $BROWSER_MISSING" >&2

  if [ "$has_actions" -eq 1 ]; then
    echo "" >&2
    echo "Planned installation steps:" >&2
    [ "$can_run_pkgs" -eq 1 ] && echo "  - $pkg_cmd" >&2
    [ "$NEED_RUSTUP_SETUP" -eq 1 ] && echo "  - rustup toolchain install 1.95.0 --profile minimal --no-self-update" >&2
    [ "$NEED_ZIG_SETUP" -eq 1 ] && echo "  - Install verified Zig 0.17.0 into ${ZIG_INSTALL_ROOT:-$HOME/.cache/gondolin/zig} (Ed25519 minisign + SHA-256 verified)" >&2
  fi
  if [ "$NEED_XCODE_CLT" -eq 1 ]; then
    echo "  - macOS Xcode Command Line Tools required: xcode-select --install" >&2
  fi
  if [ "$MANUAL_RUST_HINT" -eq 1 ]; then
    echo "  - Rust >= 1.85 required: install via https://rustup.rs (then re-run install.sh)" >&2
  fi
  echo "" >&2

  if [ "$has_actions" -eq 1 ] && confirm_dep_install; then
    if [ "$can_run_pkgs" -eq 1 ]; then
      echo "==> Installing system packages ($PKG_MGR)"
      # shellcheck disable=SC2086
      case "$PKG_MGR" in
        pacman)
          if ! run_privileged pacman -S --needed --noconfirm $PKGS_TO_INSTALL; then
            echo "pacman install failed. On Arch/Omarchy, if mirrors returned 404, update your system first (e.g. omarchy-update or sudo pacman -Syu) and re-run install.sh." >&2
            return 1
          fi
          ;;
        apt)
          run_privileged apt-get update
          run_privileged apt-get install -y $PKGS_TO_INSTALL
          ;;
        dnf)
          run_privileged dnf install -y $PKGS_TO_INSTALL
          ;;
        zypper)
          run_privileged zypper --non-interactive install $PKGS_TO_INSTALL
          ;;
        brew)
          "$PKG_MGR_BIN" install $PKGS_TO_INSTALL
          ;;
      esac
      augment_tool_path
    fi

    if [ "$NEED_RUSTUP_SETUP" -eq 1 ]; then
      if command -v rustup >/dev/null 2>&1; then
        echo "==> Installing Rust 1.95.0 toolchain via rustup"
        rustup toolchain install 1.95.0 --profile minimal --no-self-update
        if ! rustup show active-toolchain >/dev/null 2>&1; then
          rustup default 1.95.0 >/dev/null 2>&1 || true
        fi
        GUEST_RUSTUP_TOOLCHAIN="1.95.0"
        augment_tool_path
      fi
    fi

    if [ "$NEED_ZIG_SETUP" -eq 1 ]; then
      if [ -n "$guest_repo_root" ]; then
        install_zig_017 "$guest_repo_root"
      else
        DEFERRED_ZIG_INSTALL=1
      fi
    fi
  fi

  # Re-verify required guest build dependencies before spending time on npm ci / vite build
  if [ "$need_guest_build" -eq 1 ]; then
    augment_tool_path
    STILL_MISSING=""
    command -v git >/dev/null 2>&1 || STILL_MISSING="$(join_label "$STILL_MISSING" "git")"
    command -v tar >/dev/null 2>&1 || STILL_MISSING="$(join_label "$STILL_MISSING" "tar")"
    command -v patch >/dev/null 2>&1 || STILL_MISSING="$(join_label "$STILL_MISSING" "patch")"
    command -v cpio >/dev/null 2>&1 || STILL_MISSING="$(join_label "$STILL_MISSING" "cpio")"
    command -v lz4 >/dev/null 2>&1 || STILL_MISSING="$(join_label "$STILL_MISSING" "lz4")"
    has_e2fsprogs || STILL_MISSING="$(join_label "$STILL_MISSING" "e2fsprogs")"
    has_c_compiler || STILL_MISSING="$(join_label "$STILL_MISSING" "C compiler")"
    has_modern_rust || STILL_MISSING="$(join_label "$STILL_MISSING" "cargo/rustc (>= 1.85)")"
    if [ "$DEFERRED_ZIG_INSTALL" -ne 1 ]; then
      has_zig_017 || STILL_MISSING="$(join_label "$STILL_MISSING" "zig (>= 0.17.0)")"
    fi
    if [ -n "$STILL_MISSING" ]; then
      echo "Cannot build the Unswitch guest VM because required build tool(s) are still missing: $STILL_MISSING" >&2
      if [ -n "$pkg_cmd" ]; then
        echo "  Install system packages: $pkg_cmd" >&2
      elif [ "$PLAT" = "linux" ]; then
        echo "  Arch/Omarchy:  sudo pacman -S --needed base-devel git tar patch cpio lz4 e2fsprogs rust bubblewrap qemu-system-x86 gocryptfs fuse3 libsecret python zenity cmake" >&2
        echo "  Debian/Ubuntu: sudo apt-get install -y build-essential git tar patch cpio lz4 e2fsprogs rustup bubblewrap qemu-system-x86 gocryptfs fuse3 libsecret-tools python3 zenity cmake" >&2
        echo "  Fedora:        sudo dnf install -y gcc gcc-c++ make git tar patch cpio lz4 e2fsprogs rust cargo bubblewrap qemu-system-x86 gocryptfs fuse3 libsecret python3 zenity cmake" >&2
      else
        echo "  macOS:         brew install e2fsprogs lz4 rust cmake" >&2
      fi
      if ! has_modern_rust; then
        echo "  Rust >= 1.85:  https://rustup.rs (or run: rustup toolchain install 1.95.0 --profile minimal --no-self-update)" >&2
      fi
      if [ "$DEFERRED_ZIG_INSTALL" -ne 1 ] && ! has_zig_017; then
        echo "  Zig 0.17.0:    re-run install.sh interactively (or with --yes) to install verified Zig 0.17.0 automatically" >&2
      fi
      exit 1
    fi
  fi

  # Non-blocking notice if Linux runtime tools are still absent (e.g. declined or headless test)
  if [ "$PLAT" = "linux" ] && [ -n "$RUNTIME_MISSING" ]; then
    STILL_RUNTIME=""
    command -v bwrap >/dev/null 2>&1 || STILL_RUNTIME="$(join_label "$STILL_RUNTIME" "bwrap")"
    if ! has_cmd_in_dirs gocryptfs /usr/bin || ! has_cmd_in_dirs fusermount3 /usr/bin; then
      STILL_RUNTIME="$(join_label "$STILL_RUNTIME" "gocryptfs and fuse3 for private tools")"
    fi
    if ! has_cmd_in_dirs "$linux_qemu_bin" /usr/local/bin /usr/bin; then
      STILL_RUNTIME="$(join_label "$STILL_RUNTIME" "$linux_qemu_bin")"
    elif [ "$ARCH" = "arm64" ] && ! has_qemu_net_firmware "$linux_qemu_bin"; then
      STILL_RUNTIME="$(join_label "$STILL_RUNTIME" "$QEMU_NET_FIRMWARE_LABEL")"
    fi
    if [ -n "$linux_desktop" ] && [ ! -x /usr/bin/python3 ]; then
      STILL_RUNTIME="$(join_label "$STILL_RUNTIME" "python3")"
    fi
    has_cmd_in_dirs secret-tool /usr/bin /bin || STILL_RUNTIME="$(join_label "$STILL_RUNTIME" "secret-tool")"
    if [ ! -x /usr/bin/zenity ] && ! command -v zenity >/dev/null 2>&1; then
      STILL_RUNTIME="$(join_label "$STILL_RUNTIME" "zenity")"
    fi
    if [ -n "$STILL_RUNTIME" ]; then
      echo "Notice: Linux runtime tool(s) still missing ($STILL_RUNTIME). Install them before starting Unswitch:" >&2
      if [ -n "$pkg_cmd" ]; then
        echo "  $pkg_cmd" >&2
      else
        echo "  Arch/Omarchy:  sudo pacman -S --needed bubblewrap qemu-system-x86 gocryptfs fuse3 libsecret python zenity" >&2
        echo "  Debian/Ubuntu: sudo apt install bubblewrap qemu-system-x86 gocryptfs fuse3 libsecret-tools python3 zenity" >&2
        echo "  Fedora:        sudo dnf install bubblewrap qemu-system-x86 gocryptfs fuse3 libsecret python3 zenity" >&2
      fi
    fi
  fi
}

check_os_prereqs() {
  if [ "$PLAT" = "darwin" ]; then
    [ -x /usr/bin/sandbox-exec ] || { echo "macOS Seatbelt (/usr/bin/sandbox-exec) is required." >&2; exit 1; }
  fi
}

SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/unswitch-install.XXXXXX")"
STAGE_DIR=""
NODE_WORK=""
NODE_STAGED=""
qemu_dir=""
cleanup_install() {
  rm -rf "$SCRATCH"
  if [ -n "$NODE_WORK" ]; then rm -rf "$NODE_WORK"; fi
  if [ -n "${qemu_dir:-}" ]; then rm -rf "$qemu_dir"; fi
  if [ -n "$STAGE_DIR" ] && [ -d "$STAGE_DIR" ]; then
    rm -rf "$STAGE_DIR"
  fi
}
trap cleanup_install EXIT

mkdir -p "$UNSWITCH_HOME" "$BIN_DIR"
chmod 0755 "$UNSWITCH_HOME"

ensure_node
check_os_prereqs

NODE_DIR="$(dirname "$NODE_BIN")"
NPM_BIN="$NODE_DIR/npm"

RELEASE_HELPER="$SCRATCH/release-install.mjs"
# BEGIN generated verification helpers (node scripts/sync-installers.mjs)
cat > "$SCRATCH/tar-safety.mjs" <<'JS'
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const HEADER_SIZE = 512;
const ALLOWED_ENTRY_TYPES = new Set(["0", "\0", "2", "5"]);
const META_ENTRY_TYPES = new Set(["L", "K", "x", "g"]);
export const DEFAULT_MAX_TAR_BYTES = 1024 * 1024 * 1024; // 1 GiB uncompressed safety ceiling against gzip bombs
const MAX_TAR_ENTRIES = 100_000;

/** Case- and Unicode-normalization-folded lookup key so macOS APFS / Windows NTFS collisions are caught. */
function foldArchiveKey(normPath) {
  return String(normPath ?? "").normalize("NFC").toLowerCase();
}

function readCString(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop += 1;
  return buf.subarray(start, stop).toString("utf8");
}

function parseOctal(buf, start, end) {
  const raw = readCString(buf, start, end).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid tar octal field: ${raw}`);
  }
  return Number.parseInt(raw, 8);
}

function isZeroBlock(buf, offset) {
  for (let i = 0; i < HEADER_SIZE; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function verifyHeaderChecksum(buf, offset) {
  const expected = parseOctal(buf, offset + 148, offset + 156);
  let sum = 0;
  for (let i = 0; i < HEADER_SIZE; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : buf[offset + i];
  }
  if (sum !== expected) {
    throw new Error("Invalid tar header checksum.");
  }
}

function parsePaxRecords(payload) {
  const out = {};
  let pos = 0;
  while (pos < payload.length) {
    const sp = payload.indexOf(0x20, pos);
    if (sp <= pos) break;
    const len = Number.parseInt(payload.subarray(pos, sp).toString("ascii"), 10);
    if (!Number.isInteger(len) || len <= 0 || pos + len > payload.length) {
      throw new Error("Malformed PAX extended tar header.");
    }
    const line = payload.subarray(sp + 1, pos + len);
    const trimmed = line.length > 0 && line[line.length - 1] === 0x0a ? line.subarray(0, line.length - 1) : line;
    const eq = trimmed.indexOf(0x3d);
    if (eq > 0) {
      const key = trimmed.subarray(0, eq).toString("utf8");
      const value = trimmed.subarray(eq + 1).toString("utf8");
      out[key] = value;
    }
    pos += len;
  }
  return out;
}

function normalizeArchivePath(raw, label = "path") {
  const value = String(raw ?? "");
  if (
    !value ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value)
  ) {
    throw new Error(`Unsafe tar archive ${label}: ${value}`);
  }
  const parts = value.split("/").filter((p) => p && p !== ".");
  if (parts.includes("..")) {
    throw new Error(`Tar archive ${label} traversal rejected: ${value}`);
  }
  return parts.join("/");
}

function ancestorPrefixes(normPath) {
  if (!normPath) return [];
  const parts = normPath.split("/");
  const prefixes = [];
  for (let i = 1; i < parts.length; i += 1) {
    prefixes.push(parts.slice(0, i).join("/"));
  }
  return prefixes;
}

function assertSafeSymlinkTarget(entryPath, linkTarget, symlinks) {
  const target = String(linkTarget ?? "");
  if (
    !target ||
    target.includes("\0") ||
    target.includes("\\") ||
    target.startsWith("/") ||
    /^[A-Za-z]:/.test(target)
  ) {
    throw new Error(`Unsafe tar symlink target for ${entryPath}: ${target}`);
  }
  const parent = entryPath.includes("/") ? path.posix.dirname(entryPath) : ".";
  const resolved = path.posix.normalize(path.posix.join(parent, target)).replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (resolved === ".." || resolved.startsWith("../") || path.posix.isAbsolute(resolved)) {
    throw new Error(`Tar symlink target escapes archive root: ${entryPath} -> ${target}`);
  }
  if (symlinks.has(foldArchiveKey(resolved)) || ancestorPrefixes(resolved).some((prefix) => symlinks.has(foldArchiveKey(prefix)))) {
    throw new Error(`Chained tar symlink target rejected: ${entryPath} -> ${target}`);
  }
}

/**
 * Validates raw tar or tar.gz buffer headers before extraction: rejects unsafe paths,
 * hardlinks, device nodes/FIFOs, escaping/chained symlinks, case-folded symlink collisions,
 * gzip bombs, and directory writes through symlinks.
 */
export function assertSafeTarBuffer(inputBytes, opts = {}) {
  const maxBytes = Number.isSafeInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_TAR_BYTES;
  const maxEntries = Number.isSafeInteger(opts.maxEntries) && opts.maxEntries > 0 ? opts.maxEntries : MAX_TAR_ENTRIES;
  const raw = Buffer.isBuffer(inputBytes) ? inputBytes : Buffer.from(inputBytes);
  if (raw.length > maxBytes) {
    throw new Error(`Tar archive exceeds maximum allowed size (${maxBytes} bytes).`);
  }
  let tarBytes;
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    try {
      tarBytes = gunzipSync(raw, { maxOutputLength: maxBytes });
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ERR_BUFFER_TOO_LARGE") {
        throw new Error(`Decompressed tar archive exceeds maximum allowed size (${maxBytes} bytes).`);
      }
      throw err;
    }
  } else {
    tarBytes = raw;
  }
  if (tarBytes.length === 0 || tarBytes.length % HEADER_SIZE !== 0) {
    throw new Error("Malformed tar archive size.");
  }

  let offset = 0;
  let entries = 0;
  let globalPax = {};
  let nextPax = null;
  let nextLongName = null;
  let nextLongLink = null;
  const symlinks = new Set();
  const symlinkTargets = [];
  const seenDirs = new Set();
  const seenFiles = new Set();

  while (offset + HEADER_SIZE <= tarBytes.length) {
    if (isZeroBlock(tarBytes, offset)) {
      offset += HEADER_SIZE;
      continue;
    }
    if (++entries > maxEntries) {
      throw new Error(`Tar archive exceeds maximum allowed entry count (${maxEntries}).`);
    }
    verifyHeaderChecksum(tarBytes, offset);

    const nameField = readCString(tarBytes, offset, offset + 100);
    const prefixField = readCString(tarBytes, offset + 345, offset + 500);
    const basePath = prefixField ? `${prefixField}/${nameField}` : nameField;
    const rawTypeByte = tarBytes[offset + 156];
    const typeFlag = rawTypeByte === 0 ? "0" : String.fromCharCode(rawTypeByte);
    const rawLinkName = readCString(tarBytes, offset + 157, offset + 257);

    let size = parseOctal(tarBytes, offset + 124, offset + 136);
    if (!META_ENTRY_TYPES.has(typeFlag)) {
      const paxSize = nextPax?.size ?? globalPax.size;
      if (typeof paxSize === "string" && /^\d+$/.test(paxSize.trim())) {
        size = Number.parseInt(paxSize.trim(), 10);
      }
    }
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error("Invalid tar entry size.");
    }

    const dataStart = offset + HEADER_SIZE;
    const paddedSize = Math.ceil(size / HEADER_SIZE) * HEADER_SIZE;
    if (dataStart + paddedSize > tarBytes.length) {
      throw new Error("Truncated tar archive entry.");
    }
    const payload = tarBytes.subarray(dataStart, dataStart + size);
    offset = dataStart + paddedSize;

    if (typeFlag === "L") {
      nextLongName = payload.toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    if (typeFlag === "K") {
      nextLongLink = payload.toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    if (typeFlag === "x") {
      nextPax = { ...nextPax, ...parsePaxRecords(payload) };
      continue;
    }
    if (typeFlag === "g") {
      globalPax = { ...globalPax, ...parsePaxRecords(payload) };
      continue;
    }

    const effectiveRawPath = nextPax?.path ?? nextLongName ?? globalPax.path ?? basePath;
    const effectiveRawLink = nextPax?.linkpath ?? nextLongLink ?? globalPax.linkpath ?? rawLinkName;
    nextPax = null;
    nextLongName = null;
    nextLongLink = null;

    if (!ALLOWED_ENTRY_TYPES.has(typeFlag)) {
      throw new Error(`Disallowed tar entry type '${typeFlag}' for ${effectiveRawPath}`);
    }

    const normPath = normalizeArchivePath(effectiveRawPath, "path");
    const foldedPath = foldArchiveKey(normPath);
    const ancestors = ancestorPrefixes(normPath);
    for (const prefix of ancestors) {
      const foldedPrefix = foldArchiveKey(prefix);
      if (symlinks.has(foldedPrefix)) {
        throw new Error(`Tar entry traverses symlinked directory '${prefix}': ${effectiveRawPath}`);
      }
      seenDirs.add(foldedPrefix);
    }

    if (typeFlag === "2") {
      if (!normPath) throw new Error("Refusing symlink at archive root.");
      if (seenDirs.has(foldedPath) || seenFiles.has(foldedPath)) {
        throw new Error(`Tar symlink conflicts with earlier path: ${normPath}`);
      }
      assertSafeSymlinkTarget(normPath, effectiveRawLink, symlinks);
      const parent = normPath.includes("/") ? path.posix.dirname(normPath) : ".";
      const resolvedTarget = path.posix.normalize(path.posix.join(parent, effectiveRawLink)).replace(/^\.\/+/, "").replace(/\/+$/, "");
      symlinks.add(foldedPath);
      symlinkTargets.push([normPath, resolvedTarget]);
    } else if (typeFlag === "5") {
      if (normPath) {
        if (symlinks.has(foldedPath)) {
          throw new Error(`Tar directory conflicts with symlink: ${normPath}`);
        }
        seenDirs.add(foldedPath);
      }
    } else {
      if (!normPath) throw new Error("Refusing unnamed regular file entry in tar archive.");
      if (symlinks.has(foldedPath)) {
        throw new Error(`Tar file overwrites symlink: ${normPath}`);
      }
      seenFiles.add(foldedPath);
    }
  }

  for (const [linkPath, target] of symlinkTargets) {
    if (symlinks.has(foldArchiveKey(target)) || ancestorPrefixes(target).some((prefix) => symlinks.has(foldArchiveKey(prefix)))) {
      throw new Error(`Chained tar symlink target rejected: ${linkPath} -> ${target}`);
    }
  }
}

/** Validates a `.tar`, `.tar.gz`, or `.tgz` file on disk before extraction. */
export function assertSafeTarArchive(archivePath, opts = {}) {
  const maxBytes = Number.isSafeInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_TAR_BYTES;
  const st = fs.statSync(archivePath);
  if (st.size > maxBytes) {
    throw new Error(`Tar archive exceeds maximum allowed size (${maxBytes} bytes).`);
  }
  assertSafeTarBuffer(fs.readFileSync(archivePath), opts);
}
JS
cat > "$SCRATCH/paths.mjs" <<'JS'
// Canonical OS-native data & runtime-log directory resolution shared across CLI (`cli/paths.mjs`),
// runtime (`server/store/data-dir.ts`), and reset/log cleanup (`server/store/private.ts`).
// Keeps installed code (`installHome`) strictly separate from user data (`dataDir`) on all OSes,
// including Windows (`%LOCALAPPDATA%\Unswitch` vs `%LOCALAPPDATA%\Unswitch\data`).
import os from "node:os";
import path from "node:path";

const pathApiFor = (platform) => (platform === "win32" ? path.win32 : path.posix);

export function defaultDataDirForBrand(
  brand = { id: "unswitch", name: "Unswitch" },
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
) {
  const p = pathApiFor(platform);
  if (platform === "darwin") return p.join(home, "Library", "Application Support", brand.name);
  if (platform === "win32") {
    return p.join(env.LOCALAPPDATA || env.APPDATA || p.join(home, "AppData", "Local"), brand.name, "data");
  }
  return p.join(env.XDG_DATA_HOME || p.join(home, ".local", "share"), brand.id);
}

export function defaultRuntimeLogDirForBrand(
  brand = { id: "unswitch", name: "Unswitch", envPrefix: "UNSWITCH" },
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
) {
  // Runtime brand prefixes include a trailing separator. CLI brand prefixes omit it.
  const prefix = (brand.envPrefix || brand.id.toUpperCase()).replace(/_+$/, "");
  const override = env[`${prefix}_LOG_DIR`]?.trim();
  if (override) return path.resolve(override);
  const p = pathApiFor(platform);
  if (platform === "darwin") return p.join(home, "Library", "Logs", brand.name);
  if (platform === "win32") {
    const installRoot = env[`${prefix}_HOME`]?.trim()
      ? path.resolve(env[`${prefix}_HOME`].trim())
      : p.join(env.LOCALAPPDATA || env.APPDATA || p.join(home, "AppData", "Local"), brand.name);
    return p.join(installRoot, "logs");
  }
  return p.join(env.XDG_STATE_HOME || p.join(home, ".local", "state"), brand.id);
}
JS
cat > "$RELEASE_HELPER" <<'JS'
// Shared, dependency-free release URL policy, version comparator, checksum parser, and platform asset rules
// used by `cli/updater.mjs`, `server/broker/update-check.ts`, and `install.sh`.

export const RELEASE_REPO = "unswitch-agent/unswitch";
export const DEFAULT_MANIFEST_URL = `https://github.com/${RELEASE_REPO}/releases/latest/download/release-manifest.json`;
export const RELEASES_PAGE_URL = `https://github.com/${RELEASE_REPO}/releases`;

export const ALLOWED_RELEASE_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

export const ALLOWED_RELEASE_ORIGINS = new Set([...ALLOWED_RELEASE_HOSTS].map((host) => `https://${host}`));

export function isAllowedReleaseUrl(rawUrl, allowLoopback = false) {
  try {
    const u = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname === "localhost";
    if (allowLoopback && u.protocol === "http:" && loopback) return true;
    return u.protocol === "https:" && ALLOWED_RELEASE_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export function assertAllowedReleaseUrl(rawUrl, allowLoopback = false) {
  const u = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
  if (!isAllowedReleaseUrl(u, allowLoopback)) {
    throw new Error(`Disallowed release download origin: ${u.origin}`);
  }
  return u;
}

export const SAFE_VERSION_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const NUMERIC_ID_RE = /^\d+$/;

/** Parses a SemVer 2.0.0 string (with optional leading `v`), returning `null` if invalid. */
export function parseSemver(raw) {
  const m = SAFE_VERSION_RE.exec(String(raw ?? "").trim());
  if (!m) return null;
  return {
    major: BigInt(m[1]),
    minor: BigInt(m[2]),
    patch: BigInt(m[3]),
    pre: m[4] ? m[4].split(".") : [],
    build: m[5] ? m[5].split(".") : [],
    version: String(raw).trim().replace(/^v/, ""),
  };
}

export function isValidReleaseVersion(raw) {
  return parseSemver(raw) !== null;
}

/**
 * Compares two SemVer 2.0.0 versions per §11 (BigInt numeric core + prerelease identifiers;
 * ignores build metadata per §10). Returns `-1` when `a < b`, `0` when equal, `1` when `a > b`.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const sa = String(a ?? "");
    const sb = String(b ?? "");
    return sa === sb ? 0 : sa < sb ? -1 : 1;
  }
  for (const k of ["major", "minor", "patch"]) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.min(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === bi) continue;
    const aNum = NUMERIC_ID_RE.test(ai);
    const bNum = NUMERIC_ID_RE.test(bi);
    if (aNum && bNum) {
      const an = BigInt(ai);
      const bn = BigInt(bi);
      if (an !== bn) return an < bn ? -1 : 1;
      continue;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  if (pa.pre.length === pb.pre.length) return 0;
  return pa.pre.length < pb.pre.length ? -1 : 1;
}

/** Parses standard `sha256sum` / `shasum -a 256` output into `<filename> -> <lowerHex64>`. */
export function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([a-fA-F0-9]{64})\s+[* ]?(.+)$/.exec(line);
    if (!m) throw new Error(`Malformed SHA256SUMS line: ${line}`);
    const digest = m[1].toLowerCase();
    const name = m[2].replace(/^\.\//, "").trim();
    if (!name || name.includes("/") || name.includes("\\") || name.includes("\0")) {
      throw new Error(`Unsafe filename in SHA256SUMS: ${name}`);
    }
    if (map.has(name) && map.get(name) !== digest) {
      throw new Error(`Conflicting checksum entries for ${name}`);
    }
    map.set(name, digest);
  }
  return map;
}

/** Required/optional release asset keys for `(platform, arch)`. */
export function platformReleaseAssets(platform = process.platform, arch = process.arch) {
  if (platform === "darwin") {
    return ["app", `guest-darwin-${arch}`, `qemu-darwin-${arch}`, `helpers-darwin-${arch}`];
  }
  if (platform === "linux") {
    return ["app", `guest-linux-${arch}`, `helpers-linux-${arch}`];
  }
  if (platform === "win32") {
    return ["app", `wsl-${arch}`];
  }
  throw new Error(`Unsupported platform: ${platform}-${arch}`);
}
// Verification is shared by the broker, installed CLI and generated Unix installer.
import crypto from "node:crypto";

// BEGIN generated release key
const RELEASE_RSA_MODULUS = "uphFq7Ag5ri0WyXZuR2F9ZRCEo/RWP7Wj2zyjqka3SxnS09hgKEVnhRdJQNmagffRtwZ326ruAjk0Ymmx/bTAdi4B2baBHpkxd5FJPqvCH+OG9PDkWyqSGwgWcI3D05J6X6Qt48oBrR5qUfDsxcdsYhvwLbNiNSrSdtjdC108JTDFfQLmEPBd0WEPwdVUCafWmi6qpnfk8WlK3FlkGRiiPxiFhnDLwpPKF3wjhR3wfig2i2e5T3N+4pBHw9Cuwj0wz5lwyZFa/MjF5WTgP266jAQ3LVLptBG2mbAkQhw88XrPiqq4rykUYKGDfCNSiC3eMwGSH7PbFUJQG82F1E41fx56icGTDBtQX6NJGTpAJbZgTopf+d2FpucJSPMd5qb1faDqJ1ELaN4J+h27OI57IrTvhk+eFUuH1Cggxdk38ICiww1tfB1u0/vnKNdXvtWdQef5Saw+Lhwbj2Spxa7EjIKOgJN7vM1WBMqvz2tpAkaWbtsC4hfmds9rHg8CkBH";
// END generated release key

// The only trust anchor is embedded at build time. Never accept a key from a
// download, an environment variable or a command-line argument.
export function verifyReleaseManifest(bytes, signature, requestedVersion) {
  if (!RELEASE_RSA_MODULUS) throw new Error("Missing pinned Unswitch release key.");
  const key = crypto.createPublicKey({
    format: "jwk",
    key: { kty: "RSA", n: Buffer.from(RELEASE_RSA_MODULUS, "base64").toString("base64url"), e: "AQAB" },
  });
  if (signature.length !== 384 || !crypto.verify("sha256", bytes, key, signature)) {
    throw new Error("Invalid Unswitch release manifest signature.");
  }
  const manifest = JSON.parse(bytes.toString("utf8"));
  const version = manifest?.version;
  if (manifest?.repository !== RELEASE_REPO || typeof version !== "string" || version.trim() !== version ||
      version.startsWith("v") || !isValidReleaseVersion(version)) {
    throw new Error("Release manifest contained an invalid repository or version.");
  }
  if (manifest.tag !== "v" + version || (requestedVersion && requestedVersion.replace(/^v/, "") !== version)) {
    throw new Error("Release manifest does not match the requested tag.");
  }
  return manifest;
}
// Used by both the CLI and the standalone shell installer. Regenerate the latter with
// node scripts/sync-installers.mjs after changing this module or shared/release-policy.mjs.
import fs from "node:fs";
import path from "node:path";
import { defaultDataDirForBrand } from "./paths.mjs";

/** Select only assets named and hashed in the authenticated manifest. */
export function releaseAssets(manifest, sumsText, platform, arch, managedWsl, keys = platformReleaseAssets(platform, arch)) {
  const { tag } = manifest;
  const checksums = parseSha256Sums(sumsText);
  const assets = [];
  for (const key of keys) {
    if (managedWsl && key.startsWith("guest-")) continue;
    const entry = manifest.assets?.[key];
    if (!entry) {
      if (key === "app" || key.startsWith("guest-")) {
        throw new Error("Release manifest is missing required asset " + key + ". Try --from-source.");
      }
      continue;
    }
    const file = entry.file;
    const expectedName = "unswitch-" + (key === "app" ? "app-" + tag : key) + ".tar.gz";
    if (file !== expectedName) throw new Error("Invalid asset filename for " + key + ".");
    if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(entry.sha256) || checksums.get(file) !== entry.sha256.toLowerCase()) {
      throw new Error("Missing or conflicting release checksum for " + file + ".");
    }
    assets.push({ key, file, sha256: entry.sha256.toLowerCase() });
  }
  return assets;
}

// BEGIN storage compatibility
function storageRoots(env) {
  const fallback = defaultDataDirForBrand(undefined, process.platform, env, env.HOME || undefined);
  return [...new Set([fallback, env.UNSWITCH_DATA_DIR?.trim()].filter(Boolean).map(p => path.resolve(p)))];
}

// Resolve existing ancestors even when the installer is about to create the leaf.
function physicalPath(file) {
  const absolute = path.resolve(file);
  let probe = absolute;
  while (!fs.lstatSync(probe, { throwIfNoEntry: false })) {
    if (probe === path.dirname(probe)) throw new Error("Unavailable storage volume.");
    probe = path.dirname(probe);
  }
  const full = path.join(fs.realpathSync(probe), path.relative(probe, absolute));
  return process.platform === "linux" ? full : full.toLowerCase();
}

export function assertSeparateInstall(installRoot, env = process.env) {
  const install = physicalPath(installRoot);
  if (fs.lstatSync(path.join(installRoot, "broker-private"), { throwIfNoEntry: false })) {
    throw new Error("Installation directory contains private Unswitch data.");
  }
  for (const data of storageRoots(env)) {
    const user = physicalPath(data);
    if ([path.relative(user, install), path.relative(install, user)].some(p =>
      !path.isAbsolute(p) && p !== ".." && !p.startsWith(".." + path.sep))) {
      throw new Error("Unswitch installation and data directories overlap. Choose a separate code directory.");
    }
  }
  for (const child of ["runtime", "releases", "src"]) {
    if (fs.lstatSync(path.join(installRoot, child), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Refusing a linked installation directory.");
    }
  }
}

/** Read only format markers and the authenticated release's declared readers.
 * Never execute a staging script to find out whether it can open the profile. */
export function requireStorageReader(stage, env = process.env, tree) {
  const formats = new Set();
  for (const data of storageRoots(env)) {
    const state = fs.lstatSync(path.join(data, "state.json"), { throwIfNoEntry: false });
    if (state?.isDirectory() || fs.lstatSync(path.join(data, "state.enc"), { throwIfNoEntry: false })) formats.add("2");
    const dir = path.join(data, "broker-private");
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!info) continue;
    if (!info.isDirectory()) throw new Error("Unsafe storage directory. Update cancelled.");
    for (const name of fs.readdirSync(dir)) {
      if (name === "storage.binding" || name.startsWith("storage-v2.setup-")) formats.add("2");
      const id = /^storage-v(\d+)$/.exec(name)?.[1];
      if (id) formats.add(id);
    }
  }
  if (!formats.size) return;
  const regular = file => {
    if (tree) return /^100(?:644|755) blob /.test(tree.git("ls-tree", tree.commit, "--", file));
    const target = path.join(stage, file);
    return fs.lstatSync(target, { throwIfNoEntry: false })?.isFile() &&
      fs.realpathSync(target) === path.join(fs.realpathSync(stage), file);
  };
  const readers = regular("package.json") && JSON.parse(tree
    ? tree.git("show", tree.commit + ":package.json")
    : fs.readFileSync(path.join(stage, "package.json"), "utf8")).unswitchStorageReaders;
  for (const format of formats) {
    const file = readers?.[format];
    if (typeof file !== "string" || !/^server\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:ts|mjs)$/.test(file) || !regular(file)) {
      throw new Error("This release cannot read the encrypted Unswitch profile. The current release was preserved.");
    }
  }
}

/** Resolve only a tag for a pinned build. A previous pin leaves HEAD detached. */
export function updateSourceCheckout(execFileSync, repo, version, env = process.env) {
  if (version && !isValidReleaseVersion(version)) throw new Error("Invalid source tag.");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const tracking = !version && git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD";
  const ref = version ? "refs/tags/v" + version.replace(/^v/, "") + "^{commit}"
    : tracking ? "@{upstream}^{commit}" : "refs/remotes/origin/HEAD^{commit}";
  const commit = git("rev-parse", "--verify", ref);
  requireStorageReader(repo, env, { git, commit });
  if (tracking) {
    git("merge", "--ff-only", commit);
    return;
  }
  git("checkout", "--detach", commit);
  if (git("rev-parse", "HEAD") !== commit) throw new Error("Source checkout did not match the requested commit.");
}
// END storage compatibility

function swapCurrentSymlink(installRoot, targetReleaseDir) {
  const linkPath = path.join(installRoot, "current");
  const tmpLink = path.join(installRoot, `.current.tmp.${process.pid}`);
  try {
    fs.rmSync(tmpLink, { force: true });
  } catch {
    // Ignore absent temporary link.
  }
  fs.symlinkSync(targetReleaseDir, tmpLink, process.platform === "win32" ? "junction" : "dir");
  if (process.platform === "win32") {
    let hasExisting = false;
    try {
      fs.lstatSync(linkPath);
      hasExisting = true;
    } catch {
      // No existing `current` junction/symlink yet.
    }
    if (hasExisting) {
      const prevLink = path.join(installRoot, `.current.prev.${process.pid}`);
      try {
        fs.rmSync(prevLink, { force: true });
      } catch {
        // Ignore absent backup link.
      }
      fs.renameSync(linkPath, prevLink);
      try {
        fs.renameSync(tmpLink, linkPath);
      } catch (err) {
        try {
          fs.renameSync(prevLink, linkPath);
        } catch {
          // Best-effort rollback of previous `current` link.
        }
        throw err;
      }
      try {
        fs.rmdirSync(prevLink);
      } catch {
        try {
          fs.unlinkSync(prevLink);
        } catch {
          // Best-effort cleanup of retired `current` junction/symlink.
        }
      }
      return;
    }
  }
  fs.renameSync(tmpLink, linkPath);
}

/**
 * Moves the staged parts of the runtime (`qemu`, `node`) to runtime/<name>. What was there stays aside until `finish`
 * deletes it, so `undo` can bring it back. Stage the parts on the filesystem of the installation.
 */
export function swapRuntime(installRoot, staged) {
  const dir = path.join(installRoot, "runtime");
  const moved = [];
  const replaced = [];
  const move = (from, to) => {
    fs.renameSync(from, to);
    moved.push([from, to]);
  };
  const undo = () => {
    while (moved.length) fs.renameSync(...moved.pop().reverse());
  };
  try {
    for (const [name, source] of Object.entries(staged)) {
      if (!source) continue;
      const target = path.join(dir, name);
      const backup = path.join(dir, "." + name + ".backup." + process.pid);
      fs.mkdirSync(dir, { recursive: true });
      if (fs.lstatSync(target, { throwIfNoEntry: false })) {
        move(target, backup);
        replaced.push(backup);
      }
      move(source, target);
    }
  } catch (err) {
    undo();
    throw err;
  }
  return { undo, finish: () => replaced.forEach(old => fs.rmSync(old, { recursive: true, force: true })) };
}

/** Publish an app with the QEMU and Node.js it needs, all or nothing. Preserve the previous app on same-version retries.
 * Put the staging directory and metadata on the destination filesystem before switching. */
export function publishRelease(installRoot, version, stageDir, stagedRuntime = {}, source) {
  assertSeparateInstall(installRoot);
  requireStorageReader(stageDir);
  const root = fs.realpathSync(installRoot);
  const link = path.join(root, "current");
  const previousRelease = fs.existsSync(link) ? fs.realpathSync(link) : null;
  const finalDir = path.join(root, "releases", version);
  const publishedDir = fs.existsSync(finalDir) ? finalDir + ".r" + Date.now() + "." + process.pid : finalDir;
  const meta = path.join(root, ".release." + process.pid);
  // Lets pruneReleases keep this version to fall back to.
  const previous = previousRelease && path.dirname(previousRelease) === path.join(root, "releases") ? path.basename(previousRelease) : null;
  const record = { version, installedAt: new Date().toISOString(), ...(source ? { source } : {}), ...(previous ? { previous } : {}) };
  let moved = false;
  let runtime = null;
  let linked = false;
  fs.writeFileSync(meta, JSON.stringify(record) + "\n", { mode: 0o644, flag: "wx" });
  try {
    fs.renameSync(stageDir, publishedDir);
    moved = true;
    runtime = swapRuntime(root, stagedRuntime);
    swapCurrentSymlink(root, publishedDir);
    linked = true;
    if (fs.realpathSync(link) !== publishedDir) throw new Error("Updated symlink verification failed.");
    fs.renameSync(meta, path.join(root, "release.json"));
  } catch (err) {
    if (linked) {
      if (previousRelease) swapCurrentSymlink(root, previousRelease);
      else fs.unlinkSync(link);
    }
    runtime?.undo();
    if (moved) fs.renameSync(publishedDir, stageDir);
    throw err;
  } finally {
    fs.rmSync(meta, { force: true });
  }
  runtime.finish();
  return { publishedDir, previousRelease };
}

/** The folders that running processes work in. A broker and its file workers keep using the release they started from. */
function processFolders(exec) {
  if (process.platform === "linux") {
    return fs.readdirSync("/proc").filter(name => /^\d+$/.test(name)).flatMap(pid => {
      try { return [fs.readlinkSync("/proc/" + pid + "/cwd")]; } catch { return []; }
    });
  }
  const list = exec("/usr/sbin/lsof", ["-w", "-nP", "-a", "-u", String(process.getuid()), "-d", "cwd", "-Fn"],
    { encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  return list.split("\n").filter(line => line.startsWith("n/")).map(line => line.slice(1));
}

/**
 * Deletes old releases, which take gigabytes each, and what interrupted installs left more than a day ago. Keeps the
 * installed release, the one before it and any that a process still uses. Never fails an installation that succeeded.
 */
export function pruneReleases(exec, installRoot) {
  const removed = [];
  try {
    assertSeparateInstall(installRoot);
    const root = fs.realpathSync(installRoot);
    const releases = path.join(root, "releases");
    const current = fs.realpathSync(path.join(root, "current"));
    const { previous } = JSON.parse(fs.readFileSync(path.join(root, "release.json"), "utf8"));
    // Without a previous release on record, nothing tells which one to fall back to.
    if (path.dirname(current) !== releases || typeof previous !== "string") return removed;
    const yesterday = Date.now() - 24 * 60 * 60_000;
    const old = fs.readdirSync(releases).filter(name => {
      const entry = fs.lstatSync(path.join(releases, name));
      if (!entry.isDirectory() || name === path.basename(current) || name === previous) return false;
      if (/^(?:\.download-|.+\.staging\.)[A-Za-z0-9]+$/.test(name)) return entry.mtimeMs < yesterday;
      return isValidReleaseVersion(name.replace(/\.r\d+\.\d+$/, ""));
    });
    if (!old.length) return removed;
    const used = processFolders(exec);
    const unused = old.filter(name => {
      const dir = path.join(releases, name);
      return !used.some(folder => folder === dir || folder.startsWith(dir + path.sep));
    });
    if (unused.length) console.log("==> Removing old versions of Unswitch (" + unused.length + ")");
    for (const name of unused) {
      try {
        fs.rmSync(path.join(releases, name), { recursive: true, force: true });
        removed.push(name);
      } catch (error) {
        console.warn("Warning: could not remove Unswitch " + name + ". " + error.message);
      }
    }
  } catch (error) {
    console.warn("Warning: could not look for old versions of Unswitch. " + error.message);
  }
  return removed;
}
JS
# END generated verification helpers

cat >> "$RELEASE_HELPER" <<'JS'
import { execFileSync } from "node:child_process";
import { assertSafeTarArchive } from "./tar-safety.mjs";
const [action, ...args] = process.argv.slice(2);
switch (action) {
  case "verify": {
    const [manifest, sums, target, platform, arch, assetList] = args;
    const release = verifyReleaseManifest(fs.readFileSync(manifest), fs.readFileSync(manifest + ".sig"), target);
    const assets = releaseAssets(release, fs.readFileSync(sums, "utf8"), platform, arch);
    fs.writeFileSync(assetList, assets.map(a => [a.key, a.file, a.sha256].join("\t") + "\n").join(""));
    console.log(release.version);
    break;
  }
  case "tar": assertSafeTarArchive(args[0]); break;
  case "check-reader": requireStorageReader(args[0]); break;
  case "separate": assertSeparateInstall(args[0]); break;
  case "publish": {
    const [root, version, stage, qemu, node, source] = args;
    publishRelease(root, version, stage, { qemu, node }, source);
    break;
  }
  case "checkout": updateSourceCheckout(execFileSync, ...args); break;
  case "local-version": {
    const version = JSON.parse(fs.readFileSync(args[0], "utf8")).version;
    if (typeof version !== "string" || !isValidReleaseVersion(version)) throw new Error("Invalid local version.");
    console.log(version.trim().replace(/^v/, ""));
    break;
  }
  case "prune": pruneReleases(execFileSync, args[0]); break;
  case "link": {
    const [root, checkout, node] = args;
    assertSeparateInstall(root);
    requireStorageReader(checkout);
    const runtime = swapRuntime(root, { node });
    try { swapCurrentSymlink(root, checkout); } catch (err) { runtime.undo(); throw err; }
    runtime.finish();
    break;
  }
  default: throw new Error("Invalid release operation.");
}
JS

verify_qemu_staged() {
  "$NODE_BIN" --input-type=module - "$1" "$2" "$3" <<'JS'
    import { pathToFileURL } from "node:url";
    const { verifyQemuBundle } = await import(pathToFileURL(process.argv[2]).href);
    verifyQemuBundle(process.argv[3], { qemuDir: process.argv[4] });
JS
}

"$NODE_BIN" "$RELEASE_HELPER" separate "$UNSWITCH_HOME"

publish_staged_release() {
  qemu_dir=""
  if [ -d "$3/qemu" ]; then
    # Keep staging on the same filesystem as the final runtime, even with a separate TMPDIR.
    qemu_dir="$UNSWITCH_HOME/runtime/.qemu-staged.$$"
    mkdir -p "$UNSWITCH_HOME/runtime"
    mv "$3/qemu" "$qemu_dir"
  fi
  "$NODE_BIN" "$RELEASE_HELPER" publish "$UNSWITCH_HOME" "$1" "$2" "$qemu_dir" "$NODE_STAGED" "${4:-}"
  STAGE_DIR=""
}

# Copy a folder to a new path. On a Mac the copy shares its disk space with the original, which Node cannot do there.
copy_dir() {
  if [ "$PLAT" = darwin ] && cp -cR "$1" "$2" 2>/dev/null; then return 0; fi
  rm -rf "$2"
  cp -R "$1" "$2"
}

build_mac_calendar() {
  if [ "$PLAT" != darwin ] || [ "${UNSWITCH_SKIP_SWIFTC:-0}" = "1" ]; then
    return 0
  fi
  if [ -x "$1/server/calendar/build/unswitch-calendar" ] && [ -s "$1/server/calendar/build/calendar.sha256" ]; then
    return 0
  fi
  xcode_select_bin="${UNSWITCH_XCODE_SELECT_BIN:-/usr/bin/xcode-select}"
  if [ ! -x "$xcode_select_bin" ] || ! "$xcode_select_bin" -p >/dev/null 2>&1; then
    return 0
  fi
  if [ -f "$1/packaging/mac/build-calendar.sh" ]; then
    echo "==> Building the Mac calendar helper"
    bash "$1/packaging/mac/build-calendar.sh" "$1/server/calendar/build"
  fi
}

if [ -n "$LOCAL_REPO" ]; then
  echo "==> Installing Unswitch from local repository: $LOCAL_REPO"
  "$NODE_BIN" "$RELEASE_HELPER" check-reader "$LOCAL_REPO"
  REL_VERSION="$("$NODE_BIN" "$RELEASE_HELPER" local-version "$LOCAL_REPO/package.json")"

  mkdir -p "$UNSWITCH_HOME/releases"
  STAGE_DIR="$(mktemp -d "$UNSWITCH_HOME/releases/${REL_VERSION}.staging.XXXXXX")"
  QEMU_STAGE="$SCRATCH/qemu-stage"

  "$NODE_BIN" - "$LOCAL_REPO" "$STAGE_DIR" "$UNSWITCH_HOME" <<'JS'
    const fs = require("node:fs");
    const path = require("node:path");
    const srcRoot = fs.realpathSync(process.argv[2]);
    const dstRoot = path.resolve(process.argv[3]);
    const instRoot = path.resolve(process.argv[4]);
    if (instRoot === srcRoot || instRoot.startsWith(srcRoot + path.sep)) {
      throw new Error("Install root (--dir) cannot be inside --local-repo.");
    }
    const excludedNames = new Set([
      ".git", ".claude", "node_modules", ".cache", ".data", ".data-dev", "data", "release", "coverage", ".DS_Store",
    ]);
    const excludedRel = new Set([
      "packaging/mac/build",
      "packaging/windows/build",
      "packaging/qemu/build",
      "server/guest/build",
      "server/guest/build-browser",
      "server/disclosure/build",
      "server/local-llm/build",
      "server/calendar/build",
      "rust/target",
      "marketing",
    ]);
    function isExcluded(name, relPosix) {
      if (excludedNames.has(name) || excludedRel.has(relPosix)) return true;
      if (name === ".env" || (name.startsWith(".env.") && name !== ".env.example")) return true;
      return false;
    }
    function copyTree(srcDir, dstDir, relPrefix) {
      fs.mkdirSync(dstDir, { recursive: true });
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (isExcluded(entry.name, relPosix)) continue;
        const srcPath = path.join(srcDir, entry.name);
        const dstPath = path.join(dstDir, entry.name);
        if (entry.isSymbolicLink()) {
          let resolved;
          try {
            resolved = fs.realpathSync(srcPath);
          } catch {
            continue;
          }
          if (resolved !== srcRoot && !resolved.startsWith(srcRoot + path.sep)) continue;
          const target = fs.readlinkSync(srcPath);
          fs.symlinkSync(target, dstPath);
        } else if (entry.isDirectory()) {
          copyTree(srcPath, dstPath, relPosix);
        } else if (entry.isFile()) {
          fs.copyFileSync(srcPath, dstPath);
          const mode = fs.statSync(srcPath).mode & 0o777;
          fs.chmodSync(dstPath, mode);
        }
      }
    }
    copyTree(srcRoot, dstRoot, "");
JS

  # A browser guest built in the checkout. The app uses it until it has one of its own.
  if [ -d "$LOCAL_REPO/server/guest/build-browser" ]; then
    copy_dir "$LOCAL_REPO/server/guest/build-browser" "$STAGE_DIR/server/guest/build-browser"
  fi

  # Selectively reuse verified prebuilt guest/QEMU/helper artifacts from the local checkout
  # (or from the currently installed release if its guest source hashes still match)
  GUEST_READY=0
  LOCAL_GUEST_DIR="$LOCAL_REPO/server/guest/build/${PLAT}-${ARCH}"
  STAGED_GUEST_DIR="$STAGE_DIR/server/guest/build/${PLAT}-${ARCH}"
  for candidate_guest in "$LOCAL_GUEST_DIR" "$UNSWITCH_HOME/current/server/guest/build/${PLAT}-${ARCH}"; do
    [ "$GUEST_READY" -eq 0 ] || break
    [ -d "$candidate_guest" ] || continue
    mkdir -p "$STAGE_DIR/server/guest/build"
    rm -rf "$STAGED_GUEST_DIR"
    copy_dir "$candidate_guest" "$STAGED_GUEST_DIR"
    if [ -f "$STAGE_DIR/server/guest/verify-bundle.mjs" ]; then
      if "$NODE_BIN" "$STAGE_DIR/server/guest/verify-bundle.mjs" "$STAGED_GUEST_DIR" >/dev/null 2>&1; then
        GUEST_READY=1
      else
        rm -rf "$STAGED_GUEST_DIR"
      fi
    elif [ "$candidate_guest" = "$LOCAL_GUEST_DIR" ] && [ -f "$STAGED_GUEST_DIR/release.json" ]; then
      GUEST_READY=1
    else
      rm -rf "$STAGED_GUEST_DIR"
    fi
  done

  QEMU_READY=0
  if [ "$PLAT" = "darwin" ] && [ "$ARCH" = "arm64" ]; then
    LOCAL_QEMU_DIR="$LOCAL_REPO/packaging/qemu/build/qemu"
    if [ -d "$LOCAL_QEMU_DIR" ]; then
      mkdir -p "$QEMU_STAGE"
      cp -R "$LOCAL_QEMU_DIR" "$QEMU_STAGE/qemu"
      if [ -f "$STAGE_DIR/server/guest/verify-qemu.mjs" ] && [ -f "$STAGE_DIR/packaging/qemu/build.sh" ]; then
        if verify_qemu_staged "$STAGE_DIR/server/guest/verify-qemu.mjs" "$QEMU_STAGE/qemu" "$STAGE_DIR/packaging/qemu" >/dev/null 2>&1; then
          QEMU_READY=1
        else
          rm -rf "$QEMU_STAGE/qemu"
        fi
      else
        QEMU_READY=1
      fi
    fi
    if [ "$QEMU_READY" -eq 0 ] && [ -d "$UNSWITCH_HOME/runtime/qemu" ] && [ -f "$STAGE_DIR/server/guest/verify-qemu.mjs" ] && [ -f "$STAGE_DIR/packaging/qemu/build.sh" ]; then
      if verify_qemu_staged "$STAGE_DIR/server/guest/verify-qemu.mjs" "$UNSWITCH_HOME/runtime/qemu" "$STAGE_DIR/packaging/qemu" >/dev/null 2>&1; then
        QEMU_READY=1
      fi
    fi
  fi

  for helper_pair in \
    "disclosure:disclosure-reviewer" \
    "local-llm:llama-server"; do
    helper_dir="${helper_pair%%:*}"
    helper_bin="${helper_pair#*:}"
    src_helper_dir="$LOCAL_REPO/server/$helper_dir/build"
    src_helper="$src_helper_dir/$helper_bin"
    if [ -f "$src_helper" ] && [ -x "$src_helper" ]; then
      dst_helper_dir="$STAGE_DIR/server/$helper_dir/build"
      mkdir -p "$dst_helper_dir"
      cp -p "$src_helper" "$dst_helper_dir/$helper_bin"
      [ -f "$src_helper_dir/llama.cpp-LICENSE" ] && cp -p "$src_helper_dir/llama.cpp-LICENSE" "$dst_helper_dir/llama.cpp-LICENSE"
    fi
  done
  if [ -x "$LOCAL_REPO/server/local-llm/build/cuda/llama-server" ]; then
    mkdir -p "$STAGE_DIR/server/local-llm/build"
    cp -R "$LOCAL_REPO/server/local-llm/build/cuda" "$STAGE_DIR/server/local-llm/build/cuda"
  fi

  if [ -f "$STAGE_DIR/package-lock.json" ]; then
    SCRIPT_FLAGS="$("$NODE_BIN" -e '
      const fs = require("node:fs");
      const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const scripts = (pkg && pkg.scripts) || {};
      console.log((scripts.build ? "1" : "0") + " " + (scripts["build:guest"] ? "1" : "0"));
    ' "$STAGE_DIR/package.json")"
    HAS_BUILD="${SCRIPT_FLAGS%% *}"
    HAS_BUILD_GUEST="${SCRIPT_FLAGS#* }"

    NEED_GUEST_LOCAL=0
    [ "$GUEST_READY" -eq 0 ] && [ "$HAS_BUILD_GUEST" -eq 1 ] && NEED_GUEST_LOCAL=1
    NEED_QEMU_LOCAL=0
    [ "$PLAT" = "darwin" ] && [ "$ARCH" = "arm64" ] && [ "$QEMU_READY" -eq 0 ] && [ -x "$STAGE_DIR/packaging/qemu/build.sh" ] && NEED_QEMU_LOCAL=1
    NEED_HELPERS_LOCAL=0
    if { [ ! -x "$STAGE_DIR/server/disclosure/build/disclosure-reviewer" ] && [ -f "$STAGE_DIR/server/disclosure/CMakeLists.txt" ]; } || \
       { [ ! -x "$STAGE_DIR/server/local-llm/build/llama-server" ] && [ -f "$STAGE_DIR/server/local-llm/CMakeLists.txt" ]; }; then
      NEED_HELPERS_LOCAL=1
    fi
    ensure_dependencies "$NEED_GUEST_LOCAL" "$NEED_QEMU_LOCAL" "$NEED_HELPERS_LOCAL" "$STAGE_DIR"

    echo "==> Installing Node dependencies and building staged local release"
    (
      cd "$STAGE_DIR"
      if [ -n "$GONDOLIN_SOURCE_DIR" ]; then
        GONDOLIN_BUILD_SOURCE="$GONDOLIN_SOURCE_DIR"
        export GONDOLIN_BUILD_SOURCE
      fi
      if [ -n "$GUEST_RUSTUP_TOOLCHAIN" ]; then
        RUSTUP_TOOLCHAIN="$GUEST_RUSTUP_TOOLCHAIN"
        export RUSTUP_TOOLCHAIN
      fi
      if [ "$PLAT" = "darwin" ] && [ "$ARCH" = "arm64" ] && [ "$QEMU_READY" -eq 0 ] && [ -x "$STAGE_DIR/packaging/qemu/build.sh" ]; then
        echo "==> Building bundled QEMU monitor from source"
        PATH="$NODE_DIR:$PATH" bash "$STAGE_DIR/packaging/qemu/build.sh"
        if [ -d "$STAGE_DIR/packaging/qemu/build/qemu" ]; then
          mkdir -p "$QEMU_STAGE"
          mv "$STAGE_DIR/packaging/qemu/build/qemu" "$QEMU_STAGE/qemu"
          if [ -f "$STAGE_DIR/server/guest/verify-qemu.mjs" ]; then
            verify_qemu_staged "$STAGE_DIR/server/guest/verify-qemu.mjs" "$QEMU_STAGE/qemu" "$STAGE_DIR/packaging/qemu"
          fi
        fi
      fi
      PATH="$NODE_DIR:$PATH" ONNXRUNTIME_NODE_INSTALL_CUDA=skip "$NPM_BIN" ci --prefer-offline --no-audit --no-fund
      if [ "$HAS_BUILD" -eq 1 ] && [ -d "$STAGE_DIR/src" ]; then
        PATH="$NODE_DIR:$PATH" "$NPM_BIN" run build
      fi
      if [ "$GUEST_READY" -eq 0 ] && [ "$HAS_BUILD_GUEST" -eq 1 ]; then
        PATH="$NODE_DIR:$PATH" "$NPM_BIN" run build:guest
        if [ -f "$STAGE_DIR/server/guest/verify-bundle.mjs" ]; then
          "$NODE_BIN" "$STAGE_DIR/server/guest/verify-bundle.mjs" "$STAGED_GUEST_DIR"
        fi
      fi
      if [ ! -x "$STAGE_DIR/server/disclosure/build/disclosure-reviewer" ] && [ -f "$STAGE_DIR/server/disclosure/CMakeLists.txt" ] && command -v cmake >/dev/null 2>&1; then
        PATH="$NODE_DIR:$PATH" "$NPM_BIN" run build:reviewer || true
        rm -rf "$STAGE_DIR/server/disclosure/build/cmake"
      fi
      if [ ! -x "$STAGE_DIR/server/local-llm/build/llama-server" ] && [ -f "$STAGE_DIR/server/local-llm/CMakeLists.txt" ] && command -v cmake >/dev/null 2>&1; then
        PATH="$NODE_DIR:$PATH" "$NPM_BIN" run build:local-llm || true
        rm -rf "$STAGE_DIR/server/local-llm/build/cmake"
      fi
      # Reinstall instead of `npm prune`: npm 10 prunes the native @napi-rs/canvas package that renders PDFs.
      PATH="$NODE_DIR:$PATH" ONNXRUNTIME_NODE_INSTALL_CUDA=skip "$NPM_BIN" ci --omit=dev --prefer-offline --no-audit --no-fund
    )
  else
    ensure_dependencies 0 0 0 ""
  fi

  build_mac_calendar "$STAGE_DIR"
  publish_staged_release "$REL_VERSION" "$STAGE_DIR" "$QEMU_STAGE" "local-repo"
elif [ "$FROM_SOURCE" -eq 1 ]; then
  echo "==> Installing Unswitch from source into $UNSWITCH_HOME/src"
  NEED_QEMU_SRC=0
  if [ "$PLAT" = "darwin" ] && [ "$ARCH" = "arm64" ] && ! command -v qemu-system-aarch64 >/dev/null 2>&1; then
    NEED_QEMU_SRC=1
  fi
  ensure_dependencies 1 "$NEED_QEMU_SRC" 1 ""
  command -v git >/dev/null 2>&1 || { echo "git is required for --from-source." >&2; exit 1; }
  SRC_DIR="$UNSWITCH_HOME/src"
  if [ -d "$SRC_DIR/.git" ]; then
    git -C "$SRC_DIR" fetch --tags
    "$NODE_BIN" "$RELEASE_HELPER" checkout "$SRC_DIR" "$TARGET_VERSION"
  else
    git clone "$REPO_URL" "$SRC_DIR"
    if [ -n "$TARGET_VERSION" ]; then
      "$NODE_BIN" "$RELEASE_HELPER" checkout "$SRC_DIR" "$TARGET_VERSION"
    fi
  fi
  "$NODE_BIN" "$RELEASE_HELPER" check-reader "$SRC_DIR"
  if [ "$DEFERRED_ZIG_INSTALL" -eq 1 ]; then
    install_zig_017 "$SRC_DIR"
    has_zig_017 || { echo "Zig 0.17.0 installation did not produce a working zig binary." >&2; exit 1; }
  fi
  (
    cd "$SRC_DIR"
    if [ -n "$GONDOLIN_SOURCE_DIR" ]; then
      GONDOLIN_BUILD_SOURCE="$GONDOLIN_SOURCE_DIR"
      export GONDOLIN_BUILD_SOURCE
    fi
    if [ -n "$GUEST_RUSTUP_TOOLCHAIN" ]; then
      RUSTUP_TOOLCHAIN="$GUEST_RUSTUP_TOOLCHAIN"
      export RUSTUP_TOOLCHAIN
    fi
    PATH="$NODE_DIR:$PATH" ONNXRUNTIME_NODE_INSTALL_CUDA=skip "$NPM_BIN" ci
    PATH="$NODE_DIR:$PATH" "$NPM_BIN" run build:guest
    PATH="$NODE_DIR:$PATH" "$NPM_BIN" run build
    if [ "$PLAT" = "darwin" ] && [ "$ARCH" = "arm64" ] && [ -x packaging/qemu/build.sh ] && ! command -v qemu-system-aarch64 >/dev/null 2>&1; then
      PATH="$NODE_DIR:$PATH" bash packaging/qemu/build.sh
    fi
    if [ "$PLAT" != "win32" ] && command -v cmake >/dev/null 2>&1; then
      if [ -d server/disclosure ]; then
        PATH="$NODE_DIR:$PATH" "$NPM_BIN" run build:reviewer || true
      fi
      if [ -d server/local-llm ]; then
        PATH="$NODE_DIR:$PATH" "$NPM_BIN" run build:local-llm || echo "Warning: optional local-llm build failed; continuing without bundled llama-server." >&2
      fi
    elif [ "$PLAT" != "win32" ] && [ -d server/local-llm ]; then
      echo "Note: cmake not found; skipping optional native reviewer and local-llm builds." >&2
    fi
  )
  build_mac_calendar "$SRC_DIR"
  "$NODE_BIN" "$RELEASE_HELPER" link "$UNSWITCH_HOME" "$SRC_DIR" "$NODE_STAGED"
else
  ensure_dependencies 0 0 0 ""
  if [ -z "$RELEASE_BASE" ]; then
    if [ -n "$TARGET_VERSION" ]; then
      case "$TARGET_VERSION" in
        v*) tag="$TARGET_VERSION" ;;
        *) tag="v$TARGET_VERSION" ;;
      esac
      RELEASE_BASE="https://github.com/unswitch-agent/unswitch/releases/download/$tag"
    else
      RELEASE_BASE="https://github.com/unswitch-agent/unswitch/releases/latest/download"
    fi
  fi
  RELEASE_BASE="${RELEASE_BASE%/}"

  echo "==> Downloading release manifest & checksums"
  MANIFEST_FILE="$SCRATCH/release-manifest.json"
  SUMS_FILE="$SCRATCH/SHA256SUMS.txt"
  fetch_file "$RELEASE_BASE/release-manifest.json" "$MANIFEST_FILE"
  fetch_file "$RELEASE_BASE/release-manifest.json.sig" "$MANIFEST_FILE.sig"
  fetch_file "$RELEASE_BASE/SHA256SUMS.txt" "$SUMS_FILE"

  ASSET_LIST="$SCRATCH/release-assets"
  REL_VERSION="$("$NODE_BIN" "$RELEASE_HELPER" verify "$MANIFEST_FILE" "$SUMS_FILE" "$TARGET_VERSION" "$PLAT" "$ARCH" "$ASSET_LIST")"

  mkdir -p "$UNSWITCH_HOME/releases"
  STAGE_DIR="$(mktemp -d "$UNSWITCH_HOME/releases/${REL_VERSION}.staging.XXXXXX")"
  QEMU_STAGE="$SCRATCH/qemu-stage"

  while IFS="$(printf '\t')" read -r asset_key asset_file expected_sum; do
    echo "==> Fetching $asset_file"
    dl="$SCRATCH/$asset_file"
    fetch_file "$RELEASE_BASE/$asset_file" "$dl"
    actual_sum="$(sha256_file "$dl")"
    [ "$actual_sum" = "$expected_sum" ] || { echo "SHA-256 mismatch for $asset_file" >&2; exit 1; }
    "$NODE_BIN" "$RELEASE_HELPER" tar "$dl"

    case "$asset_key" in
      app)
        tar -xzf "$dl" -C "$STAGE_DIR"
        ;;
      guest-*)
        mkdir -p "$STAGE_DIR/server/guest/build"
        tar -xzf "$dl" -C "$STAGE_DIR/server/guest/build"
        ;;
      qemu-*)
        mkdir -p "$QEMU_STAGE"
        tar -xzf "$dl" -C "$QEMU_STAGE"
        ;;
      helpers-*)
        mkdir -p "$STAGE_DIR/server"
        tar -xzf "$dl" -C "$STAGE_DIR/server"
        ;;
    esac
  done < "$ASSET_LIST"

  "$NODE_BIN" "$RELEASE_HELPER" check-reader "$STAGE_DIR"

  if [ -f "$STAGE_DIR/package-lock.json" ]; then
    echo "==> Installing production Node modules"
    (
      cd "$STAGE_DIR"
      PATH="$NODE_DIR:$PATH" ONNXRUNTIME_NODE_INSTALL_CUDA=skip "$NPM_BIN" ci --omit=dev --no-audit --no-fund
    )
  fi

  if [ -f "$STAGE_DIR/server/guest/verify-bundle.mjs" ] && [ -d "$STAGE_DIR/server/guest/build/${PLAT}-${ARCH}" ]; then
    "$NODE_BIN" "$STAGE_DIR/server/guest/verify-bundle.mjs" --sealed "$STAGE_DIR/server/guest/build/${PLAT}-${ARCH}"
  fi

  if [ -d "$QEMU_STAGE/qemu" ] && [ -f "$STAGE_DIR/server/guest/verify-qemu.mjs" ] && [ -f "$STAGE_DIR/packaging/qemu/build.sh" ]; then
    verify_qemu_staged "$STAGE_DIR/server/guest/verify-qemu.mjs" "$QEMU_STAGE/qemu" "$STAGE_DIR/packaging/qemu"
  fi

  # Local models can use an NVIDIA card with this. Releases before it was published have no such step.
  if [ "$PLAT" = "linux" ] && [ -f "$STAGE_DIR/cli/add-cuda-runner.mjs" ]; then
    "$NODE_BIN" "$STAGE_DIR/cli/add-cuda-runner.mjs" "$STAGE_DIR" "$UNSWITCH_HOME" "$RELEASE_BASE" "v$REL_VERSION" ||
      echo "Warning: could not check for an NVIDIA graphics card. Local models will run on the processor." >&2
  fi

  publish_staged_release "$REL_VERSION" "$STAGE_DIR" "$QEMU_STAGE"
fi
# In place now, also when it was staged until here.
NODE_BIN="$UNSWITCH_HOME/runtime/node/bin/node"

install_agent_desktop() {
  if [ "${UNSWITCH_SKIP_AGENT_DESKTOP:-0}" = "1" ]; then
    return 0
  fi
  # Skip remote download when testing against a local/offline release base
  case "${RELEASE_BASE:-}" in
    ""|https://*) ;;
    *) return 0 ;;
  esac
  ad_dst="$BIN_DIR/agent-desktop"
  ad_ver_file="$UNSWITCH_HOME/agent-desktop.version"
  if [ -x "$ad_dst" ] && [ -f "$ad_dst" ] && [ ! -L "$ad_dst" ] && [ -f "$ad_ver_file" ]; then
    if [ "$(cat "$ad_ver_file" 2>/dev/null || true)" = "$PINNED_AGENT_DESKTOP_VERSION" ]; then
      return 0
    fi
  fi
  case "${PLAT}-${ARCH}" in
    darwin-arm64)
      ad_triple="aarch64-apple-darwin"
      ad_sha="$PINNED_AD_SHA256_DARWIN_ARM64"
      ;;
    darwin-x64)
      ad_triple="x86_64-apple-darwin"
      ad_sha="$PINNED_AD_SHA256_DARWIN_X64"
      ;;
    linux-x64)
      ad_triple="x86_64-unknown-linux-gnu"
      ad_sha="$PINNED_AD_SHA256_LINUX_X64"
      ;;
    linux-arm64)
      ad_triple="aarch64-unknown-linux-gnu"
      ad_sha="$PINNED_AD_SHA256_LINUX_ARM64"
      ;;
    *)
      return 0
      ;;
  esac
  ad_url="https://github.com/vercel-labs/agent-desktop/releases/download/${PINNED_AGENT_DESKTOP_VERSION}/agent-desktop-${PINNED_AGENT_DESKTOP_VERSION}-${ad_triple}.tar.gz"
  ad_archive="$SCRATCH/agent-desktop-${PINNED_AGENT_DESKTOP_VERSION}-${PLAT}-${ARCH}.tar.gz"
  echo "==> Installing verified agent-desktop (${PINNED_AGENT_DESKTOP_VERSION}, ${PLAT}-${ARCH})"
  if ! fetch_file "$ad_url" "$ad_archive" 2>/dev/null; then
    echo "Warning: could not download agent-desktop (${PINNED_AGENT_DESKTOP_VERSION}). Install manually later if using Computer Use." >&2
    rm -f "$ad_archive"
    return 0
  fi
  actual_ad="$(sha256_file "$ad_archive")"
  [ "$actual_ad" = "$ad_sha" ] || { echo "agent-desktop SHA-256 mismatch: expected $ad_sha, got $actual_ad" >&2; exit 1; }
  "$NODE_BIN" "$RELEASE_HELPER" tar "$ad_archive"
  ad_extract="$SCRATCH/ad-extract"
  rm -rf "$ad_extract"
  mkdir -p "$ad_extract"
  tar -xzf "$ad_archive" -C "$ad_extract"
  ad_bin="$(find "$ad_extract" -type f -name 'agent-desktop' | head -n 1)"
  [ -n "${ad_bin:-}" ] && [ -f "$ad_bin" ] && [ ! -L "$ad_bin" ] || { echo "Downloaded archive did not contain an agent-desktop binary." >&2; exit 1; }
  ad_stage="$ad_dst.staging.$$"
  cp "$ad_bin" "$ad_stage"
  chmod 0755 "$ad_stage"
  mv -f "$ad_stage" "$ad_dst"
  printf '%s\n' "$PINNED_AGENT_DESKTOP_VERSION" > "$ad_ver_file"
}

# Install CLI shim at ~/.local/bin/unswitch (single-quote escaped against special chars in paths)
QUOTED_NODE_BIN="$(sh_single_quote "$NODE_BIN")"
QUOTED_CLI_ENTRY="$(sh_single_quote "$UNSWITCH_HOME/current/cli/unswitch.mjs")"
cat > "$BIN_DIR/unswitch" <<SH
#!/bin/sh
exec ${QUOTED_NODE_BIN} --disable-sigusr1 ${QUOTED_CLI_ENTRY} "\$@"
SH
chmod 0755 "$BIN_DIR/unswitch"

install_agent_desktop

# Add ~/.local/bin to shell profile once if missing from PATH
case ":${PATH:-}:" in
  *":$BIN_DIR:"*) ;;
  *)
    for rc in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.profile"; do
      if [ -f "$rc" ] && ! grep -q '.local/bin' "$rc" 2>/dev/null; then
        printf '\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$rc"
      fi
    done
    ;;
esac

if [ "$NO_ICON" -eq 0 ]; then
  if [ "$PLAT" = "darwin" ] && [ -f "$UNSWITCH_HOME/current/packaging/mac/install-icon.sh" ]; then
    UNSWITCH_BIN_PATH="$BIN_DIR/unswitch" bash "$UNSWITCH_HOME/current/packaging/mac/install-icon.sh" "$UNSWITCH_HOME"
  elif [ "$PLAT" = "linux" ] && [ -f "$UNSWITCH_HOME/current/packaging/linux/install-icon.sh" ]; then
    bash "$UNSWITCH_HOME/current/packaging/linux/install-icon.sh" "$UNSWITCH_HOME" "$BIN_DIR/unswitch"
  fi
fi

# Run the newly published activation helper only after the launcher and CLI
# are in place. Older pinned releases do not ship this helper.
if [ -f "$UNSWITCH_HOME/current/cli/activate-install.mjs" ]; then
  UNSWITCH_HOME="$UNSWITCH_HOME" "$NODE_BIN" --disable-sigusr1 "$UNSWITCH_HOME/current/cli/activate-install.mjs"
  echo ""
  echo "Unswitch installed cleanly!"
else
  echo "Installed an older release without restart verification. If Unswitch is running, use 'unswitch restart'." >&2
fi
# Only now, since a version that could not start must leave the earlier ones alone.
"$NODE_BIN" "$RELEASE_HELPER" prune "$UNSWITCH_HOME"

if [ "$NO_ICON" -eq 0 ]; then
  if [ "$PLAT" = "darwin" ]; then
    SYS_APPS_DIR="${UNSWITCH_SYSTEM_APPS_DIR:-/Applications}"
    if [ -d "$SYS_APPS_DIR/Unswitch.app" ] && [ -f "$SYS_APPS_DIR/Unswitch.app/Contents/Resources/install-root.txt" ]; then
      echo "  App icon:   $SYS_APPS_DIR/Unswitch.app (open from Applications or Spotlight)"
    else
      echo "  App icon:   ~/Applications/Unswitch.app (open from Spotlight or ~/Applications)"
    fi
  else
    echo "  App icon:   ~/.local/share/applications/unswitch.desktop (open from your app launcher)"
  fi
fi
echo "  CLI:        $BIN_DIR/unswitch"
echo "  Update:     unswitch update"
echo "  Uninstall:  unswitch uninstall"
echo ""

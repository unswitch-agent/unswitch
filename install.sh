#!/bin/sh
# Unswitch single-command installer & updater for macOS and Linux.
# Zero OS installer packages (.pkg/.dmg/.deb); downloads SHA-256-verified release archives
# (or builds from source with --from-source) and creates a local native app icon.
set -eu

REPO_URL="https://github.com/unswitch-agent/unswitch.git"
PINNED_NODE_VERSION="22.22.0"
PINNED_DARWIN_ARM64_NODE_SHA256="2bd596bbfc4a275ceb8721a5954ee97daea5ebe673e96a185ebd732f6fb023ac"
PINNED_LINUX_X64_NODE_SHA256="9aa8e9d2298ab68c600bd6fb86a6c13bce11a4eca1ba9b39d79fa021755d7c37"
PINNED_LINUX_ARM64_NODE_SHA256="1bf1eb9ee63ffc4e5d324c0b9b62cf4a289f44332dfef9607cea1a0d9596ba6f"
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
  resolved_base="$(cd "$probe" 2>/dev/null && pwd -P)" || resolved_base="$probe"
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

verify_tar_safe() {
  tar_file="$1"
  tar_mod=""
  for cand in \
    "${LOCAL_REPO:+$LOCAL_REPO/shared/tar-safety.mjs}" \
    "$UNSWITCH_HOME/current/shared/tar-safety.mjs"; do
    if [ -n "$cand" ] && [ -f "$cand" ]; then
      tar_mod="$cand"
      break
    fi
  done
  if [ -n "$tar_mod" ]; then
    if ! "$NODE_BIN" --input-type=module - "$tar_mod" "$tar_file" <<'JS'
      import { pathToFileURL } from "node:url";
      const { assertSafeTarArchive } = await import(pathToFileURL(process.argv[2]).href);
      assertSafeTarArchive(process.argv[3]);
JS
    then
      echo "Refusing unsafe archive: $tar_file" >&2
      exit 1
    fi
    return 0
  fi
  if ! "$NODE_BIN" --input-type=module - "$tar_file" <<'JS'
    import fs from "node:fs";
    import path from "node:path";
    import { gunzipSync } from "node:zlib";

    const H = 512;
    const MAX_TAR_BYTES = 1024 * 1024 * 1024;
    const ALLOWED = new Set(["0", "\0", "2", "5"]);
    const META = new Set(["L", "K", "x", "g"]);
    const fold = (p) => String(p ?? "").normalize("NFC").toLowerCase();
    const readCStr = (b, s, e) => {
      let i = s;
      while (i < e && b[i] !== 0) i += 1;
      return b.subarray(s, i).toString("utf8");
    };
    const parseOct = (b, s, e) => {
      const r = readCStr(b, s, e).trim();
      if (!r) return 0;
      if (!/^[0-7]+$/.test(r)) throw new Error("Invalid tar octal field: " + r);
      return Number.parseInt(r, 8);
    };
    const isZero = (b, o) => {
      for (let i = 0; i < H; i += 1) if (b[o + i] !== 0) return false;
      return true;
    };
    const checkSum = (b, o) => {
      const exp = parseOct(b, o + 148, o + 156);
      let sum = 0;
      for (let i = 0; i < H; i += 1) sum += i >= 148 && i < 156 ? 0x20 : b[o + i];
      if (sum !== exp) throw new Error("Invalid tar header checksum.");
    };
    const parsePax = (p) => {
      const out = {};
      let pos = 0;
      while (pos < p.length) {
        const sp = p.indexOf(0x20, pos);
        if (sp <= pos) break;
        const len = Number.parseInt(p.subarray(pos, sp).toString("ascii"), 10);
        if (!Number.isInteger(len) || len <= 0 || pos + len > p.length) throw new Error("Malformed PAX header.");
        const ln = p.subarray(sp + 1, pos + len);
        const tr = ln.length && ln[ln.length - 1] === 0x0a ? ln.subarray(0, ln.length - 1) : ln;
        const eq = tr.indexOf(0x3d);
        if (eq > 0) out[tr.subarray(0, eq).toString("utf8")] = tr.subarray(eq + 1).toString("utf8");
        pos += len;
      }
      return out;
    };
    const norm = (raw, lbl) => {
      const v = String(raw ?? "");
      if (!v || v.includes("\0") || v.includes("\\") || v.startsWith("/") || /^[A-Za-z]:/.test(v)) {
        throw new Error("Unsafe tar " + lbl + ": " + v);
      }
      const c = v.replace(/^\.\/+/, "").replace(/\/+$/, "");
      if (c && c !== "." && c.split("/").some((s) => s === "..")) {
        throw new Error("Tar " + lbl + " traversal rejected: " + v);
      }
      return c === "." ? "" : c;
    };
    const prefixes = (p) => {
      if (!p) return [];
      const parts = p.split("/");
      const out = [];
      for (let i = 1; i < parts.length; i += 1) out.push(parts.slice(0, i).join("/"));
      return out;
    };

    const raw = fs.readFileSync(process.argv[2]);
    if (raw.length > MAX_TAR_BYTES) throw new Error("Tar archive exceeds max size.");
    const buf = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw, { maxOutputLength: MAX_TAR_BYTES }) : raw;
    if (buf.length === 0 || buf.length % H !== 0) throw new Error("Malformed tar size.");
    let off = 0, gp = {}, np = null, nl = null, nk = null;
    const links = new Set(), linkTargets = [], dirs = new Set(), files = new Set();
    while (off + H <= buf.length) {
      if (isZero(buf, off)) { off += H; continue; }
      checkSum(buf, off);
      const name = readCStr(buf, off, off + 100);
      const pre = readCStr(buf, off + 345, off + 500);
      const base = pre ? pre + "/" + name : name;
      const tb = buf[off + 156];
      const tf = tb === 0 ? "0" : String.fromCharCode(tb);
      const lraw = readCStr(buf, off + 157, off + 257);
      let sz = parseOct(buf, off + 124, off + 136);
      if (!META.has(tf)) {
        const ps = np?.size ?? gp.size;
        if (typeof ps === "string" && /^\d+$/.test(ps.trim())) sz = Number.parseInt(ps.trim(), 10);
      }
      const dStart = off + H;
      const pSz = Math.ceil(sz / H) * H;
      if (!Number.isSafeInteger(sz) || sz < 0 || dStart + pSz > buf.length) throw new Error("Truncated tar entry.");
      const pay = buf.subarray(dStart, dStart + sz);
      off = dStart + pSz;
      if (tf === "L") { nl = pay.toString("utf8").replace(/\0.*$/, ""); continue; }
      if (tf === "K") { nk = pay.toString("utf8").replace(/\0.*$/, ""); continue; }
      if (tf === "x") { np = { ...(np ?? {}), ...parsePax(pay) }; continue; }
      if (tf === "g") { gp = { ...gp, ...parsePax(pay) }; continue; }
      const epRaw = np?.path ?? nl ?? gp.path ?? base;
      const lkRaw = np?.linkpath ?? nk ?? gp.linkpath ?? lraw;
      np = null; nl = null; nk = null;
      if (!ALLOWED.has(tf)) throw new Error("Disallowed tar entry type '" + tf + "' for " + epRaw);
      const ep = norm(epRaw, "path");
      const fep = fold(ep);
      for (const a of prefixes(ep)) {
        const fa = fold(a);
        if (links.has(fa)) throw new Error("Tar entry traverses symlinked dir '" + a + "': " + epRaw);
        dirs.add(fa);
      }
      if (tf === "2") {
        if (!ep) throw new Error("Refusing symlink at archive root.");
        if (dirs.has(fep) || files.has(fep)) throw new Error("Tar symlink conflicts with path: " + ep);
        if (!lkRaw || lkRaw.includes("\0") || lkRaw.includes("\\") || lkRaw.startsWith("/") || /^[A-Za-z]:/.test(lkRaw)) {
          throw new Error("Unsafe tar symlink target for " + ep + ": " + lkRaw);
        }
        const par = ep.includes("/") ? path.posix.dirname(ep) : ".";
        const res = path.posix.normalize(path.posix.join(par, lkRaw)).replace(/^\.\/+/, "").replace(/\/+$/, "");
        if (res === ".." || res.startsWith("../") || path.posix.isAbsolute(res)) {
          throw new Error("Tar symlink escapes root: " + ep + " -> " + lkRaw);
        }
        links.add(fep);
        linkTargets.push([ep, res]);
      } else if (tf === "5") {
        if (ep) { if (links.has(fep)) throw new Error("Tar dir conflicts with symlink: " + ep); dirs.add(fep); }
      } else {
        if (!ep) throw new Error("Refusing unnamed file in tar archive.");
        if (links.has(fep)) throw new Error("Tar file overwrites symlink: " + ep);
        files.add(fep);
      }
    }
    for (const [lp, tgt] of linkTargets) {
      if (links.has(fold(tgt)) || prefixes(tgt).some((p) => links.has(fold(p)))) {
        throw new Error("Chained tar symlink target rejected: " + lp + " -> " + tgt);
      }
    }
JS
  then
    echo "Refusing unsafe archive: $tar_file" >&2
    exit 1
  fi
}

ensure_node() {
  existing_node="$(command -v node 2>/dev/null || true)"
  if [ -n "$existing_node" ] && [ -x "$existing_node" ]; then
    ver="$("$existing_node" -p 'process.versions.node' 2>/dev/null || echo 0.0.0)"
    major="${ver%%.*}"
    rest="${ver#*.}"
    minor="${rest%%.*}"
    if [ "${major:-0}" -gt 22 ] || { [ "${major:-0}" -eq 22 ] && [ "${minor:-0}" -ge 22 ]; }; then
      NODE_BIN="$existing_node"
      return 0
    fi
  fi

  bundled="$UNSWITCH_HOME/runtime/node/bin/node"
  if [ -x "$bundled" ]; then
    NODE_BIN="$bundled"
    return 0
  fi

  node_plat="$PLAT"
  node_tarball="node-v${PINNED_NODE_VERSION}-${node_plat}-${ARCH}.tar.xz"
  node_url="https://nodejs.org/dist/v${PINNED_NODE_VERSION}/${node_tarball}"
  sums_url="https://nodejs.org/dist/v${PINNED_NODE_VERSION}/SHASUMS256.txt"

  echo "==> Downloading verified Node.js v${PINNED_NODE_VERSION} (${node_plat}-${ARCH})"
  node_archive="$SCRATCH/$node_tarball"
  fetch_file "$node_url" "$node_archive"
  if [ "$PLAT" = "darwin" ] && [ "$ARCH" = "arm64" ]; then
    expected_node="$PINNED_DARWIN_ARM64_NODE_SHA256"
  elif [ "$PLAT" = "linux" ] && [ "$ARCH" = "x64" ]; then
    expected_node="$PINNED_LINUX_X64_NODE_SHA256"
  elif [ "$PLAT" = "linux" ] && [ "$ARCH" = "arm64" ]; then
    expected_node="$PINNED_LINUX_ARM64_NODE_SHA256"
  else
    node_sums="$SCRATCH/node-SHASUMS256.txt"
    fetch_file "$sums_url" "$node_sums"
    expected_node="$(awk -v f="$node_tarball" '$2 == f {print tolower($1); exit}' "$node_sums")"
  fi
  [ -n "${expected_node:-}" ] || { echo "Could not find SHA-256 for $node_tarball" >&2; exit 1; }
  actual_node="$(sha256_file "$node_archive")"
  [ "$actual_node" = "$expected_node" ] || { echo "Node SHA-256 mismatch: expected $expected_node, got $actual_node" >&2; exit 1; }

  mkdir -p "$UNSWITCH_HOME/runtime"
  rm -rf "$UNSWITCH_HOME/runtime/node.staging"
  mkdir -p "$UNSWITCH_HOME/runtime/node.staging"
  tar -xJf "$node_archive" --strip-components=1 -C "$UNSWITCH_HOME/runtime/node.staging"
  rm -rf "$UNSWITCH_HOME/runtime/node"
  mv "$UNSWITCH_HOME/runtime/node.staging" "$UNSWITCH_HOME/runtime/node"
  NODE_BIN="$UNSWITCH_HOME/runtime/node/bin/node"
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
    pacman:bwrap) append_unique_pkgs bubblewrap ;;
    pacman:qemu)
      if [ "$ARCH" = "arm64" ]; then
        append_unique_pkgs qemu-system-aarch64
      else
        append_unique_pkgs qemu-system-x86
      fi
      ;;
    pacman:secret-tool) append_unique_pkgs libsecret ;;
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
        append_unique_pkgs qemu-system-arm
      else
        append_unique_pkgs qemu-system-x86
      fi
      ;;
    apt:secret-tool) append_unique_pkgs libsecret-tools ;;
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
    dnf:secret-tool) append_unique_pkgs libsecret ;;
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
        append_unique_pkgs qemu-arm
      else
        append_unique_pkgs qemu-x86
      fi
      ;;
    zypper:secret-tool) append_unique_pkgs libsecret-tools ;;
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
  NEED_RUSTUP_SETUP=0
  NEED_ZIG_SETUP=0
  NEED_XCODE_CLT=0
  MANUAL_RUST_HINT=0

  # 1. Linux runtime dependencies (recommended in all install modes)
  linux_qemu_bin=""
  if [ "$PLAT" = "linux" ]; then
    if ! command -v bwrap >/dev/null 2>&1; then
      RUNTIME_MISSING="$(join_label "$RUNTIME_MISSING" "bwrap")"
      add_dep_pkgs bwrap
    fi
    if [ "$ARCH" = "arm64" ]; then
      linux_qemu_bin="qemu-system-aarch64"
    else
      linux_qemu_bin="qemu-system-x86_64"
    fi
    if ! has_cmd_in_dirs "$linux_qemu_bin" /usr/local/bin /usr/bin; then
      RUNTIME_MISSING="$(join_label "$RUNTIME_MISSING" "$linux_qemu_bin")"
      add_dep_pkgs qemu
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

  if [ -z "$REQ_MISSING" ] && [ -z "$RUNTIME_MISSING" ] && [ -z "$OPT_MISSING" ]; then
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

  if [ "$has_actions" -eq 1 ]; then
    echo "" >&2
    echo "Planned installation steps:" >&2
    [ "$can_run_pkgs" -eq 1 ] && echo "  - $pkg_cmd" >&2
    [ "$NEED_RUSTUP_SETUP" -eq 1 ] && echo "  - rustup toolchain install 1.95.0 --profile minimal" >&2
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
        rustup toolchain install 1.95.0 --profile minimal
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
        echo "  Arch/Omarchy:  sudo pacman -S --needed base-devel git tar patch cpio lz4 e2fsprogs rust bubblewrap qemu-system-x86 libsecret zenity cmake" >&2
        echo "  Debian/Ubuntu: sudo apt-get install -y build-essential git tar patch cpio lz4 e2fsprogs rustup bubblewrap qemu-system-x86 libsecret-tools zenity cmake" >&2
        echo "  Fedora:        sudo dnf install -y gcc gcc-c++ make git tar patch cpio lz4 e2fsprogs rust cargo bubblewrap qemu-system-x86 libsecret zenity cmake" >&2
      else
        echo "  macOS:         brew install e2fsprogs lz4 rust cmake" >&2
      fi
      if ! has_modern_rust; then
        echo "  Rust >= 1.85:  https://rustup.rs (or run: rustup toolchain install 1.95.0 --profile minimal)" >&2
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
    has_cmd_in_dirs "$linux_qemu_bin" /usr/local/bin /usr/bin || STILL_RUNTIME="$(join_label "$STILL_RUNTIME" "$linux_qemu_bin")"
    has_cmd_in_dirs secret-tool /usr/bin /bin || STILL_RUNTIME="$(join_label "$STILL_RUNTIME" "secret-tool")"
    if [ ! -x /usr/bin/zenity ] && ! command -v zenity >/dev/null 2>&1; then
      STILL_RUNTIME="$(join_label "$STILL_RUNTIME" "zenity")"
    fi
    if [ -n "$STILL_RUNTIME" ]; then
      echo "Notice: Linux runtime tool(s) still missing ($STILL_RUNTIME). Install them before starting Unswitch:" >&2
      if [ -n "$pkg_cmd" ]; then
        echo "  $pkg_cmd" >&2
      else
        echo "  Arch/Omarchy:  sudo pacman -S --needed bubblewrap qemu-system-x86 libsecret zenity" >&2
        echo "  Debian/Ubuntu: sudo apt install bubblewrap qemu-system-x86 libsecret-tools zenity" >&2
        echo "  Fedora:        sudo dnf install bubblewrap qemu-system-x86 libsecret zenity" >&2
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
cleanup_install() {
  rm -rf "$SCRATCH"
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
if [ ! -x "$NPM_BIN" ]; then
  NPM_BIN="$(command -v npm 2>/dev/null || true)"
fi
[ -n "$NPM_BIN" ] || { echo "npm is required alongside Node.js." >&2; exit 1; }

swap_current_symlink() {
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const target = process.argv[1];
    const link = process.argv[2];
    const tmp = link + ".tmp." + process.pid;
    try { fs.rmSync(tmp, { force: true }); } catch {}
    fs.symlinkSync(target, tmp, "dir");
    fs.renameSync(tmp, link);
    if (fs.realpathSync(link) !== fs.realpathSync(target)) {
      throw new Error("current symlink verification failed after swap");
    }
  ' "$1" "$2"
}

verify_qemu_staged() {
  "$NODE_BIN" --input-type=module - "$1" "$2" "$3" <<'JS'
    import { pathToFileURL } from "node:url";
    const { verifyQemuBundle } = await import(pathToFileURL(process.argv[2]).href);
    verifyQemuBundle(process.argv[3], { qemuDir: process.argv[4] });
JS
}

publish_staged_release() {
  pub_ver="$1"
  pub_stage="$2"
  pub_qemu_stage="$3"
  pub_source="${4:-}"

  mkdir -p "$UNSWITCH_HOME/releases"
  PREV_RESOLVED=""
  if [ -e "$UNSWITCH_HOME/current" ]; then
    PREV_RESOLVED="$("$NODE_BIN" -e 'const fs = require("node:fs"); console.log(fs.realpathSync(process.argv[1]))' "$UNSWITCH_HOME/current" 2>/dev/null || true)"
  fi
  FINAL_DIR="$UNSWITCH_HOME/releases/${pub_ver}"
  PUBLISH_DIR="$FINAL_DIR"
  if [ -e "$FINAL_DIR" ]; then
    PUBLISH_DIR="$UNSWITCH_HOME/releases/${pub_ver}.r$(date -u +%s).$$"
  fi

  if [ -n "$pub_qemu_stage" ] && [ -d "$pub_qemu_stage/qemu" ]; then
    mkdir -p "$UNSWITCH_HOME/runtime"
    QEMU_DEST="$UNSWITCH_HOME/runtime/qemu"
    QEMU_BACKUP="$UNSWITCH_HOME/runtime/.qemu.backup.$$"
    rm -rf "$QEMU_BACKUP"
    if [ -e "$QEMU_DEST" ]; then
      mv "$QEMU_DEST" "$QEMU_BACKUP"
    fi
    if mv "$pub_qemu_stage/qemu" "$QEMU_DEST"; then
      rm -rf "$QEMU_BACKUP"
    else
      if [ ! -e "$QEMU_DEST" ] && [ -e "$QEMU_BACKUP" ]; then
        mv "$QEMU_BACKUP" "$QEMU_DEST"
      fi
      exit 1
    fi
  fi

  mv "$pub_stage" "$PUBLISH_DIR"
  STAGE_DIR=""
  swap_current_symlink "$PUBLISH_DIR" "$UNSWITCH_HOME/current"

  if [ -e "$FINAL_DIR" ] && [ "$FINAL_DIR" != "$PUBLISH_DIR" ] && [ "$PREV_RESOLVED" != "$FINAL_DIR" ]; then
    rm -rf "$FINAL_DIR"
  fi

  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const meta = {
      version: process.argv[2],
      installedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    };
    if (process.argv[3]) meta.source = process.argv[3];
    fs.writeFileSync(process.argv[1], JSON.stringify(meta) + "\n", { mode: 0o644 });
    fs.chmodSync(process.argv[1], 0o644);
  ' "$UNSWITCH_HOME/release.json" "$pub_ver" "$pub_source"
}

if [ -n "$LOCAL_REPO" ]; then
  echo "==> Installing Unswitch from local repository: $LOCAL_REPO"
  POLICY_MOD=""
  if [ -f "$LOCAL_REPO/shared/release-policy.mjs" ]; then
    POLICY_MOD="$LOCAL_REPO/shared/release-policy.mjs"
  fi
  REL_VERSION="$("$NODE_BIN" --input-type=module - "$LOCAL_REPO/package.json" "$POLICY_MOD" <<'JS'
    import fs from "node:fs";
    import { pathToFileURL } from "node:url";
    const pkg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const v = String(pkg.version || "").replace(/^v/, "").trim();
    const policyPath = process.argv[3];
    let ok = false;
    if (policyPath && fs.existsSync(policyPath)) {
      const mod = await import(pathToFileURL(policyPath).href);
      ok = mod.isValidReleaseVersion(v);
    } else {
      ok = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(v);
    }
    if (!ok) process.exit(1);
    console.log(v);
JS
)"

  STAGE_DIR="$UNSWITCH_HOME/releases/${REL_VERSION}.staging.$$"
  QEMU_STAGE="$SCRATCH/qemu-stage"
  rm -rf "$STAGE_DIR" "$QEMU_STAGE"
  mkdir -p "$STAGE_DIR"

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
      ".git", "node_modules", ".cache", ".data", ".data-dev", "data", "release", "coverage", ".DS_Store",
    ]);
    const excludedRel = new Set([
      "packaging/mac/build",
      "packaging/windows/build",
      "packaging/qemu/build",
      "server/guest/build",
      "server/disclosure/build",
      "server/local-llm/build",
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
    cp -R "$candidate_guest" "$STAGED_GUEST_DIR"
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
      PATH="$NODE_DIR:$PATH" ONNXRUNTIME_NODE_INSTALL_CUDA=skip "$NPM_BIN" prune --omit=dev --no-audit --no-fund
    )
  else
    ensure_dependencies 0 0 0 ""
  fi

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
    if [ -n "$TARGET_VERSION" ]; then
      git -C "$SRC_DIR" checkout -- "$TARGET_VERSION"
    else
      git -C "$SRC_DIR" pull --ff-only
    fi
  else
    git clone "$REPO_URL" "$SRC_DIR"
    if [ -n "$TARGET_VERSION" ]; then
      git -C "$SRC_DIR" checkout -- "$TARGET_VERSION"
    fi
  fi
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
  swap_current_symlink "$SRC_DIR" "$UNSWITCH_HOME/current"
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
  fetch_file "$RELEASE_BASE/SHA256SUMS.txt" "$SUMS_FILE"

  POLICY_MOD="$SCRATCH/release-policy.mjs"
  if [ -f "$UNSWITCH_HOME/current/shared/release-policy.mjs" ]; then
    POLICY_MOD="$UNSWITCH_HOME/current/shared/release-policy.mjs"
  fi

  REL_VERSION="$("$NODE_BIN" --input-type=module - "$MANIFEST_FILE" "$POLICY_MOD" <<'JS'
    import fs from "node:fs";
    import { pathToFileURL } from "node:url";
    const m = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const v = String(m.version || "").replace(/^v/, "").trim();
    const policyPath = process.argv[3];
    let ok = false;
    if (policyPath && fs.existsSync(policyPath)) {
      const mod = await import(pathToFileURL(policyPath).href);
      ok = mod.isValidReleaseVersion(v);
    } else {
      ok = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(v);
    }
    if (!ok) process.exit(1);
    console.log(v);
JS
)"

  ASSET_LIST="$("$NODE_BIN" --input-type=module - "$MANIFEST_FILE" "$PLAT" "$ARCH" "$POLICY_MOD" <<'JS'
    import fs from "node:fs";
    import { pathToFileURL } from "node:url";
    const m = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const plat = process.argv[3];
    const arch = process.argv[4];
    const policyPath = process.argv[5];
    let keys;
    if (policyPath && fs.existsSync(policyPath)) {
      const mod = await import(pathToFileURL(policyPath).href);
      keys = mod.platformReleaseAssets(plat, arch);
    } else {
      keys = plat === "darwin"
        ? ["app", "guest-darwin-" + arch, "qemu-darwin-" + arch, "helpers-darwin-" + arch]
        : ["app", "guest-linux-" + arch, "helpers-linux-" + arch];
    }
    for (const k of keys) {
      const entry = m.assets && m.assets[k];
      if (!entry) {
        if (k === "app" || k.startsWith("guest-")) {
          console.error("Release manifest does not include a prebuilt asset for " + k + " (" + plat + "-" + arch + "). Try --from-source.");
          process.exit(2);
        }
        continue;
      }
      const file = typeof entry === "string" ? entry : entry.file;
      console.log(k + "\t" + file);
    }
JS
)"

  STAGE_DIR="$UNSWITCH_HOME/releases/${REL_VERSION}.staging.$$"
  FINAL_DIR="$UNSWITCH_HOME/releases/${REL_VERSION}"
  QEMU_STAGE="$SCRATCH/qemu-stage"
  rm -rf "$STAGE_DIR" "$QEMU_STAGE"
  mkdir -p "$STAGE_DIR"

  printf '%s\n' "$ASSET_LIST" | while IFS="$(printf '\t')" read -r asset_key asset_file; do
    [ -n "$asset_key" ] || continue
    case "$asset_file" in */*|*\\*|*..*) echo "Unsafe asset name: $asset_file" >&2; exit 1 ;; esac
    expected_sum="$(awk -v f="$asset_file" '{gsub(/^\.\//, "", $2); gsub(/^\*/, "", $2); if ($2 == f) {print tolower($1); exit}}' "$SUMS_FILE")"
    [ -n "$expected_sum" ] || { echo "Missing SHA-256 entry for $asset_file in SHA256SUMS.txt" >&2; exit 1; }

    echo "==> Fetching $asset_file"
    dl="$SCRATCH/$asset_file"
    fetch_file "$RELEASE_BASE/$asset_file" "$dl"
    actual_sum="$(sha256_file "$dl")"
    [ "$actual_sum" = "$expected_sum" ] || { echo "SHA-256 mismatch for $asset_file" >&2; exit 1; }
    verify_tar_safe "$dl"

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
  done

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

  publish_staged_release "$REL_VERSION" "$STAGE_DIR" "$QEMU_STAGE"
fi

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
  verify_tar_safe "$ad_archive"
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

echo ""
echo "Unswitch installed cleanly!"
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

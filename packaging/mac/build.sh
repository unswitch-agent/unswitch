#!/bin/bash
# Builds the Mac app and its installer:
#   packaging/mac/build/Unswitch.app
#   packaging/mac/build/Unswitch-<version>.pkg
#
# Run from the repo root:  packaging/mac/build.sh
#
# Optional settings:
#   NODE_BIN            explicit local Node binary (unsigned dev builds only; must match node-pin.json unless ALLOW_UNPINNED_NODE=1).
#   NODE_TARBALL        optional local copy of the official darwin-arm64 Node tarball matching packaging/mac/node-pin.json.
#   BUNDLE_VOICE_MODELS set to 0 to skip baking the Whisper, tinyasr and Kokoro voice models into the app (default: 1).
#   VOICE_MODELS_CACHE  optional directory of pre-downloaded voice models to seed from without re-downloading.
#   SIGN_IDENTITY       a "Developer ID Application: ..." identity. Must be paired with INSTALLER_IDENTITY.
#   INSTALLER_IDENTITY  a "Developer ID Installer: ..." identity. Must be paired with SIGN_IDENTITY.
#   UNSWITCH_MICROSOFT_MAIL_CLIENT_ID  publisher's public app UUID for direct Outlook sign-in.
#   UNSWITCH_DROPBOX_CLIENT_ID  publisher's public app key for direct Dropbox sign-in. Never the app secret.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO"

MAC="$REPO/packaging/mac"
OUT="${UNSWITCH_PACKAGE_OUT:-$MAC/build}"
APP="$OUT/Unswitch.app"
RES="$APP/Contents/Resources"
STAGE="$RES/app"
BUNDLE_ID="com.unswitch.app"
MIN_OS="14.0"
export MACOSX_DEPLOYMENT_TARGET="$MIN_OS"

step() { printf '\n==> %s\n' "$*"; }
die() { printf '\nbuild.sh: %s\n' "$*" >&2; exit 1; }
# shellcheck source=packaging/mac/check-minos.sh
. "$MAC/check-minos.sh"
# shellcheck source=packaging/mac/bundle-lib.sh
. "$MAC/bundle-lib.sh"

SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/unswitch-build.XXXXXX")"
trap 'rm -rf "$SCRATCH" "$OUT/pkgroot"' EXIT

# Clean-environment helper for staged Node checks (keeps host TMPDIR and tsx cache disabled, F107).
run_staged_node() {
  local env_args=(PATH=/usr/bin:/bin HOME="$SCRATCH" TMPDIR="$SCRATCH" TSX_DISABLE_CACHE=1)
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
    env_args+=("$1")
    shift
  done
  [ "${1:-}" = "--" ] && shift
  (cd "$STAGE" && env -i "${env_args[@]}" "$RES/runtime/node" "$@")
}

# ---------- What we are building with ----------

[ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "arm64" ] || die "This builds on an Apple Silicon Mac only."
[ -d "$REPO/node_modules" ] || die "Run 'npm install' in the repo first: the web app is built with its tools."

# Fail early when only one signing identity is set so we never produce a signed installer around an ad-hoc app (F106).
if [ -n "${SIGN_IDENTITY:-}" ] && [ -z "${INSTALLER_IDENTITY:-}" ]; then
  die "Set both SIGN_IDENTITY and INSTALLER_IDENTITY for a signed release (SIGN_IDENTITY is set without INSTALLER_IDENTITY)."
fi
if [ -z "${SIGN_IDENTITY:-}" ] && [ -n "${INSTALLER_IDENTITY:-}" ]; then
  die "Set both SIGN_IDENTITY and INSTALLER_IDENTITY for a signed release (INSTALLER_IDENTITY is set without SIGN_IDENTITY)."
fi

NODE_PIN="$MAC/node-pin.json"
[ -r "$NODE_PIN" ] || die "Missing $NODE_PIN."
PINNED_NODE_VERSION="$(plutil -extract version raw "$NODE_PIN")"
PINNED_NODE_TARBALL="$(plutil -extract tarball raw "$NODE_PIN")"
PINNED_NODE_URL="$(plutil -extract url raw "$NODE_PIN")"
PINNED_NODE_SHA256="$(plutil -extract tarballSha256 raw "$NODE_PIN")"

# Fetch and SHA-256-verify the pinned official darwin-arm64 Node tarball unless an explicit local NODE_BIN is supplied for an unsigned dev build (F104).
if [ -n "${SIGN_IDENTITY:-}" ] && [ -n "${NODE_BIN:-}" ]; then
  die "Signed releases always bundle the SHA-256-verified official Node tarball from packaging/mac/node-pin.json (unset NODE_BIN or supply NODE_TARBALL)."
fi
if [ -z "${NODE_BIN:-}" ]; then
  node_cache_dir="$REPO/.cache/node"
  mkdir -p "$node_cache_dir"
  node_archive="${NODE_TARBALL:-$node_cache_dir/$PINNED_NODE_TARBALL}"
  if [ ! -f "$node_archive" ] || ! printf '%s  %s\n' "$PINNED_NODE_SHA256" "$node_archive" | shasum -a 256 -c - >/dev/null 2>&1; then
    [ -z "${NODE_TARBALL:-}" ] || die "NODE_TARBALL ($NODE_TARBALL) does not match pinned SHA-256 $PINNED_NODE_SHA256."
    step "Fetching pinned Node v$PINNED_NODE_VERSION ($PINNED_NODE_TARBALL)"
    curl --fail --location --retry 2 --output "$node_archive.tmp" "$PINNED_NODE_URL"
    printf '%s  %s\n' "$PINNED_NODE_SHA256" "$node_archive.tmp" | shasum -a 256 -c -
    mv "$node_archive.tmp" "$node_archive"
  fi
  mkdir -p "$SCRATCH/node-dist"
  tar -xJf "$node_archive" -C "$SCRATCH/node-dist"
  NODE_BIN="$SCRATCH/node-dist/node-v$PINNED_NODE_VERSION-darwin-arm64/bin/node"
  NODE_LICENSE="$SCRATCH/node-dist/node-v$PINNED_NODE_VERSION-darwin-arm64/LICENSE"
fi
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || die "No Node found. Install Node or set NODE_BIN to a portable Node binary."
NODE_DIR="$(cd "$(dirname "$NODE_BIN")" && pwd)"

# The shipped Node must run on a Mac that has nothing else installed, so it may only use system libraries.
foreign="$(otool -L "$NODE_BIN" | tail -n +2 | awk '{print $1}' | grep -vE '^(/usr/lib/|/System/Library/)' || true)"
if [ -n "$foreign" ]; then
  die "$NODE_BIN is not a portable Node: it needs libraries that other Macs do not have:
$foreign
Homebrew's Node is built this way. Unset NODE_BIN to fetch the pinned official Node v$PINNED_NODE_VERSION automatically, or point NODE_BIN to an official darwin-arm64 build."
fi
lipo -archs "$NODE_BIN" | grep -qw arm64 || die "$NODE_BIN is not an Apple Silicon (arm64) build."

NODE_VERSION="$("$NODE_BIN" -p 'process.versions.node')"
if [ "$NODE_VERSION" != "$PINNED_NODE_VERSION" ] && [ "${ALLOW_UNPINNED_NODE:-0}" != "1" ]; then
  die "Node version $NODE_VERSION does not match pinned $PINNED_NODE_VERSION (packaging/mac/node-pin.json). Unset NODE_BIN to fetch the pinned build, or set ALLOW_UNPINNED_NODE=1 for an unsigned dev build."
fi
VERSION="$("$NODE_BIN" -p 'require("./package.json").version')"
PKG="$OUT/Unswitch-$VERSION.pkg"
# Every step below that runs node or npm uses the Node being shipped, so the native modules match it.
export PATH="$NODE_DIR:$PATH"

step "Unswitch $VERSION with Node $NODE_VERSION ($NODE_BIN)"
rm -rf "$APP" "$OUT/pkgroot" "$OUT"/Unswitch-*.pkg
mkdir -p "$STAGE" "$RES/runtime" "$APP/Contents/MacOS"

# ---------- The runtime's code and its dependencies ----------

step "Staging the runtime"
# The browser assembler uses the pinned guest revision. Include its complete set
# of source inputs so the runtime can verify the guest manifest at launch.
guest_inputs="$("$NODE_BIN" --input-type=module -e '
  import { BUILD_SOURCE_INPUTS } from "./server/guest/build-inputs.mjs";
  for (const file of BUILD_SOURCE_INPUTS) if (file.startsWith("packaging/guest/")) console.log(file);
')"
runtime_assets=(
  packaging/browser-guest/browser-launcher.py packaging/browser-guest/browser-proxy-bridge.mjs
  packaging/browser-guest/browser-worker.mjs packaging/browser-guest/browser-storage.mjs packaging/browser-guest/browser-snapshot.mjs packaging/browser-guest/THIRD_PARTY_NOTICES.txt
)
while IFS= read -r input; do
  runtime_assets+=("$input")
done <<< "$guest_inputs"
source_revision=local-build
if git rev-parse --verify HEAD >/dev/null 2>&1; then source_revision="$(git rev-parse HEAD)"; fi
if [ -n "${SIGN_IDENTITY:-}${INSTALLER_IDENTITY:-}" ]; then
  [ "$source_revision" != local-build ] && [ -z "$(git status --porcelain)" ] || die "Build a signed package from a clean Git checkout."
  git archive HEAD -- server shared skills plugins LICENSE package.json package-lock.json "${runtime_assets[@]}" | tar -xf - -C "$STAGE"
else
  tar -cf - "${runtime_assets[@]}" | tar -xf - -C "$STAGE"
  rsync -a --exclude=/guest/build/ --exclude=/guest/build-browser/ --exclude=/disclosure/build/ --exclude=/local-llm/build/ --exclude=/calendar/build/ server/ "$STAGE/server/"
  cp -R shared skills plugins LICENSE package.json package-lock.json "$STAGE/"
fi
bash "$REPO/packaging/stage-mail-client.sh" "$STAGE"
build_model_helper() {
  local project="$1" component="$2" target="$3"
  local build="$SCRATCH/$project-build" install="$STAGE/server/$project/build"
  if [ "${REUSE_PREBUILT_HELPERS:-0}" = "1" ] && [ -z "${SIGN_IDENTITY:-}" ] \
    && [ -x "$REPO/server/$project/build/$target" ] \
    && [ -s "$REPO/server/$project/build/llama.cpp-LICENSE" ]; then
    step "Reusing prebuilt $target"
    mkdir -p "$install"
    cp -p "$REPO/server/$project/build/$target" "$install/$target"
    cp -p "$REPO/server/$project/build/llama.cpp-LICENSE" "$install/llama.cpp-LICENSE"
  else
    step "Building $target"
    cmake -S "$STAGE/server/$project" -B "$build" -DCMAKE_BUILD_TYPE=Release \
      -DCMAKE_OSX_DEPLOYMENT_TARGET="$MIN_OS" -DCMAKE_OSX_ARCHITECTURES=arm64
    cmake --build "$build" --config Release --target "$target" --parallel 4
    cmake --install "$build" --prefix "$install" --component "$component" --config Release
  fi
  local binary="$install/$target" libraries
  [ -x "$binary" ] && [ "$(lipo -archs "$binary")" = arm64 ] || die "$target must be an executable arm64 Mach-O."
  check_macho_minos "$binary"
  libraries="$(otool -L "$binary")" || die "Could not inspect $target."
  if ! awk 'NR > 1 && $1 !~ /^\/(usr\/lib|System\/Library)\// { foreign = 1 } END { exit foreign }' <<< "$libraries"; then
    die "$target links non-system dynamic libraries."
  fi
  [ -s "$install/llama.cpp-LICENSE" ] || die "Missing llama.cpp license from $target."
}
build_model_helper disclosure reviewer disclosure-reviewer
build_model_helper local-llm local-llm llama-server
mkdir -p "$RES/licenses"
cmp "$STAGE/server/disclosure/build/llama.cpp-LICENSE" "$STAGE/server/local-llm/build/llama.cpp-LICENSE" || die "The bundled llama.cpp licenses differ."
cp "$STAGE/server/disclosure/build/llama.cpp-LICENSE" "$RES/licenses/"
qemu_bundle="$REPO/packaging/qemu/build/qemu"
[ -x "$qemu_bundle/qemu-system-aarch64" ] || die "Build the bundled VM monitor with packaging/qemu/build.sh first."
"$NODE_BIN" "$REPO/packaging/qemu/verify-bundle.mjs" "$qemu_bundle"
mkdir -p "$RES/runtime/qemu"
ditto "$qemu_bundle" "$RES/runtime/qemu"
guest_path=server/guest/build/darwin-arm64
[ -r "$REPO/$guest_path/release.json" ] || die "Build the pinned runtime first with npm run build:guest."
# Verify the copied input before placing it in the app, where the verifier also requires the post-signing seal.
mkdir -p "$SCRATCH/guest" "$STAGE/$(dirname "$guest_path")"
rsync -a "$REPO/$guest_path/" "$SCRATCH/guest/"
"$NODE_BIN" "$REPO/server/guest/verify-bundle.mjs" "$SCRATCH/guest"
mv "$SCRATCH/guest" "$STAGE/$guest_path"
chmod -R a+rX "$STAGE/$guest_path"
find "$STAGE" -name .DS_Store -delete
mkdir -p "$RES/licenses"
[ -s "$RES/runtime/qemu/notices/THIRD_PARTY_NOTICES.txt" ] || die "Rebuild the QEMU bundle with its complete source and license inventory."
mv "$RES/runtime/qemu/notices" "$RES/licenses/qemu"
node_license="${NODE_LICENSE:-$("$NODE_BIN" -p 'require("node:path").resolve(require("node:path").dirname(require("node:fs").realpathSync(process.execPath)), "../LICENSE")')}"
[ -f "$node_license" ] || die "Set NODE_LICENSE to the LICENSE from the exact Node distribution you are bundling."
cp "$node_license" "$RES/licenses/Node-LICENSE"
cp "$REPO/LICENSE" "$RES/licenses/Unswitch-LICENSE"
cp -L "$NODE_BIN" "$RES/runtime/node"
chmod 755 "$RES/runtime/node"

step "Building the web app"
# The same build as 'npm run build', written straight into the app instead of the repo's dist/ folder.
npm run build -- --outDir "$STAGE/dist" --emptyOutDir
[ -f "$STAGE/dist/index.html" ] || die "The web app was not built."

step "Installing runtime dependencies (npm ci --omit=dev --ignore-scripts)"
(cd "$STAGE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
step "Building better-sqlite3 native addon from source"
(cd "$STAGE" && npm rebuild better-sqlite3 --build-from-source --foreground-scripts)
for excluded in kokoro-js phonemizer; do
  [ -z "$(find "$STAGE/node_modules" -type d -name "$excluded" -print -quit)" ] || die "$excluded must not be bundled in the installer."
done

step "Removing what the app does not use"
# The browser needs Gondolin's image builder. Both guests run on the bundled QEMU,
# so omit the optional macOS 15-only krun runner before generating the inventory.
rm -rf "$STAGE/node_modules/@earendil-works/gondolin-krun-runner-darwin-arm64"
rm -f "$STAGE/node_modules/.bin/gondolin-krun-runner"
# onnxruntime-node ships binaries for every system: keep macOS arm64 only.
while IFS= read -r -d '' dir; do
  case "$dir" in
    */darwin) find "$dir" -mindepth 1 -maxdepth 1 -type d ! -name arm64 -exec rm -rf {} + ;;
    *) rm -rf "$dir" ;;
  esac
done < <(find "$STAGE/node_modules" -type d -path '*/onnxruntime-node/bin/napi-v*/*' -prune -print0)
# Source maps are for debugging the libraries, and nothing loads them.
find "$STAGE/node_modules" -type f -name '*.map' -delete
# What is left over from compiling better-sqlite3, when it was built here instead of downloaded.
rm -rf "$STAGE/node_modules/better-sqlite3/build/Release/obj" "$STAGE/node_modules/better-sqlite3/build/Release/obj.target" "$STAGE/node_modules/better-sqlite3/build/Release/.deps"
# Nothing personal may be shipped.
for unwanted in .env .data .claude src; do
  [ ! -e "$STAGE/$unwanted" ] || die "$unwanted must not be inside the app."
done

# Only the guest verification and browser runtime assets belong here. Reject missing files, links and extra build inputs.
for asset in "${runtime_assets[@]}"; do
  [ -f "$STAGE/$asset" ] && [ ! -L "$STAGE/$asset" ] || die "Missing or invalid guest asset: $asset"
done
expected="$(printf '%s\n' "${runtime_assets[@]}" | LC_ALL=C sort)"
actual="$(cd "$STAGE" && find packaging ! -type d -print | LC_ALL=C sort)"
[ "$actual" = "$expected" ] || die "Unexpected files in the app's packaging directory."

step "Recording the production dependency inventory"
(cd "$STAGE" && npm pkg delete devDependencies && npm sbom --sbom-format=spdx --omit=dev) > "$RES/licenses/npm.spdx.json"
# onnxruntime-web ships ~91 MB of browser-only WASM/WebGPU assets; Node workers use onnxruntime-node exclusively.
# Prune after `npm sbom` (because @huggingface/transformers lists it in dependencies) and strip it from the SPDX manifest.
find "$STAGE/node_modules" -type d -name 'onnxruntime-web' -prune -exec rm -rf {} +
"$NODE_BIN" --input-type=module - "$RES/licenses/npm.spdx.json" <<'JS'
import fs from "node:fs";
const file = process.argv[2];
const doc = JSON.parse(fs.readFileSync(file, "utf8"));
const removed = new Set((doc.packages ?? []).filter((p) => p.name === "onnxruntime-web" || /(^|\/)onnxruntime-web(\/|$)/.test(p.packageFileName ?? "")).map((p) => p.SPDXID));
if (removed.size > 0) {
  doc.packages = (doc.packages ?? []).filter((p) => !removed.has(p.SPDXID));
  doc.relationships = (doc.relationships ?? []).filter((r) => !removed.has(r.spdxElementId) && !removed.has(r.relatedSpdxElement));
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
}
JS
cp "$MAC/licenses/Roboto-OFL.txt" "$MAC/licenses/GPL-2.0.txt" "$MAC/licenses/GPL-3.0.txt" "$MAC/licenses/LGPL-3.0.txt" "$MAC/licenses/whisper-model-card.md" "$MAC/licenses/Whisper-MIT.txt" "$MAC/licenses/SileroVAD-MIT.txt" "$MAC/licenses/ONNXRuntime-MIT.txt" "$MAC/licenses/Supertonic-3-OpenRAIL-M.txt" "$RES/licenses/"
cp "$STAGE/node_modules/@huggingface/transformers/LICENSE" "$RES/licenses/Apache-2.0"
cp "$STAGE/node_modules/@img/sharp-libvips-darwin-arm64/README.md" "$RES/licenses/libvips-notices.md"
cp "$STAGE/node_modules/@img/sharp-libvips-darwin-arm64/versions.json" "$RES/licenses/libvips-components.json"
[ -f "$STAGE/$guest_path/Gondolin-LICENSE" ] || die "Missing Gondolin-LICENSE in guest bundle."
cp "$STAGE/$guest_path/Gondolin-LICENSE" "$RES/licenses/Gondolin-LICENSE"
[ -f "$STAGE/node_modules/ical.js/LICENSE" ] || die "Missing ical.js LICENSE."
cp "$STAGE/node_modules/ical.js/LICENSE" "$RES/licenses/ical.js-MPL-2.0.txt"
[ -f "$STAGE/node_modules/echarts/LICENSE" ] || die "Missing echarts LICENSE."
cp "$STAGE/node_modules/echarts/LICENSE" "$RES/licenses/echarts-Apache-2.0.txt"
[ -f "$STAGE/node_modules/echarts/NOTICE" ] || die "Missing echarts NOTICE."
cp "$STAGE/node_modules/echarts/NOTICE" "$RES/licenses/echarts-NOTICE.txt"
[ -f "$STAGE/node_modules/@fontsource-variable/inter/LICENSE" ] || die "Missing Inter font LICENSE."
cp "$STAGE/node_modules/@fontsource-variable/inter/LICENSE" "$RES/licenses/Inter-OFL-1.1.txt"
[ -f "$STAGE/node_modules/cmu-pronouncing-dictionary/license" ] || die "Missing cmu-pronouncing-dictionary license."
cp "$STAGE/node_modules/cmu-pronouncing-dictionary/license" "$RES/licenses/cmu-pronouncing-dictionary-ISC.txt"
cat > "$RES/licenses/THIRD_PARTY_NOTICES.txt" <<'NOTICES'
Unswitch Third-Party Licenses and Notices

This application bundles open-source components whose full licenses and notices are included in this directory:

- Unswitch (MIT): Unswitch-LICENSE
- Node.js (MIT and bundled dependencies): Node-LICENSE
- Gondolin guest sandbox runtime (Apache-2.0; modified by Unswitch, patches in packaging/guest/*.patch): Gondolin-LICENSE
- libkrunfw v5.2.1 (krun-kernel, GPL-2.0-only; upstream source: https://github.com/containers/libkrunfw): GPL-2.0.txt
- Guest VM Linux image (Alpine Linux 3.23.7, including Linux kernel linux-virt GPL-2.0-only, BusyBox GPL-2.0-only,
  apk-tools/scanelf/alpine-baselayout GPL-2.0-only, musl-utils GPL-2.0-or-later, GNU Bash GPL-3.0-or-later,
  GCC/binutils/make/patch GPL-3.0-or-later with GCC Runtime Library Exception for runtime libraries,
  ca-certificates-bundle MPL-2.0 AND MIT, musl MIT, OpenSSL Apache-2.0, curl MIT, Python PSF-2.0, Node.js MIT):
  GPL-2.0.txt, GPL-3.0.txt. Full Alpine 3.23 corresponding package sources and APKBUILD recipes are published at
  https://dl-cdn.alpinelinux.org/alpine/v3.23/ and https://gitlab.alpinelinux.org/alpine/aports/-/tree/v3.23.7
- QEMU system emulator, iPXE firmware, GLib, libfdt, gettext libintl and PCRE2:
  qemu/THIRD_PARTY_NOTICES.txt gives the exact corresponding source URLs, source archive checksums,
  build recipes and upstream notices for the linked libraries.
  QEMU and firmware source: qemu/QEMU-source.txt. The release build script is packaging/qemu/build.sh.
- Production npm dependency SPDX inventory: npm.spdx.json
- ONNX Runtime (`onnxruntime-node`, MIT): ONNXRuntime-MIT.txt includes the version and upstream notices.
- ical.js (MPL-2.0): ical.js-MPL-2.0.txt (corresponding source: https://github.com/kewisch/ical.js)
- Apache ECharts (Apache-2.0 + NOTICE): echarts-Apache-2.0.txt, echarts-NOTICE.txt
- Inter Variable font (SIL OFL-1.1): Inter-OFL-1.1.txt
- Roboto font (SIL OFL-1.1): Roboto-OFL.txt
- Whisper speech recognition model (MIT): Whisper-MIT.txt, whisper-model-card.md
- tinyasr speech recognition, built from source, with its English, Bulgarian, French and German models (Apache-2.0): Apache-2.0
  https://github.com/dkaraush/tinyasr
  https://huggingface.co/TelegramMessenger/TinyASR
- Silero VAD speech detection model, used by tinyasr (MIT): SileroVAD-MIT.txt
- Kokoro-82M local text-to-speech model (Apache-2.0): Apache-2.0
  https://huggingface.co/hexgrad/Kokoro-82M
  https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX
- Supertonic 3 local text-to-speech model (OpenRAIL-M, with use restrictions; not included, downloaded on demand for French, German, Italian and Spanish): Supertonic-3-OpenRAIL-M.txt
  https://huggingface.co/Supertone/supertonic-3
- cmu-pronouncing-dictionary for English G2P (ISC / CMU Pronouncing Dictionary Public Domain): cmu-pronouncing-dictionary-ISC.txt
  https://github.com/words/cmu-pronouncing-dictionary
- TugaPhone and orthography2ipa Brazilian Portuguese G2P data & rules (Apache-2.0): Apache-2.0
  https://github.com/TigreGotico/tugaphone
  https://github.com/TigreGotico/orthography2ipa
- multilingual-e5-small semantic skill and memory embedding model (MIT, downloaded on demand when enabled):
  https://huggingface.co/Xenova/multilingual-e5-small
- llama.cpp offline disclosure reviewer and local chat runtime (MIT): llama.cpp-LICENSE
  https://github.com/ggml-org/llama.cpp
- Qwen3.5-4B-GGUF local disclosure review & chat model (Apache-2.0, downloaded on demand when enabled): Apache-2.0
  https://huggingface.co/unsloth/Qwen3.5-4B-GGUF
- Qwen3-8B-GGUF local chat model (Apache-2.0, downloaded on demand when enabled): Apache-2.0
  https://huggingface.co/unsloth/Qwen3-8B-GGUF
- Qwen3-30B-A3B-GGUF local chat model (Apache-2.0, downloaded on demand when enabled): Apache-2.0
  https://huggingface.co/unsloth/Qwen3-30B-A3B-GGUF
- Vercel agent-desktop v1.4.0 desktop accessibility CLI (Apache-2.0, installed by installer scripts): Apache-2.0
  https://github.com/vercel-labs/agent-desktop
- Tesseract.js Core (Apache-2.0) — https://github.com/naptha/tesseract.js-core
- English and Portuguese OCR data (Apache-2.0, npm wrappers under MIT) — https://github.com/tesseract-ocr/tessdata_best and https://github.com/naptha/tessdata
- JSZip (MIT) — https://github.com/Stuk/jszip
- @napi-rs/canvas (MIT) — https://github.com/Brooooooklyn/canvas
- PDF.js (`pdfjs-dist`, Apache-2.0): https://github.com/mozilla/pdf.js
- Built-in adapted skills (Apache-2.0 / MIT): see app/skills/THIRD_PARTY_NOTICES.md
- @huggingface/transformers (Apache-2.0): Apache-2.0
- sharp-libvips (LGPL-3.0-or-later and component licenses, including Cairo under MPL-1.1 / LGPL-2.1): LGPL-3.0.txt, GPL-3.0.txt, libvips-notices.md, libvips-components.json
  Corresponding source and build recipes for the packaged libvips distribution are published at:
  https://github.com/lovell/sharp-libvips/tree/2f980c03e4bdb18da89c4761bfd9828d6b4dd158
- @breezystack/lamejs MP3 encoder (LGPL-3.0; JavaScript port of LAME): LGPL-3.0.txt
  https://lame.sourceforge.net/
  https://github.com/shijinyu/lamejs
NOTICES
printf '%s\n' "$source_revision" > "$RES/source-revision.txt"
step "Checking the native modules with the bundled Node"
run_staged_node -- --input-type=module -e '
    import { createRequire } from "node:module";
    const require = createRequire(process.cwd() + "/");
    await import("./packaging/guest/alpine-verify.mjs");
    require.resolve("./node_modules/@earendil-works/gondolin/dist/bin/gondolin.js");
    require.resolve("playwright-core/package.json");
    const Database = require("better-sqlite3");
    const db = new Database(":memory:");
    db.exec("create table t (n integer); insert into t values (41), (1)");
    if (db.prepare("select sum(n) as total from t").get().total !== 42) throw new Error("better-sqlite3 gave a wrong answer");
    db.close();
    for (const lang of ["eng", "por"]) {
      require.resolve("@tesseract.js-data/" + lang + "/4.0.0_best_int/" + lang + ".traineddata.gz");
    }
    // Everything the runtime and its helper processes load, so a missing file shows up now and not in use.
    for (const name of ["tsx/esm/api", "jszip", "@napi-rs/canvas", "tesseract.js-core/tesseract-core-lstm.js", "hono", "@hono/node-server", "onnxruntime-node", "sharp", "@huggingface/transformers", "@breezystack/lamejs"]) {
      await import(name);
    }
    console.log("ok: better-sqlite3 and the other modules load under Node " + process.versions.node);
    process.exit(0);
  ' || die "The staged modules do not load with the bundled Node."

# ---------- The app bundle ----------

step "Icon"
build_mac_icns "$REPO/public/logo-symbol.png" "$RES" "$SCRATCH" 0

step "Info.plist"
# Every bundled Mach-O binary and dylib is verified to have minos <= $MIN_OS (14.0).
check_macho_minos "$RES/runtime/node"
write_mac_info_plist "$APP/Contents/Info.plist" "$VERSION" "$BUNDLE_ID" "$MIN_OS"
write_mac_service_names "$RES"

step "Compiling the launcher"
swiftc -O -target arm64-apple-macos14.0 -o "$APP/Contents/MacOS/Unswitch" "$MAC/Launcher.swift" "$MAC/LauncherProof.swift" -framework AppKit -framework ApplicationServices

step "Compiling the Unswitch menu for Finder"
bash "$MAC/build-finder-menu.sh" "$SCRATCH/unswitch-finder-menu" arm64
add_mac_finder_menu "$APP" "$SCRATCH/unswitch-finder-menu" "$REPO/public/logo-symbol.png" "$VERSION" "$MIN_OS"
FINDER_MENU="$APP/Contents/PlugIns/UnswitchFinder.appex"

step "Compiling the broker-only macOS calendar helper"
bash "$MAC/build-calendar.sh" "$SCRATCH/calendar" arm64
cp "$SCRATCH/calendar/unswitch-calendar" "$RES/runtime/unswitch-calendar"

if [ -d "$REPO/plugins/fastforward/native" ]; then
  step "Compiling the Fast-Forward macOS observer helper"
  swiftc -O -target arm64-apple-macos14.0 \
    "$REPO/plugins/fastforward/native"/*.swift \
    -o "$RES/runtime/unswitch-observer" \
    -framework AppKit -framework ApplicationServices -framework ScreenCaptureKit \
    -framework Vision -framework Carbon -framework CoreImage -framework ImageIO
  chmod 755 "$RES/runtime/unswitch-observer"
fi
if [ -d "$REPO/plugins/fastforward/native/input-helper" ]; then
  step "Compiling the broker-only macOS fast input helper"
  swiftc -O -target arm64-apple-macos14.0 \
    "$REPO/plugins/fastforward/native/input-helper"/*.swift \
    -o "$RES/runtime/unswitch-input" \
    -framework AppKit -framework ApplicationServices -framework Carbon
  chmod 755 "$RES/runtime/unswitch-input"
fi

if [ "${BUNDLE_VOICE_MODELS:-1}" != "0" ]; then
  step "Bundling the pinned Whisper, tinyasr and Kokoro voice models"
  seed_args=()
  if [ -n "${VOICE_MODELS_CACHE:-}" ]; then seed_args+=(--seed "$VOICE_MODELS_CACHE"); fi
  "$RES/runtime/node" "$REPO/scripts/prefetch-voice-models.mjs" --dir "$RES/models" ${seed_args[@]+"${seed_args[@]}"}
  [ -f "$RES/models/voice-ready.json" ] || die "Voice models were not bundled properly."
  step "Checking voice assets in the staged app"
  run_staged_node "PATH=$NODE_DIR:/usr/bin:/bin" "UNSWITCH_DATA_DIR=$SCRATCH/voice-test" "UNSWITCH_BUNDLED_MODELS_DIR=$RES/models" -- \
    "$REPO/scripts/verify-installer-voice.mjs" "$STAGE" "$RES/models"
fi

step "Checking the native ONNX runtime in the staged app"
run_staged_node ORT_DISABLE_TELEMETRY=1 -- --input-type=module < "$REPO/tests/voice-runtime.test.mjs"

# ---------- Signing ----------

# Every program and native library inside the app is verified for minos <= $MIN_OS and signed on its own first.
xattr -cr "$APP"
binaries=()
while IFS= read -r -d '' candidate; do
  if file -b "$candidate" | grep -q '^Mach-O'; then binaries+=("$candidate"); fi
done < <(find "$RES" -type f \( -name '*.node' -o -name '*.dylib' -o -name '*.so' -o -perm +111 \) -print0)
[ "${#binaries[@]}" -gt 0 ] || die "No native binaries were found in the app, which cannot be right."

step "Verifying macOS $MIN_OS minimum deployment version across all Mach-O binaries and dylibs"
for binary in "$APP/Contents/MacOS/Unswitch" "$FINDER_MENU/Contents/MacOS/UnswitchFinder" "${binaries[@]}"; do
  check_macho_minos "$binary"
done

sign_args=(--force --sign "${SIGN_IDENTITY:--}")
if [ -n "${SIGN_IDENTITY:-}" ]; then sign_args+=(--options runtime --timestamp); fi
step "Signing ${#binaries[@]} binaries with ${SIGN_IDENTITY:-an ad-hoc identity}"
for binary in "${binaries[@]}"; do
  case "$binary" in
    "$RES/runtime/unswitch-observer") extra=(--identifier com.unswitch.observer) ;;
    "$RES/runtime/unswitch-input") extra=(--identifier com.unswitch.input-helper) ;;
    "$RES/runtime/unswitch-calendar") extra=(--identifier com.unswitch.calendar --entitlements "$MAC/calendar.entitlements") ;;
    "$STAGE/server/disclosure/build/disclosure-reviewer") extra=(--identifier com.unswitch.disclosure-reviewer) ;;
    "$STAGE/server/local-llm/build/llama-server") extra=(--identifier com.unswitch.local-llm) ;;
    "$RES/runtime/qemu/qemu-system-aarch64") extra=(--identifier com.unswitch.qemu --entitlements "$REPO/packaging/qemu/qemu.entitlements") ;;
    "$RES/runtime/node") extra=(--entitlements "$MAC/runtime.entitlements") ;;
    *) extra=() ;;
  esac
  codesign "${sign_args[@]}" ${extra[@]+"${extra[@]}"} "$binary" || die "Could not sign $binary"
done

# Signing changes the daemon's, observer's, and model helpers' bytes. Seal their final digests
# (plus the guest release.json digest and, for Developer ID builds, the Apple Team ID) inside the signed app (F189, F219).
if [ -n "${SIGN_IDENTITY:-}" ]; then
  team_id="${APPLE_TEAM_ID:-$(codesign -dv --verbose=2 "$RES/runtime/node" 2>&1 | sed -n 's/^TeamIdentifier=\([A-Z0-9]\{10\}\)$/\1/p' | head -n 1)}"
  printf '%s' "$team_id" | grep -qE '^[A-Z0-9]{10}$' || die "Could not determine 10-character Apple TeamIdentifier from SIGN_IDENTITY."
  cat > "$STAGE/server/security/release-signing.ts" <<EOF
// Sealed at packaging time by packaging/mac/build.sh for Developer ID signed release (F189).
export const PINNED_APPLE_TEAM_ID: string | null = "$team_id";
EOF
fi
"$NODE_BIN" --input-type=module - "$STAGE/$guest_path" "$RES" <<'JS'
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
const base = process.argv[2];
const res = process.argv[3];
const file = path.join(base, "release.json");
const release = JSON.parse(fs.readFileSync(file));
release.sums.gondolind = createHash("sha256").update(fs.readFileSync(path.join(base, "gondolind"))).digest("hex");
fs.writeFileSync(file, JSON.stringify(release, null, 2));
const releaseDigest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
fs.writeFileSync(path.join(res, "guest-release.sha256"), releaseDigest + "\n", { mode: 0o644 });
const observer = path.join(res, "runtime", "unswitch-observer");
const calendar = path.join(res, "runtime", "unswitch-calendar");
const calendarDigest = createHash("sha256").update(fs.readFileSync(calendar)).digest("hex");
fs.writeFileSync(path.join(res, "calendar.sha256"), calendarDigest + "\n", { mode: 0o644 });
if (fs.existsSync(observer)) {
  const digest = createHash("sha256").update(fs.readFileSync(observer)).digest("hex");
  fs.writeFileSync(path.join(res, "observer.sha256"), digest + "\n", { mode: 0o644 });
}
const inputHelper = path.join(res, "runtime", "unswitch-input");
if (fs.existsSync(inputHelper)) {
  const digest = createHash("sha256").update(fs.readFileSync(inputHelper)).digest("hex");
  fs.writeFileSync(path.join(res, "input-helper.sha256"), digest + "\n", { mode: 0o644 });
}
const qemuBin = path.join(res, "runtime", "qemu", "qemu-system-aarch64");
if (fs.existsSync(qemuBin)) {
  const digest = createHash("sha256").update(fs.readFileSync(qemuBin)).digest("hex");
  fs.writeFileSync(path.join(res, "qemu.sha256"), digest + "\n", { mode: 0o644 });
}
for (const [helper, digestName] of [
  ["disclosure/build/disclosure-reviewer", "disclosure-reviewer.sha256"],
  ["local-llm/build/llama-server", "local-llm.sha256"],
]) {
  const binary = path.join(res, "app", "server", helper);
  const digest = createHash("sha256").update(fs.readFileSync(binary)).digest("hex");
  fs.writeFileSync(path.join(res, digestName), digest + "\n", { mode: 0o644 });
}
JS
[ -s "$RES/guest-release.sha256" ] || die "Failed to seal guest-release.sha256."
[ -s "$RES/calendar.sha256" ] || die "Failed to seal calendar.sha256."
[ -s "$RES/disclosure-reviewer.sha256" ] || die "Failed to seal disclosure-reviewer.sha256."
[ -s "$RES/qemu.sha256" ] || die "Failed to seal qemu.sha256."
if [ -x "$RES/runtime/unswitch-observer" ]; then
  [ -s "$RES/observer.sha256" ] || die "Failed to seal observer.sha256."
fi
if [ -x "$RES/runtime/unswitch-input" ]; then
  [ -s "$RES/input-helper.sha256" ] || die "Failed to seal input-helper.sha256."
fi
codesign "${sign_args[@]}" --entitlements "$MAC/finder-menu.entitlements" "$FINDER_MENU" || die "Could not sign $FINDER_MENU"
if [ -n "${SIGN_IDENTITY:-}" ]; then
  codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$APP"
else
  codesign --force --sign - "$APP"
fi

step "Checking the sealed local chat server"
run_staged_node "UNSWITCH_APP_PATH=$APP" -- --import tsx --input-type=module -e '
  import { locateLocalLlmBinary } from "./server/local-llm/service.ts";
  import { verifyPackagedBinary } from "./server/security/sealed-binary.ts";
  const { path } = locateLocalLlmBinary();
  if (!path || !await verifyPackagedBinary(path, "local-llm.sha256", "com.unswitch.local-llm")) {
    throw new Error("Packaged local LLM signature or digest was rejected");
  }
'
step "Verifying the signed Gondolin runtime"
if [ -z "${SIGN_IDENTITY:-}" ] && [ "${UNSWITCH_CI_ALLOW_NO_HVF:-0}" = "1" ]; then
  run_staged_node "UNSWITCH_APP_PATH=$APP" "UNSWITCH_CI_ALLOW_NO_HVF=1" -- --import tsx --input-type=module < "$REPO/scripts/smoke-guest.mjs"
else
  run_staged_node "UNSWITCH_APP_PATH=$APP" -- --import tsx --input-type=module < "$REPO/scripts/smoke-guest.mjs"
fi

step "Checking the signature"
codesign --verify --deep --strict "$APP"

# The finished app's runtime is started once, on a spare port with an empty scratch data folder, to
# prove that what is being shipped starts and serves the web app. Nothing of the person's is touched.
step "Starting the bundled runtime once"
port="$("$RES/runtime/node" -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')"
"$RES/runtime/node" -e 'require("node:fs").writeFileSync(process.argv[1], require("node:crypto").randomBytes(32).toString("hex"), { mode: 0o600 })' "$SCRATCH/smoke-recovery"
# UNSWITCH_APP_PATH is set as the launcher sets it. The sandbox profiles deny the bundle by that
# path, so leaving it out here would hide a runtime that cannot read its own code once installed.
(cd "$STAGE" && exec env -i PATH=/usr/bin:/bin HOME="$SCRATCH" TMPDIR="$SCRATCH" NODE_ENV=production UNSWITCH_PORT="$port" \
  UNSWITCH_DATA_DIR="$SCRATCH/data" UNSWITCH_RECOVERY_FILE="$SCRATCH/smoke-recovery" UNSWITCH_DISABLE_HOST_PROMPTS=1 \
  TSX_DISABLE_CACHE=1 UNSWITCH_APP_PATH="$APP" UNSWITCH_BUNDLED_MODELS_DIR="$RES/models" "$RES/runtime/node" --disable-sigusr1 --import tsx --import "$REPO/tests/disposable-keyring.mjs" server/boot.mjs) > "$SCRATCH/start.log" 2>&1 &
runtime=$!
answer=000
for _ in $(seq 1 60); do
  kill -0 "$runtime" 2>/dev/null || break
  answer="$(curl -s -o /dev/null -m 2 -w '%{http_code}' "http://127.0.0.1:$port/" || true)"
  [ "$answer" = "000" ] || break
  sleep 0.5
done
kill "$runtime" 2>/dev/null || true
wait "$runtime" 2>/dev/null || true
if [ "$answer" != "200" ]; then
  tail -n 25 "$SCRATCH/start.log" >&2
  die "The bundled runtime did not start and serve the web app (answer: $answer). Its output is above."
fi
echo "ok: the runtime started and served the web app"
# Anything the runtime had written inside the app would break the signature, and could not be written once installed.
codesign --verify --deep --strict "$APP" || die "Running the runtime changed files inside the app."

# ---------- The installer ----------

step "Building the installer"
# Packaged from a folder that holds only the app. The component settings stop the installer from
# "upgrading" another copy of the app it finds on this Mac (such as this build folder) instead of
# putting it in /Applications.
mkdir -p "$OUT/pkgroot"
cp -Rpc "$APP" "$OUT/pkgroot/"
pkgbuild --analyze --root "$OUT/pkgroot" "$SCRATCH/component.plist" >/dev/null
plutil -replace 0.BundleIsRelocatable -bool NO "$SCRATCH/component.plist"
# Installing always puts this version in place, also over a newer one.
plutil -replace 0.BundleIsVersionChecked -bool NO "$SCRATCH/component.plist"
unsigned_pkg="$OUT/Unsigned-Unswitch-$VERSION.pkg"
pkgbuild --root "$OUT/pkgroot" --component-plist "$SCRATCH/component.plist" --install-location /Applications \
  --identifier "$BUNDLE_ID" --version "$VERSION" "$unsigned_pkg"
if [ -n "${INSTALLER_IDENTITY:-}" ]; then
  productsign --sign "$INSTALLER_IDENTITY" --timestamp "$unsigned_pkg" "$SCRATCH/signed.pkg"
  pkgutil --check-signature "$SCRATCH/signed.pkg"
  mv "$SCRATCH/signed.pkg" "$PKG"
  rm -f "$unsigned_pkg"
else
  mv "$unsigned_pkg" "$PKG"
fi
rm -rf "$OUT/pkgroot"

listed="$(pkgutil --payload-files "$PKG" | grep -c '^\./Unswitch\.app/Contents/MacOS/Unswitch$' || true)"
[ "$listed" = "1" ] || die "The installer does not contain the app."

step "Done"
echo "App:        $APP ($(du -sh "$APP" | awk '{print $1}'))"
echo "Installer:  $PKG ($(du -sh "$PKG" | awk '{print $1}'))"
echo "Signed:     ${SIGN_IDENTITY:-ad hoc (not notarized: see packaging/mac/README.md)}"
echo "Needs:      macOS $MIN_OS or later, Apple Silicon"

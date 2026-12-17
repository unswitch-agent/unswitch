#!/usr/bin/env bash
# CI and release builders must fetch the same guest revision and use the same toolchains.
set -euo pipefail
: "${RUNNER_TEMP:?}" "${GITHUB_ENV:?}"

retry_toolchain_setup() {
  local attempt delay=5
  for attempt in 1 2 3; do
    if "$@"; then return 0; fi
    if [ "$attempt" = 3 ]; then return 1; fi
    echo "Toolchain setup failed on attempt $attempt. Retrying in ${delay}s." >&2
    sleep "$delay"
    delay=$((delay * 2))
  done
}

revision=$(node --input-type=module -e "import {revision} from './packaging/guest/revision.mjs'; console.log(revision)")
zig_ver=$(node -p 'require("./packaging/toolchain-pins.json").zig.version')
rust_ver=$(node -p 'require("./packaging/toolchain-pins.json").rust.version')
[[ "$revision" =~ ^[a-f0-9]{40}$ ]]
[[ "$zig_ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$rust_ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]

source_dir=$(mktemp -d "$RUNNER_TEMP/gondolin-src.XXXXXXXX")
git init -q "$source_dir"
retry_toolchain_setup git -C "$source_dir" fetch --depth 1 https://github.com/earendil-works/gondolin.git "$revision"
git -C "$source_dir" checkout --detach "$revision"
retry_toolchain_setup bash "$source_dir/scripts/install-zig.sh" "$zig_ver"
retry_toolchain_setup rustup toolchain install "$rust_ver" --profile minimal --no-self-update
printf 'GONDOLIN_BUILD_SOURCE=%s\nRUSTUP_TOOLCHAIN=%s\n' "$source_dir" "$rust_ver" >> "$GITHUB_ENV"

#!/usr/bin/env bash
# Builds the local model runner for NVIDIA cards and packs it with NVIDIA's libraries and license.
# Usage: packaging/linux/build-cuda-runner.sh <archive.tar.gz>   (Linux x64 with Docker and Node.js, no card needed)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$(realpath -m "${1:?Name the archive to write.}")"
# nvidia/cuda:13.5.0-devel-ubuntu24.04
IMAGE="nvidia/cuda@sha256:d3fa71793540a2b76ab227ee00016e754da2758b7a51b49bc8a72543af5a8bc2"
# The runtime package of the same CUDA release. It carries the license for the libraries that are redistributed.
LICENSE_URL="https://developer.download.nvidia.com/compute/cuda/redist/cuda_cudart/linux-x86_64/cuda_cudart-linux-x86_64-13.5.37-archive.tar.xz"
LICENSE_SHA256="26ca1b8963ce1b73e0e77113c711730545cacaaee7233c0526477d96d4c621fe"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/out/cuda" "$WORK/stub"

docker run --rm --volume "$ROOT:/source:ro" --volume "$WORK:/work" \
  --env "OWNER=$(id -u):$(id -g)" "$IMAGE" bash -euc '
    export DEBIAN_FRONTEND=noninteractive
    apt-get update
    apt-get install -y --no-install-recommends ca-certificates cmake ninja-build
    cmake -S /source/server/local-llm -B /tmp/build -G Ninja -DCMAKE_BUILD_TYPE=Release -DUNSWITCH_LOCAL_LLM_CUDA=ON
    cmake --build /tmp/build --target llama-server
    cmake --install /tmp/build --prefix /work/out/cuda --component local-llm --strip
    # Stands in for the driver below. It answers every call with an error, as if there were no card.
    cp -L /usr/local/cuda/lib64/stubs/libcuda.so /work/stub/libcuda.so.1
    chown -R "$OWNER" /work/out /work/stub
  '

curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --output "$WORK/license.tar.xz" "$LICENSE_URL"
echo "$LICENSE_SHA256  $WORK/license.tar.xz" | sha256sum --check -
tar -xJf "$WORK/license.tar.xz" -O --wildcards '*/LICENSE' > "$WORK/out/cuda/NVIDIA-EULA.txt"

cd "$WORK/out"
grep -q 'libcublas' cuda/NVIDIA-EULA.txt || { echo "NVIDIA's license does not cover its math libraries." >&2; exit 1; }
# Unswitch starts it with this folder as its library path.
export LD_LIBRARY_PATH="$PWD/cuda"
missing="$(ldd cuda/llama-server | awk '/not found/ { print $1 }' | sort -u)"
if [ "$missing" != "libcuda.so.1" ]; then
  echo "Only NVIDIA's driver may be missing here. Missing: ${missing:-nothing}" >&2
  exit 1
fi
# Without a card, the program has to start, list none and end well. Unswitch then uses the processor.
listed="$(LD_LIBRARY_PATH="$PWD/cuda:$WORK/stub" cuda/llama-server --list-devices)"
printf '%s\n' "$listed"
if printf '%s\n' "$listed" | grep -q 'CUDA[0-9]'; then
  echo "The program listed a card on a computer without one." >&2
  exit 1
fi

unset LD_LIBRARY_PATH
tar -czf "$OUT" cuda
node --input-type=module - "$ROOT/shared/cuda-runner.mjs" "$OUT" <<'JS'
  import { execFileSync } from "node:child_process";
  import { pathToFileURL } from "node:url";
  const { CUDA_FILES } = await import(pathToFileURL(process.argv[2]).href);
  const packed = execFileSync("tar", ["-tzf", process.argv[3]], { encoding: "utf8" }).split("\n").filter(name => name && !name.endsWith("/")).sort();
  const expected = CUDA_FILES.map(name => "cuda/" + name).sort();
  if (packed.join("\n") !== expected.join("\n")) throw new Error("The installer expects other files:\n" + expected.join("\n") + "\nPacked:\n" + packed.join("\n"));
JS
ls -l cuda "$OUT"

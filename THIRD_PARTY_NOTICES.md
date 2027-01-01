# Third-Party Notices

Unswitch is licensed under the [MIT License](LICENSE). Packaged releases and source builds include or download open-source third-party components under their own respective licenses:

## Runtime & System Sandbox Components

- **Rust policy kernel dependencies** — `server/security/policy-kernel.wasm` uses Serde, serde_json, serde_core, itoa (MIT or Apache-2.0), memchr (Unlicense or MIT), zmij (MIT), tinyvec (Zlib, Apache-2.0 or MIT) and unicode-normalization (MIT or Apache-2.0, plus Unicode-3.0). See [rust/Cargo.lock](rust/Cargo.lock) for versions and build dependencies.

- **Node.js** (MIT and bundled dependencies) — pinned official runtime binary; see [packaging/mac/node-pin.json](packaging/mac/node-pin.json) and https://nodejs.org/
- **Gondolin guest sandbox runtime** (Apache-2.0; modified by Unswitch with patches in `packaging/guest/`) — https://github.com/earendil-works/gondolin
- **Alpine Linux guest VM rootfs** (various licenses, including Linux kernel `linux-virt` GPL-2.0-only, BusyBox GPL-2.0-only, `apk-tools` GPL-2.0-only, GNU Bash & GNU toolchain GPL-3.0-or-later with GCC Runtime Library Exception, musl MIT, OpenSSL Apache-2.0, curl MIT, Python PSF-2.0) — corresponding Alpine sources at https://dl-cdn.alpinelinux.org/alpine/v3.23/
- **Ubuntu 24.04 LTS WSL 2 runtime base** (various open-source licenses; used for the managed Windows WSL 2 runtime image built by `packaging/windows/build-wsl-runtime.sh`, with per-package copyright files bundled under `/opt/unswitch/licenses/`) — https://ubuntu.com/
- **libkrunfw v5.2.1** (`krun-kernel`, GPL-2.0-only) — https://github.com/containers/libkrunfw
- **QEMU, firmware & linked native libraries** (GPL-2.0-only / GPL-2.0-or-later, LGPL-2.1-or-later, BSD/MIT; includes QEMU, iPXE firmware, GLib [LGPL-2.1-or-later], libfdt/dtc [GPL-2.0/BSD-2-Clause], GNU gettext `libintl` [LGPL-2.1-or-later], and PCRE2 [BSD-3-Clause]; built by `packaging/qemu/build.sh` on macOS or installed via distro packages on Linux/WSL 2) — https://download.qemu.org/
- **Bubblewrap** (LGPL-2.0-or-later; used on Linux and WSL 2) — https://github.com/containers/bubblewrap
- **Vercel `agent-desktop` v1.4.0** (Apache-2.0; desktop accessibility automation CLI downloaded and SHA-256-verified by `install.sh` / `install.ps1`) — https://github.com/vercel-labs/agent-desktop

## Local AI, Speech, Documents, Skills & UI Libraries

- **llama.cpp** (MIT) — used by the offline disclosure reviewer (`server/disclosure/`) and optional local chat runtime (`server/local-llm/`); see https://github.com/ggml-org/llama.cpp
- **NVIDIA CUDA Runtime and cuBLAS 13** (`libcudart`, `libcublas`, `libcublasLt`; proprietary, NVIDIA CUDA Toolkit End User License Agreement, Attachment A) — redistributed unmodified in the separate `unswitch-cuda-linux-x64.tar.gz` archive, which setup downloads only for a supported NVIDIA graphics card. They are used only by Unswitch's local chat runtime. The agreement is in the archive as `NVIDIA-EULA.txt`; see https://docs.nvidia.com/cuda/eula/
- **Qwen3.5-4B-GGUF** (Apache-2.0, downloaded on demand when enabled) — https://huggingface.co/unsloth/Qwen3.5-4B-GGUF
- **Qwen3-8B-GGUF** (Apache-2.0, downloaded on demand when enabled) — https://huggingface.co/unsloth/Qwen3-8B-GGUF
- **Qwen3-30B-A3B-GGUF** (Apache-2.0, downloaded on demand when enabled) — https://huggingface.co/unsloth/Qwen3-30B-A3B-GGUF
- **ONNX Runtime** (`onnxruntime-node`, MIT) — [packaging/mac/licenses/ONNXRuntime-MIT.txt](packaging/mac/licenses/ONNXRuntime-MIT.txt)
- **Whisper** (MIT) — [packaging/mac/licenses/Whisper-MIT.txt](packaging/mac/licenses/Whisper-MIT.txt) & [packaging/mac/licenses/whisper-model-card.md](packaging/mac/licenses/whisper-model-card.md)
- **tinyasr** (Apache-2.0; built from source as `server/voice/tinyasr.wasm`, with its English, Bulgarian, French and German models) — https://github.com/dkaraush/tinyasr & https://huggingface.co/TelegramMessenger/TinyASR
- **Silero VAD** (MIT; used by tinyasr) — [packaging/mac/licenses/SileroVAD-MIT.txt](packaging/mac/licenses/SileroVAD-MIT.txt)
- **Kokoro-82M** (Apache-2.0) — https://huggingface.co/hexgrad/Kokoro-82M & https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX
- **Supertonic 3** (BigScience OpenRAIL-M, downloaded on demand for French, German, Italian and Spanish speech; not in any installer) — [packaging/mac/licenses/Supertonic-3-OpenRAIL-M.txt](packaging/mac/licenses/Supertonic-3-OpenRAIL-M.txt) & https://huggingface.co/Supertone/supertonic-3. Whoever uses or passes on this model must keep to the use restrictions in paragraph 5 and Attachment A of that license. `server/voice/supertonic.mjs` follows the inference steps of the MIT-licensed sample code at https://github.com/supertone-inc/supertonic (Copyright (c) 2025 Supertone Inc.)
- **Beveridge-Large-C** (Apache-2.0, downloaded on demand for the Next-click hints experiment; `plugins/next-clicks/beveridge.onnx.gz` is its graph, converted to ONNX without the weights) — https://huggingface.co/sathiskumarjothi0/Beveridge-Large-C
- **multilingual-e5-small** (MIT, downloaded on demand when enabled) — https://huggingface.co/Xenova/multilingual-e5-small
- **cmu-pronouncing-dictionary** (ISC / CMU Pronouncing Dictionary Public Domain) — https://github.com/words/cmu-pronouncing-dictionary
- **TugaPhone & orthography2ipa** (Apache-2.0) — https://github.com/TigreGotico/tugaphone & https://github.com/TigreGotico/orthography2ipa
- **sharp / libvips** (LGPL-3.0-or-later and component licenses, including bundled Cairo under MPL-1.1 / LGPL-2.1; corresponding source at https://github.com/lovell/sharp-libvips) — [packaging/mac/licenses/LGPL-3.0.txt](packaging/mac/licenses/LGPL-3.0.txt)
- **@breezystack/lamejs** (LGPL-3.0; JavaScript port of the LAME MP3 encoder, https://lame.sourceforge.net/ & https://github.com/shijinyu/lamejs) — [packaging/mac/licenses/LGPL-3.0.txt](packaging/mac/licenses/LGPL-3.0.txt)
- **ical.js** (MPL-2.0) — https://github.com/kewisch/ical.js
- **tldts / tldts-core** (MIT) — https://github.com/remusao/tldts
- Tesseract.js Core (Apache-2.0) — https://github.com/naptha/tesseract.js-core
- English and Portuguese OCR data (Apache-2.0, npm wrappers under MIT) — https://github.com/tesseract-ocr/tessdata_best and https://github.com/naptha/tessdata
- JSZip (MIT) — https://github.com/Stuk/jszip
- @napi-rs/canvas (MIT) — https://github.com/Brooooooklyn/canvas
- **PDF.js** (`pdfjs-dist`, Apache-2.0) — offline PDF text extraction inside the OS-confined document worker (`server/documents/pdf-extract.mjs`); https://github.com/mozilla/pdf.js
- **Apache ECharts** (Apache-2.0) — https://echarts.apache.org/
- **Inter Variable & Roboto fonts** (SIL OFL-1.1) — [packaging/mac/licenses/Roboto-OFL.txt](packaging/mac/licenses/Roboto-OFL.txt)
- **Built-in adapted Skills** (60 skills adapted under Apache-2.0, MIT, and CC-BY-4.0 from Anthropic, Obsidian, and Google DeepMind) — see [skills/THIRD_PARTY_NOTICES.md](skills/THIRD_PARTY_NOTICES.md) for per-skill attributions and license texts.
- **npm dependencies** — declared in [package.json](package.json) and locked in [package-lock.json](package-lock.json); packaged builds include a generated `npm.spdx.json` inventory and `THIRD_PARTY_NOTICES.txt`.

Full license texts for GPL-2.0, GPL-3.0, and LGPL-3.0 are included in [packaging/mac/licenses/](packaging/mac/licenses/) and alongside packaged guest/application distributions (`packaging/guest/THIRD_PARTY_NOTICES.txt`).

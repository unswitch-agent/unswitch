#!/usr/bin/env node
// Downloads and SHA-256 verifies the pinned Whisper, tinyasr and Kokoro voice models into a target directory
// so installers (packaging/mac/build.sh) or local setups ship with Voice ready out of the box.
//
// Usage:
//   node scripts/prefetch-voice-models.mjs [--whisper-only] [--dir <targetDir>] [--seed <existingCacheDir>]

import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureModel, PINNED, pinnedSize } from "../server/models/pinned.mjs";
import {
  LISTENING_MODEL_IDS,
  LOCAL_SYNTHESIS,
  VOICE_MARKER_FILE,
  VOICE_MODEL_IDS,
  voiceConfigKey,
} from "../server/voice/config.mjs";

const synthesis = LOCAL_SYNTHESIS && !process.argv.includes("--whisper-only");
const modelIds = synthesis ? VOICE_MODEL_IDS : LISTENING_MODEL_IDS;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  let dir = "";
  const seeds = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dir" && argv[i + 1]) dir = argv[++i];
    else if (arg === "--seed" && argv[i + 1]) seeds.push(argv[++i]);
  }
  return {
    dir: resolve(dir || process.env.UNSWITCH_BUNDLED_MODELS_DIR || join(REPO_ROOT, ".data", "models")),
    seeds: seeds.map((s) => resolve(s)),
  };
}

/** Copies any already-downloaded pinned model files from local caches before hitting the network. */
function seedFromCache(targetDir, seedDirs) {
  for (const modelId of modelIds) {
    const entry = PINNED[modelId];
    if (!entry) continue;
    for (const [name, want] of Object.entries(entry.files)) {
      const dst = join(targetDir, modelId, name);
      if (existsSync(dst) && statSync(dst).size === want.size) continue;
      for (const seed of seedDirs) {
        const src = join(seed, modelId, name);
        if (!existsSync(src)) continue;
        try {
          if (statSync(src).size !== want.size) continue;
          mkdirSync(dirname(dst), { recursive: true, mode: 0o755 });
          copyFileSync(src, dst);
          break;
        } catch {
          // Fall back to fresh verified download below.
        }
      }
    }
  }
}

async function main() {
  const { dir, seeds } = parseArgs(process.argv.slice(2));
  mkdirSync(dir, { recursive: true, mode: 0o755 });

  if (seeds.length) seedFromCache(dir, seeds);

  const totalBytes = modelIds.reduce((sum, id) => sum + pinnedSize(id), 0);
  const loadedByFile = new Map();
  let lastPercent = -1;

  const onProgress = (file, loaded) => {
    loadedByFile.set(file, loaded);
    let sum = 0;
    for (const v of loadedByFile.values()) sum += v;
    const pct = totalBytes > 0 ? Math.min(100, Math.floor((sum / totalBytes) * 100)) : 100;
    if (pct !== lastPercent && (pct % 10 === 0 || pct === 100)) {
      lastPercent = pct;
      process.stdout.write(`  voice models: ${pct}% (${Math.round(sum / 1_000_000)} / ${Math.round(totalBytes / 1_000_000)} MB)\n`);
    }
  };

  for (const modelId of modelIds) {
    await ensureModel(dir, modelId, { allowDownload: true, onProgress });
  }

  const markerPath = join(dir, VOICE_MARKER_FILE);
  writeFileSync(
    markerPath,
    JSON.stringify({ config: voiceConfigKey(synthesis), bundled: true, at: new Date().toISOString() }, null, 2) + "\n",
    "utf8",
  );
  console.log(`ok: verified ${modelIds.join(", ")} in ${dir}`);
}

main().catch((err) => {
  console.error("prefetch-voice-models failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});

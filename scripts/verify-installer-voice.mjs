// Checks that an installed app copy has GPL-free local voice ready:
// Whisper + tinyasr + Kokoro-82M ONNX + CMUdict EN G2P + TugaPhone pt-BR G2P, with zero kokoro-js/phonemizer.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const appRootArg = process.argv[2] || process.cwd();
const modelsDirArg = process.argv[3] || process.env.UNSWITCH_BUNDLED_MODELS_DIR;
if (!appRootArg || !modelsDirArg) {
  console.error("Usage: node scripts/verify-installer-voice.mjs <app-root> <models-dir>");
  process.exit(1);
}

const appRoot = resolve(appRootArg);
const modelsDir = resolve(modelsDirArg);
const config = await import(pathToFileURL(join(appRoot, "server/voice/config.mjs")).href);
const pinned = await import(pathToFileURL(join(appRoot, "server/models/pinned.mjs")).href);
const enG2p = await import(pathToFileURL(join(appRoot, "server/voice/en-g2p.mjs")).href);
const ptBr = await import(pathToFileURL(join(appRoot, "server/voice/pt-br.mjs")).href);

assert.equal(config.LOCAL_SYNTHESIS, true, "GPL-free Kokoro synthesis should be enabled");
assert.equal(existsSync(join(appRoot, "node_modules/kokoro-js")), false, "kokoro-js must not be bundled");
assert.equal(existsSync(join(appRoot, "node_modules/phonemizer")), false, "phonemizer (GPL eSpeak NG) must not be bundled");
assert.deepEqual(config.VOICE_MODEL_IDS, [config.WHISPER_MODEL, config.TINYASR_MODEL, config.KOKORO_MODEL]);

const enIpa = enG2p.phonemizeEnglish("Hello world, it is 10:30.");
assert.ok(enIpa.length > 5, "English G2P should produce IPA");
const ptPhonemize = await ptBr.getPortuguesePhonemizer();
const ptIpa = ptPhonemize("Bom dia! São 14h30 e custa R$ 12,50.");
assert.ok(ptIpa.length > 5, "TugaPhone pt-BR G2P should produce IPA");
for (const [file, say] of [["fr-g2p", "frenchToIpa"], ["it-g2p", "italianToIpa"], ["es-g2p", "spanishToIpa"]]) {
  const rules = await import(pathToFileURL(join(appRoot, `server/voice/${file}.mjs`)).href);
  assert.ok(rules[say]("euro").length > 3, `${file} should produce IPA`);
}

const marker = JSON.parse(readFileSync(join(modelsDir, config.VOICE_MARKER_FILE), "utf8"));
assert.equal(marker.config, config.VOICE_CONFIG_KEY);
assert.equal(marker.bundled, true);
for (const model of config.VOICE_MODEL_IDS) await pinned.ensureModel(modelsDir, model, { allowDownload: false });

console.log("Verified GPL-free installer voice assets (Whisper + tinyasr + Kokoro + CMUdict EN + TugaPhone pt-BR).");

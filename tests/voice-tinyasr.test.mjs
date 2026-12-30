import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PINNED } from "../server/models/pinned.mjs";
import { TINYASR_LANGUAGES, TINYASR_MODEL, TINYASR_VAD } from "../server/voice/config.mjs";
import { loadTinyasr } from "../server/voice/tinyasr.mjs";
import { attachJsonLineReader } from "../server/workers/framing.mjs";
import { decodeWorkerFrame, encodeWorkerFrame } from "../server/workers/worker-frame.mjs";

const read = (name) => fs.readFileSync(new URL(`../server/voice/${name}`, import.meta.url));

test("the committed WebAssembly is the recorded build and can only ask for the time", () => {
  const wasm = read("tinyasr.wasm");
  assert.equal(read("tinyasr.sha256").toString(), `${createHash("sha256").update(wasm).digest("hex")}  tinyasr.wasm\n`);
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(wasm)), [{ module: "env", name: "now", kind: "function" }]);
});

test("a model file that is not the pinned one is refused", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tinyasr-model-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(Object.keys(PINNED[TINYASR_MODEL].files).sort(), [...new Set(Object.values(TINYASR_LANGUAGES)), TINYASR_VAD].sort());
  fs.mkdirSync(path.join(dir, TINYASR_MODEL, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, TINYASR_MODEL, TINYASR_LANGUAGES.en), "something else");
  assert.throws(() => loadTinyasr(dir, "en"), /not the one Unswitch expects/);
});

test("English, Bulgarian, French and German sentences go to tinyasr, everything else to Whisper", { timeout: 60_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-worker-"));
  const server = new URL("../server/", import.meta.url).href;
  // The real worker, with stand-ins for both recognizers. The first sample says what tinyasr makes of a clip.
  const standIns = {
    "@huggingface/transformers": `export const env = {}; export class Tensor {}
      export const pipeline = async () => async (_samples, { language }) => ({ text: "whisper " + language });`,
    [server + "voice/tinyasr.mjs"]: `export const loadTinyasr = (_dir, language) => ([first]) => {
      if (first === 2) throw new Error("broken"); return first ? "tinyasr " + language : ""; };`,
    [server + "models/pinned.mjs"]: "export const ensureModel = async () => {};",
  };
  const preload = path.join(dir, "stand-ins.mjs");
  fs.writeFileSync(preload, `import { registerHooks } from "node:module";
    const standIns = ${JSON.stringify(standIns)};
    registerHooks({
      resolve(name, context, next) {
        if (name in standIns) return { url: "stand-in:" + name, format: "module", shortCircuit: true };
        const found = next(name, context);
        return found.url in standIns ? { url: "stand-in:" + found.url, format: "module", shortCircuit: true } : found;
      },
      load: (url, context, next) => url.startsWith("stand-in:") ? { format: "module", source: standIns[url.slice(9)], shortCircuit: true } : next(url, context),
    });`);
  const worker = spawn(process.execPath, ["--import", pathToFileURL(preload).href, fileURLToPath(new URL("voice/worker.mjs", server)),
    JSON.stringify({ cacheDir: dir, whisperModel: "whisper", kokoroModel: null, language: "auto" })], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { worker.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  let problems = "";
  worker.stderr.on("data", (chunk) => { problems += chunk; });
  const waiting = new Map();
  attachJsonLineReader(worker.stdout, (line) => {
    const frame = decodeWorkerFrame(line);
    waiting.get(frame?.id)?.(frame);
  });
  worker.on("exit", () => { for (const done of waiting.values()) done({ error: `The worker ended: ${problems}` }); });
  const call = (id, op, args) => new Promise((resolve, reject) => {
    waiting.set(id, ({ ok, result, error }) => ok ? resolve(result) : reject(new Error(error)));
    worker.stdin.write(encodeWorkerFrame({ id, op, args }));
  });
  await call(1, "prepare", {});
  const cases = [
    ["en", 1, false, "tinyasr en"],
    ["bg", 1, false, "tinyasr bg"],
    ["pt", 1, false, "whisper pt"],
    ["es", 1, false, "whisper es"],
    ["it", 1, false, "whisper it"],
    ["fr", 1, false, "tinyasr fr"],
    ["de", 1, false, "tinyasr de"],
    ["fr", 1, true, "whisper fr"],
    ["en", 1, true, "whisper en"],
    ["bg", 1, true, "whisper bg"],
    ["en", 0, false, "whisper en"],
    ["bg", 2, false, "whisper bg"],
    ["bg", 1, false, "tinyasr bg"],
  ];
  for (const [n, [language, first, answer, text]] of cases.entries()) {
    assert.deepEqual(await call(n + 2, "transcribe", { samples: Float32Array.of(first), language, answer }), { language, text });
  }
  assert.match(problems, /tinyasr failed, so Whisper listened: broken/);
});

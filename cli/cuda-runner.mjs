// Puts the local model program for NVIDIA cards into a release that is being installed. The archive is about
// 570 MB, so only a computer with a card that can use it gets one. Every other computer uses the processor.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CUDA_FILES, NVIDIA_SMI_PATHS, runsCuda } from "../shared/cuda-runner.mjs";

export const CUDA_ASSET = "cuda-linux-x64";

const BUILD_DIR = path.join("server", "local-llm", "build");

/** What the NVIDIA driver says about this computer: `usable`, `old` when the card or the driver is too old, or `none`. */
export function nvidiaCard(tools = NVIDIA_SMI_PATHS) {
  const tool = tools.find(file => fs.existsSync(file));
  if (!tool) return "none";
  let listed;
  try {
    listed = execFileSync(tool, ["--query-gpu=compute_cap,driver_version", "--format=csv,noheader"], {
      encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "ignore"], timeout: 15_000,
    });
  } catch (err) {
    // An old driver does not know the question and answers 2. Otherwise the tool found no card, or no working driver.
    return err.status === 2 ? "old" : "none";
  }
  const cards = listed.split("\n").filter(line => line.trim());
  if (!cards.length) return "none";
  return cards.some(card => runsCuda(...card.split(",").map(value => value.trim()))) ? "usable" : "old";
}

function sha256(file) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (let read; (read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function requireRegularFiles(dir) {
  for (const name of CUDA_FILES) {
    if (!fs.lstatSync(path.join(dir, name)).isFile()) throw new Error(`${name} is not a regular file.`);
  }
}

/** True when `dir` holds what this very archive unpacked to, unchanged since. */
function holdsArchive(dir, archive) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dir, "archive.json"), "utf8"));
    if (record.sha256 !== archive) return false;
    requireRegularFiles(dir);
    return CUDA_FILES.every(name => record.files[name] === sha256(path.join(dir, name)));
  } catch {
    return false;
  }
}

/**
 * Fills `<stageDir>/server/local-llm/build/cuda` from the installed release when it has the same archive, else from
 * `download(file)`, which must check the archive's SHA-256. The folder is complete or absent.
 */
export async function stageCudaRunner({ stageDir, installRoot, sha256: archive, download }) {
  const target = path.join(stageDir, BUILD_DIR, "cuda");
  const installed = path.join(installRoot, "current", BUILD_DIR, "cuda");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const work = fs.mkdtempSync(target + ".staging.");
  const ready = path.join(work, "cuda");
  try {
    const reused = holdsArchive(installed, archive);
    if (reused) {
      fs.mkdirSync(ready);
      for (const name of [...CUDA_FILES, "archive.json"]) {
        const from = path.join(installed, name);
        // Both releases can share one copy on disk, because an installed release never changes.
        try { fs.linkSync(from, path.join(ready, name)); } catch { fs.copyFileSync(from, path.join(ready, name)); }
      }
    } else {
      const file = path.join(work, "archive.tar.gz");
      await download(file);
      execFileSync("tar", ["-xzf", file, "-C", work, ...CUDA_FILES.map(name => `cuda/${name}`)], { stdio: ["ignore", "ignore", "inherit"] });
      fs.rmSync(file);
      requireRegularFiles(ready);
      for (const name of CUDA_FILES) fs.chmodSync(path.join(ready, name), name === "llama-server" ? 0o755 : 0o644);
      const files = Object.fromEntries(CUDA_FILES.map(name => [name, sha256(path.join(ready, name))]));
      fs.writeFileSync(path.join(ready, "archive.json"), JSON.stringify({ sha256: archive, files }, null, 2) + "\n");
    }
    fs.chmodSync(ready, 0o755);
    fs.renameSync(ready, target);
    return reused ? "reused" : "downloaded";
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

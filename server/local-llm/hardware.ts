// Cross-platform hardware inspection for local GGUF inference (Apple Metal, CUDA, Vulkan, CPU).

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CUDA_LIBRARIES, NVIDIA_SMI_PATHS, runsCuda } from "../../shared/cuda-runner.mjs";
import type { HardwareProfile } from "../../shared/local-llm.ts";
import { wrapLocalLlmCommand } from "../security/process-sandbox.ts";
import { resolveTrustedExecutable, trustedBinaryFile, verifyPackagedBinary } from "../security/sealed-binary.ts";
import { scrubLogMessage } from "../store/private.ts";

const exec = promisify(execFile);

/** How long the processor is used after the card did not start. */
const CARD_RETRY_MS = 10 * 60_000;

/** Pure parser for macOS `system_profiler SPDisplaysDataType -json` output. */
export function parseMacDisplaysJson(raw: string): { gpuName?: string; vramBytes?: number; metal?: boolean } {
  try {
    const parsed = JSON.parse(raw) as { SPDisplaysDataType?: unknown[] };
    const entries = Array.isArray(parsed?.SPDisplaysDataType) ? parsed.SPDisplaysDataType : [];
    for (const item of entries) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.sppci_model === "string" ? rec.sppci_model.trim() : typeof rec._name === "string" ? rec._name.trim() : undefined;
      const metalRaw = typeof rec.spdisplays_mtlgpufamilysupport === "string" ? rec.spdisplays_mtlgpufamilysupport : "";
      const vramRaw = typeof rec.spdisplays_vram === "string" ? rec.spdisplays_vram : typeof rec.spdisplays_vram_shared === "string" ? rec.spdisplays_vram_shared : "";
      let vramBytes: number | undefined;
      const match = /([0-9]+(?:\.[0-9]+)?)\s*(GB|MB)/i.exec(vramRaw);
      if (match) {
        const val = Number(match[1]);
        const unit = (match[2] ?? "").toUpperCase();
        if (Number.isFinite(val) && val > 0 && unit) {
          vramBytes = Math.round(val * (unit === "GB" ? 1024 ** 3 : 1024 ** 2));
        }
      }
      if (name || metalRaw) {
        return { gpuName: name, vramBytes, metal: Boolean(metalRaw) || process.arch === "arm64" };
      }
    }
  } catch {
    // Ignore malformed profiler output.
  }
  return {};
}

type UnusedGpu = NonNullable<HardwareProfile["unusedGpu"]>;

/** Pure parser for `nvidia-smi --query-gpu=compute_cap,driver_version,name --format=csv,noheader`. Prefers a card that can be used. */
export function parseNvidiaSmiCsv(raw: string): UnusedGpu | undefined {
  const cards = raw.split(/\r?\n/).filter((line) => line.trim()).map((line): UnusedGpu => {
    const [capability = "", driver = "", ...name] = line.split(",").map((part) => part.trim());
    return { name: name.join(", "), reason: runsCuda(capability, driver) ? "setup" : "old" };
  });
  return cards.find((card) => card.reason === "setup") ?? cards[0];
}

/** The NVIDIA card this computer has, according to the driver's own tool. */
async function nvidiaCard(tool: string, env?: NodeJS.ProcessEnv): Promise<UnusedGpu | undefined> {
  const ask = async (fields: string) =>
    (await exec(tool, [`--query-gpu=${fields}`, "--format=csv,noheader"], { env, timeout: 5000 })).stdout;
  try {
    return parseNvidiaSmiCsv(await ask("compute_cap,driver_version,name"));
  } catch {
    // An old driver does not know the first field.
    const name = await ask("name").then((out) => out.trim().split(/\r?\n/)[0], () => "");
    return name ? { name, reason: "old" } : undefined;
  }
}

/** Pure parser for `Win32_VideoController` JSON array/object output. */
export function parseWinGpuJson(raw: string): { gpuName?: string; vramBytes?: number } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
    let best: { gpuName?: string; vramBytes?: number } = {};
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const rec = row as Record<string, unknown>;
      const gpuName = typeof rec.Name === "string" ? rec.Name.trim() : undefined;
      const rawRam = typeof rec.AdapterRAM === "number" ? rec.AdapterRAM : Number(rec.AdapterRAM);
      const vramBytes = Number.isFinite(rawRam) && rawRam > 0 ? rawRam : undefined;
      if (!best.gpuName || (vramBytes ?? 0) > (best.vramBytes ?? 0)) {
        best = { gpuName, vramBytes };
      }
    }
    return best;
  } catch {
    return {};
  }
}

export function freeDiskSpaceBytes(targetDir: string): number {
  let probe = targetDir;
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const stat = fs.statfsSync(probe || "/");
    const avail = Number(stat.bavail) * Number(stat.bsize);
    return Number.isFinite(avail) && avail >= 0 ? avail : 0;
  } catch {
    return 0;
  }
}

/** The program for NVIDIA cards, which setup adds on Linux and in WSL when it finds one. */
export function locateCudaRunner(dir = fileURLToPath(new URL("./build/cuda", import.meta.url))): string | null {
  try {
    if (!CUDA_LIBRARIES.every((name) => trustedBinaryFile(path.join(dir, name)))) return null;
  } catch {
    return null;
  }
  return resolveTrustedExecutable([path.join(dir, "llama-server")], { allowedBasenames: new Set(["llama-server"]) });
}

/** Runs the program for NVIDIA cards, confined as it is when it runs a model, and returns the devices it lists. */
export async function listCudaDevices(binary: string, dataDir: string): Promise<string> {
  const verified = await verifyPackagedBinary(binary, "local-llm.sha256", "com.unswitch.local-llm");
  if (!verified) throw new Error("Local LLM binary verification failed.");
  if (!fs.existsSync("/dev/dxg") && !fs.existsSync("/dev/nvidia-uvm")) {
    // A program that uses CUDA first after a restart has the driver create this device. A confined one cannot.
    await exec("/usr/bin/nvidia-modprobe", ["-c=0", "-u"], { env: { PATH: "/usr/bin:/bin" }, timeout: 10_000 }).catch(() => undefined);
  }
  const socketDir = fs.mkdtempSync(path.join(os.tmpdir(), "usw-llm-"));
  try {
    const { command, args, env } = wrapLocalLlmCommand(verified, ["--list-devices"], {}, { socketDir, dataDir, card: true });
    const { stdout, stderr } = await exec(command, args, { cwd: socketDir, env, timeout: 30_000 });
    // The program ends well without a card, and only its messages say what CUDA reported.
    if (!largestCard(stdout)) console.warn("[local-llm] the graphics card program found no card:", scrubLogMessage(stderr.trim().slice(-600)));
    return stdout;
  } finally {
    fs.rmSync(socketDir, { recursive: true, force: true });
  }
}

type LocalCard = Required<Pick<HardwareProfile, "gpuDevice" | "gpuName" | "vramBytes">>;

/** The card with the most memory in a listing like `  CUDA0: NVIDIA GeForce RTX 4090 (24564 MiB, 24210 MiB free)`. */
export function largestCard(listed: string): LocalCard | null {
  let largest: LocalCard | null = null;
  for (const [, gpuDevice = "", gpuName = "", mib] of listed.matchAll(/^\s+(CUDA\d+): (.+) \((\d+) MiB, \d+ MiB free\)\s*$/gm)) {
    const vramBytes = Number(mib) * 1024 * 1024;
    if (vramBytes > (largest?.vramBytes ?? 0)) largest = { gpuDevice, gpuName, vramBytes };
  }
  return largest;
}

/** This computer with local models on the card. */
export function hardwareWithCard({ unusedGpu: _unused, ...found }: HardwareProfile, card: LocalCard): HardwareProfile {
  return { ...found, accelerator: "cuda", ...card };
}

/** This computer with local models on the processor, because the card did not start. */
export function hardwareWithoutCard({ gpuDevice: _device, gpuName, vramBytes: _memory, ...found }: HardwareProfile): HardwareProfile {
  const name = gpuName ?? found.unusedGpu?.name;
  const reason = found.unusedGpu?.reason === "old" ? "old" : "failed";
  return { ...found, accelerator: "cpu", ...(name ? { unusedGpu: { name, reason } } : {}) };
}

/** The NVIDIA card as local models can use it, on Linux and in WSL. */
export class NvidiaCard {
  private asked?: { card: Promise<LocalCard | null>; askAgainAt: number };

  constructor(private readonly dataDir: string) {}

  /** The profile with the card when the program for it lists one, else as it was found. */
  async addTo(found: HardwareProfile): Promise<HardwareProfile> {
    const program = process.platform === "linux" ? locateCudaRunner() : null;
    if (!program) return found;
    if (!this.asked || Date.now() >= this.asked.askAgainAt) {
      const asked = { askAgainAt: Infinity, card: listCudaDevices(program, this.dataDir).then(largestCard).catch((err) => {
        console.warn("[local-llm] could not ask the graphics card program for its devices:", scrubLogMessage(err));
        return null;
      }) };
      this.asked = asked;
      void asked.card.then((card) => { if (!card) asked.askAgainAt = Date.now() + CARD_RETRY_MS; });
    }
    const card = await this.asked.card;
    return card ? hardwareWithCard(found, card) : hardwareWithoutCard(found);
  }

  /** Leaves the card alone for a while, after it did not start or stopped. */
  pause(): void {
    this.asked = { card: Promise.resolve(null), askAgainAt: Date.now() + CARD_RETRY_MS };
  }
}

interface StaticHardwareProbe {
  cpuModel: string;
  accelerator: HardwareProfile["accelerator"];
  gpuName?: string;
  unusedGpu?: UnusedGpu;
  discreteVramBytes?: number;
  unifiedMemory: boolean;
}

let staticProbePromise: Promise<StaticHardwareProbe> | null = null;

async function runStaticHardwareProbe(): Promise<StaticHardwareProbe> {
  const cpus = os.cpus();
  let cpuModel = cpus[0]?.model?.trim() || `${os.arch()} CPU`;
  const arch = process.arch;
  const platform = process.platform;

  let accelerator: HardwareProfile["accelerator"] = "cpu";
  let gpuName: string | undefined;
  let unusedGpu: UnusedGpu | undefined;
  let discreteVramBytes: number | undefined;
  let unifiedMemory = false;

  if (platform === "darwin") {
    try {
      const { stdout } = await exec("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string"], {
        env: { PATH: "/usr/bin:/bin" },
        timeout: 1500,
      });
      if (stdout.trim()) cpuModel = stdout.trim();
    } catch { /* Ignore sysctl failures. */ }

    unifiedMemory = arch === "arm64";
    try {
      const { stdout } = await exec("/usr/sbin/system_profiler", ["SPDisplaysDataType", "-json"], {
        env: { PATH: "/usr/bin:/bin" },
        timeout: 2500,
      });
      const parsed = parseMacDisplaysJson(stdout);
      if (parsed.metal || arch === "arm64") accelerator = "metal";
      if (parsed.gpuName) gpuName = parsed.gpuName;
      if (parsed.vramBytes) discreteVramBytes = parsed.vramBytes;
    } catch {
      if (arch === "arm64") {
        accelerator = "metal";
        gpuName = cpuModel;
      }
    }
    if (arch === "arm64" && !gpuName) gpuName = cpuModel;
  } else if (platform === "linux") {
    // A card counts as unused until the program for it has listed it. See `NvidiaCard`.
    const smiPath = NVIDIA_SMI_PATHS.find((p) => fs.existsSync(p));
    if (smiPath) unusedGpu = await nvidiaCard(smiPath, { PATH: "/usr/bin:/bin" });
    if (unusedGpu && arch !== "x64") unusedGpu.reason = "unsupported";
    if (!unusedGpu) {
      const vulkanPath = ["/usr/bin/vulkaninfo", "/usr/local/bin/vulkaninfo"].find((p) => fs.existsSync(p));
      if (vulkanPath) {
        try {
          const { stdout } = await exec(vulkanPath, ["--summary"], {
            env: { PATH: "/usr/bin:/bin" },
            timeout: 2000,
          });
          const name = /deviceName\s*=\s*(.+)/i.exec(stdout)?.[1]?.trim();
          if (name) unusedGpu = { name, reason: "unsupported" };
        } catch { /* Fall through to CPU. */ }
      }
    }
  } else if (platform === "win32") {
    const winRoot = process.env.SystemRoot || "C:\\Windows";
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const smiPath = [
      path.join(winRoot, "System32", "nvidia-smi.exe"),
      path.join(programFiles, "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe"),
    ].find((p) => fs.existsSync(p));
    if (smiPath) unusedGpu = await nvidiaCard(smiPath);
    if (!unusedGpu) {
      const psPath = path.join(winRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      if (fs.existsSync(psPath)) {
        try {
          const { stdout } = await exec(
            psPath,
            ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json"],
            { timeout: 2500 },
          );
          const { gpuName: name } = parseWinGpuJson(stdout);
          if (name && !/microsoft basic/i.test(name)) unusedGpu = { name, reason: "unsupported" };
        } catch { /* Fall through to CPU. */ }
      }
    }
    // Local models run in WSL, never in Windows itself.
    if (unusedGpu) unusedGpu.reason = "unsupported";
  }

  return {
    cpuModel,
    accelerator,
    ...(gpuName ? { gpuName } : {}),
    ...(unusedGpu ? { unusedGpu } : {}),
    ...(discreteVramBytes ? { discreteVramBytes } : {}),
    unifiedMemory,
  };
}

function probeStaticHardware(): Promise<StaticHardwareProbe> {
  if (!staticProbePromise) {
    staticProbePromise = runStaticHardwareProbe();
  }
  return staticProbePromise;
}

export async function inspectLocalHardware(cacheDir: string): Promise<HardwareProfile> {
  const probe = await probeStaticHardware();
  const cpuCores = os.cpus().length || 1;
  const totalRamBytes = os.totalmem();
  const freeRamBytes = os.freemem();
  const freeDiskBytes = freeDiskSpaceBytes(cacheDir);
  const vramBytes = probe.discreteVramBytes ?? (probe.unifiedMemory ? Math.floor(totalRamBytes * 0.75) : undefined);

  return {
    platform: process.platform,
    arch: process.arch,
    cpuModel: probe.cpuModel,
    cpuCores,
    totalRamBytes,
    freeRamBytes,
    freeDiskBytes,
    accelerator: probe.accelerator,
    ...(probe.gpuName ? { gpuName: probe.gpuName } : {}),
    ...(probe.unusedGpu ? { unusedGpu: probe.unusedGpu } : {}),
    ...(vramBytes ? { vramBytes } : {}),
    unifiedMemory: probe.unifiedMemory,
  };
}

// Cross-platform hardware inspection for local GGUF inference (Apple Metal, CUDA, Vulkan, CPU).

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { HardwareProfile } from "../../shared/local-llm.ts";
import { wrapLocalLlmCommand } from "../security/process-sandbox.ts";
import { verifyPackagedBinary } from "../security/sealed-binary.ts";

const exec = promisify(execFile);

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

/** Pure parser for `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`. */
export function parseNvidiaSmiCsv(raw: string): { gpuName?: string; vramBytes?: number } {
  const firstLine = raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  if (!firstLine) return {};
  const parts = firstLine.split(",").map((s) => s.trim());
  const gpuName = parts[0] || undefined;
  const mib = parts[1] ? Number(parts[1]) : NaN;
  const vramBytes = Number.isFinite(mib) && mib > 0 ? Math.round(mib * 1024 * 1024) : undefined;
  return { gpuName, vramBytes };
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

/** Asks the runner, confined as it is when it runs a model, which devices it can use. */
export async function listRunnerDevices(binary: string, dataDir: string): Promise<string> {
  const verified = await verifyPackagedBinary(binary, "local-llm.sha256", "com.unswitch.local-llm");
  if (!verified) throw new Error("Local LLM binary verification failed.");
  const socketDir = fs.mkdtempSync(path.join(os.tmpdir(), "usw-llm-"));
  try {
    const { command, args, env } = wrapLocalLlmCommand(verified, ["--list-devices"], {}, { socketDir, dataDir });
    const { stdout } = await exec(command, args, { cwd: socketDir, env, timeout: 15_000 });
    return stdout;
  } finally {
    fs.rmSync(socketDir, { recursive: true, force: true });
  }
}

/**
 * The profile without its graphics card, unless the runner lists a device with memory of its own, for example
 * `  CUDA0: NVIDIA GeForce RTX 4090 (24564 MiB, 24210 MiB free)`. A math library is listed with 0 MiB.
 * The card's name is kept, so a person can see that it was found and is not in use.
 */
export function hardwareForRunner(found: HardwareProfile, listed: string): HardwareProfile {
  if (/^\s+\w+: .*\([1-9]\d* MiB, \d+ MiB free\)\s*$/m.test(listed)) return found;
  const { gpuName, vramBytes: _memory, ...rest } = found;
  return { ...rest, accelerator: "cpu", ...(gpuName ? { unusedGpuName: gpuName } : {}) };
}

interface StaticHardwareProbe {
  cpuModel: string;
  accelerator: HardwareProfile["accelerator"];
  gpuName?: string;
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
    // On Windows, WSL puts the Windows driver's own tool in the last location.
    const smiPath = ["/usr/bin/nvidia-smi", "/usr/local/cuda/bin/nvidia-smi", "/usr/lib/wsl/lib/nvidia-smi"].find((p) => fs.existsSync(p));
    if (smiPath) {
      try {
        const { stdout } = await exec(smiPath, ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], {
          env: { PATH: "/usr/bin:/bin" },
          timeout: 2000,
        });
        const parsed = parseNvidiaSmiCsv(stdout);
        if (parsed.gpuName) {
          accelerator = "cuda";
          gpuName = parsed.gpuName;
          discreteVramBytes = parsed.vramBytes;
        }
      } catch { /* Fall through to Vulkan/CPU. */ }
    }
    if (accelerator === "cpu") {
      const vulkanPath = ["/usr/bin/vulkaninfo", "/usr/local/bin/vulkaninfo"].find((p) => fs.existsSync(p));
      if (vulkanPath) {
        try {
          const { stdout } = await exec(vulkanPath, ["--summary"], {
            env: { PATH: "/usr/bin:/bin" },
            timeout: 2000,
          });
          const match = /deviceName\s*=\s*(.+)/i.exec(stdout);
          if (match?.[1]?.trim()) {
            accelerator = "vulkan";
            gpuName = match[1].trim();
          }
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
    if (smiPath) {
      try {
        const { stdout } = await exec(smiPath, ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], {
          timeout: 2000,
        });
        const parsed = parseNvidiaSmiCsv(stdout);
        if (parsed.gpuName) {
          accelerator = "cuda";
          gpuName = parsed.gpuName;
          discreteVramBytes = parsed.vramBytes;
        }
      } catch { /* Fall through to WMI/CPU. */ }
    }
    if (accelerator === "cpu") {
      const psPath = path.join(winRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      if (fs.existsSync(psPath)) {
        try {
          const { stdout } = await exec(
            psPath,
            ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json"],
            { timeout: 2500 },
          );
          const parsed = parseWinGpuJson(stdout);
          if (parsed.gpuName && !/microsoft basic/i.test(parsed.gpuName)) {
            accelerator = "vulkan";
            gpuName = parsed.gpuName;
            discreteVramBytes = parsed.vramBytes;
          }
        } catch { /* Fall through to CPU. */ }
      }
    }
  }

  return {
    cpuModel,
    accelerator,
    ...(gpuName ? { gpuName } : {}),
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
    ...(vramBytes ? { vramBytes } : {}),
    unifiedMemory: probe.unifiedMemory,
  };
}

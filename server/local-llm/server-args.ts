import { type HardwareProfile, type LocalLlmSpec, resolveLocalContextSize } from "../../shared/local-llm.ts";

const GiB = 1024 ** 3;

/** Builds CLI flags for `llama-server` with safe context sizing, tuned GPU batching, KV quantization, and prompt cache reuse. */
export function buildLlamaServerArgs(
  spec: LocalLlmSpec,
  weightsPath: string,
  socketPath: string,
  hardware: HardwareProfile,
): string[] {
  const ctxSize = resolveLocalContextSize(spec, hardware);
  // On a card, the runner keeps what does not fit beside other programs in main memory.
  const gpuLayers = hardware.accelerator === "cpu" ? "0" : hardware.gpuDevice ? "auto" : "99";
  const kvFlags = hardware.accelerator !== "cpu"
    ? ["-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0"]
    : ["-fa", "auto"];
  const batchFlags = hardware.accelerator !== "cpu"
    ? [
        "-b",
        "2048",
        "-ub",
        String(
          (hardware.unifiedMemory ? hardware.totalRamBytes >= 16 * GiB : (hardware.vramBytes ?? 0) >= 12 * GiB)
            ? 2048
            : 1024,
        ),
      ]
    : [];
  const cacheRamMiB = hardware.totalRamBytes <= 12 * GiB
    ? 512
    : hardware.totalRamBytes < 32 * GiB
      ? 1024
      : 2048;
  return [
    "-m", weightsPath,
    "--host", socketPath,
    "-c", String(ctxSize),
    ...(hardware.gpuDevice ? ["--device", hardware.gpuDevice] : []),
    "-ngl", gpuLayers,
    "-np", "1",
    ...kvFlags,
    ...batchFlags,
    "--cache-ram", String(cacheRamMiB),
    "--jinja",
    "--no-webui",
  ];
}

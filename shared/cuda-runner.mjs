// The local model program for NVIDIA cards: what it consists of, and which cards it runs on.
// The installers and the running app both go by this.

/** NVIDIA's libraries, which its driver does not include. */
export const CUDA_LIBRARIES = ["libcudart.so.13", "libcublas.so.13", "libcublasLt.so.13"];

/** Everything in the release archive, below `cuda/`. Nothing else is unpacked. */
export const CUDA_FILES = ["llama-server", ...CUDA_LIBRARIES, "llama.cpp-LICENSE", "NVIDIA-EULA.txt"];

/** The driver's own tool. On Windows, WSL puts it in the last location. */
export const NVIDIA_SMI_PATHS = ["/usr/bin/nvidia-smi", "/usr/local/cuda/bin/nvidia-smi", "/usr/lib/wsl/lib/nvidia-smi"];

/** CUDA 13 runs on Turing (GTX 16, RTX 20) and newer, with driver 580 or newer. Takes the tool's own words. */
export function runsCuda(computeCapability, driverVersion) {
  return Number.parseFloat(computeCapability) >= 7.5 && Number.parseFloat(driverVersion) >= 580;
}

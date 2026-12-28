export const CUDA_LIBRARIES: readonly string[];
export const CUDA_FILES: readonly string[];
export const NVIDIA_SMI_PATHS: readonly string[];

export function runsCuda(computeCapability: string, driverVersion: string): boolean;

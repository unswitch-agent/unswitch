export const BUILD_SOURCE_INPUTS: readonly string[];
export const BUNDLED_NPM_ROOTS: readonly string[];
export const BUNDLED_NPM_SOURCE_KEY: string;
export function sha256File(filePath: string): string;
export function computeBundledNpmParity(repoRoot: string): string;
export function computeGuestSourceHashes(repoRoot: string): Record<string, string>;

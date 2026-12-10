export interface TarSafetyOptions {
  maxBytes?: number;
  maxEntries?: number;
}

export const DEFAULT_MAX_TAR_BYTES: number;
export function assertSafeTarBuffer(inputBytes: Uint8Array, opts?: TarSafetyOptions): void;
export function assertSafeTarArchive(archivePath: string, opts?: TarSafetyOptions): void;

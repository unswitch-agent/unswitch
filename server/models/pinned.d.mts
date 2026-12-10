export const DOWNLOAD_HOST: RegExp;
export const PINNED: Record<string, { revision: string; files: Record<string, { size: number; sha256: string }> }>;
export function matchesPinnedFile(file: string, want: { size: number; sha256: string }): Promise<boolean>;
export function pinnedSize(modelId: string): number;
export function openPinnedUrl(
  url: string,
  openFile?: (url: URL, signal: AbortSignal) => Promise<Response>,
  signal?: AbortSignal,
  hops?: number,
): Promise<Response>;
export function ensureModel(cacheDir: string, modelId: string, options?: {
  allowDownload?: boolean;
  onProgress?: (file: string, loaded: number) => void;
  openFile?: (url: URL, signal: AbortSignal) => Promise<Response>;
  signal?: AbortSignal;
}): Promise<void>;

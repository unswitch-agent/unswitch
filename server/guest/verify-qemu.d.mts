export interface VerifyQemuBundleOptions {
  qemuDir?: string;
  dylibPinsPath?: string;
}

export function verifyQemuBundle(bundleDir: string, opts?: VerifyQemuBundleOptions): Record<string, unknown>;

export interface GuestBundleManifest {
  platform?: string;
  arch?: string;
  revision?: string;
  sources?: Record<string, string>;
  sums: Record<string, string>;
}

export function verifySealedGuestBundle(
  directory: string,
  opts?: { expectedPlatform?: string; expectedArch?: string },
): GuestBundleManifest;
export function verifySourceParity(manifest: Partial<GuestBundleManifest>, root?: string): Promise<void>;
export function verifyGuestBundle(
  directory: string,
  opts?: { verifyMacApp?: (appReal: string) => void },
): GuestBundleManifest;

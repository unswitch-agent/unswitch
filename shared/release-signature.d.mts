export function verifyReleaseManifest(
  bytes: Buffer,
  signature: Uint8Array,
  requestedVersion?: string,
): { version: string; tag: string; repository: string };

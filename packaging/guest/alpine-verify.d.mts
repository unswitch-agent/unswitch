export interface TarEntry {
  name: string;
  type: string;
  content: Buffer;
}

export function sha256Buffer(buf: Buffer): string;
export function splitGzipMembers(buf: Buffer): Array<{ raw: Buffer; data: Buffer }>;
export function parseTarEntries(buf: Buffer): TarEntry[];
export function verifyAlpineSignature(
  sigTarBytes: Buffer,
  signedPayloadRaw: Buffer,
  trustedKeys: Record<string, string>,
  label: string,
): { alg: string; keyName: string };
export function parseApkIndex(content: string): Array<Record<string, string>>;
export function verifyApkIndexArchive(buf: Buffer, trustedKeys: Record<string, string>, label: string): string;
export function verifyApkPackage(
  buf: Buffer,
  expectedChecksum: string,
  trustedKeys: Record<string, string>,
  label: string,
): string;
export function verifyNoUnexpectedCacheFiles(cacheDir: string, expectedFiles: ReadonlySet<string>): void;

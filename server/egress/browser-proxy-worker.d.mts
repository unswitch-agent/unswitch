import type { Duplex, Readable } from "node:stream";

export interface EphemeralCa {
  certPem: string;
  keyPem: string;
}

export interface LeafCert {
  certPem: string;
  keyPem: string;
}

export function createEphemeralCa(now?: number): EphemeralCa;
export function issueLeafCertificate(ca: EphemeralCa, hostname: string, now?: number): LeafCert;
export function normalizeDnsHostname(raw: unknown): string | null;
export function parseHostHeader(raw: unknown, expectedPort: number): { host: string; port: number } | null;
export function sanitizeGuestHeaders(rawHeaders: Record<string, string | string[] | undefined>): Record<string, string>;
export function encodeMuxFrame(type: number, streamId: number, payload?: Buffer): Buffer;
export function readControlLines(stream: Readable, onLine: (line: string) => void, onOverflow: () => void): void;
export function createBrowserProxyWorker(opts: {
  tunnel: Duplex;
  sendBrokerMessage: (msg: Record<string, unknown>) => void;
  onFatal?: (err: unknown) => void;
}): {
  caCertPem: string;
  handleBrokerMessage: (msg: Record<string, unknown>) => void;
  shutdown: () => void;
};

export interface FileTarget { path: string; exists: boolean; mode: number; size: number; identity: string; notesRoot?: string; editDigest?: string; editReview?: string }
export function fileTarget(path: string): FileTarget;
export function entryIdentity(file: string): string;
export function syncIfSupported(fd: number): void;
export function publishExclusive(source: string, destination: string): void;
export function recoveryMessage(source: string): string | undefined;
export function moveReviewedFile(source: string, destination: string | null, expected?: string, validateBytes?: (bytes: Buffer, mode: number) => void, sameVault?: boolean): void;
export function withReviewedFile(source: string, expected: string, publish: (held: string, fd: number, stat: import("node:fs").BigIntStats) => void): void;

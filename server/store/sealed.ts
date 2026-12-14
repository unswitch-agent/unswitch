// Each immutable revision uses an independent GCM key. The random salt is stored
// with the ciphertext. The logical identity is supplied by the caller, never by it.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const MAGIC = Buffer.from("USW2");
const IV = Buffer.alloc(12);
export const SEAL_OVERHEAD = 52;

export function subkey(key: Buffer, purpose: string, salt: Buffer = Buffer.alloc(0)): Buffer {
  if (key.length !== 32) throw new Error("Invalid storage key.");
  return Buffer.from(hkdfSync("sha256", key, salt, "unswitch/local/v2/" + purpose, 32));
}

export function encryptRecord(key: Buffer, domain: string, id: string, data: Uint8Array): Buffer {
  const salt = randomBytes(32);
  const aad = Buffer.from(JSON.stringify([2, domain, id, data.length]));
  const oneTimeKey = subkey(key, "record", salt);
  try {
    const cipher = createCipheriv("aes-256-gcm", oneTimeKey, IV);
    cipher.setAAD(aad);
    return Buffer.concat([MAGIC, salt, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  } finally {
    oneTimeKey.fill(0);
  }
}

export function decryptRecord(key: Buffer, domain: string, id: string, data: Uint8Array): Buffer {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length < SEAL_OVERHEAD || !bytes.subarray(0, 4).equals(MAGIC))
    throw new Error("Unrecognized encrypted record.");
  const oneTimeKey = subkey(key, "record", bytes.subarray(4, 36));
  try {
    const decipher = createDecipheriv("aes-256-gcm", oneTimeKey, IV, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(JSON.stringify([2, domain, id, bytes.length - SEAL_OVERHEAD])));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(36, -16)), decipher.final()]);
  } catch {
    throw new Error("Could not authenticate encrypted storage. Preserve the profile and use recovery.");
  } finally {
    oneTimeKey.fill(0);
  }
}

// Only a derived runtime key crosses the inherited startup pipe. No key is
// installed in standalone tests that exercise the historical storage formats.
let runtimeKey: Buffer | null = null;

export function setSealingKey(key: Buffer | null): void {
  if (key && key.length !== 32) throw new Error("Invalid runtime storage key.");
  runtimeKey?.fill(0);
  runtimeKey = key && Buffer.from(key);
}
export function isSealed(): boolean {
  return runtimeKey !== null;
}
export function seal(domain: string, id: string, data: Uint8Array): Buffer {
  if (!runtimeKey) throw new Error("Storage is locked.");
  return encryptRecord(runtimeKey, domain, id, data);
}
export function unseal(domain: string, id: string, data: Uint8Array): Buffer {
  if (!runtimeKey) throw new Error("Storage is locked.");
  return decryptRecord(runtimeKey, domain, id, data);
}

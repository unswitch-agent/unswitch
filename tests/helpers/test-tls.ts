import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
  type KeyObject,
} from "node:crypto";

export interface TestTlsCa {
  caKeyPem: string;
  caCertPem: string;
}

export interface IssuedTestDnsCert {
  keyPem: string;
  certPem: string;
  chainPem: string;
}

function derLen(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let rem = length;
  while (rem > 0) {
    bytes.unshift(rem & 0xff);
    rem = Math.floor(rem / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

const derSeq = (...items: Buffer[]) => derTag(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]) => derTag(0x31, Buffer.concat(items));
const derBool = (val: boolean) => derTag(0x01, Buffer.from([val ? 0xff : 0x00]));
const derOctetString = (buf: Buffer) => derTag(0x04, buf);
const derUtf8String = (text: string) => derTag(0x0c, Buffer.from(text, "utf8"));
const derContextExplicit = (num: number, content: Buffer) => derTag(0xa0 | num, content);
const derContextImplicit = (num: number, content: Buffer) => derTag(0x80 | num, content);

function derInt(input: number | Buffer): Buffer {
  let bytes: Buffer;
  if (typeof input === "number") {
    if (input === 0) bytes = Buffer.from([0]);
    else {
      const tmp: number[] = [];
      let v = input;
      while (v > 0) {
        tmp.unshift(v & 0xff);
        v = Math.floor(v / 256);
      }
      bytes = Buffer.from(tmp);
    }
  } else {
    let start = 0;
    while (start < input.length - 1 && input[start] === 0 && (input[start + 1] & 0x80) === 0) start++;
    bytes = input.subarray(start);
  }
  if (bytes.length === 0) bytes = Buffer.from([0]);
  if ((bytes[0] & 0x80) !== 0) bytes = Buffer.concat([Buffer.from([0x00]), bytes]);
  return derTag(0x02, bytes);
}

const derBitString = (bytes: Buffer, unusedBits = 0) => derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));

function derNamedBitString(bytes: Buffer): Buffer {
  let lastNonZero = bytes.length - 1;
  while (lastNonZero > 0 && bytes[lastNonZero] === 0) lastNonZero--;
  const trimmed = bytes.subarray(0, lastNonZero + 1);
  if (trimmed.length === 0 || (trimmed.length === 1 && trimmed[0] === 0)) return derBitString(Buffer.alloc(0), 0);
  const lastByte = trimmed[trimmed.length - 1];
  let unused = 0;
  for (let bit = 0; bit < 8; bit++) {
    if ((lastByte & (1 << bit)) !== 0) break;
    unused++;
  }
  return derBitString(trimmed, unused);
}

function derOid(dotString: string): Buffer {
  const arcs = dotString.split(".").map(Number);
  const out: number[] = [arcs[0] * 40 + arcs[1]];
  for (let i = 2; i < arcs.length; i++) {
    let val = arcs[i];
    const encoded: number[] = [];
    do {
      encoded.unshift((val % 128) | (encoded.length ? 0x80 : 0));
      val = Math.floor(val / 128);
    } while (val > 0);
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

const pad2 = (n: number) => String(n).padStart(2, "0");

function derTime(date: Date): Buffer {
  const yr = date.getUTCFullYear();
  const base =
    pad2(date.getUTCMonth() + 1) +
    pad2(date.getUTCDate()) +
    pad2(date.getUTCHours()) +
    pad2(date.getUTCMinutes()) +
    pad2(date.getUTCSeconds()) +
    "Z";
  return yr >= 1950 && yr < 2050
    ? derTag(0x17, Buffer.from(pad2(yr % 100) + base, "ascii"))
    : derTag(0x18, Buffer.from(String(yr).padStart(4, "0") + base, "ascii"));
}

const derExtension = (oid: string, critical: boolean, valueDer: Buffer) =>
  critical ? derSeq(derOid(oid), derBool(true), derOctetString(valueDer)) : derSeq(derOid(oid), derOctetString(valueDer));

const derCommonName = (cn: string) => derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8String(cn))));

function readDerLength(buf: Buffer, offset: number): { length: number; next: number } {
  const first = buf[offset];
  if ((first & 0x80) === 0) return { length: first, next: offset + 1 };
  const octets = first & 0x7f;
  let length = 0;
  for (let i = 0; i < octets; i++) length = length * 256 + buf[offset + 1 + i];
  return { length, next: offset + 1 + octets };
}

function computeSubjectKeyId(publicKey: KeyObject): Buffer {
  const spki = publicKey.export({ type: "spki", format: "der" });
  const outer = readDerLength(spki, 1);
  const algLen = readDerLength(spki, outer.next + 1);
  const cursor = algLen.next + algLen.length;
  const bitLen = readDerLength(spki, cursor + 1);
  const keyBits = spki.subarray(bitLen.next + 1, bitLen.next + bitLen.length);
  return createHash("sha1").update(keyBits).digest();
}

function randomSerial(): Buffer {
  const buf = randomBytes(16);
  buf[0] = (buf[0] & 0x7f) || 0x01;
  return buf;
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

const ECDSA_SHA256_ALG = derSeq(derOid("1.2.840.10045.4.3.2"));

function signTbsCertificate(tbs: Buffer, signingKey: KeyObject): string {
  const signature = sign("sha256", tbs, signingKey);
  return derToPem("CERTIFICATE", derSeq(tbs, ECDSA_SHA256_ALG, derBitString(signature, 0)));
}

/** Generates an ephemeral test-only ECDSA P-256 CA for offline TLS verification in unit tests.
 * With `server`, a server can also present it as its own certificate, as Proton Mail Bridge does. */
export function createTestTlsCa(commonName = "Unswitch Test Tailscale CA", { server = false } = {}): TestTlsCa {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const now = Date.now();
  const ski = computeSubjectKeyId(publicKey);
  const issuer = derCommonName(commonName);
  const exts = derContextExplicit(
    3,
    derSeq(
      derExtension("2.5.29.19", true, derSeq(derBool(true), derInt(0))),
      derExtension("2.5.29.15", true, derNamedBitString(Buffer.from([server ? 0x86 : 0x06]))),
      derExtension("2.5.29.14", false, derOctetString(ski)),
      derExtension("2.5.29.35", false, derSeq(derContextImplicit(0, ski))),
    ),
  );
  const tbs = derSeq(
    derContextExplicit(0, derInt(2)),
    derInt(randomSerial()),
    ECDSA_SHA256_ALG,
    issuer,
    derSeq(derTime(new Date(now - 60_000)), derTime(new Date(now + 365 * 86_400_000))),
    issuer,
    publicKey.export({ type: "spki", format: "der" }),
    exts,
  );
  return {
    caKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    caCertPem: signTbsCertificate(tbs, privateKey),
  };
}

/** Generates a test-only leaf TLS cert + key for one or more DNS SAN hostnames (default validity: +30 days). */
export function issueTestDnsCert(
  ca: TestTlsCa,
  dnsNames: readonly string[],
  opts?: { notBeforeMs?: number; notAfterMs?: number },
): IssuedTestDnsCert {
  const caKey = createPrivateKey(ca.caKeyPem);
  const caCert = new X509Certificate(ca.caCertPem);
  const caSki = computeSubjectKeyId(caCert.publicKey);
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const now = Date.now();
  const notBefore = new Date(opts?.notBeforeMs ?? now - 60_000);
  const notAfter = new Date(opts?.notAfterMs ?? now + 30 * 86_400_000);
  const leafSki = computeSubjectKeyId(publicKey);
  const sanEntries = dnsNames.map((name) => derContextImplicit(2, Buffer.from(name, "ascii")));
  const exts = derContextExplicit(
    3,
    derSeq(
      derExtension("2.5.29.19", true, derSeq()),
      derExtension("2.5.29.15", true, derNamedBitString(Buffer.from([0x80]))),
      derExtension("2.5.29.37", false, derSeq(derOid("1.3.6.1.5.5.7.3.1"))),
      derExtension("2.5.29.14", false, derOctetString(leafSki)),
      derExtension("2.5.29.35", false, derSeq(derContextImplicit(0, caSki))),
      derExtension("2.5.29.17", false, derSeq(...sanEntries)),
    ),
  );
  const tbs = derSeq(
    derContextExplicit(0, derInt(2)),
    derInt(randomSerial()),
    ECDSA_SHA256_ALG,
    caCert.subject ? derCommonName("Unswitch Test Tailscale CA") : derCommonName("Test CA"),
    derSeq(derTime(notBefore), derTime(notAfter)),
    derCommonName(dnsNames[0] ?? "localhost"),
    publicKey.export({ type: "spki", format: "der" }),
    exts,
  );
  const certPem = signTbsCertificate(tbs, caKey);
  return {
    keyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    certPem,
    chainPem: `${certPem}${ca.caCertPem}`,
  };
}

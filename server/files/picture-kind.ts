// Which kind of picture some bytes are. The app and the vault both use this, so it imports nothing.
/** Read from the bytes. What the server calls them doesn't count. */
const KINDS: [string, (bytes: Buffer) => boolean][] = [
  ["image/png", bytes => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ["image/jpeg", bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff],
  ["image/gif", bytes => /^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))],
  ["image/webp", bytes => bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP"],
  ["image/avif", bytes => /^ftypavi[fs]$/.test(bytes.toString("latin1", 4, 12))],
];
export const pictureKind = (bytes: Buffer) => KINDS.find(([, matches]) => matches(bytes))?.[0];

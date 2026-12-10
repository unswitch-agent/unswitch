// Zero-dependency PNG-in-ICO encoder for generating multi-resolution Windows `.ico` files.
import fs from "node:fs";
import path from "node:path";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICO_SIZES = [16, 32, 48, 256];

function readPngDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error("ICO frames must be valid PNG images.");
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > 4096 || height > 4096) {
    throw new Error(`Invalid PNG dimensions for ICO frame: ${width}x${height}`);
  }
  return { width, height };
}

/** Packs one or more PNG buffers into a Windows ICO binary container. */
export function buildIcoFromPngs(pngBuffers) {
  if (!Array.isArray(pngBuffers) || pngBuffers.length === 0) {
    throw new Error("At least one PNG frame is required to build an ICO file.");
  }
  if (pngBuffers.length > 64) {
    throw new Error("Too many ICO frames.");
  }

  const frames = pngBuffers.map((buf) => ({ buf, ...readPngDimensions(buf) }));
  const headerSize = 6;
  const dirEntrySize = 16;
  const totalBytes = headerSize + dirEntrySize * frames.length + frames.reduce((sum, f) => sum + f.buf.length, 0);
  const out = Buffer.alloc(totalBytes);

  out.writeUInt16LE(0, 0); // Reserved
  out.writeUInt16LE(1, 2); // Image type: 1 = icon
  out.writeUInt16LE(frames.length, 4);

  let dataOffset = headerSize + dirEntrySize * frames.length;
  for (let i = 0; i < frames.length; i++) {
    const { buf, width, height } = frames[i];
    const entryOffset = headerSize + i * dirEntrySize;
    out.writeUInt8(width >= 256 ? 0 : width, entryOffset);
    out.writeUInt8(height >= 256 ? 0 : height, entryOffset + 1);
    out.writeUInt8(0, entryOffset + 2); // Color palette
    out.writeUInt8(0, entryOffset + 3); // Reserved
    out.writeUInt16LE(1, entryOffset + 4); // Color planes
    out.writeUInt16LE(32, entryOffset + 6); // Bits per pixel
    out.writeUInt32LE(buf.length, entryOffset + 8);
    out.writeUInt32LE(dataOffset, entryOffset + 12);
    buf.copy(out, dataOffset);
    dataOffset += buf.length;
  }

  return out;
}

/** Converts `sourcePngPath` into a multi-resolution `.ico` file using `sharp` when installed. */
export async function generateIcoFile(sourcePngPath, outIcoPath) {
  const sourceBuf = fs.readFileSync(sourcePngPath);
  let frames = [sourceBuf];
  try {
    const { default: sharp } = await import("sharp");
    frames = await Promise.all(
      ICO_SIZES.map((size) =>
        sharp(sourceBuf)
          .resize(size, size, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
          .png()
          .toBuffer(),
      ),
    );
  } catch {
    // Valid PNG-in-ICO single-frame fallback (supported on Windows Vista+).
  }
  const ico = buildIcoFromPngs(frames);
  const dir = path.dirname(outIcoPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${outIcoPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, ico, { mode: 0o644 });
  fs.renameSync(tmp, outIcoPath);
  return { bytes: ico.length, frames: frames.length };
}

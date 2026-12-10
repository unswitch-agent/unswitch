// Strict byte-0x0A (\n) NDJSON framing helpers shared across runtime, broker, file worker, and ML workers.
// Plain zero-dependency ESM so isolated worker processes need nothing outside Node.
// Unlike Node's readline, this NEVER splits on Unicode U+2028/U+2029 line separators and escapes
// them during serialization so untrusted content can never forge or break IPC frames.

export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** Serializes a payload as one `\n`-delimited JSON line with U+2028/U+2029 escaped. */
export function encodeJsonLine(payload, replacer) {
  return `${JSON.stringify(payload, replacer).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")}\n`;
}

/**
 * Reads a Node Readable stream strictly delimited by byte 0x0A (`\n`), enforcing a max frame size.
 * Immune to Unicode U+2028 / U+2029 framing injection and oversized-line memory exhaustion.
 */
export function attachJsonLineReader(stream, onLine, opts = {}) {
  const maxBytes = opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  let chunks = [];
  let buffered = 0;
  let dropping = false;

  const emitBuffer = (buf) => {
    const trimmedEnd = buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.length - 1 : buf.length;
    if (trimmedEnd === 0) return;
    onLine(buf.subarray(0, trimmedEnd).toString("utf8"));
  };

  stream.on("data", (raw) => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) {
        const tail = buf.subarray(offset);
        if (!dropping) {
          if (buffered + tail.length > maxBytes) {
            dropping = true;
            const total = buffered + tail.length;
            chunks = [];
            buffered = 0;
            opts.onOverflow?.(total);
          } else {
            chunks.push(tail);
            buffered += tail.length;
          }
        }
        break;
      }

      const part = buf.subarray(offset, nl);
      if (dropping) {
        dropping = false;
      } else if (buffered + part.length > maxBytes) {
        const total = buffered + part.length;
        chunks = [];
        buffered = 0;
        opts.onOverflow?.(total);
      } else {
        const frame = chunks.length ? Buffer.concat([...chunks, part], buffered + part.length) : part;
        chunks = [];
        buffered = 0;
        emitBuffer(frame);
      }
      offset = nl + 1;
    }
  });

  stream.on("end", () => {
    if (!dropping && buffered > 0) {
      const frame = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
      chunks = [];
      buffered = 0;
      emitBuffer(frame);
    }
    opts.onEnd?.();
  });
}

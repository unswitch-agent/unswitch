import { MAX_STANDARD_BODY_BYTES } from "../security/http-gateway.ts";

/** Reads a Web ReadableStream up to `maxBytes`. Returns null when exceeded (unless `truncate: true`) or on idle/total timeout. */
export async function readBoundedStream(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  opts: { truncate?: boolean; idleTimeoutMs?: number; totalTimeoutMs?: number; onTimeout?: () => void } = {},
): Promise<Buffer | null> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const deadline = opts.totalTimeoutMs && opts.totalTimeoutMs > 0 ? Date.now() + opts.totalTimeoutMs : undefined;
  try {
    for (;;) {
      let readResult: Awaited<ReturnType<typeof reader.read>>;
      const remaining = deadline !== undefined ? deadline - Date.now() : undefined;
      if (remaining !== undefined && remaining <= 0) {
        opts.onTimeout?.();
        await reader.cancel().catch(() => undefined);
        return null;
      }
      const waitMs =
        opts.idleTimeoutMs && opts.idleTimeoutMs > 0 && remaining !== undefined
          ? Math.min(opts.idleTimeoutMs, remaining)
          : opts.idleTimeoutMs && opts.idleTimeoutMs > 0
            ? opts.idleTimeoutMs
            : remaining;
      if (waitMs !== undefined && waitMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        try {
          readResult = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                reject(new Error("Request body read timed out."));
              }, waitMs);
            }),
          ]);
        } catch (err) {
          if (timedOut) {
            opts.onTimeout?.();
            await reader.cancel().catch(() => undefined);
            return null;
          }
          throw err;
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else {
        readResult = await reader.read();
      }
      const { done, value } = readResult;
      if (done || !value) return Buffer.concat(chunks, total);
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        if (opts.truncate) {
          const keep = maxBytes - total;
          if (keep > 0) chunks.push(value.subarray(0, keep));
          return Buffer.concat(chunks, maxBytes);
        }
        return null;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function boundedBody(response: Response, limit = MAX_STANDARD_BODY_BYTES): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body.cancel().catch(() => undefined);
    throw new Error("Provider response exceeds the size limit.");
  }
  const buf = await readBoundedStream(response.body, limit);
  if (buf === null) throw new Error("Provider response exceeds the size limit.");
  return buf;
}

// The authenticated length and revision let HTTP Range readers authenticate just the
// chunks they serve. Every rewrite has a new revision, even when the length is unchanged.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { writePrivateChunks } from "./private.ts";
import { isSealed, seal, SEAL_OVERHEAD, unseal } from "./sealed.ts";

const CHUNK_BYTES = 256 * 1024;
const HEADER_BYTES = 8 + 16 + SEAL_OVERHEAD;

export function checkBlobDirectory(dir: string): void {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (info && (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()))) {
    throw new Error("Unsafe attachment directory.");
  }
}

function* encryptChunks(id: string, data: Uint8Array) {
  const header = randomBytes(24);
  header.writeBigUInt64BE(BigInt(data.byteLength));
  yield seal("blob-header", id, header);
  const revision = header.toString("hex");
  for (let offset = 0; offset < data.byteLength; offset += CHUNK_BYTES) {
    yield seal("blob-chunk", `${id}/${revision}/${offset}`, data.subarray(offset, offset + CHUNK_BYTES));
  }
}

/** id is the store-relative POSIX name, independent of the current installation path. */
export function writeBlob(file: string, id: string, data: Uint8Array, options?: { exclusive?: boolean; syncFolder?: boolean }): void {
  writePrivateChunks(file, isSealed() ? encryptChunks(id, data) : [data], options);
}

function readExactly(fd: number, length: number, offset: number): Buffer {
  const result = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const n = readSync(fd, result, read, length - read, offset + read);
    if (!n) throw new Error("The stored file is incomplete.");
    read += n;
  }
  return result;
}

/** Pin a single file descriptor from the authenticated size check through the final read. */
export function openBlob(file: string, id: string) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      closeSync(fd);
    }
  };
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error("Unsafe stored file.");
    let size = info.size;
    let revision: string | undefined;
    if (isSealed()) {
      const header = unseal("blob-header", id, readExactly(fd, HEADER_BYTES, 0));
      size = Number(header.readBigUInt64BE());
      if (!Number.isSafeInteger(size) || HEADER_BYTES + size + SEAL_OVERHEAD * Math.ceil(size / CHUNK_BYTES) !== info.size) {
        throw new Error("Invalid stored file size.");
      }
      revision = header.toString("hex");
    }
    function readChunk(offset: number): Buffer {
      if (closed) throw new Error("Stored file closed.");
      const length = Math.min(CHUNK_BYTES, size - offset);
      if (!revision) return readExactly(fd, length, offset);
      const position = HEADER_BYTES + offset + (offset / CHUNK_BYTES) * SEAL_OVERHEAD;
      return unseal("blob-chunk", `${id}/${revision}/${offset}`, readExactly(fd, length + SEAL_OVERHEAD, position));
    }
    return {
      size,
      close,
      read() {
        try {
          const data = Buffer.allocUnsafe(size);
          for (let offset = 0; offset < size; offset += CHUNK_BYTES) readChunk(offset).copy(data, offset);
          return data;
        } finally { close(); }
      },
      stream(start = 0, end = size - 1) {
        let offset = Math.floor(start / CHUNK_BYTES) * CHUNK_BYTES;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            try {
              if (offset <= end) {
                const chunk = readChunk(offset);
                controller.enqueue(chunk.subarray(Math.max(0, start - offset), end - offset + 1));
                offset += CHUNK_BYTES;
              }
              if (offset > end) {
                close();
                controller.close();
              }
            } catch (err) {
              close();
              controller.error(err);
            }
          },
          cancel: close,
        });
      },
    };
  } catch (err) {
    close();
    throw err;
  }
}

export function readBlob(file: string, id: string): Buffer {
  return openBlob(file, id).read();
}

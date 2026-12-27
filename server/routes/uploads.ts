// Reads the bytes of a file the window sends. Everything still arriving counts against one budget, whatever it is for.
import type { Context } from "hono";
import { MAX_CONNECTOR_FILE_BYTES } from "../../shared/connector-files.ts";
import { readBoundedStream } from "../connectors/bounded-http.ts";
import { verifiedBody } from "../security/gate.ts";

let pendingUploadBytes = 0, pendingUploads = 0;
const MAX_PENDING_UPLOAD_BYTES = 2 * MAX_CONNECTOR_FILE_BYTES;
/** Without a single byte for this long, the upload has stopped. A slow one may take as long as it needs. */
const UPLOAD_IDLE_MS = 30_000;

/** The bytes, or the answer that says why there are none. */
export async function readUpload(c: Context, room: number): Promise<{ data: Buffer } | { refused: Response }> {
  const declared = Number(c.req.header("content-length") ?? "");
  const limit = c.req.header("content-length") !== undefined && Number.isSafeInteger(declared) && declared >= 0
    ? Math.min(room, declared) : room;
  if (pendingUploads >= 16 || pendingUploadBytes + limit > MAX_PENDING_UPLOAD_BYTES) {
    return { refused: c.json({ error: "Other uploads are in progress. Try again when one finishes." }, 429) };
  }
  pendingUploads++;
  pendingUploadBytes += limit;
  let data, stopped = false;
  try {
    data = await readBoundedStream(c.req.raw.body, limit, { idleTimeoutMs: UPLOAD_IDLE_MS, onTimeout: () => { stopped = true; } });
  } finally {
    pendingUploadBytes -= limit;
    pendingUploads--;
  }
  if (stopped) return { refused: c.json({ error: "The file stopped arriving. Try again." }, 408) };
  if (!data) return { refused: c.json({ error: "File exceeds the allowed upload size limit." }, 413) };
  if (!verifiedBody(c, data)) return { refused: c.json({ error: "The authenticated request body changed." }, 401) };
  return { data };
}

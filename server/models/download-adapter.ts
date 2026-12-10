import { isolatedFetch } from "../egress/dispatch.ts";
import { DATA_DIR } from "../store/data-dir.ts";
import { DOWNLOAD_HOST } from "./pinned.mjs";

/** Each allowed storage redirect gets a new checked connection. The manifest verifies its byte count and hash. */
export async function openModelFile(target: URL, signal: AbortSignal, check: (url: URL) => void, dataDir = DATA_DIR): Promise<Response> {
  const send = isolatedFetch(dataDir, { authorize: url => {
    if (url.protocol !== "https:" || url.port || url.username || url.password || !DOWNLOAD_HOST.test(url.hostname))
      throw new Error("Unknown model storage destination.");
    check(url);
  }, timeoutMs: 24 * 60 * 60_000, responseLimit: 24 * 1024 ** 3 });
  return send(target, { signal, redirect: "manual" });
}

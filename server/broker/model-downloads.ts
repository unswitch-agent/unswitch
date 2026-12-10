import { createHash, randomUUID, type Hash } from "node:crypto";
import { PINNED, openPinnedUrl } from "../models/pinned.mjs";
import { openModelFile } from "../models/download-adapter.ts";

import localModelPins from "../../shared/local-model-pins.json" with { type: "json" };

const LOCAL_LLM_REPOS = new Set(Object.values(localModelPins).map(model => model.repo));

const pins = new Map<string, { size: number; sha256: string }>(
  Object.entries(PINNED)
    .filter(([model]) => !LOCAL_LLM_REPOS.has(model))
    .flatMap(([model, { files, revision }]) =>
      Object.entries(files).map(([file, { size, sha256 }]) => [
        `https://huggingface.co/${model}/resolve/${revision}/${file}`,
        { size, sha256 },
      ] as const),
    ),
);

interface Transfer {
  abort: AbortController;
  timer: NodeJS.Timeout;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  left: number;
  expectedSha256: string;
  hash: Hash;
  busy: boolean;
}

export type OpenModelFileFn = (target: URL, signal: AbortSignal, check: (url: URL) => void, dataDir?: string) => Promise<Response>;

/** Only developer-pinned files may be opened and streamed, with broker-enforced size and SHA-256 verification. */
export class ModelDownloads {
  private readonly transfers = new Map<string, Transfer>();

  constructor(
    private readonly check: (url: URL) => void,
    private readonly dataDir?: string,
    private readonly openFileImpl: OpenModelFileFn = openModelFile,
  ) {}

  async open(address: unknown, signal: AbortSignal) {
    const pin = typeof address === "string" ? pins.get(address) : undefined;
    if (!pin || typeof address !== "string") throw new Error("Unknown model file.");
    if (this.transfers.size >= 3) throw new Error("Another model download is in progress.");
    const id = randomUUID();
    const abort = new AbortController();
    const transfer: Transfer = {
      abort,
      left: pin.size,
      expectedSha256: pin.sha256,
      hash: createHash("sha256"),
      busy: false,
      timer: setTimeout(() => this.close(id), 65_000),
    };
    transfer.timer.unref();
    this.transfers.set(id, transfer);
    try {
      const response = await openPinnedUrl(
        address,
        (target: URL, hopSignal: AbortSignal) => this.openFileImpl(target, hopSignal, this.check, this.dataDir),
        AbortSignal.any([abort.signal, signal]),
      );
      if (!this.transfers.has(id)) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error("Model transfer unavailable.");
      }
      transfer.reader = response.body!.getReader();
      transfer.timer.refresh();
      return id;
    } catch (error) { this.close(id); throw error; }
  }

  async read(id: unknown, signal: AbortSignal) {
    const t = typeof id === "string" && this.transfers.get(id);
    if (!t || !t.reader || t.busy) throw new Error("Model transfer unavailable.");
    t.busy = true;
    const cancel = () => this.close(id);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      const { done, value } = await t.reader.read();
      if (done) {
        if (t.left !== 0) throw new Error("Incomplete model download.");
        if (t.hash.digest("hex") !== t.expectedSha256) throw new Error("Model file digest mismatch.");
        this.close(id);
        return null;
      }
      t.left -= value.byteLength;
      if (t.left < 0 || value.byteLength > 1024 * 1024) throw new Error("Invalid model chunk.");
      t.hash.update(value);
      t.timer.refresh();
      return Buffer.from(value).toString("base64");
    } catch (error) { this.close(id); throw error; }
    finally { t.busy = false; signal.removeEventListener("abort", cancel); }
  }

  close(id: unknown) {
    if (typeof id !== "string") return;
    const t = this.transfers.get(id);
    if (!t) return;
    this.transfers.delete(id);
    clearTimeout(t.timer);
    t.abort.abort();
    void t.reader?.cancel().catch(() => {});
  }

  stop() { for (const id of this.transfers.keys()) this.close(id); }
}

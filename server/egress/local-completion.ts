import type { Duplex } from "node:stream";
import { isolatedFetch } from "./dispatch.ts";
import { attachJsonLineReader, encodeJsonLine } from "../workers/framing.mjs";

/** Only the enrolled native observer receives this descriptor. The endpoint and generation parameters belong to the broker. */
export function attachLocalCompletion(channel: Duplex, dataDir: string, endpoint: string, isCurrent: () => boolean) {
  const lifetime = new AbortController();
  channel.on("close", () => lifetime.abort());
  channel.on("error", () => lifetime.abort());
  const send = isolatedFetch(dataDir, { loopback: true, authorize: url => {
    if (!isCurrent() || url.href !== endpoint) throw new Error("Local completion enrollment changed.");
  }, responseLimit: 65_536, requestLimit: 32_768, timeoutMs: 2000 });
  let busy = false;
  attachJsonLineReader(channel, async (line: string) => {
    if (busy) { channel.destroy(); return; }
    busy = true;
    let text: string | undefined;
    let id: number | undefined;
    try {
      const input = JSON.parse(line);
      if (typeof input?.id === "number" && Number.isSafeInteger(input.id)) id = input.id;
      if (!isCurrent() || typeof input.prompt !== "string" || typeof input.model !== "string" || input.model.length > 512) throw new Error();
      const response = await send(endpoint, { method: "POST", headers: { "content-type": "application/json" }, signal: lifetime.signal,
        body: JSON.stringify({ prompt: input.prompt, ...(input.model ? { model: input.model } : {}), max_tokens: 12, temperature: 0.1, stop: ["\n"], stream: false }) });
      if (response.ok) {
        const reply = await response.json() as { choices?: { text?: unknown }[] } | null;
        const suggestion = reply?.choices?.[0]?.text;
        if (isCurrent() && typeof suggestion === "string" && suggestion.length <= 4096) text = suggestion;
      } else await response.body?.cancel();
    } catch { /* A local completion is optional. */ }
    finally {
      busy = false;
      if (!channel.destroyed) channel.write(encodeJsonLine({ ...(id !== undefined ? { id } : {}), text }));
    }
  }, { maxFrameBytes: 32_768, onOverflow: () => channel.destroy() });
}

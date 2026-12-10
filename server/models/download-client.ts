import { getBrokerClient } from "../broker/client.ts";
import { decideWebDestination } from "../security/web-policy.ts";
import { LOCAL_USER } from "../store/db.ts";

export async function openPinnedDownload(url: URL, signal: AbortSignal) {
  const access = decideWebDestination(LOCAL_USER, url.href, "GET");
  if (access.decision === "deny") throw new Error(access.reason);
  const broker = getBrokerClient();
  const id = await broker.call<string>("models.openPinned", { url: url.href }, { signal });
  const close = () => { void broker.call("models.closePinned", { id }).catch(() => {}); };
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) { close(); signal.throwIfAborted(); }
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await broker.call<string | null>("models.readPinned", { id }, { signal });
        if (chunk !== null) { controller.enqueue(Buffer.from(chunk, "base64")); return; }
        signal.removeEventListener("abort", close);
        controller.close();
      } catch (error) { signal.removeEventListener("abort", close); close(); controller.error(error); }
    },
    cancel() { signal.removeEventListener("abort", close); close(); },
  }));
}

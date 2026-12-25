// Fetches one picture a message points to, after the person asked to see it. The request carries no cookie, account or
// referrer, goes only to public addresses, and only a picture comes back.
import { authorizeProviderSend } from "./provider-authority.ts";
import { dispatchPublic } from "../egress/dispatch.ts";
import { checkedWebRequest } from "../egress/request.ts";
import { pictureKind } from "../files/picture-kind.ts";

const MAX_PICTURE = 5 * 1024 * 1024, MAX_HOPS = 4;

export async function publicPicture(dataDir: string, address: string, allowed: (url: string) => boolean, signal: AbortSignal, send = dispatchPublic): Promise<{ type: string; data: string } | null> {
  for (let hop = 0, url = address; hop < MAX_HOPS; hop++) {
    await authorizeProviderSend();
    const request = checkedWebRequest({ method: "GET", url, headers: { accept: "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9" } });
    const check = () => { if (!allowed(request.url)) throw new Error("A web rule blocks this address."); };
    const { status, location, bodyBase64 } = await send(dataDir, request, signal, check, MAX_PICTURE);
    if (status >= 300 && status < 400 && location) { url = new URL(location, request.url).href; continue; }
    const bytes = Buffer.from(bodyBase64, "base64"), type = pictureKind(bytes);
    return status === 200 && type ? { type, data: bodyBase64 } : null;
  }
  return null;
}

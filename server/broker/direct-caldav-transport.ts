// Broker-only iCloud CalDAV HTTPS transport (`F273`). Zero runtime `store/db` or `broker/client` imports.

import { boundedBody } from "../connectors/bounded-http.ts";
import { assertSafeICloudUrl } from "../connectors/direct/caldav-url.ts";
import { fixedOriginFetch, MAX_STANDARD_BODY_BYTES } from "../security/http-gateway.ts";

export { assertICloudEventUrl, assertSafeICloudUrl, ICLOUD_CALDAV_BASE, isStrongEventTag } from "../connectors/direct/caldav-url.ts";

/** A single constrained transport for CalDAV discovery, reads and changes inside the broker. */
export async function fetchICloudCalendar(
  input: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
  implementation?: typeof fetch,
  callerSignal?: AbortSignal,
) {
  if (body && Buffer.byteLength(body, "utf8") > MAX_STANDARD_BODY_BYTES) {
    throw new Error("iCloud Calendar request body exceeds the 2 MiB limit.");
  }
  const url = assertSafeICloudUrl(input);
  const signal = callerSignal ? AbortSignal.any([callerSignal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
  const options: RequestInit = { method, headers, body, redirect: "manual", signal };
  const send = (address: string) => fixedOriginFetch([new URL(address).origin], implementation)(address, options);
  let res = await send(url);
  const location = res.headers.get("location");
  if (res.status >= 300 && res.status < 400 && location) {
    await res.body?.cancel();
    // Mutating requests never follow redirects; read-only CalDAV discovery/reads may follow one
    // iCloud-to-iCloud redirect (e.g. caldav.icloud.com -> pXX-caldav.icloud.com) verified by assertSafeICloudUrl (F317).
    if (method === "PUT" || method === "DELETE") throw new Error("The reviewed calendar address redirected. Review the destination again.");
    res = await send(assertSafeICloudUrl(location, url));
  }
  return { status: res.status, ok: res.ok, body: (await boundedBody(res)).toString("utf8") };
}

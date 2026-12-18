// Broker-only CalDAV HTTPS transport (`F273`). Zero runtime `store/db` or `broker/client` imports.

import { googleCalendarUrl, resolveCalendarUrl } from "../../shared/calendar-providers.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import { assertCalDavBase, assertCalDavEventUrl, assertCalDavUrl, assertSafeICloudUrl, googleCollection } from "../connectors/direct/caldav-url.ts";
import { calendarDiscovery } from "../connectors/direct/caldav-protocol.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import { fixedOriginFetch, MAX_STANDARD_BODY_BYTES } from "../security/http-gateway.ts";
import { DATA_DIR } from "../store/data-dir.ts";

export { assertCalDavBase, assertICloudEventUrl, assertSafeICloudUrl, isStrongEventTag } from "../connectors/direct/caldav-url.ts";

function calendarTransport(base: string, dataDir: string, implementation: typeof fetch | undefined, responseLimit: number) {
  const origin = new URL(assertCalDavBase(base)).origin;
  const send = implementation && process.env.NODE_ENV === "test" ? implementation : isolatedFetch(dataDir, {
    caldav: true,
    authorize: address => { assertCalDavUrl(base, address.href); },
    responseLimit,
  });
  return fixedOriginFetch([origin], send);
}

/** RFC 6764 §5. Probe the service without credentials, including every redirect.
 * Only a same-origin endpoint that answers PROPFIND can proceed to normal verification. */
export async function discoverCalDavService(
  input: string, dataDir: string, implementation?: typeof fetch, callerSignal?: AbortSignal,
) {
  const base = resolveCalendarUrl("custom", input);
  const failed = () => new Error("Could not discover a CalDAV server. Enter its full HTTPS calendar address.");
  if (new URL(base).pathname !== "/") throw failed();
  const limit = 64 * 1024;
  const send = calendarTransport(base, dataDir, implementation, limit);
  const timeout = AbortSignal.timeout(10_000);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const initial = base + ".well-known/caldav";
  const visited = new Set<string>();
  let url = initial;
  while (visited.size < 5 && !visited.has(url)) {
    signal.throwIfAborted();
    visited.add(url);
    const response = await send(url, {
      method: url === initial ? "GET" : "PROPFIND",
      headers: url === initial ? {} : { Depth: "0" },
      credentials: "omit", redirect: "manual", signal,
    });
    await response.body?.cancel();
    signal.throwIfAborted();
    if (response.redirected || Number(response.headers.get("content-length")) > limit) throw failed();
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location || location.includes(",")) throw failed();
      url = assertCalDavUrl(base, location, url);
    } else if (url === initial && [404, 405, 410, 501].includes(response.status)) {
      // Some providers serve CalDAV directly at the hostname without publishing a discovery URL.
      url = base;
    } else {
      if (/^\/\.well-known\/caldav\/?$/.test(new URL(url).pathname)) throw failed();
      const challenge = response.headers.get("www-authenticate");
      const acceptsPassword = response.status === 401 && (!challenge || /(?:^|,\s*)Basic(?:\s|$)/i.test(challenge));
      if (response.status !== 207 && !acceptsPassword) throw failed();
      return url;
    }
  }
  throw failed();
}

/** The broker provides the enrolled address separately from every runtime-supplied URL.
 * isolatedFetch validates and pins public DNS results for each new request. Unlike iCloud
 * there is no trusted redirect domain for an arbitrary provider. */
export async function fetchCalDavCalendar(
  base: string,
  input: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
  implementation?: typeof fetch,
  callerSignal?: AbortSignal,
  dataDir = DATA_DIR,
) {
  const authorization = new Headers(headers).get("authorization");
  if (Boolean(googleCollection(base)) !== Boolean(authorization?.startsWith("Bearer "))) {
    throw new Error("The sign-in method does not match the calendar server.");
  }
  const url = method === "PROPFIND" || method === "REPORT" ? assertCalDavUrl(base, input) : assertCalDavEventUrl(base, input);
  const send = calendarTransport(base, dataDir, implementation, MAX_STANDARD_BODY_BYTES);
  const signal = callerSignal ? AbortSignal.any([callerSignal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
  const res = await send(url, { method, headers, body, redirect: "manual", signal });
  if (res.redirected || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel();
    throw new Error("The CalDAV address redirected. Enter the provider’s final HTTPS address.");
  }
  // Never return an error page or an echoed HTTP credential to the runtime.
  const readable = res.ok && method !== "PUT" && method !== "DELETE";
  const text = readable ? (await boundedBody(res)).toString("utf8") : "";
  if (!readable) await res.body?.cancel();
  if (authorization?.startsWith("Bearer ") && text.includes(authorization.slice(7))) throw new Error("Unexpected CalDAV response.");
  const token = authorization?.startsWith("Basic ") ? authorization.slice(6) : undefined;
  if (token) {
    const login = Buffer.from(token, "base64").toString("utf8");
    const password = login.slice(login.indexOf(":") + 1);
    if (text.includes(token) || (password.length >= 8 && text.includes(password))) throw new Error("Unexpected CalDAV response.");
  }
  return { status: res.status, ok: res.ok, body: text };
}

/** Verify the primary calendar with the same DAV request and parser used for normal reads.
 * A failed sign-in never reaches the vault. Tokens stay in the broker. */
export async function verifyGoogleCalendar(email: string, accessToken: string, signal: AbortSignal,
  dataDir: string, implementation?: typeof fetch) {
  const base = googleCalendarUrl(email);
  const requests = calendarDiscovery({ app: "caldav-calendar", id: "verify", email, caldavUrl: base, connectedAt: 0 });
  const step = requests.next();
  const failed = () => new Error("Could not verify the Google calendar.");
  if (step.done || step.value.method !== "PROPFIND" || step.value.url !== base) throw failed();
  const result = await fetchCalDavCalendar(base, base, "PROPFIND", {
    ...step.value.headers, authorization: "Bearer " + accessToken,
  }, step.value.body, implementation, signal, dataDir);
  if (result.status !== 207) throw failed();
  const found = requests.next(result.body);
  if (!found.done || found.value.length !== 1 || found.value[0]?.url !== base) throw failed();
}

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

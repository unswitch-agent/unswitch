import { getBrokerClient } from "../../broker/client.ts";
import type { DirectAccountSecret } from "./store.ts";
import { assertCalDavBase, assertCalDavUrl } from "./caldav-url.ts";
import { calendarDiscovery, type CalDavCalendar, type CalendarRequest } from "./caldav-protocol.ts";
export {
  calendarDiscovery,
  calendarRequest,
  calendarUrl,
  davResponses,
  directChildTag,
  findFirstTag,
  type CalDavCalendar,
  type CalendarRequest,
} from "./caldav-protocol.ts";

/** Discover only during initial setup. Subsequent calls always use the verified vault endpoint. */
export async function calendarServiceForSetup(account: DirectAccountSecret): Promise<string> {
  const url = assertCalDavBase(account.caldavUrl);
  if (account.calendarProvider && account.calendarProvider !== "custom") return url;
  const address = new URL(url);
  if (address.pathname !== "/" && !/^\/\.well-known\/caldav\/?$/.test(address.pathname)) return url;
  const resolved = await getBrokerClient().call<string>("direct.discoverCalDav", { url: address.origin + "/" });
  return assertCalDavUrl(url, resolved);
}

export async function caldavFetch(request: CalendarRequest) {
  const { method, headers } = request;
  const result = await getBrokerClient().call<{ status: number; ok: boolean; body: string }>("direct.caldavOp", request);
  if (request.app === "caldav-calendar") {
    if (result.status === 401 || result.status === 403) {
      if (new URL(request.url).hostname === "apidata.googleusercontent.com") throw new Error("Google denied access. Reconnect your Google calendar.");
      throw new Error("The CalDAV server denied access. Check the account password and calendar permissions.");
    }
    if (result.status === 412) throw new Error("The event changed. List it again before making changes.");
    const expected = method === "PROPFIND" || method === "REPORT" ? [207] :
      method === "GET" ? [200] : headers["If-None-Match"] ? [201] : [200, 204];
    if (!result.ok || !expected.includes(result.status)) {
      throw new Error(`The CalDAV server could not confirm the operation (HTTP ${result.status}).`);
    }
  } else if (!result.ok && method !== "GET" && !(method === "PUT" && headers["If-Match"]) &&
      !(method === "DELETE" && [404, 412].includes(result.status))) {
    throw explainCalDavStatus(result.status);
  }
  return result;
}

function explainCalDavStatus(status: number): Error {
  if (status === 401 || status === 403) {
    return new Error("iCloud Calendar rejected the sign-in. Use your Apple ID email and an Apple App-Specific Password generated at account.apple.com.");
  }
  return new Error(`iCloud Calendar returned HTTP ${status}.`);
}

export async function discoverCalendars(secret: DirectAccountSecret): Promise<CalDavCalendar[]> {
  const steps = calendarDiscovery(secret);
  let next = steps.next();
  while (!next.done) next = steps.next((await caldavFetch(next.value)).body);
  return next.value;
}

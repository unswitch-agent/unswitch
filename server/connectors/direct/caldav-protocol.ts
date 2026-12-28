import { Parser } from "htmlparser2";
import type { DirectAccountSecret } from "./store.ts";
import { assertCalDavBase, assertCalDavUrl, assertSafeICloudUrl, ICLOUD_CALDAV_BASE } from "./caldav-url.ts";

export function calendarUrl(account: DirectAccountSecret, raw: string, parent?: string): string {
  if (account.app === "caldav-calendar") return assertCalDavUrl(account.caldavUrl, raw, parent);
  if (account.app !== "icloud-calendar") throw new Error("Choose a calendar account.");
  return assertSafeICloudUrl(raw, parent);
}

interface XmlNode {
  localName: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

/** Parses WebDAV/CalDAV XML safely without DTD/XXE expansion or CDATA/tag-boundary confusion. */
export function parseDavXml(xml: string): XmlNode {
  const root: XmlNode = { localName: "", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  const parser = new Parser(
    {
      onopentag(name, attribs) {
        if (stack.length > 64) throw new Error("The CalDAV response is nested too deeply.");
        const idx = name.indexOf(":");
        const localName = (idx >= 0 ? name.slice(idx + 1) : name).toLowerCase();
        const node: XmlNode = { localName, attrs: attribs, children: [], text: "" };
        (stack.at(-1) ?? root).children.push(node);
        stack.push(node);
      },
      ontext(data) {
        (stack.at(-1) ?? root).text += data;
      },
      onclosetag() {
        if (stack.length > 1) stack.pop();
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.write(xml);
  parser.end();
  return root;
}

export function findFirstTag(node: XmlNode, localName: string): XmlNode | undefined {
  for (const child of node.children) {
    if (child.localName === localName) return child;
    const hit = findFirstTag(child, localName);
    if (hit) return hit;
  }
  return undefined;
}

function findAllTags(node: XmlNode, localName: string, out: XmlNode[] = []): XmlNode[] {
  for (const child of node.children) {
    if (child.localName === localName) out.push(child);
    else findAllTags(child, localName, out);
  }
  return out;
}

export function directChildTag(node: XmlNode, localName: string): XmlNode | undefined {
  return node.children.find((child) => child.localName === localName);
}

export interface CalDavCalendar {
  href: string;
  url: string;
  name: string;
}

export function calendarRequest(
  secret: DirectAccountSecret,
  rawUrl: string,
  opts: { method: string; depth?: string; body?: string; contentType?: string; etag?: string; ifNoneMatch?: string },
) {
  const url = calendarUrl(secret, rawUrl);
  const extraHeaders: Record<string, string> = {};
  if (opts.etag) extraHeaders["If-Match"] = opts.etag;
  if (opts.ifNoneMatch) extraHeaders["If-None-Match"] = opts.ifNoneMatch;
  if (opts.depth !== undefined) extraHeaders.Depth = opts.depth;
  if (opts.contentType) extraHeaders["Content-Type"] = opts.contentType;
  return {
    app: secret.app,
    accountId: secret.id,
    connectedAt: secret.connectedAt,
    ...(secret.password ? { verifyCredentials: {
      email: secret.email, password: secret.password, caldavUrl: secret.caldavUrl,
      calendarProvider: secret.calendarProvider, calendarUsername: secret.calendarUsername,
    } } : {}),
    url,
    method: opts.method,
    headers: extraHeaders,
    body: opts.body,
  };
}

export type CalendarRequest = ReturnType<typeof calendarRequest>;

/** RFC 4918 §9.1 responses can carry both successful and failed properties.
 * Never associate an event or its version with a different response. */
export function davResponses(secret: Pick<DirectAccountSecret, "app">, xml: string): XmlNode[] {
  const root = parseDavXml(xml);
  if (secret.app === "icloud-calendar") return findAllTags(root, "response");
  const multi = directChildTag(root, "multistatus");
  if (!multi || root.children.length !== 1) throw new Error("Expected a CalDAV multistatus response.");
  const success = (node: XmlNode) => /^HTTP\/\d+(?:\.\d+)?\s+200(?:\s|$)/i.test(directChildTag(node, "status")?.text.trim() ?? "");
  return multi.children.filter(node => node.localName === "response").map(node => {
    const hrefs = node.children.filter(n => n.localName === "href");
    if (hrefs.length !== 1 || !hrefs[0]?.text.trim() || directChildTag(node, "status") && !success(node)) {
      throw new Error("The CalDAV server could not confirm a requested resource.");
    }
    const properties = node.children.filter(n => n.localName === "propstat" && success(n))
      .flatMap(stat => directChildTag(stat, "prop")?.children ?? []);
    if (new Set(properties.map(field => field.localName)).size !== properties.length) {
      throw new Error("The CalDAV response contained ambiguous properties.");
    }
    return { ...node, children: [...hrefs, ...properties] };
  });
}

function depthZero(secret: DirectAccountSecret, xml: string, address: string) {
  if (secret.app === "icloud-calendar") return parseDavXml(xml);
  const rows = davResponses(secret, xml);
  if (rows.length !== 1 || !rows[0]) throw new Error("The CalDAV server did not identify a single account.");
  const href = directChildTag(rows[0], "href")?.text.trim();
  if (!href || calendarUrl(secret, href, address).replace(/\/$/, "") !== address.replace(/\/$/, "")) {
    throw new Error("The CalDAV server returned an unexpected discovery address.");
  }
  return rows[0];
}

function supportsEvents(node: XmlNode): boolean {
  const type = findFirstTag(node, "resourcetype");
  if (!type || !findFirstTag(type, "calendar")) return false;
  const components = findFirstTag(node, "supported-calendar-component-set");
  return !components?.children.length ||
    findAllTags(components, "comp").some(c => String(c.attrs.name ?? "").toUpperCase() === "VEVENT");
}

/** Both dispatch and authorization derive each lookup from the preceding server response. */
export function* calendarDiscovery(secret: DirectAccountSecret): Generator<CalendarRequest, CalDavCalendar[], string> {
  const custom = secret.app === "caldav-calendar";
  const base = custom ? assertCalDavBase(secret.caldavUrl) : ICLOUD_CALDAV_BASE;
  const principalXml = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop><d:current-user-principal/>${custom ? `<d:resourcetype/><d:displayname/>
    <c:calendar-home-set xmlns:c="urn:ietf:params:xml:ns:caldav"/>
    <c:supported-calendar-component-set xmlns:c="urn:ietf:params:xml:ns:caldav"/>` : ""}</d:prop>
</d:propfind>`;

  const pRes = yield calendarRequest(secret, base, {
    method: "PROPFIND",
    depth: "0",
    contentType: "application/xml; charset=utf-8",
    body: principalXml,
  });
  const service = depthZero(secret, pRes, base);
  if (custom && supportsEvents(service)) {
    return [{ href: base, url: base, name: directChildTag(service, "displayname")?.text.trim() || "Calendar" }];
  }
  const homeNode = custom && directChildTag(service, "calendar-home-set");
  let parent = base;
  let home = homeNode || undefined;
  if (!home) {
    const principal = custom ? directChildTag(service, "current-user-principal") : findFirstTag(service, "current-user-principal") ?? service;
    const href = principal && (custom ? directChildTag : findFirstTag)(principal, "href")?.text.trim();
    if (!href) throw new Error("The calendar server did not return a user principal path.");
    parent = calendarUrl(secret, href, base);
    const homeXml = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><c:calendar-home-set/></d:prop>
</d:propfind>`;

    const hRes = yield calendarRequest(secret, parent, {
      method: "PROPFIND",
      depth: "0",
      contentType: "application/xml; charset=utf-8",
      body: homeXml,
    });
    const principalResult = depthZero(secret, hRes, parent);
    home = custom ? directChildTag(principalResult, "calendar-home-set") : findFirstTag(principalResult, "calendar-home-set") ?? principalResult;
  }
  const homes = home && findAllTags(home, "href").map(node => node.text.trim()).filter(Boolean);
  if (!homes?.length || homes.length > 16) throw new Error("Expected a valid calendar-home-set address.");
  const calendars = new Map<string, CalDavCalendar>();
  for (const href of homes) {
    const homeUrl = calendarUrl(secret, href, parent);
    for (const cal of yield* listHome(secret, homeUrl)) calendars.set(cal.url, cal);
  }
  return [...calendars.values()];
}

function* listHome(secret: DirectAccountSecret, homeUrl: string): Generator<CalendarRequest, CalDavCalendar[], string> {
  const listXml = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:resourcetype/>
    <d:displayname/>
    <c:supported-calendar-component-set/>
  </d:prop>
</d:propfind>`;

  const lRes = yield calendarRequest(secret, homeUrl, {
    method: "PROPFIND",
    depth: "1",
    contentType: "application/xml; charset=utf-8",
    body: listXml,
  });
  const calendars: CalDavCalendar[] = [];
  for (const responseNode of davResponses(secret, lRes)) {
    if (!supportsEvents(responseNode)) continue;
    const href = (directChildTag(responseNode, "href") ?? findFirstTag(responseNode, "href"))?.text.trim() ?? "";
    if (!href || /\/(inbox|outbox|notification)\/?$/i.test(href)) continue;
    const displayName = findFirstTag(responseNode, "displayname")?.text.trim() || "Calendar";
    const url = calendarUrl(secret, href, homeUrl);
    if (url === homeUrl) continue;
    calendars.push({ href, url, name: displayName });
  }
  return calendars;
}

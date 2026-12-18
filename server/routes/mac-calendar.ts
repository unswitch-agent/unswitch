import { Hono, type Context } from "hono";
import { createHash } from "node:crypto";
import type { MacCalendarChoice } from "../../shared/types/connections.ts";
import { getBrokerClient } from "../broker/client.ts";
import { installConnection } from "../connectors/connection-permissions.ts";
import { syncDirectAccountsFromBroker, syncDirectConnections } from "../connectors/direct/index.ts";
import { connectionChanged } from "../engine/run.ts";
import { cookieOf, resolveRequestOrigin, streamSessionValid, verifiedSessionId } from "../security/gate.ts";
import { generation, isResetting, LOCAL_USER, user } from "../store/db.ts";
import { parseJsonObject } from "./validation.ts";

const app = "mac-calendar";
const base = "/connections/mac-calendar";
export const macCalendarRoutes = new Hono();
const current = () => user(LOCAL_USER).connections.find(c => c.app === app);
const session = (c: Context) => verifiedSessionId(c) ?? createHash("sha256").update(cookieOf(c)).digest("hex");
let picker: { owner: string; generation: number; ids: Set<string> } | undefined;

macCalendarRoutes.use(base + "/*", async (c, next) => {
  if (!["/status", "/calendars", "/connect"].some(path => c.req.path.endsWith(base + path))) return next();
  const origin = resolveRequestOrigin(c);
  if (origin.allowed && !origin.isHttps) return next();
  if (c.req.method === "GET") return c.json({ available: false });
  return c.json({ error: "Choose calendars on the Mac running Unswitch." }, 403);
});

macCalendarRoutes.get(base + "/status", async c => {
  const result = await getBrokerClient().call<{ available: boolean }>("direct.macCalendarAvailable");
  return c.json({ available: result.available === true });
});

function failure(c: Context, err: unknown) {
  if (err instanceof Error && err.message.includes("Mac calendar access denied")) {
    return c.json({ error: "Mac calendar access denied." }, c.req.path.endsWith("/connect") ? 409 : 403);
  }
  return c.json({ error: "Check Calendar access on the Mac and choose the calendar again." }, 400);
}

// These POSTs share the connection mutation lock. A paired remote browser cannot open a
// permission prompt. Listing calendar names never grants permission to read their events.
macCalendarRoutes.post(base + "/calendars", async c => {
  const input = await parseJsonObject(c);
  const conn = current();
  if (!input || Object.keys(input).length || !conn || conn.state === "disabled" || isResetting()) return failure(c, null);
  picker = undefined;
  const epoch = generation(LOCAL_USER);
  const owner = session(c);
  try {
    const result = await getBrokerClient().call<{ calendars: MacCalendarChoice[] }>("direct.macCalendars", {}, { signal: c.req.raw.signal });
    if (!await streamSessionValid(c) || generation(LOCAL_USER) !== epoch || isResetting()) return failure(c, null);
    picker = { owner, generation: epoch, ids: new Set(result.calendars.filter(row => row.writable).map(row => row.id)) };
    return c.json(result);
  } catch (err) { return failure(c, err); }
});

macCalendarRoutes.post(base + "/connect", async c => {
  const input = await parseJsonObject(c);
  const selected = picker;
  const conn = current();
  if (!input || !selected || !conn || conn.state === "disabled" || isResetting() || selected.generation !== generation(LOCAL_USER) ||
      selected.owner !== session(c) || Object.keys(input).some(key => key !== "id" && key !== "alias") ||
      typeof input.id !== "string" || !selected.ids.has(input.id) ||
      (input.alias !== undefined && typeof input.alias !== "string")) return failure(c, null);
  picker = undefined;
  const broker = getBrokerClient();
  try {
    const { token } = await broker.call<{ token: string }>("direct.macCalendarVerify", { id: input.id }, { signal: c.req.raw.signal });
    if (!await streamSessionValid(c) || c.req.raw.signal.aborted || generation(LOCAL_USER) !== selected.generation ||
        isResetting() || current() !== conn) return failure(c, null);
    const saved = await broker.call<{ id: string }>("direct.macCalendarActivate", { token, alias: input.alias });
    if (!await syncDirectAccountsFromBroker() || current() !== conn) return failure(c, null);
    if (conn.uninstalled || conn.disconnected || !conn.webProtectionInstalled) installConnection(conn, user(LOCAL_USER));
    syncDirectConnections(LOCAL_USER, app);
    if (conn.state === "ready") connectionChanged(LOCAL_USER, app);
    return c.json({ connection: conn, accountId: saved.id });
  } catch (err) { return failure(c, err); }
});

import { createHash, randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { normalizeRecipientEmail } from "../../shared/mail-address.ts";
import { isRecord } from "../../shared/record.ts";
import { getBrokerClient } from "../broker/client.ts";
import { installConnection } from "../connectors/connection-permissions.ts";
import { syncDirectAccountsFromBroker, syncDirectConnections } from "../connectors/direct/index.ts";
import { createKeyedLock } from "../core/async-lock.ts";
import { connectionChanged } from "../engine/run.ts";
import { cookieOf, resolveRequestOrigin, streamSessionValid, verifiedSessionId } from "../security/gate.ts";
import { generation, isResetting, LOCAL_USER, user } from "../store/db.ts";
import { parseJsonObject } from "./validation.ts";

export const withConnectionLock = createKeyedLock();
const uid = LOCAL_USER;
interface Attempt {
  id: string;
  session: string;
  controller: AbortController;
  generation: number;
  status: "waiting" | "error" | "done";
  /** Why sign-in could not start, when the person can fix it. */
  code?: string;
}

type Provider =
  | { app: "imap-mail"; path: "microsoft"; rpc: "direct.microsoft" }
  | { app: "caldav-calendar"; path: "google"; rpc: "direct.googleCalendar" }
  | { app: "dropbox"; path: "sign-in"; rpc: "direct.dropbox" };

// Keep the binding even when a legacy pairing has no browser ID. Never retain a raw cookie.
const session = (c: Context) => verifiedSessionId(c) ?? createHash("sha256").update(cookieOf(c)).digest("hex");

/** One independent attempt per provider. Only the browser that initiated it can poll or cancel.
 * Start and completion share the account mutation lock, leaving it free during external sign-in. */
export function directSignIn({ app, path, rpc, name, accepts, needsEmail = true, elsewhere = false, explain }: Provider & {
  name: string;
  accepts: (input: Record<string, unknown>) => boolean;
  /** Some providers choose the account on their own page. */
  needsEmail?: boolean;
  /** The provider can show a code to paste, so a paired phone or computer can sign in too. */
  elsewhere?: boolean;
  explain?: (error: unknown) => string | undefined;
}) {
  const routes = new Hono();
  const base = `/connections/${app}/${path}`;
  const connection = () => user(uid).connections.find(c => c.app === app);
  let pending: Attempt | undefined;
  const active = (row: Attempt) => row === pending && !row.controller.signal.aborted && row.generation === generation(uid) && !isResetting();
  const owns = (c: Context, row: Attempt) => row.id === c.req.param("id") && row.session === session(c);

  function cancel() {
    pending?.controller.abort();
    pending = undefined;
  }

  routes.use(base + "/*", async (c, next) => {
    const origin = resolveRequestOrigin(c);
    if (origin.allowed && (elsewhere || !origin.isHttps)) return next();
    if (c.req.method === "GET" && c.req.path.endsWith(base)) return c.json({ available: false });
    return c.json({ error: `Start ${name} sign-in on this computer.` }, 403);
  });

  routes.get(base, async c => {
    const { available } = await getBrokerClient().call<{ available: boolean }>(rpc + "Available");
    return c.json({ available: available === true });
  });

  routes.post(base, async c => {
    const input = await parseJsonObject(c);
    const email = needsEmail ? normalizeRecipientEmail(input?.email) : undefined;
    if (!input || (needsEmail && (!email || email.length > 254)) || !accepts(input) ||
        (input.alias !== undefined && typeof input.alias !== "string")) {
      return c.json({ error: `Check the account for ${name}.` }, 400);
    }
    const conn = connection();
    // An account removed while turned off can be enrolled again. It remains off until explicitly enabled.
    if (!conn || conn.state === "disabled" || isResetting()) {
      return c.json({ error: `${name} sign-in is unavailable.` }, 409);
    }
    cancel();
    const row: Attempt = { id: randomUUID(), session: session(c), generation: generation(uid),
      status: "waiting", controller: new AbortController() };
    pending = row;
    let show!: (url: string | undefined) => void;
    const ready = new Promise<string | undefined>(resolve => { show = resolve; });
    const broker = getBrokerClient();
    void broker.call<{ id: string }>(rpc + "Begin", { ...input, ...(email ? { email } : {}), ...(elsewhere ? { remote: resolveRequestOrigin(c).isHttps } : {}) }, {
      signal: row.controller.signal,
      onEvent: event => {
        if (active(row) && isRecord(event) && typeof event.url === "string") show(event.url);
      },
    }).then(staged => withConnectionLock(app, async () => {
      if (!active(row)) return;
      if (!await streamSessionValid(c) || !active(row)) {
        await broker.call(rpc + "Cancel");
        throw new Error("The browser session expired.");
      }
      await broker.call(rpc + "Activate", { id: staged.id });
      if (!await syncDirectAccountsFromBroker() || !active(row)) throw new Error("Sign-in expired.");
      const current = connection();
      if (!current) throw new Error("The connection is unavailable.");
      if (current.uninstalled || current.disconnected || !current.webProtectionInstalled) installConnection(current, user(uid));
      syncDirectConnections(uid, app);
      if (current.state === "ready") connectionChanged(uid, app);
      row.status = "done";
    })).catch(error => {
      row.status = "error";
      row.code = explain?.(error);
      show(undefined);
    });
    const url = await ready;
    return url && active(row) ? c.json({ id: row.id, url }) : c.json({ error: `Could not start ${name} sign-in.`, ...(row.code ? { code: row.code } : {}) }, 400);
  });

  routes.get(base + "/:id", c => {
    if (!pending || !active(pending) || !owns(c, pending)) return c.json({ status: "error" });
    return c.json({ status: pending.status, ...(pending.status === "done" ? { connection: connection() } : {}) });
  });

  // It can hold a code that opens the account, so never log it.
  if (elsewhere) routes.post(base + "/:id/code", async c => {
    const input = await parseJsonObject(c);
    if (!pending || !active(pending) || !owns(c, pending)) return c.json({ error: `Start ${name} sign-in again.` }, 409);
    const { accepted } = await getBrokerClient().call<{ accepted: boolean }>(rpc + "Code", { code: input?.code });
    return c.json({ accepted: accepted === true });
  });

  routes.delete(base + "/:id", async c => {
    if (pending && owns(c, pending)) {
      cancel();
      await getBrokerClient().call(rpc + "Cancel");
    }
    return c.json({ ok: true });
  });
  return { app, routes, cancel };
}

// Notifications: what the page in Settings shows and does, and the line on which the Mac app waits for them.
import { Hono } from "hono";
import type { NativeAlerts } from "../../shared/alerts.ts";
import { isRecord } from "../../shared/record.ts";
import { alertSeen, awaitNativeOrders, nativeAlerts, openAlert, orderNative, raiseAlert } from "../alerts/index.ts";
import { getBrokerClient } from "../broker/client.ts";
import { resolveRequestOrigin } from "../security/gate.ts";
import { LOCAL_USER } from "../store/db.ts";
import { reply, signed, type LauncherAnswer } from "./launcher-message.ts";

const uid = LOCAL_USER;
export const alertRoutes = new Hono();

/** Only a window on the Mac itself hears about the Mac app. Any other shows its own notifications. */
alertRoutes.get("/alerts", c => {
  c.header("Cache-Control", "no-store");
  return c.json({ native: resolveRequestOrigin(c).isHttps ? "none" : nativeAlerts() } satisfies { native: NativeAlerts });
});
alertRoutes.post("/alerts/test", c => {
  raiseAlert(uid, "test", "/settings");
  return c.json({ ok: true });
});
alertRoutes.post("/alerts/ask", c => c.json({ ok: !resolveRequestOrigin(c).isHttps && orderNative("ask") }));
alertRoutes.post("/alerts/settings", c => c.json({ ok: !resolveRequestOrigin(c).isHttps && orderNative("settings") }));
alertRoutes.post("/alerts/:id/seen", c => {
  alertSeen(c.req.param("id"));
  return c.json({ ok: true });
});

export const alertLauncherRoutes = new Hono();

alertLauncherRoutes.post("/launcher-alerts", async c => {
  const asked = await signed(c);
  if (!asked) return c.json({ error: "Expected signed JSON." }, 400);
  const opened = await getBrokerClient().call<{ ok: true } | Extract<LauncherAnswer, { ok: false }>>("alerts.verify", asked);
  if (!opened.ok) return reply(c, opened);
  let body: unknown;
  try { body = JSON.parse(asked.body); } catch { /* The check below refuses it. */ }
  const state = isRecord(body) ? body.state : undefined;
  if (!isRecord(body) || (state !== "none" && state !== "ask" && state !== "on" && state !== "off")) return c.json({ error: "Unknown state." }, 400);
  if (body.opened !== undefined) openAlert(uid, body.opened);
  const orders = body.opened === undefined ? await awaitNativeOrders(state, c.req.raw.signal, body.answered === true ? 0 : undefined) : { alerts: [] };
  return reply(c, await getBrokerClient().call<LauncherAnswer>("alerts.answer", { nonce: asked.nonce, orders }));
});

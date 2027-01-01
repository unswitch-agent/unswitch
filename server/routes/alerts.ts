// Notifications: what the page in Settings shows and does, and the line on which the Mac app waits for them.
import { Hono } from "hono";
import type { AlertsHere } from "../../shared/alerts.ts";
import { isRecord } from "../../shared/record.ts";
import { alertHeld, alertSeen, awaitNativeOrders, nativeAlerts, openAlert, orderNative, raiseAlert, tellPhones } from "../alerts/index.ts";
import { getBrokerClient } from "../broker/client.ts";
import { commitSignedBrokerAction, resolveRequestOrigin, verifiedSessionId } from "../security/gate.ts";
import { LOCAL_USER } from "../store/db.ts";
import { reply, signed, type LauncherAnswer } from "./launcher-message.ts";

const uid = LOCAL_USER;
export const alertRoutes = new Hono();

/** Only a window on the Mac itself hears about the Mac app. Any other shows its own notifications. */
alertRoutes.get("/alerts", async c => {
  c.header("Cache-Control", "no-store");
  const here = await getBrokerClient().call<Omit<AlertsHere, "native">>("alerts.phone", { session: verifiedSessionId(c) });
  return c.json({ native: resolveRequestOrigin(c).isHttps ? "none" : nativeAlerts(), ...here } satisfies AlertsHere);
});
/** A phone tests its own notifications, and nothing else hears of it. */
alertRoutes.post("/alerts/test", async c => {
  const session = verifiedSessionId(c), told = session ? await tellPhones(uid, "test", "/settings", { session }) : "none";
  if (told === "none") raiseAlert(uid, "test", "/settings");
  return c.json({ ok: told !== "failed" });
});
/** The broker reads the signed request itself and keeps the address with the pairing of this phone. */
alertRoutes.post("/alerts/phone", async c => {
  try {
    await commitSignedBrokerAction(c, true);
    return c.json({ ok: true });
  } catch {
    return c.json({ error: "Could not change the notifications of this device." }, 400);
  }
});
alertRoutes.post("/alerts/ask", c => c.json({ ok: !resolveRequestOrigin(c).isHttps && orderNative("ask") }));
alertRoutes.post("/alerts/settings", c => c.json({ ok: !resolveRequestOrigin(c).isHttps && orderNative("settings") }));
alertRoutes.post("/alerts/:id/seen", c => {
  alertSeen(c.req.param("id"));
  return c.json({ ok: true });
});
/** Speaks only for the device that asks: the Mac itself, or the phone that this session belongs to. */
alertRoutes.post("/alerts/:id/held", c => {
  alertHeld(c.req.param("id"), { mac: !resolveRequestOrigin(c).isHttps, session: verifiedSessionId(c) });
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

// System integration routes (start at login, manual update check and, on Windows, installing the update).

import { Hono } from "hono";
import type { AutostartStatus } from "../../shared/types.ts";
import { getBrokerClient, isBrokerActive } from "../broker/client.ts";
import { autostartStatus } from "../system/autostart.ts";
import { optionalJsonObject, plainError } from "./validation.ts";

export const systemRoutes = new Hono();

systemRoutes.get("/system/autostart", async (c) => {
  if (!isBrokerActive()) return c.json(autostartStatus());
  try {
    return c.json(await getBrokerClient().call<AutostartStatus>("system.autostart"));
  } catch (err) {
    return c.json({ error: plainError(err, "Could not check start at login.") }, 502);
  }
});

/** The broker writes the startup entry, and asks on this computer before turning it on. */
systemRoutes.post("/system/autostart", async (c) => {
  const body = await optionalJsonObject(c);
  if (typeof body?.enabled !== "boolean") return c.json({ error: "Choose whether to start at login." }, 400);
  try {
    return c.json(await getBrokerClient().call<AutostartStatus>("system.setAutostart", { enabled: body.enabled }));
  } catch (err) {
    return c.json({ error: plainError(err, "Could not change start at login.") }, 400);
  }
});

systemRoutes.post("/system/check-update", async (c) => {
  const body = await optionalJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object or empty body." }, 400);
  try {
    const result = await getBrokerClient().call("system.checkUpdate");
    return c.json(result);
  } catch (err) {
    return c.json({ error: plainError(err, "Could not check for updates.") }, 502);
  }
});

/** The broker asks on this computer before the Windows launcher installs anything. */
systemRoutes.post("/system/install-update", async (c) => {
  try {
    return c.json(await getBrokerClient().call("system.installUpdate"));
  } catch (err) {
    return c.json({ error: plainError(err, "Could not install the update.") }, 400);
  }
});

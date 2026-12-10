// System integration routes (read-only macOS Login Item status and manual update check).

import { Hono } from "hono";
import { getBrokerClient } from "../broker/client.ts";
import { autostartStatus } from "../system/autostart.ts";
import { optionalJsonObject, plainError } from "./validation.ts";

export const systemRoutes = new Hono();

systemRoutes.get("/system/autostart", (c) => c.json(autostartStatus()));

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

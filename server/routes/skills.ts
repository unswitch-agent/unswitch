// Skills & plugins catalog routes (declarative SKILL.md skills + code-backed HarnessPlugins).

import { Hono, type Handler } from "hono";
import { getExtensionDetail, setExtensionEnabledAsync } from "../core/plugins.ts";
import { downloadEmbeddingModel } from "../memory/search.ts";
import { LOCAL_USER } from "../store/db.ts";
import { plainError } from "./validation.ts";

const uid = LOCAL_USER;

export const skillRoutes = new Hono();

skillRoutes.get("/plugins/:id", (c) => {
  const item = getExtensionDetail(uid, c.req.param("id"));
  if (!item) return c.json({ error: "Unknown skill or plugin." }, 404);
  return c.json(item);
});

function togglePlugin(enabled: boolean): Handler<{}, "/plugins/:id/install" | "/plugins/:id/remove"> {
  return async c => {
    try {
      const item = await setExtensionEnabledAsync(uid, c.req.param("id"), enabled);
      if (!item) return c.json({ error: "Unknown skill or plugin." }, 404);
      return c.json(item);
    } catch (error) {
      return c.json({ error: plainError(error, "The plugin change could not be completed.") }, 409);
    }
  };
}
skillRoutes.post("/plugins/:id/install", togglePlugin(true));
skillRoutes.post("/plugins/:id/remove", togglePlugin(false));
skillRoutes.post("/skills/semantic-model", (c) => c.json(downloadEmbeddingModel(uid)));

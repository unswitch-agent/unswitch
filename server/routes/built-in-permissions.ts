import { Hono, type Context } from "hono";
import { isBuiltInConnector } from "../../shared/types.ts";
import { LOCAL_USER, user } from "../store/db.ts";
import { webPermissionLabels } from "../store/web-permissions.ts";

export const builtInPermissionRoutes = new Hono();

function committedSettings(c: Context) {
  const error = c.get("webPolicyError");
  if (error) return c.json({ error }, 400);
  if (!c.get("webPolicyCommitted")) return c.json({ error: "The policy owner did not confirm this update." }, 409);
  return c.json(user(LOCAL_USER).settings);
}

builtInPermissionRoutes.delete("/saved", committedSettings);
builtInPermissionRoutes.patch("/:id/permissions", c => isBuiltInConnector(c.req.param("id"))
  ? committedSettings(c) : c.json({ error: "Unknown built-in connector." }, 404));
builtInPermissionRoutes.patch("/web_fetch/policies", committedSettings);

builtInPermissionRoutes.get("/:id/permissions", c => {
  const id = c.req.param("id");
  if (!isBuiltInConnector(id)) return c.json({ error: "Unknown built-in connector." }, 404);
  return c.json(webPermissionLabels(LOCAL_USER, id));
});

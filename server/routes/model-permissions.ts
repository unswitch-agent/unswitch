import { Hono } from "hono";
import { modelPermissionEdit, validModelProvider } from "../../shared/model-consent.ts";
import { commitSignedBrokerAction } from "../security/gate.ts";
import { LOCAL_USER, user } from "../store/db.ts";
import {
  clearModelDisclosureRules,
  modelDisclosureRules,
  setModelDisclosureImages,
  setModelDisclosureRule,
  setModelDisclosureSensitive,
} from "../store/model-context.ts";
import { parseJsonObject } from "./validation.ts";

const uid = LOCAL_USER;
export const modelPermissionRoutes = new Hono();
modelPermissionRoutes.use("/connections/model-context", async (c, next) => {
  const provider = c.req.query("provider");
  if ((provider !== undefined && !validModelProvider.test(provider)) || (c.req.queries("provider")?.length ?? 0) > 1) return c.json({ error: "Invalid provider." }, 400);
  await next();
});
modelPermissionRoutes.get("/connections/model-context", c => c.json(modelDisclosureRules(user(uid), c.req.query("provider"))));
modelPermissionRoutes.put("/connections/model-context", async c => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const edit = modelPermissionEdit(body);
  if (!edit) return c.json({ error: "Choose a valid chat model permission." }, 400);
  const provider = c.req.query("provider");
  await commitSignedBrokerAction(c);
  if (edit.category === "sensitive") return c.json(setModelDisclosureSensitive(uid, edit.policy, provider));
  if (edit.category === "images") return c.json(setModelDisclosureImages(uid, edit.policy, provider));
  if (edit.category === "reset") return c.json(clearModelDisclosureRules(uid, provider));
  return c.json(setModelDisclosureRule(uid, edit.category, edit.policy, provider));
});
modelPermissionRoutes.delete("/connections/model-context", async c => {
  await commitSignedBrokerAction(c);
  return c.json(clearModelDisclosureRules(uid, c.req.query("provider")));
});

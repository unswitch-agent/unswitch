// Apps that people made (/api/plugins/hosted-apps/apps). Removing an app is removing its tile.
import { validateRefresh } from "@unswitch/cards/tiles";
import { type Context, Hono } from "hono";
import { isRecord } from "../../shared/record.ts";
import { refreshSpec } from "../../shared/tiles.ts";
import { AppError, goBack, listApps, pauseApp, pressApp, readApp, viewOf } from "./store.ts";
import { refreshApp } from "./refresh.ts";
import { scheduleApp } from "./schedule.ts";
import { AppsUnavailable } from "./vm.ts";
import { LOCAL_USER } from "../../server/store/db.ts";
import { parseJsonObject } from "../../server/routes/validation.ts";

const uid = LOCAL_USER;
const CODES = { denied: 403, stale: 409, unavailable: 404, invalid: 400 } as const;

export const appRoutes = new Hono();

async function reply(c: Context, work: (body: Record<string, unknown>) => unknown) {
  const body = c.req.method === "GET" ? {} : await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  try { return c.json(await work(body) ?? { ok: true }); } catch (error) {
    if (error instanceof AppError) return c.json({ error: error.message, status: error.status }, CODES[error.status]);
    if (error instanceof AppsUnavailable) return c.json({ error: error.message }, 503);
    throw error;
  }
}

appRoutes.get("/apps", c => reply(c, () => ({ apps: listApps(uid).map(([id, { about, error, paused }]) => ({ id, about, failed: !!error, paused: !!paused })) })));
appRoutes.get("/apps/:id", c => reply(c, () => viewOf(uid, readApp(uid, c.req.param("id")))));
/** Without an action, the app only draws its page again, for example because it is another day. */
appRoutes.post("/apps/:id/press", c => reply(c, ({ action, input }) =>
  pressApp(uid, c.req.param("id"), typeof action === "string" ? { action, ...(isRecord(input) ? { input } : {}) } : undefined)));
/** `byItself` is an open page that looks whether it is time again. */
appRoutes.post("/apps/:id/refresh", c => reply(c, ({ byItself }) => refreshApp(uid, c.req.param("id"), byItself === true)));
appRoutes.post("/apps/:id/back", c => reply(c, ({ at }) => goBack(uid, c.req.param("id"), Number(at))));
/** When it refreshes by itself. Any app can have every choice that a list has. */
appRoutes.put("/apps/:id/schedule", c => reply(c, async ({ refresh }) => {
  let spec: ReturnType<typeof refreshSpec>;
  try { spec = refreshSpec(validateRefresh("list", refresh)); } catch (error) { throw new AppError("invalid", error instanceof Error ? error.message : "Choose when the app refreshes."); }
  await scheduleApp(uid, c.req.param("id"), spec);
  return viewOf(uid, readApp(uid, c.req.param("id")));
}));
appRoutes.put("/apps/:id/paused", c => reply(c, ({ paused }) => pauseApp(uid, c.req.param("id"), paused === true)));

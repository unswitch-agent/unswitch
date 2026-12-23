// Canvas docks (/api/docks). Every change goes through changeDock, the same function the assistant's tools use.
import { Hono, type Context } from "hono";
import type { DockFailure } from "../../shared/docks.ts";
import { changeDock, copyDock, createDock, deleteDock, DockError, listDocks, parseChanges, parseNewPanel, readDock } from "../docks/store.ts";
import { setEditing } from "../docks/editing.ts";
import { LOCAL_USER, user } from "../store/db.ts";
import { parseJsonObject } from "./validation.ts";

const uid = LOCAL_USER;
const CODES = { denied: 403, stale: 409, busy: 409, unavailable: 404, invalid: 400 } as const satisfies Record<DockFailure, number>;

export const dockRoutes = new Hono();

dockRoutes.use("/docks/*", async (c, next) => {
  if (!user(uid).settings.canvas) return c.json({ error: "Turn on Canvas in Settings first." }, 403);
  return next();
});

/** Runs one request and turns a refused change into its reason. Other failures reach the shared handler. */
async function reply(c: Context, work: (body: Record<string, unknown>) => unknown) {
  const body = c.req.method === "GET" || c.req.method === "DELETE" ? {} : await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  try {
    return c.json(work(body) ?? { ok: true });
  } catch (err) {
    if (err instanceof DockError) return c.json({ error: err.message, status: err.status }, CODES[err.status]);
    throw err;
  }
}

const text = (value: unknown) => typeof value === "string" ? value : "";
const project = (value: unknown) => typeof value === "string" ? value : null;

dockRoutes.get("/docks", c => reply(c, () => ({ docks: listDocks(uid) })));
dockRoutes.post("/docks", c => reply(c, body => createDock(uid, {
  name: text(body.name), projectId: project(body.projectId),
  ...(typeof body.chatId === "string" ? { chatId: body.chatId } : {}),
  panels: Array.isArray(body.panels) ? body.panels.map(parseNewPanel) : [],
})));
dockRoutes.get("/docks/:id", c => reply(c, () => readDock(uid, c.req.param("id"))));
dockRoutes.patch("/docks/:id", c => reply(c, body => changeDock(uid, c.req.param("id"), {
  changes: parseChanges(body.changes),
  ...(typeof body.layoutRevision === "number" ? { layoutRevision: body.layoutRevision } : {}),
}, "person").dock));
dockRoutes.post("/docks/:id/copy", c => reply(c, body => copyDock(uid, c.req.param("id"), {
  name: text(body.name), keepLinks: body.keepLinks === true,
  ...("projectId" in body ? { projectId: project(body.projectId) } : {}),
})));
dockRoutes.put("/docks/:id/editing", c => reply(c, body => {
  const { panelId, windowId, active } = body;
  if (typeof panelId !== "string" || typeof windowId !== "string" || windowId.length > 80) throw new DockError("invalid", "Say which panel is being edited.");
  if (!readDock(uid, c.req.param("id")).panels.some(panel => panel.id === panelId)) throw new DockError("unavailable", "That panel no longer exists.");
  setEditing(c.req.param("id"), panelId, windowId, active === true);
}));
dockRoutes.delete("/docks/:id", c => reply(c, () => deleteDock(uid, c.req.param("id"))));

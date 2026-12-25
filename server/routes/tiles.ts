// Saved tiles (/api/tiles). Content for a new tile is read from the app's own files and answers, never taken from the browser.
import { TILE_SIZES, TILE_TYPES, type TileType, validateRefresh } from "@unswitch/cards/tiles";
import { Hono, type Context } from "hono";
import { isRecord } from "../../shared/record.ts";
import { LOCAL_USER, user } from "../store/db.ts";
import { addTab, contentFrom, parseContent, parseSource, placeTile, readTile, saveTile, setItemStatus, TileError } from "../tiles/store.ts";
import { removeTile, rewriteTile, scheduleTile } from "../tiles/schedule.ts";
import { askForTile, updateTileNow } from "../tiles/update.ts";
import { oneOf, parseJsonObject, plainError } from "./validation.ts";

const uid = LOCAL_USER;
const CODES = { denied: 403, stale: 409, unavailable: 404, invalid: 400 } as const;

export const tileRoutes = new Hono();

async function reply(c: Context, work: (body: Record<string, unknown>) => unknown) {
  const body = c.req.method === "DELETE" ? {} : await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  try {
    return c.json(work(body) ?? { ok: true });
  } catch (err) {
    if (err instanceof TileError) return c.json({ error: err.message, status: err.status }, CODES[err.status]);
    return c.json({ error: plainError(err) }, 400);
  }
}

const parseLook = (value: unknown) => {
  const look = oneOf(value, TILE_TYPES);
  if (!look) throw new TileError("invalid", "Choose how the tile looks.");
  return look;
};
const parseRefresh = (type: TileType, value: unknown) => {
  try {
    return validateRefresh(type, value);
  } catch (err) {
    throw new TileError("invalid", err instanceof Error ? err.message : "Choose when the tile is brought up to date.");
  }
};

tileRoutes.post("/tiles", c => reply(c, body => {
  if (typeof body.ask === "string") {
    const look = body.look === undefined ? undefined : parseLook(body.look);
    return askForTile(uid, { ask: body.ask, look, refresh: parseRefresh(look ?? "list", body.refresh) });
  }
  const { content, chat, artifactId } = contentFrom(user(uid), parseSource(body.source));
  const size = oneOf(body.size, TILE_SIZES);
  if (!size) throw new TileError("invalid", "Choose a size.");
  const tile = saveTile(uid, undefined, {
    by: "person", title: typeof body.title === "string" ? body.title : "", content, chat, artifactId: artifactId ?? null,
    ...(typeof body.instructions === "string" ? { instructions: body.instructions } : {}),
  });
  placeTile(uid, tile.id, size);
  return tile;
}));

tileRoutes.patch("/tiles/:id", c => reply(c, body => {
  const id = c.req.param("id");
  const { item, title, instructions, content, revision, tab, look } = body;
  if (isRecord(item)) {
    const status = oneOf(item.status, ["todo", "doing", "done"] as const);
    if (typeof item.id !== "string" || !status) throw new TileError("invalid", "Say which row changed.");
    return setItemStatus(uid, id, item.id, status);
  }
  if (typeof instructions === "string") return rewriteTile(uid, id, instructions);
  const tile = saveTile(uid, id, {
    by: "person",
    ...(typeof title === "string" ? { title } : {}),
    ...(look === undefined ? {} : { look: look === null ? null : parseLook(look) }),
    ...(content === undefined ? {} : { content: parseContent(content) }),
    ...(typeof revision === "number" ? { revision } : {}),
  });
  if (tab === true) addTab(uid, tile.id);
  return tile;
}));
tileRoutes.post("/tiles/:id/update", c => reply(c, () => updateTileNow(uid, c.req.param("id"))));
tileRoutes.put("/tiles/:id/schedule", c => reply(c, body => {
  const { id, look, content } = readTile(user(uid), c.req.param("id"));
  return { schedule: scheduleTile(uid, id, parseRefresh(look ?? content.type, body.refresh)) };
}));
tileRoutes.delete("/tiles/:id", c => reply(c, () => removeTile(uid, c.req.param("id"))));

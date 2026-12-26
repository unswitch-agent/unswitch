// The window's answer to steps the assistant asked for (/api/screen). It is one of a few fixed words and the
// app's own names for the controls on the page, never what anyone wrote there.
import { Hono } from "hono";
import { readScreenReply } from "../../shared/screen.ts";
import { windowAnswered } from "../screen/window.ts";
import { LOCAL_USER } from "../store/db.ts";
import { parseJsonObject } from "./validation.ts";

export const screenRoutes = new Hono();

screenRoutes.post("/screen/:id", async c => {
  const reply = readScreenReply(await parseJsonObject(c));
  if (!reply) return c.json({ error: "Expected an answer from the screen." }, 400);
  return windowAnswered(LOCAL_USER, c.req.param("id"), reply) ? c.json({ ok: true }) : c.json({ error: "Nothing is waiting for this answer." }, 404);
});

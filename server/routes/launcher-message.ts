// What the launcher and the app say to each other. The vault process checks the proof before anything in a message is believed.
import type { Context } from "hono";
import { MAX_HANDED_REQUEST_BYTES } from "../../shared/handed-files.ts";
import { readSmallJson } from "../security/gate.ts";

export type LauncherAnswer = { ok: true; answer: string; proof: string } | { ok: false; status: 400 | 401 | 404; error: string };

export async function signed(c: Context) {
  c.header("Cache-Control", "no-store");
  if ((c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") return undefined;
  const raw = await readSmallJson(c, MAX_HANDED_REQUEST_BYTES) as { nonce?: unknown; proof?: unknown; body?: unknown } | null;
  return typeof raw?.nonce === "string" && typeof raw.proof === "string" ? { nonce: raw.nonce, proof: raw.proof, body: typeof raw.body === "string" ? raw.body : "" } : undefined;
}

export const reply = (c: Context, res: LauncherAnswer) => res.ok ? c.json({ ok: true, answer: res.answer, proof: res.proof }) : c.json({ ok: false, error: res.error }, res.status);

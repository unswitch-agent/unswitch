// Files and folders sent from the file manager of this computer. The launcher hands them over, and a paired window fetches them.
import { type Context, Hono } from "hono";
import type { Handed } from "../../shared/handed-files.ts";
import { MAX_HANDED_REQUEST_BYTES } from "../../shared/handed-files.ts";
import { message } from "../../shared/messages.ts";
import { shownPath } from "../../shared/windows-paths.ts";
import { getBrokerClient } from "../broker/client.ts";
import { skillsInMenus } from "../files/handed.ts";
import { bestGrant } from "../files/paths.ts";
import { readSmallJson, resolveRequestOrigin, verifiedSessionId } from "../security/gate.ts";
import { LOCAL_USER, user } from "../store/db.ts";

const uid = LOCAL_USER;
const gone = () => message(user(uid).settings.locale, "files.gone");

/** Mounted next to the pairing of the launcher. Nothing here is believed before the vault process checked the proof. */
export const handedLauncherRoutes = new Hono();

async function signed(c: Context) {
  c.header("Cache-Control", "no-store");
  if ((c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") return undefined;
  const raw = await readSmallJson(c, MAX_HANDED_REQUEST_BYTES) as { nonce?: unknown; proof?: unknown; body?: unknown } | null;
  return typeof raw?.nonce === "string" && typeof raw.proof === "string" ? { nonce: raw.nonce, proof: raw.proof, body: typeof raw.body === "string" ? raw.body : "" } : undefined;
}
type Answer = { ok: true; answer: string; proof: string } | { ok: false; status: 400 | 401 | 404; error: string };
const reply = (c: Context, res: Answer) => res.ok ? c.json({ ok: true, answer: res.answer, proof: res.proof }) : c.json({ ok: false, error: res.error }, res.status);

handedLauncherRoutes.post("/launcher-files", async c => {
  const asked = await signed(c);
  return asked ? reply(c, await getBrokerClient().call<Answer>("handed.offer", asked)) : c.json({ error: "Expected signed JSON." }, 400);
});

handedLauncherRoutes.post("/launcher-skills", async c => {
  const asked = await signed(c);
  return asked ? reply(c, await getBrokerClient().call<Answer>("handed.skills", { ...asked, skills: skillsInMenus(uid) })) : c.json({ error: "Expected signed JSON." }, 400);
});

export const handedRoutes = new Hono();

/** The Unswitch menu in Finder, for a window on the Mac itself. The person turns it on in System Settings, which this can only open. */
handedRoutes.get("/finder-menu", async c => {
  c.header("Cache-Control", "no-store");
  return c.json({ menu: resolveRequestOrigin(c).isHttps ? null : await getBrokerClient().call<"on" | "off" | null>("handed.finderMenu") });
});

handedRoutes.post("/finder-menu", async c =>
  c.json({ opened: !resolveRequestOrigin(c).isHttps && await getBrokerClient().call<boolean>("mac.openWindow", { destination: "finder-menu" }) }));

handedRoutes.post("/handed/:id", async c => {
  if (resolveRequestOrigin(c).isHttps) return c.json({ error: gone() }, 403);
  const taken = await getBrokerClient().call<Omit<Handed, "folders"> & { folders: { name: string; path: string }[] } | null>("handed.take", { id: c.req.param("id"), session: verifiedSessionId(c) });
  if (!taken) return c.json({ error: gone() }, 404);
  const { folders } = user(uid);
  return c.json({ ...taken, folders: taken.folders.map(({ name, path }) => {
    const grant = bestGrant(folders, path);
    return { name, path: shownPath(path), shared: !!grant && !grant.requiresReauthorization };
  }) } satisfies Handed);
});

handedRoutes.get("/handed/:id/:index", async c => {
  if (resolveRequestOrigin(c).isHttps) return c.json({ error: gone() }, 403);
  const asked = { id: c.req.param("id"), index: Number(c.req.param("index")), session: verifiedSessionId(c) };
  let offset = 0;
  const next = async () => {
    const { b64 } = await getBrokerClient().call<{ b64: string }>("handed.read", { ...asked, offset }, { signal: c.req.raw.signal });
    const part = new Uint8Array(Buffer.from(b64, "base64"));
    offset += part.length;
    return part;
  };
  // A file that is gone gets an answer of its own. Later parts can only end the answer.
  let ready: Uint8Array | undefined;
  try { ready = await next(); } catch { return c.json({ error: gone() }, 404); }
  return c.body(new ReadableStream<Uint8Array>({
    async pull(controller) {
      const part = ready ?? await next();
      ready = undefined;
      if (part.length) controller.enqueue(part); else controller.close();
    },
  }), 200, { "Content-Type": "application/octet-stream" });
});

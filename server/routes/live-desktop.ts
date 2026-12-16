import { Hono, type Context } from "hono";
import { validateSelectedApps } from "../broker/gemini-live-protocol.ts";
import { liveChatProblem } from "../desktop/live-eligibility.ts";
import { liveOwner } from "../desktop/live-owner.ts";
import { liveDesktopController } from "../desktop/live-stream.ts";
import { buildLiveDesktopSnapshot } from "../desktop/live-stream-tools.ts";
import { commitSignedBrokerAction, directLoopbackOnly, verifiedSessionId } from "../security/gate.ts";
import { findChat, LOCAL_USER, user } from "../store/db.ts";
import { parseJsonObject, plainError } from "./validation.ts";

export const liveDesktopRoutes = new Hono<{ Variables: { liveSessionId?: string } }>();
liveDesktopRoutes.use("/live-desktop/*", directLoopbackOnly);
liveDesktopRoutes.use("/chats/:id/live-desktop/*", directLoopbackOnly);

function matchesSession(c: Context, chatId: string, body: Record<string, unknown> | null): boolean {
  return typeof body?.sessionId === "string" && liveDesktopController.ownsSession(chatId, verifiedSessionId(c), body.liveOwner) &&
    liveDesktopController.snapshot(chatId).sessionId === body.sessionId;
}

function stale(c: Context) {
  return c.json({ error: "Live Desktop session changed. Start again on this computer." }, 409);
}

liveDesktopRoutes.get("/live-desktop/status", async (c) => {
  return c.json(await liveDesktopController.status(null));
});

liveDesktopRoutes.get("/live-desktop/apps", async (c) => {
  try {
    const apps = await liveDesktopController.listSelectableApps(null, c.req.raw.signal);
    return c.json({ apps });
  } catch (err) {
    return c.json({ error: plainError(err, "Could not list open desktop apps.") }, 502);
  }
});

liveDesktopRoutes.get("/chats/:id/live-desktop/status", async (c) => {
  const chatId = c.req.param("id");
  return c.json(await liveDesktopController.status(chatId));
});

liveDesktopRoutes.get("/chats/:id/live-desktop/apps", async (c) => {
  const chatId = c.req.param("id");
  try {
    const apps = await liveDesktopController.listSelectableApps(chatId, c.req.raw.signal);
    return c.json({ apps });
  } catch (err) {
    return c.json({ error: plainError(err, "Could not list open desktop apps.") }, 502);
  }
});

liveDesktopRoutes.post("/chats/:id/live-desktop/start", async (c) => {
  const chatId = c.req.param("id");
  if (!findChat(user(LOCAL_USER), chatId)) {
    return c.json({ error: "Chat not found." }, 404);
  }
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Send a JSON object." }, 400);

  const owner = liveOwner(verifiedSessionId(c), body.liveOwner);
  if (!owner) return stale(c);
  const problem = liveChatProblem(chatId);
  if (problem) return c.json({ error: problem }, 409);
  if (body.consentConfirmed !== true) return c.json({ error: "Confirm sharing on this computer." }, 409);
  try {
    const selectedApps = validateSelectedApps(body.selectedApps);
    await commitSignedBrokerAction(c, true);
    const sessionId = c.get("liveSessionId");
    if (!sessionId || owner.signal.aborted) return stale(c);
    const state = await liveDesktopController.start(chatId, {
      consentConfirmed: true,
      selectedApps,
      allowDelegation: body.allowDelegation === true,
      shareResults: body.allowDelegation === true && body.shareResults === true,
    }, { owner, sessionId, signal: c.req.raw.signal });
    if (state.sessionId !== sessionId) return stale(c);
    return c.json({ ok: true, state });
  } catch (err) {
    const msg = plainError(err, "Could not start Live Desktop streaming.");
    const status = /not found/i.test(msg) ? 404 : /turned off|disabled|local-only|consent|select|blocked|confirmed|key|active|expired/i.test(msg) ? 409 : 502;
    return c.json({ error: msg }, status);
  }
});

liveDesktopRoutes.post("/chats/:id/live-desktop/heartbeat", async (c) => {
  const chatId = c.req.param("id");
  const body = await parseJsonObject(c);
  if (!body || !matchesSession(c, chatId, body)) return stale(c);
  if (liveChatProblem(chatId)) {
    await liveDesktopController.stop(chatId, "disabled");
    return stale(c);
  }
  try {
    await commitSignedBrokerAction(c, true);
    return c.get("liveSessionId") === body.sessionId && matchesSession(c, chatId, body) ? c.json({ ok: true }) : stale(c);
  } catch {
    // Expired or revoked browser proofs cannot revive an expired Live session.
    return stale(c);
  }
});

liveDesktopRoutes.post("/chats/:id/live-desktop/audio", async (c) => {
  const chatId = c.req.param("id");
  const body = await parseJsonObject(c);
  if (!matchesSession(c, chatId, body)) return stale(c);
  if (!body || typeof body.sessionId !== "string" || typeof body.mediaGeneration !== "number" || typeof body.dataBase64 !== "string" || !body.dataBase64) {
    return c.json({ error: "Send base64-encoded 16 kHz PCM audio." }, 400);
  }
  try {
    const result = await liveDesktopController.sendAudio(chatId, {
      sessionId: body.sessionId,
      mediaGeneration: body.mediaGeneration,
      dataBase64: body.dataBase64,
      ...(typeof body.mimeType === "string" ? { mimeType: body.mimeType } : {}),
    });
    return c.json(result);
  } catch (err) {
    const message = plainError(err, "Could not forward Live Desktop audio.");
    console.warn(`[live-desktop] audio rejected: ${message}`);
    return c.json({ error: message }, 409);
  }
});

liveDesktopRoutes.post("/chats/:id/live-desktop/hold", async (c) => {
  const body = await parseJsonObject(c);
  if (!matchesSession(c, c.req.param("id"), body)) return stale(c);
  if (!body || typeof body.sessionId !== "string" || typeof body.mediaGeneration !== "number" || typeof body.held !== "boolean" ||
      typeof body.sequence !== "number" || !Number.isSafeInteger(body.sequence) || body.sequence < 1) {
    return c.json({ error: "Invalid Live Desktop speech transition." }, 400);
  }
  return c.json(await liveDesktopController.hold(c.req.param("id"), body.sessionId, body.mediaGeneration, body.held, body.sequence));
});

liveDesktopRoutes.post("/chats/:id/live-desktop/pause", async (c) => {
  const chatId = c.req.param("id");
  const body = await parseJsonObject(c);
  if (!matchesSession(c, chatId, body)) return stale(c);
  const state = await liveDesktopController.pause(
    chatId,
    typeof body?.reason === "string" ? body.reason : "user_paused",
  );
  return state.sessionId === body?.sessionId ? c.json({ ok: true, state }) : stale(c);
});

liveDesktopRoutes.post("/chats/:id/live-desktop/resume", async (c) => {
  const chatId = c.req.param("id");
  const body = await parseJsonObject(c);
  if (!matchesSession(c, chatId, body)) return stale(c);
  try {
    const state = await liveDesktopController.resume(chatId);
    return state.sessionId === body?.sessionId ? c.json({ ok: true, state }) : stale(c);
  } catch (err) {
    return c.json({ error: plainError(err, "Could not resume Live Desktop streaming.") }, 409);
  }
});

liveDesktopRoutes.post("/chats/:id/live-desktop/stop", async (c) => {
  const chatId = c.req.param("id");
  const body = await parseJsonObject(c);
  if (!matchesSession(c, chatId, body)) return stale(c);
  const stopped = await liveDesktopController.stop(
    chatId,
    typeof body?.reason === "string" ? body.reason : "user_stopped",
  );
  return c.json({ ok: true, stopped, state: buildLiveDesktopSnapshot(chatId) });
});

liveDesktopRoutes.post("/chats/:id/live-desktop/approve", async (c) => {
  const chatId = c.req.param("id");
  const body = await parseJsonObject(c);
  if (!matchesSession(c, chatId, body)) return stale(c);
  if (
    !body ||
    typeof body.approvalId !== "string" ||
    body.allowSession !== undefined ||
    (body.decision !== "approve" && body.decision !== "deny") ||
    typeof body.displayedHash !== "string" ||
    (body.via !== "click" && body.via !== "local-voice")
  ) {
    return c.json({ error: "Invalid Live Desktop approval decision." }, 400);
  }
  try {
    const result = liveDesktopController.resolveApproval(chatId, {
      approvalId: body.approvalId,
      decision: body.decision,
      displayedHash: body.displayedHash,
      via: body.via,
    });
    return c.json({ ok: true, ...result });
  } catch (err) {
    return c.json({ error: plainError(err, "Approval request is no longer active.") }, 409);
  }
});

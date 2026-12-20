import { message } from "../../shared/messages.ts";
// Protected routes for viewing, updating, and revoking Composio discovery lookup trust policies.

import { Hono } from "hono";
import {
  DISCLOSURE_POLICIES,
  DISCLOSURE_SCHEDULE_POLICIES,
  type DisclosurePolicy,
  type ScheduledDisclosurePolicy,
} from "../../shared/types.ts";
import { connectSignedIn } from "../connectors/composio/oauth.ts";
import {
  composioDisclosurePolicy,
  composioDisclosureSettings,
  isComposioDisclosureIncrease,
  setComposioDisclosurePolicies,
} from "../connectors/composio/policy.ts";
import { canScheduleConnector } from "../schedules/connectors.ts";
import { LOCAL_USER, user } from "../store/db.ts";
import { parseJsonObject } from "./validation.ts";

export const composioPolicyRoutes = new Hono();

composioPolicyRoutes.get("/policy", (c) => {
  return c.json({
    ...composioDisclosureSettings(LOCAL_USER),
    connected: connectSignedIn(),
  });
});

composioPolicyRoutes.patch("/policy", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const patch: { policy?: DisclosurePolicy; scheduledPolicy?: ScheduledDisclosurePolicy } = {};
  if (body.policy !== undefined) {
    if (typeof body.policy !== "string" || !(DISCLOSURE_POLICIES as readonly string[]).includes(body.policy)) {
      return c.json({ error: 'Choose "ask" or "trust" for Composio lookup permissions.' }, 400);
    }
    patch.policy = body.policy as DisclosurePolicy;
  }
  if (body.scheduledPolicy !== undefined) {
    if (
      typeof body.scheduledPolicy !== "string" ||
      !(DISCLOSURE_SCHEDULE_POLICIES as readonly string[]).includes(body.scheduledPolicy)
    ) {
      return c.json({ error: 'Choose "inherit", "ask", or "trust" for scheduled Composio lookup permissions.' }, 400);
    }
    patch.scheduledPolicy = body.scheduledPolicy as ScheduledDisclosurePolicy;
  }
  if (patch.policy === undefined && patch.scheduledPolicy === undefined) {
    return c.json({ error: "Provide policy or scheduledPolicy." }, 400);
  }
  const connected = connectSignedIn();
  if (isComposioDisclosureIncrease(LOCAL_USER, patch) && !connected) {
    return c.json({ error: message(user(LOCAL_USER).settings.locale, "approval.signIn") }, 409);
  }
  if (patch.scheduledPolicy === "trust" && !canScheduleConnector(user(LOCAL_USER), "composio")) {
    return c.json({ error: "Enable Composio apps and tool discovery in Scheduled task access first." }, 409);
  }
  const next = setComposioDisclosurePolicies(LOCAL_USER, patch);
  return c.json({ ...next, connected, settings: user(LOCAL_USER).settings });
});

composioPolicyRoutes.delete("/policy", (c) => {
  const scope = c.req.query("scope");
  if (scope !== undefined && scope !== "chat" && scope !== "scheduled") {
    return c.json({ error: 'Choose "chat" or "scheduled" for scope.' }, 400);
  }
  const patch: { policy?: DisclosurePolicy; scheduledPolicy?: ScheduledDisclosurePolicy } =
    scope === "chat"
      ? { policy: "ask" }
      : scope === "scheduled"
        ? { scheduledPolicy: composioDisclosurePolicy(LOCAL_USER) === "trust" ? "ask" : "inherit" }
        : { policy: "ask", scheduledPolicy: "inherit" };
  const next = setComposioDisclosurePolicies(LOCAL_USER, patch);
  return c.json({ ...next, connected: connectSignedIn(), settings: user(LOCAL_USER).settings });
});

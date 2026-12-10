import { Hono } from "hono";
import type { ApprovalPart, DecisionBody } from "../../shared/types.ts";
import { installedWebConnectors } from "../../shared/web-policy.ts";
import { applyWebScopeChange, webPolicyEdit } from "../../server/security/web-policy-ops.ts";
import { LOCAL_USER, user } from "../../server/store/db.ts";
import { applyWebCommit } from "../../server/store/web-permissions.ts";
import type { RunSession } from "../../server/engine/session.ts";

let revision = 0;

/** Stand-in for the already authenticated owner in route/component unit tests. The transport suite exercises signatures. */
export function withWebPolicyOwner(routes: Hono, prefix = "/api") {
  const app = new Hono<{ Variables: { webPolicyCommitted: boolean; webPolicyError: string } }>();
  app.use("*", async (c, next) => {
    const state = user(LOCAL_USER);
    const rawBody = await c.req.raw.clone().text();
    const fullPath = prefix + c.req.path;
    const uninstallMatch = c.req.method === "DELETE" && rawBody === "" ? /^\/api\/connections\/([^/]+)\/installation$/.exec(fullPath) : null;
    if (uninstallMatch) {
      const app = uninstallMatch[1];
      const nextRemoved = (state.settings.removedConnectorWebRules ?? []).filter(id => !id.startsWith(app + ":"));
      applyWebCommit(LOCAL_USER, { revision: ++revision, state: { ...state.settings, removedConnectorWebRules: nextRemoved } });
      c.set("webPolicyCommitted", true);
    } else {
      const edit = webPolicyEdit(c.req.method, fullPath, rawBody, state.settings,
        new Set(installedWebConnectors(state.connections).map(conn => conn.app)));
      if (edit?.ok) {
        applyWebCommit(LOCAL_USER, { revision: ++revision, state: { ...state.settings, ...edit.changes }, display: edit.display });
        c.set("webPolicyCommitted", true);
      } else if (edit) c.set("webPolicyError", edit.error);
    }
    await next();
  });
  app.route("/", routes);
  return app;
}

export function decideWebFixture(session: RunSession, decision: DecisionBody) {
  const card = session.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.id === decision.partId);
  const accepted = session.decide(decision);
  const scope = [card?.webPermission, ...(card?.webPermissionAlternatives ?? [])].find(p => p && p.kind === decision.webPermissionKind);
  if (accepted && decision.decision === "approve" && decision.via === "click" && decision.always && card?.canAlways && scope) {
    const settings = session.state.settings;
    const edit = applyWebScopeChange(settings.webPermissions ?? [], scope, true);
    if (edit.ok) applyWebCommit(LOCAL_USER, { revision: ++revision, state: { ...settings, webPermissions: edit.nextScopes },
      display: (scope.kind === "page" || scope.kind === "query") ? { key: scope.kind + ":" + scope.value, text: card.fields[0].value } : undefined });
  }
  return accepted;
}

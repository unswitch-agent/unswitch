import { withWebPolicyOwner } from "./helpers/web-policy-owner.ts";
import { redirectGateway, webContext } from "./helpers/web-redirect.ts";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { connectionRoutes as connectionHandlers } from "../server/routes/connections.ts";
const connectionRoutes = withWebPolicyOwner(connectionHandlers);
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { decideWebDestination } from "../server/security/web-policy.ts";
import { WEB_REQUEST, WEB_TOOLS } from "../server/tools/web.ts";

process.env.NODE_ENV = "test";
beforeEach(() => resetUser(LOCAL_USER));
async function configure(rule: object) {
  const response = await connectionRoutes.request("/connections/built-in/web_fetch/policies", {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ remove: false, ...rule }),
  });
  assert.equal(response.status, 200, await response.text());
}
test("connector denies precede URL grants and run before DNS, including at redirected and encoded shared API paths", async () => {
  const gmail = user().connections.find(c => c.app === "gmail")!;
  gmail.webProtectionInstalled = true;
  for (const host of ["www.googleapis.com", "gmail.googleapis.com"]) await configure({ target: "https://" + host, access: "read", decision: "allow", scope: "site" });
  for (const state of ["ready", "disabled", "needs-setup"] as const) {
    gmail.state = state;
    assert.equal(WEB_REQUEST.review!({ url: "https://GMAIL.GOOGLEAPIS.COM./gmail/v1", method: "GET" }, webContext).outcome, "refuse");
  }
  assert.equal(WEB_REQUEST.review!({ url: "https://www.googleapis.com/%67mail/v1", method: "GET" }, webContext).outcome, "refuse");
  await configure({ app: "gmail", target: "gmail.googleapis.com", remove: true });
  gmail.state = "ready";
  assert.equal(decideWebDestination(LOCAL_USER, "https://gmail.googleapis.com/mail", "GET").decision, "allow");
  assert.equal(decideWebDestination(LOCAL_USER, "https://www.googleapis.com/gmail", "GET").decision, "deny");
  await configure({ target: "https://gmail.googleapis.com/mail", scope: "url", access: "read", decision: "deny" });
  assert.equal(decideWebDestination(LOCAL_USER, "https://gmail.googleapis.com/mail", "GET").decision, "deny");
});
test("generic HTTP requests always require one-time review while web_fetch honors read allow policies", async () => {
  const url = "https://example.org/post";
  const ctx = { userId: LOCAL_USER, chatId: "fixture", chatTitle: "Fixture", projectId: null, memoryAllowed: false };
  const webFetch = WEB_TOOLS.find(t => t.name === "web_fetch")!;
  await configure({ target: url, scope: "url", access: "read", decision: "allow" });
  assert.equal(webFetch.review!({ url }, ctx).outcome, "allow");
  assert.equal(decideWebDestination(LOCAL_USER, url, "POST").decision, "review");
  const args = { url, method: "POST", body: "exact payload", headers: { "content-type": "text/plain" } };
  const review = WEB_REQUEST.review!(args, ctx);
  assert.equal(review.outcome, "ask");
  if (review.outcome === "ask") {
    assert.equal(review.request.noAlways, true);
    assert.deepEqual(JSON.parse(review.request.details!), args);
  }
  await configure({ target: url, scope: "url", access: "write", decision: "allow" });
  assert.equal(decideWebDestination(LOCAL_USER, url, "POST").decision, "allow");
  // web_request is always one-time consent even when a write policy rule exists.
  const writeReview = WEB_REQUEST.review!(args, ctx);
  assert.equal(writeReview.outcome, "ask");
  if (writeReview.outcome === "ask") assert.equal(writeReview.request.noAlways, true);
  assert.equal(WEB_REQUEST.review!(args, { ...ctx, privateDataRead: true }).outcome, "ask");
  const gw = redirectGateway("/different");
  try {
    await assert.rejects(async () => WEB_REQUEST.run(args, webContext), /review/);
    assert.deepEqual(gw.urls, [url]);
  } finally { gw.close(); }
});

test("a local uninstall removes only this connector's rules and survives hosted account refresh", async () => {
  const { applyConnectionStates } = await import("../server/connectors/composio/status.ts");
  const gmail = user().connections.find(c => c.app === "gmail")!;
  const calendar = user().connections.find(c => c.app === "google-calendar")!;
  gmail.webProtectionInstalled = calendar.webProtectionInstalled = true;
  await configure({ target: "https://gmail.googleapis.com", scope: "site", access: "read", decision: "allow" });
  await configure({ app: "gmail", target: "mail.google.com", remove: true });
  assert.equal((await connectionRoutes.request("/connections/gmail/installation", { method: "DELETE" })).status, 200);
  applyConnectionStates(LOCAL_USER, { gmail: { connected: true, connected_accounts: [{ id: "ca_fixture", status: "ACTIVE", label: "fixture" }] } });
  assert.equal(gmail.state, "needs-setup");
  assert.equal(gmail.uninstalled, true);
  assert.equal(decideWebDestination(LOCAL_USER, "https://gmail.googleapis.com/api", "GET").decision, "allow");
  assert.equal(decideWebDestination(LOCAL_USER, "https://www.googleapis.com/batch", "GET").decision, "deny");
  assert.ok(!user().settings.removedConnectorWebRules?.includes("gmail:mail.google.com"));
  const reconnect = await connectionRoutes.request("/connections/gmail/connect", { method: "POST", body: "{}" });
  assert.equal(reconnect.status, 409, "fresh fixtures require provider sign-in after installation");
  assert.equal(gmail.uninstalled, true);
  assert.notEqual(decideWebDestination(LOCAL_USER, "https://mail.google.com", "GET").decision, "deny");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import type { DisclosureTrustTarget } from "../shared/types.ts";
import type { Review } from "../server/core/tools.ts";
import { resolveSingleUntrustedTarget, restrictDisclosureTrust } from "../server/disclosure/targets.ts";

test("trust resolution accepts several accounts for one service and rejects unknown, mixed or already trusted services", () => {
  const services = {
    connections: [{ app: "gmail", name: "Gmail" }, { app: "slack", name: "Slack", disclosurePolicy: "trust" }],
    otherApps: [{ id: "fixture", name: "Fixture" }, { id: "second", name: "Second" }],
  } as const;
  const resolve = (...destinations: string[]) => resolveSingleUntrustedTarget(services, destinations);
  assert.deepEqual(resolve("gmail:primary", "gmail:secondary/mailbox/support"), { kind: "connection", app: "gmail", label: "Gmail" });
  assert.deepEqual(resolve("other:fixture:primary", "other:fixture/secondary"), { kind: "other-app", id: "fixture", label: "Fixture" });
  assert.equal(resolve(), undefined);
  assert.equal(resolve("other:missing"), undefined);
  assert.equal(resolve("gmail:primary", "other:fixture"), undefined);
  assert.equal(resolve("other:fixture", "other:second"), undefined);
  assert.equal(resolve("slack"), undefined);
});

test("a trust offer becomes a one-time review whenever a flagged destination falls outside its scope", () => {
  const cases: [DisclosureTrustTarget, string, string][] = [
    [{ kind: "connection", app: "gmail", label: "Gmail" }, "gmail:primary/mailbox/support", "gmail-extra"],
    [{ kind: "other-app", id: "fixture", label: "Fixture" }, "other:fixture:primary", "other:fixture_extra"],
    [{ kind: "mcp", serverId: "fixture", label: "Fixture" }, "mcp:fixture", "mcp:second"],
    [{ kind: "plugin", pluginId: "fixture", label: "Fixture" }, "fixture:service", "fixture-extra:service"],
    [{ kind: "web", connector: "web_fetch", label: "Web" }, "web:example.test", "webhook"],
    [{ kind: "composio", label: "Composio" }, "composio", "composio:other"],
  ];
  for (const [target, covered, outside] of cases) {
    const review: Review = { outcome: "ask", request: {
      title: "Send?", kind: "send", fields: [], noAlways: false, disclosureTrustTarget: target,
    } };
    assert.equal(restrictDisclosureTrust(review, new Set([covered])), review);
    const restricted = restrictDisclosureTrust(review, new Set([covered, outside]));
    assert.ok(restricted.outcome === "ask");
    assert.equal(restricted.request.noAlways, true);
    assert.equal(restricted.request.oneTimeReason, "high-risk-disclosure");
    assert.equal(restricted.request.disclosureTrustTarget, undefined);
    assert.equal(review.request.disclosureTrustTarget, target);
  }
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isScheduledCapabilityLocked, PLUGIN_CAPABILITY_META } from "../shared/capabilities.ts";
import { CHAT_READ_PLUGINS, DISCLOSURE_TRUST_OWNERS, LOOKUP_DISCLOSURE_PLUGINS, PLUGIN_READ_POLICIES } from "../shared/consent-registry.ts";
import { scheduledConnectorEnabled, scheduledPermission } from "../shared/scheduled-connectors.ts";

describe("ClawCall scheduling lock & consent registry wiring", () => {
  it("locks ClawCall off in scheduled tasks", () => {
    assert.equal(PLUGIN_CAPABILITY_META.clawcall.lockedOffScheduled, true);
    assert.equal(PLUGIN_CAPABILITY_META.clawcall.defaultScheduled, false);
    assert.equal(isScheduledCapabilityLocked("clawcall"), true);
    assert.equal(scheduledPermission("clawcall"), "locked");
    assert.equal(scheduledConnectorEnabled({ clawcall: true }, "clawcall"), false);
  });

  it("registers ClawCall in canonical chat-policy read & disclosure registries", () => {
    assert.deepEqual(PLUGIN_READ_POLICIES.clawcall, ["readPolicy"]);
    assert.ok(CHAT_READ_PLUGINS.includes("clawcall"));
    assert.ok(LOOKUP_DISCLOSURE_PLUGINS.includes("clawcall"));
    assert.deepEqual(DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints.clawcall, [
      "DELETE",
      "/plugins/clawcall/disclosure",
    ]);
  });
});

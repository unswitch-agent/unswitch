import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isScheduledCapabilityLocked, PLUGIN_CAPABILITY_META } from "../shared/capabilities.ts";
import { CHAT_READ_PLUGINS, DISCLOSURE_TRUST_OWNERS, LOOKUP_DISCLOSURE_PLUGINS, PLUGIN_READ_POLICIES } from "../shared/consent-registry.ts";
import { scheduledConnectorEnabled, scheduledPermission } from "../shared/scheduled-connectors.ts";

describe("Telebee scheduling lock & consent registry wiring", () => {
  it("locks Telebee off in scheduled tasks", () => {
    assert.equal(PLUGIN_CAPABILITY_META.telebee.lockedOffScheduled, true);
    assert.equal(PLUGIN_CAPABILITY_META.telebee.defaultScheduled, false);
    assert.equal(isScheduledCapabilityLocked("telebee"), true);
    assert.equal(scheduledPermission("telebee"), "locked");
    assert.equal(scheduledConnectorEnabled({ telebee: true }, "telebee"), false);
  });

  it("registers Telebee in canonical chat-policy read & disclosure registries", () => {
    assert.deepEqual(PLUGIN_READ_POLICIES.telebee, ["readPolicy"]);
    assert.ok(CHAT_READ_PLUGINS.includes("telebee"));
    assert.ok(LOOKUP_DISCLOSURE_PLUGINS.includes("telebee"));
    assert.deepEqual(DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints.telebee, [
      "DELETE",
      "/plugins/telebee/disclosure",
    ]);
  });
});

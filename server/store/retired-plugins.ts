// Upgrade-only identifiers. Old chats keep their private tool provenance, but
// neither settings nor saved permissions can enable a retired integration.
export const RETIRED_PLUGIN_IDS = ["uber", "signal", "clawcall"] as const;
export const RETIRED_PLUGIN_BLOBS = ["uber:profile", "signal:device", "clawcall:auth", "clawcall:inbound-state"] as const;

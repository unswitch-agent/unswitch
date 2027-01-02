import { rmSync } from "node:fs";
import { join } from "node:path";
import { scrubLogMessage } from "./private.ts";

// Upgrade-only identifiers. Old chats keep their private tool provenance, but
// neither settings nor saved permissions can enable a retired integration.
export const RETIRED_PLUGIN_IDS = ["uber", "signal", "clawcall", "next-clicks"] as const;
export const RETIRED_PLUGIN_BLOBS = ["uber:profile", "signal:device", "clawcall:auth", "clawcall:inbound-state"] as const;

/** What the next-clicks experiment of v0.1.34 left in the data folder: recorded clicks and a model of 1.6 GB. */
const RETIRED_DATA = ["fastforward/next-clicks", "models/sathiskumarjothi0/Beveridge-Large-C", "models/next-clicks-ready.json"];

export function removeRetiredPluginData(dataDir: string): void {
  for (const path of RETIRED_DATA) {
    try {
      rmSync(join(dataDir, path), { recursive: true, force: true });
    } catch (err) {
      console.warn("[storage] data of a removed feature could not be deleted:", scrubLogMessage(err));
    }
  }
}

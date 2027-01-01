// Next-click hints, an experiment: see README.md. The macOS half is plugins/fastforward/native/NextClicks.swift.

import { Hono } from "hono";
import { getBrokerClient } from "../../server/broker/client.ts";
import type { HostCapabilities } from "../../server/broker/host-permissions.ts";
import { type BuiltInHarnessPlugin, commitPluginSettings, hasActiveExtension } from "../../server/core/plugins.ts";
import { optionalJsonObject, plainError } from "../../server/routes/validation.ts";
import { LOCAL_USER, user } from "../../server/store/db.ts";
import { forgetClicks, keepClick, recordedClicks, saveClicks } from "../../server/store/next-clicks.ts";
import { scrubLogMessage } from "../../server/store/private.ts";
import { observerBridge } from "../fastforward/observer-bridge.ts";
import { setHostCapabilities } from "../fastforward/settings.ts";
import { Hints } from "./hints.ts";
import { NEXT_CLICKS_MANIFEST } from "./manifest.ts";
import { modelOnDisk, modelReady, modelStatus, prepareModel, rankWithModel, removeModel, stopModel } from "./model-host.ts";
import { stats } from "./rank.ts";
import type { NextClicksStatus } from "./status.ts";

const ID = NEXT_CLICKS_MANIFEST.id;
const supported = process.platform === "darwin";

let hints: Hints | null = null;

const saved = () => {
  const bucket = user(LOCAL_USER).pluginSettings[ID];
  return { record: bucket?.record === true, hints: bucket?.hints === true };
};
const save = (next: { record?: boolean; hints?: boolean }) => commitPluginSettings(LOCAL_USER, ID, next, {}, { invalidate: false });

/** The host confirms this in a window of its own before it allows it. */
async function allowClicks(clicks?: boolean): Promise<boolean> {
  const now = await getBrokerClient().call<HostCapabilities>("permissions.capabilities", clicks === undefined ? {} : { observer: { clicks } });
  setHostCapabilities(now);
  return now.observer?.clicks === true;
}

async function start(): Promise<void> {
  const active = new Hints({ clicks: recordedClicks(), keep: keepClick, show: (screen, picks) => observerBridge.showNextClicks(screen, picks),
    model: () => {
      if (modelReady()) return rankWithModel;
      if (modelOnDisk() && modelStatus().stage === "idle") void prepareModel();
      return null;
    } });
  hints = active;
  await observerBridge.setNextClicks({ hints: saved().hints, onEvent: event => { if (hints === active) active.onEvent(event); } });
}

async function stop(): Promise<void> {
  hints = null;
  stopModel();
  try { saveClicks(); } finally { await observerBridge.setNextClicks(null); }
}

async function status(): Promise<NextClicksStatus> {
  const record = supported && hints !== null && await allowClicks();
  const mac = record ? await observerBridge.permissions() : null;
  return { supported, record, hints: saved().hints, permitted: !mac || (mac.accessibility && mac.inputMonitoring), model: modelStatus(), stats: stats(recordedClicks()) };
}

export const nextClicksPlugin: BuiltInHarnessPlugin = {
  manifest: NEXT_CLICKS_MANIFEST,
  instructions: () => "",

  routes: () => new Hono()
    .get("/status", async c => c.json(await status()))
    .post("/settings", async c => {
      const body = await optionalJsonObject(c);
      if (!body || Object.entries(body).some(([key, value]) => !["record", "hints"].includes(key) || typeof value !== "boolean")) return c.json({ error: "Send record or hints as true or false." }, 400);
      if (!supported) return c.json({ error: "Next-click hints need a Mac." }, 409);
      if (body.record === false) {
        save({ record: false });
        await stop();
        await allowClicks(false);
      } else if (body.record === true) {
        try {
          if (!await allowClicks(true)) return c.json({ error: "Permission was declined." }, 403);
        } catch (err) {
          return c.json({ error: plainError(err, "Permission was declined.") }, 403);
        }
        // It may have been turned off while the host was asking.
        if (!hasActiveExtension(LOCAL_USER, ID)) {
          await allowClicks(false);
          return c.json({ error: "Next-click hints are off." }, 409);
        }
        save({ record: true });
      }
      if (typeof body.hints === "boolean") save({ hints: body.hints });
      if (saved().record && await allowClicks()) await start();
      return c.json(await status());
    })
    .post("/permissions", async c => {
      await observerBridge.requestPermissions(["accessibility", "input-monitoring"]);
      return c.json(await status());
    })
    .post("/model", async c => {
      void prepareModel();
      return c.json(await status());
    })
    .delete("/model", async c => {
      await removeModel();
      return c.json(await status());
    })
    .delete("/clicks", async c => {
      forgetClicks();
      if (hints) await start();
      return c.json(await status());
    }),

  onStart: async () => {
    if (supported && saved().record && await allowClicks()) await start();
  },

  // Recording always has to be turned on again by hand, also after the experiments were hidden for a while.
  onToggle: async (_ctx, enabled) => {
    if (enabled) return;
    if (saved().record) save({ record: false });
    try { await stop(); } finally { if (supported) await allowClicks(false); }
  },

  onReset: async () => {
    forgetClicks();
    await stop().catch(err => console.warn("[next-clicks] did not stop cleanly:", scrubLogMessage(err)));
  },
};

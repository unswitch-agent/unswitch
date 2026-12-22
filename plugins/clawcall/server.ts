import { Hono } from "hono";
import { getBrokerClient, withProviderDispatch } from "../../server/broker/client.ts";
import { validateClawCallRequest } from "../../server/connectors/clawcall-operations.ts";
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import { optionalJsonObject, parseJsonObject } from "../../server/routes/validation.ts";
import { LOCAL_USER as uid } from "../../server/store/db.ts";
import { ClawCallInboundMonitor } from "./inbound-chat.ts";
import { CLAWCALL_MANIFEST, clawcallInstructions } from "./manifest.ts";
import {
  cancelSignIn,
  currentBrokerStatus,
  currentEnrollment,
  currentOutboundSettings,
  disconnect,
  restoreConnection,
  saveApiKey,
  setDisclosurePolicy,
  setInboundSettings,
  setOutboundSettings,
  setPolicy,
  startSignIn,
  status,
  syncEntitlementFromSettings,
  verifyConnection,
} from "./settings.ts";
import { buildClawCallTools } from "./tools.ts";

const monitor = new ClawCallInboundMonitor(uid);

async function runSettingsBrokerCall(name: string, args: Record<string, unknown>): Promise<unknown> {
  const enrollment = await verifyConnection();
  if (!enrollment) throw new Error("Connect ClawCall first.");
  const req = validateClawCallRequest(name, args);
  return withProviderDispatch(
    () => { if (currentEnrollment() !== enrollment) throw new Error("ClawCall disconnected."); },
    undefined,
    () => getBrokerClient().call<unknown>("clawcall.callTool", { ...req, enrollment }),
  );
}

export const clawcallServerPlugin: BuiltInHarnessPlugin = {
  manifest: CLAWCALL_MANIFEST,
  needsSetup: () => !currentEnrollment(),
  instructions: () =>
    clawcallInstructions(
      Boolean(currentEnrollment()),
      currentBrokerStatus()?.inboundCapable === true,
      currentEnrollment() ? currentOutboundSettings() : undefined,
    ),
  tools: (ctx) => buildClawCallTools(ctx.locale),
  onBrokerReady: async () => {
    monitor.stop();
    await restoreConnection();
    monitor.start();
  },
  onStart: () => {
    monitor.start();
  },
  onToggle: async (_ctx, enabled) => {
    if (!enabled) {
      monitor.stop();
      await disconnect();
    } else {
      monitor.start();
    }
  },
  onReset: async () => {
    monitor.stop();
    await disconnect();
  },
  routes: () => {
    const router = new Hono();

    router.get("/status", async (c) => {
      await verifyConnection();
      return c.json(await status(true));
    });

    router.post("/oauth/start", async (c) => {
      try {
        const authorizeUrl = await startSignIn((await optionalJsonObject(c))?.again === true);
        c.header("Cache-Control", "no-store");
        return c.json({ authorizeUrl });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "ClawCall sign-in could not start." }, 409);
      }
    });

    router.delete("/oauth/pending", async (c) => {
      cancelSignIn();
      return c.json(await status(true));
    });

    router.post("/api-key", async (c) => {
      const body = await parseJsonObject(c);
      const apiKey = typeof body?.apiKey === "string" ? body.apiKey : "";
      if (!apiKey.trim()) return c.json({ error: "Enter a ClawCall API key." }, 400);
      try {
        await saveApiKey(apiKey);
        monitor.start();
        return c.json(await status(true));
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Could not verify the ClawCall API key." }, 400);
      }
    });

    router.delete("/connection", async (c) => {
      monitor.stop();
      await disconnect();
      return c.json(await status(false));
    });

    router.patch("/permissions", async (c) => {
      const body = await optionalJsonObject(c);
      const { readVersion, readPolicy, disclosurePolicy } = body ?? {};
      if (disclosurePolicy === "ask" || disclosurePolicy === "trust") {
        if (!await setDisclosurePolicy(disclosurePolicy, readVersion)) {
          return c.json({ error: "Refresh ClawCall and try again." }, 409);
        }
        return c.json(await status(true));
      }
      if (readPolicy !== "each" && readPolicy !== "chat" && readPolicy !== "allow") {
        return c.json({ error: "Choose a valid ClawCall read permission." }, 400);
      }
      if (!setPolicy(readPolicy, readVersion)) {
        return c.json({ error: "Refresh ClawCall and try again." }, 409);
      }
      return c.json(await status(true));
    });

    router.patch("/inbound", async (c) => {
      const body = await parseJsonObject(c);
      if (!body) return c.json({ error: "Invalid inbound settings." }, 400);
      if (!currentEnrollment()) return c.json({ error: "Connect ClawCall first." }, 409);
      setInboundSettings(body);
      monitor.start();
      return c.json(await status(true));
    });

    router.patch("/outbound", async (c) => {
      const body = await parseJsonObject(c);
      if (!body) return c.json({ error: "Invalid outbound settings." }, 400);
      if (!currentEnrollment()) return c.json({ error: "Connect ClawCall first." }, 409);
      setOutboundSettings(body);
      return c.json(await status(true));
    });

    router.get("/preferences", async (c) => {
      try {
        const prefs = await runSettingsBrokerCall("get_call_settings", {});
        syncEntitlementFromSettings(prefs);
        return c.json(prefs);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Could not load ClawCall preferences." }, 400);
      }
    });

    router.patch("/preferences", async (c) => {
      const body = await parseJsonObject(c);
      if (!body) return c.json({ error: "Invalid preferences payload." }, 400);
      try {
        const prefs = await runSettingsBrokerCall("update_call_settings", body);
        return c.json(prefs);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Could not update ClawCall preferences." }, 400);
      }
    });

    router.get("/groups", async (c) => {
      try {
        const groups = await runSettingsBrokerCall("list_groups", {});
        return c.json(groups);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Could not load contact groups." }, 400);
      }
    });

    router.post("/groups", async (c) => {
      const body = await parseJsonObject(c);
      if (!body) return c.json({ error: "Invalid contact group payload." }, 400);
      try {
        const saved = await runSettingsBrokerCall("save_group", body);
        return c.json(saved);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Could not save contact group." }, 400);
      }
    });

    router.patch("/groups/:id", async (c) => {
      const body = await parseJsonObject(c);
      if (!body) return c.json({ error: "Invalid contact group payload." }, 400);
      try {
        const saved = await runSettingsBrokerCall("save_group", { ...body, id: c.req.param("id") });
        return c.json(saved);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Could not save contact group." }, 400);
      }
    });

    router.delete("/groups/:id", async (c) => {
      try {
        const res = await runSettingsBrokerCall("delete_group", { group_id: c.req.param("id") });
        return c.json(res);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Could not delete contact group." }, 400);
      }
    });

    return router;
  },
};

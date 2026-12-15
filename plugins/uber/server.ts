import { Hono } from "hono";
import { translator } from "../../shared/messages.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import { isUberProfile } from "../../shared/uber.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import { reviewPluginRead } from "../../server/connectors/plugin-consent.ts";
import { uberArgs, uberParameters } from "../../server/connectors/uber-operations.ts";
import type { RideResult } from "../../server/connectors/uber-review.ts";
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import type { Review, ToolContext, ToolSpec } from "../../server/core/tools.ts";
import { optionalJsonObject } from "../../server/routes/validation.ts";
import { wrapUntrusted } from "../../server/security/untrusted-text.ts";
import { actionTools, rememberPreview, targetIdentity } from "./actions.ts";
import { UBER_MANIFEST } from "./manifest.ts";
import { connect, currentConnection, disconnect, dispatchPolicyKey, prepare, restoreConnection, retrySetup, setPolicy, status, verifyConnection } from "./settings.ts";

const reads = {
  estimate: {
    name: "uber_estimate", label: "connector.uber.estimate",
    description: "Compare on-demand Uber fares, available products and pickup times. Resolves both places. Does not book.",
  },
  status: {
    name: "uber_status", label: "connector.uber.status",
    description: "Check current Uber ride status, including driver and vehicle if assigned.",
  },
  preview: {
    name: "uber_preview", label: "connector.uber.preview",
    description: "Get a fresh quote for one specific ride. For a booking, immediately call uber_book with its previewId for approval.",
  },
  cancelPreview: {
    name: "uber_cancel_preview", label: "connector.uber.cancelPreview",
    description: "Review the active trip for cancellation. Immediately call uber_cancel with its previewId for approval.",
  },
} as const;
type Read = keyof typeof reads;

function reviewRead(op: Read, raw: unknown, locale: string, ctx: ToolContext): Review {
  const t = translator(locale);
  const active = currentConnection();
  if (!active || active.enrollment !== ctx.reviewedTarget) return { outcome: "refuse", reason: t("connector.uber.setup") };
  let args;
  try { args = uberArgs(op, raw); }
  catch { return { outcome: "refuse", retryable: true, reason: t("connector.uber.invalid") }; }
  const labels = {
    from: "connector.uber.from", to: "connector.uber.to", product: "connector.uber.ride",
    payment: "connector.uber.payment", maxFare: "connector.uber.maxFare",
  } as const;
  return reviewPluginRead(ctx, "uber", {
    title: t("connector.read.allowOnce", { app: "Uber" }),
    account: active.label,
    fields: [
      { label: t("connector.uber.operation"), value: t(reads[op].label), source: "server" },
      ...Object.entries(args).map(([key, value]) => ({
        label: t(labels[key as keyof typeof labels]), value: String(value), source: "argument" as const,
      })),
      { label: t("connector.read.permission"), value: t("connector.uber.disclosure"), source: "server" },
    ],
    ...jsonDetails({ operation: reads[op].name, arguments: args }),
  });
}

function readTool(op: Read, locale: string): ToolSpec {
  const t = translator(locale);
  const label = t(reads[op].label);
  return {
    name: reads[op].name, label, description: reads[op].description, app: "uber", parameters: uberParameters[op],
    readsPrivateData: true, readsUntrustedExternal: true, live: true, targetIdentity, dispatchPolicyKey,
    running: () => label,
    review: (args, ctx) => reviewRead(op, args, locale, ctx),
    run: async (raw, ctx, signal) => {
      const active = currentConnection();
      if (ctx.scheduled || !active || ctx.reviewedTarget !== active.enrollment) throw new Error(t("connector.uber.setup"));
      const args = uberArgs(op, raw);
      try {
        const { result, review } = await getBrokerClient().call<RideResult>("uber.call", {
          op, args, chat: ctx.chatId, enrollment: active.enrollment, locale,
        }, { signal });
        if (review) rememberPreview(ctx, active.enrollment, review);
        return { text: wrapUntrusted("uber", JSON.stringify(result), "Uber"), summary: label };
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        throw new Error(t(message.includes("Uber: ride-access") ? "connector.uber.rideAccess" :
          message.includes("Uber: auth") ? "connector.uber.setup" :
          message.includes("Uber: blocked") ? "connector.uber.blocked" : "connector.uber.failed"));
      }
    },
  };
}

export const uberPlugin: BuiltInHarnessPlugin = {
  manifest: UBER_MANIFEST,
  needsSetup: () => !currentConnection(),
  instructions: () => currentConnection() ? [
    "For on-demand personal rides only. No reservations, extra stops, business profiles or scheduled tasks. Never ask for login codes or credentials.",
    "Use uber_estimate for prices and ride choices. Clarify ambiguous pickup, destination or product. Never invent a location. Honor the user's payment and fare limit.",
    "Only when asked to book, use uber_preview then uber_book with the returned previewId in this same turn. The app asks for final approval. A preview alone never books.",
    "For an explicit cancellation use uber_cancel_preview then uber_cancel in the same turn. Warn about potential fees.",
    "Never submit again after a denial, timeout or unclear result. Check uber_status or ask the rider to check Uber. A request does not mean a driver has accepted.",
  ].join("\n") : "Ask the user to add Uber under Skills & Plugins, then choose Sign in with Uber on the host. Setup is automatic. Never suggest terminal commands or ask for credentials, cookies or codes.",
  tools: ctx => [...Object.keys(reads).map(op => readTool(op as Read, ctx.locale)), ...actionTools(ctx.locale)],
  onBrokerReady: restoreConnection,
  onStart: () => { if (!currentConnection()) prepare(); },
  onToggle: async (_ctx, enabled) => { if (enabled) prepare(); else await disconnect(); },
  onReset: disconnect,
  routes: () => {
    const router = new Hono();
    router.get("/status", async c => {
      await verifyConnection();
      return c.json(status());
    });
    router.post("/setup", async c => {
      const body = await optionalJsonObject(c);
      if (!body || Object.keys(body).length) return c.json({ error: "Invalid Uber setup request.", code: "invalid" }, 400);
      if (!await retrySetup()) return c.json({ error: "Uber setup is unavailable.", code: "failed" }, 409);
      return c.json(status());
    });
    router.post("/connection", async c => {
      const body = await optionalJsonObject(c);
      const profile = body && isUberProfile(body.profile) ? body.profile : undefined;
      if (!body || Object.keys(body).length !== 1 || (!profile && body.mode !== "signin")) {
        return c.json({ error: "Invalid Uber sign-in request.", code: "invalid" }, 400);
      }
      try {
        if (await connect(c, profile)) return c.json(status());
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        const code = message.includes("Uber: auth") ? "auth" : message.includes("Uber: unavailable") ? "unavailable" : "failed";
        return c.json({ error: "Could not verify the Uber account.", code }, 409);
      }
      return c.json({ error: "Check your current Uber connection.", code: "failed" }, 409);
    });
    router.patch("/permissions", async c => {
      const body = await optionalJsonObject(c);
      const { readPolicy, readVersion, ...extra } = body ?? {};
      if (Object.keys(extra).length || (readPolicy !== "each" && readPolicy !== "chat" && readPolicy !== "allow")) {
        return c.json({ error: "Choose a valid Uber read permission." }, 400);
      }
      if (!await setPolicy(readPolicy, readVersion)) return c.json({ error: "Refresh the Uber account and try again." }, 409);
      return c.json(status());
    });
    router.delete("/connection", async c => {
      await disconnect();
      return c.json(status());
    });
    return router;
  },
};

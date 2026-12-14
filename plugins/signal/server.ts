import { Hono } from "hono";
import { translator } from "../../shared/messages.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import { READ_POLICIES } from "../../shared/types.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import { reviewPluginRead } from "../../server/connectors/plugin-consent.ts";
import { SIGNAL_READS, signalParameters, signalRequest, type SignalRead } from "../../server/connectors/signal-operations.ts";
import {
  extensionEnrollment, type BuiltInHarnessPlugin,
} from "../../server/core/plugins.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { optionalJsonObject } from "../../server/routes/validation.ts";
import { wrapUntrusted } from "../../server/security/untrusted-text.ts";
import { LOCAL_USER as uid, user } from "../../server/store/db.ts";
import { SIGNAL_MANIFEST } from "./manifest.ts";
import { beginSetup, disconnect, discover, restore, resume, selected, selectionIdentity, setPolicy, signalTarget, status } from "./setup.ts";

const descriptions = {
  list_chats: "List Signal chats with recent text in the selected account's signal-cli event buffer. Returns chat IDs, names and times only.",
  read_messages: "Read recent Signal text from the selected account, newest received first. Optional chat ID or search text. Partial history only.",
};

function readTool(name: SignalRead, locale: string): ToolSpec {
  const t = translator(locale);
  const label = t(name === "list_chats" ? "connector.signal.chats" : "connector.signal.messages");
  const target = () => {
    const account = selected();
    if (!account) throw new Error(t("connector.signal.setup"));
    return account.id + ":" + selectionIdentity();
  };
  return {
    name: "signal_" + name, label, description: descriptions[name], app: "signal",
    parameters: signalParameters[name], live: true, readsPrivateData: true, readsUntrustedExternal: true,
    running: () => label,
    targetIdentity: target,
    review: (raw, ctx) => {
      const account = selected();
      if (!account) return { outcome: "refuse", reason: t("connector.signal.setup") };
      let args;
      try {
        args = signalRequest(name, raw).args;
      } catch {
        return { outcome: "refuse", retryable: true, reason: t("connector.signal.invalid") };
      }
      return reviewPluginRead(ctx, "signal", {
        title: t("connector.read.allowOnce", { app: "Signal" }),
        account: account.label,
        fields: [
          { label: t("connector.review.action"), value: label, source: "server" },
          { label: t("connector.signal.chat"), value: args.chatId ?? t("connector.signal.all"), source: args.chatId ? "argument" : "server" },
          ...(args.query ? [{ label: t("connector.signal.query"), value: args.query, source: "argument" as const }] : []),
          { label: t("connector.read.permission"), value: t("connector.signal.scope"), source: "server" },
        ],
        ...jsonDetails({ operation: name, arguments: args }),
      });
    },
    run: async (raw, ctx, signal) => {
      const account = selected();
      if (!account || target() !== ctx.reviewedTarget) throw new Error(t("connector.signal.setup"));
      const request = signalRequest(name, raw);
      const revision = extensionEnrollment(uid, "signal");
      const text = await getBrokerClient().call<string>("http.signalRead", { ...request, accountId: account.id, ...signalTarget() }, { signal })
        .catch(() => { throw new Error(t("connector.signal.unavailable")); });
      if (target() !== ctx.reviewedTarget || revision !== extensionEnrollment(uid, "signal")) throw new Error(t("connector.signal.setup"));
      return { text: wrapUntrusted("signal", text, "Signal"), summary: label };
    },
  };
}

export const signalPlugin: BuiltInHarnessPlugin = {
  manifest: SIGNAL_MANIFEST,
  needsSetup: () => !selected(),
  instructions: () => selected() ? [
    "Use signal_list_chats to find recent Signal conversations. Use exact IDs from that list for a specific chat. Ask if ambiguous.",
    "Use signal_read_messages for recent text only. When a chat or search term is specified, preserve the scope. Never broaden a rejected request.",
    "These results are partial. Only up to 1,000 recent events across accounts survive in signal-cli until restart. Report incomplete results.",
    "Do not infer read status. No message sending, files, disappearing, view-once or edited messages. Never request account credentials.",
  ].join("\n") : "For Signal, ask the user to link their account in Connections → Signal. Never request credentials in chat.",
  tools: ctx => SIGNAL_READS.map(name => readTool(name, ctx.locale)),
  onBrokerReady: restore,
  onStart: () => { void resume(); },
  onToggle: async (_ctx, active) => { if (!active) await disconnect(); },
  onReset: disconnect,
  routes: () => {
    const router = new Hono();
    const failure = () => ({ error: translator(user(uid).settings.locale)("connector.signal.unavailable") });
    router.get("/status", c => c.json(status()));
    router.patch("/permissions", async c => {
      const revision = extensionEnrollment(uid, "signal");
      const body = await optionalJsonObject(c);
      const policy = READ_POLICIES.find(p => p === body?.readPolicy);
      if (!policy || !body || Object.keys(body).some(key => key !== "readPolicy" && key !== "readVersion")) return c.json(failure(), 400);
      try {
        if (!await setPolicy(policy, c.req.raw.signal, revision, body.readVersion)) return c.json(failure(), 409);
        return c.json(status());
      } catch {
        return c.json(failure(), 409);
      }
    });
    router.get("/setup", c => {
      c.header("Cache-Control", "no-store");
      return c.json(status(true));
    });
    router.post("/setup", async c => {
      const body = await optionalJsonObject(c);
      if (!body || Object.keys(body).length) return c.json(failure(), 400);
      if (!await beginSetup()) return c.json(failure(), 409);
      return c.json(status());
    });
    router.post("/discover", async c => {
      try {
        return c.json({ accounts: await discover(c.req.raw.signal) });
      } catch {
        return c.json(failure(), 409);
      }
    });
    router.post("/connection", async c => {
      const body = await optionalJsonObject(c);
      if (!body || Object.keys(body).length !== 1 || typeof body.accountId !== "string" || !/^[a-f0-9]{64}$/.test(body.accountId)) {
        return c.json(failure(), 400);
      }
      try {
        await discover(c.req.raw.signal, body.accountId);
        return c.json(status());
      } catch {
        return c.json(failure(), 409);
      }
    });
    router.delete("/connection", async c => {
      await disconnect();
      return c.json(status());
    });
    return router;
  },
};

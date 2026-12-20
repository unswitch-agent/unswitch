import { Hono } from "hono";
import type { SlackChannelBatch, SlackChannelStatus } from "../../shared/slack-channel.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import { hasActiveExtension, type BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import { parseJsonObject } from "../../server/routes/validation.ts";
import { LOCAL_USER } from "../../server/store/db.ts";
import { withdrawCredentialOwner } from "../../server/store/permission-commit.ts";
import { SlackDmChat } from "./chat.ts";
import { SLACK_CHANNEL_MANIFEST } from "./manifest.ts";

let enrollmentId: string | null = null;
let pollAbort: AbortController | null = null;
const dmChat = new SlackDmChat(LOCAL_USER);

function stopPolling(): void {
  dmChat.revoke();
  if (pollAbort) {
    pollAbort.abort();
    pollAbort = null;
  }
}

async function startPolling(id: string): Promise<void> {
  stopPolling();
  const abort = new AbortController();
  pollAbort = abort;
  while (!abort.signal.aborted && enrollmentId === id && hasActiveExtension(LOCAL_USER, "slack-channel")) {
    try {
      const batch = await getBrokerClient().call<SlackChannelBatch>("slackChannel.poll", { enrollment: id });
      if (abort.signal.aborted || enrollmentId !== id) break;
      for (const prompt of batch.prompts) {
        dmChat.enqueue(id, prompt);
      }
      if (batch.problem === "auth") break;
    } catch {
      // Transient broker retry with bounded backoff.
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        abort.signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, 2000);
      timer.unref();
      abort.signal.addEventListener("abort", finish, { once: true });
    });
  }
}

export const slackChannelPlugin: BuiltInHarnessPlugin = {
  manifest: SLACK_CHANNEL_MANIFEST,
  instructions: () =>
    "Slack DM is a separate owner-only messaging channel. Never grant approvals or change settings over Slack messages.",
  async onBrokerReady() {
    try {
      if (!hasActiveExtension(LOCAL_USER, "slack-channel")) return;
      const id = await getBrokerClient().call<string | null>("slackChannel.resume");
      stopPolling();
      enrollmentId = id;
      if (id) void startPolling(id);
    } catch {
      // Vault may be locked at startup.
    }
  },
  onUserPromptWaiting(chatId,waiting) {
    if (waiting && enrollmentId) dmChat.onPromptWaiting(enrollmentId, chatId);
  },
  async onToggle(_ctx, enabled) {
    if (enabled) return;
    stopPolling();
    enrollmentId = null;
    await getBrokerClient().call("slackChannel.disconnect");
  },
  async onReset() {
    stopPolling();
    enrollmentId = null;
    await getBrokerClient().call("slackChannel.disconnect").catch(() => undefined);
  },
  routes() {
    const app = new Hono();
    app.get("/status", async (c) => {
      try {
        const status = await getBrokerClient().call<SlackChannelStatus>("slackChannel.status");
        return c.json(status);
      } catch {
        return c.json({ connected: false, problem: "auth" } satisfies SlackChannelStatus);
      }
    });
    app.post("/enroll", async (c) => {
      if (!hasActiveExtension(LOCAL_USER, "slack-channel")) return c.json({error:"Enable Slack DM first."},403);
      const body = await parseJsonObject(c);
      if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
      try {
        const res = await getBrokerClient().call<{ enrollmentId: string; account: SlackChannelStatus["account"] }>(
          "slackChannel.enroll",
          {
            botToken: body.botToken,
            appToken: body.appToken,
            workspaceId: body.workspaceId,
            ownerUserId: body.ownerUserId,
          },
        );
        enrollmentId = res.enrollmentId;
        void startPolling(res.enrollmentId);
        return c.json({ connected: true, account: res.account });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Could not connect Slack DM." }, 400);
      }
    });
    app.delete("/connection", async (c) => {
      await withdrawCredentialOwner({
        revokeRuntime: () => {
          stopPolling();
          enrollmentId = null;
        },
        eraseVault: async () => {
          await getBrokerClient().call("slackChannel.disconnect");
        },
      });
      return c.json({ connected: false });
    });
    return app;
  },
};

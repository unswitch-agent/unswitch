import "./setup-env.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { BrokerSlackChannel, type SlackSocketLike } from "../server/broker/slack-channel.ts";
import { scrubLogMessage } from "../server/store/private.ts";
import { withProviderAuthority } from "../server/broker/provider-authority.ts";
import { assertPinnedSlackWsUrl } from "../server/security/http-gateway.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { SLACK_CHANNEL_VAULT_KEY } from "../server/store/vault-paths.ts";

const TEST_BOT_TOKEN = ["xoxb", "0000000000", "0000000000", "test"].join("-");
const TEST_APP_TOKEN = ["xapp", "1", "A000000000", "0000000000", "test"].join("-");
const WORKSPACE_ID = "T01SYNTH01";
const OWNER_ID = "U01OWNER01";
const BOT_ID = "U01BOT0001";
const DM_CHANNEL = "D01OWNERDM";

describe("Phase 3 A5 dedicated Slack owner-only DM channel", () => {
  it("pins WSS origins and scrubs tokens from errors", () => {
    assert.equal(
      assertPinnedSlackWsUrl("wss://wss-primary.slack.com/link/?ticket=abc").hostname,
      "wss-primary.slack.com",
    );
    assert.throws(() => assertPinnedSlackWsUrl("ws://wss-primary.slack.com/link/"));
    assert.throws(() => assertPinnedSlackWsUrl("wss://evil.example.test/link/"));
    assert.throws(() => assertPinnedSlackWsUrl("wss://user:pass@wss-primary.slack.com/link/"));

    const scrubbed = scrubLogMessage(`error with ${TEST_BOT_TOKEN} and ${TEST_APP_TOKEN}`);
    assert.ok(!scrubbed.includes("xoxb-"));
    assert.ok(!scrubbed.includes("xapp-"));
  });

  it("enrolls owner DM, deduplicates 100 event_ids, rejects invalid events, suppresses unfurls, and wipes on disconnect", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-slack-test-"));
    const vault = new EncryptedVaultStore(dir, { backendOverride: "file", requireOsKeyring: false }).markBrokerOwned();
    const sentBodies: Record<string, unknown>[] = [];
    const acks: string[] = [];
    let closed = false;

    const fakeWs: SlackSocketLike = {
      send: (d) => acks.push(d),
      close: () => { closed = true; },
      addEventListener: () => {},
    };

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/auth.test")) {
        return new Response(JSON.stringify({ ok: true, team_id: WORKSPACE_ID, team: "Synthetic Workspace", user_id: BOT_ID }));
      }
      if (url.endsWith("/conversations.open")) {
        assert.equal(body.users, OWNER_ID);
        return new Response(JSON.stringify({ ok: true, channel: { id: DM_CHANNEL } }));
      }
      if (url.endsWith("/apps.connections.open")) {
        return new Response(JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=1" }));
      }
      if (url.endsWith("/chat.postMessage")) {
        sentBodies.push(body);
        return new Response(JSON.stringify({ ok: true, channel: DM_CHANNEL, ts: "1700000001.000100" }));
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    };

    const nowMs = Date.now();
    const channel = new BrokerSlackChannel(vault, dir, {
      fetchImpl: fakeFetch,
      wsFactory: () => fakeWs,
      now: () => nowMs,
    });

    try {
      let asked = 0;
      const refusing: typeof fetch = async () => { asked++; return new Response("{}"); };
      const refused = new BrokerSlackChannel(vault, dir, { fetchImpl: refusing, wsFactory: () => fakeWs, now: () => nowMs });
      await assert.rejects(
        withProviderAuthority(async () => { throw new Error("Permission was withdrawn."); }, () =>
          refused.enroll({ botToken: TEST_BOT_TOKEN, appToken: TEST_APP_TOKEN, workspaceId: WORKSPACE_ID, ownerUserId: OWNER_ID })),
        /Permission was withdrawn/,
      );
      assert.equal(asked, 0, "no token leaves before the permission is confirmed");

      const enrolled = await withProviderAuthority(async () => {}, () =>
        channel.enroll({
          botToken: TEST_BOT_TOKEN,
          appToken: TEST_APP_TOKEN,
          workspaceId: WORKSPACE_ID,
          ownerUserId: OWNER_ID,
        }),
      );
      assert.equal(channel.status().connected, true);
      assert.equal(channel.status().account?.dmChannelId, DM_CHANNEL);

      let opened = 0;
      const restarted = new BrokerSlackChannel(vault, dir, {
        fetchImpl: fakeFetch, wsFactory: () => { opened++; return fakeWs; }, now: () => nowMs,
      });
      assert.equal(restarted.resume(), enrolled.enrollmentId);
      await restarted.pollConnected("stale", new AbortController().signal);
      assert.equal(opened, 0);
      await restarted.pollConnected(enrolled.enrollmentId, new AbortController().signal);
      await restarted.pollConnected(enrolled.enrollmentId, new AbortController().signal);
      assert.equal(opened, 1);
      const freshTs = String(nowMs / 1000 - 2);
      const makeEnvelope = (eventId: string, eventPatch: Record<string, unknown> = {}) =>
        JSON.stringify({
          envelope_id: `env_${eventId}`,
          type: "events_api",
          payload: {
            team_id: WORKSPACE_ID,
            event_id: eventId,
            event: {
              type: "message",
              channel_type: "im",
              channel: DM_CHANNEL,
              user: OWNER_ID,
              text: "Check my Friday draft",
              ts: freshTs,
              ...eventPatch,
            },
          },
        });

      // Reject wrong user, group channel, bot message, edited message, and stale timestamp.
      assert.equal(channel.handleSocketEnvelope(makeEnvelope("e_wrong", { user: "U01OTHER99" }), fakeWs), null);
      assert.equal(channel.handleSocketEnvelope(makeEnvelope("e_group", { channel_type: "channel" }), fakeWs), null);
      assert.equal(channel.handleSocketEnvelope(makeEnvelope("e_bot", { bot_id: "B123" }), fakeWs), null);
      assert.equal(channel.handleSocketEnvelope(makeEnvelope("e_edit", { edited: { user: OWNER_ID, ts: freshTs } }), fakeWs), null);
      assert.equal(channel.handleSocketEnvelope(makeEnvelope("e_stale", { ts: String(nowMs / 1000 - 600) }), fakeWs), null);

      // Deduplicate 100 deliveries of the same event_id -> EXACTLY 1 prompt!
      const accepted = [];
      for (let i = 0; i < 100; i++) {
        const res = channel.handleSocketEnvelope(makeEnvelope("e_dup_1"), fakeWs);
        if (res) accepted.push(res);
      }
      assert.equal(accepted.length, 1);
      assert.ok(acks.length >= 1);

      const batch = channel.poll(enrolled.enrollmentId);
      assert.equal(batch.prompts.length, 1);

      // Outbound reply disables link/media unfurls and consumes single-use ticket.
      await withProviderAuthority(async () => {}, () =>
        channel.reply(enrolled.enrollmentId, batch.prompts[0]!.ticket, "Summary ready in Today."),
      );
      assert.equal(sentBodies.length, 1);
      assert.equal(sentBodies[0]!.unfurl_links, false);
      assert.equal(sentBodies[0]!.unfurl_media, false);

      // Reusing consumed ticket throws!
      await assert.rejects(() =>
        withProviderAuthority(async () => {}, () =>
          channel.reply(enrolled.enrollmentId, batch.prompts[0]!.ticket, "Replay"),
        ),
      );

      // Generic review notice does not consume a ticket and contains zero private data.
      await withProviderAuthority(async () => {}, () =>
        channel.reply(enrolled.enrollmentId, undefined, "", undefined, "review", "en"),
      );
      assert.equal(sentBodies.length, 2);
      assert.equal(sentBodies[1]!.text, "One task needs your review inside Unswitch.");

      // Disconnect closes socket and wipes vault key.
      channel.disconnect();
      assert.equal(closed, true);
      assert.equal(vault.readBlob(SLACK_CHANNEL_VAULT_KEY), undefined);
      assert.equal(channel.status().connected, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

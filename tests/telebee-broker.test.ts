import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { BrokerTelebee } from "../server/broker/telebee.ts";
import { TransactionReview } from "../server/broker/transaction.ts";
import { withProviderAuthority } from "../server/broker/provider-authority.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { TELEBEE_INBOUND_STATE_KEY, TELEBEE_VAULT_KEY } from "../server/store/vault-paths.ts";

function tempVault() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-cc-broker-"));
  const vault = new EncryptedVaultStore(dir, { requireOsKeyring: false, driver: null }).markBrokerOwned();
  return { dir, vault, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe("BrokerTelebee & TransactionReview integration", () => {
  it("validates API key, persists masked prefix, polls finalized calls with dedup, and disconnects cleanly", async () => {
    const { dir, vault, cleanup } = tempVault();
    try {
      const seenUrls: string[] = [];
      let callCount = 0;
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        seenUrls.push(url);
        assert.equal(init?.redirect, "error");
        if (url === "https://api.telebee.ai/me") {
          return new Response(JSON.stringify({ id: "usr_fixture_01" }), { status: 200 });
        }
        if (url === "https://api.telebee.ai/me/call-preferences") {
          return new Response(
            JSON.stringify({
              voice: "sarah",
              inbound: { enabled: true, active_reserved_number: "+14155550101" },
            }),
            { status: 200 },
          );
        }
        if (url.startsWith("https://api.telebee.ai/me/calls")) {
          callCount++;
          return new Response(
            JSON.stringify({
              calls: [
                {
                  id: "call_fixture_0001",
                  caller: "Bob Example",
                  from: "+14155550199",
                  outcome: "answered",
                  duration_seconds: 42,
                  finalized_at: "2026-12-21T12:00:00.000Z",
                  summary: "Asked for callback tomorrow.",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      };

      const broker = new BrokerTelebee(vault, dir, fakeFetch);
      const saved = await broker.saveApiKey("telebee_sk_fixture_token_12345", AbortSignal.timeout(5000));
      assert.equal(saved.signedIn, true);
      assert.equal(saved.authMode, "api-key");
      assert.equal(saved.inboundCapable, true);
      assert.equal(saved.reservedNumber, "+14155550101");
      assert.ok(!JSON.stringify(saved).includes("fixture_token_12345"));

      const first = await withProviderAuthority(async () => undefined, () =>
        broker.pollInbound(saved.enrollment, AbortSignal.timeout(5000)),
      );
      assert.equal(first.calls.length, 1);
      assert.equal(first.calls[0]?.id, "call_fixture_0001");

      // Second poll returns 0 calls because seenCallIds are checkpointed in vault.
      const second = await withProviderAuthority(async () => undefined, () =>
        broker.pollInbound(saved.enrollment, AbortSignal.timeout(5000)),
      );
      assert.equal(second.calls.length, 0);
      assert.equal(callCount, 2);

      const legacy = await broker.saveApiKey("clawcall_sk_fixture_legacy_12345", AbortSignal.timeout(5000));
      assert.equal(legacy.signedIn, true);
      assert.equal(legacy.authMode, "api-key");

      // Disconnect erases both vault blobs.
      await broker.disconnect();
      assert.equal(broker.status().signedIn, false);
      assert.equal(vault.readBlob(TELEBEE_VAULT_KEY), undefined);
      assert.equal(vault.readBlob(TELEBEE_INBOUND_STATE_KEY), undefined);
      assert.ok(seenUrls.every((u) => u.startsWith("https://api.telebee.ai/")));
    } finally {
      cleanup();
    }
  });

  it("refreshes X-ClawCall-Guide-Revision once on 409 guide_revision_mismatch (operation_started: false)", async () => {
    const { dir, vault, cleanup } = tempVault();
    try {
      const sentRevs: string[] = [];
      const newRev = "a".repeat(64);
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url === "https://api.telebee.ai/me") return new Response(JSON.stringify({ id: "u1" }), { status: 200 });
        if (url === "https://api.telebee.ai/me/call-preferences") return new Response(JSON.stringify({ inbound: null }), { status: 200 });
        if (url === "https://api.telebee.ai/guides/v1/index.md") {
          return new Response(`Guide revision: \`${newRev}\`.`, { status: 200 });
        }
        if (url === "https://api.telebee.ai/call") {
          const headers = init?.headers as Record<string, string>;
          const rev = headers["X-ClawCall-Guide-Revision"] ?? "";
          sentRevs.push(rev);
          if (sentRevs.length === 1) {
            return new Response(
              JSON.stringify({ error: { code: "guide_revision_mismatch" }, operation_started: false }),
              { status: 409 },
            );
          }
          return new Response(JSON.stringify({ call_id: "call_fixture_0002", status: "queued" }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const broker = new BrokerTelebee(vault, dir, fakeFetch);
      const status = await broker.saveApiKey("telebee_sk_fixture_rev_99999", AbortSignal.timeout(5000));
      const res = await withProviderAuthority(async () => undefined, () =>
        broker.callTool(
          "place_call",
          {
            to: "+14155550123",
            recipient: "Example Clinic",
            on_behalf_of: "Alice Example",
            goal: "Ask office hours.",
            authority: { allow: [] },
          },
          AbortSignal.timeout(5000),
          status.enrollment!,
        ),
      );
      assert.equal((res as { call_id: string }).call_id, "call_fixture_0002");
      assert.equal(sentRevs.length, 2);
      assert.notEqual(sentRevs[0], newRev);
      assert.equal(sentRevs[1], newRev);
    } finally {
      cleanup();
    }
  });

  it("enforces single-use ticket and mandatory host review on replyLookup", async () => {
    const { dir, vault, cleanup } = tempVault();
    try {
      let sentReply = "";
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url === "https://api.telebee.ai/me") return new Response(JSON.stringify({ id: "u1" }), { status: 200 });
        if (url === "https://api.telebee.ai/me/call-preferences") {
          return new Response(JSON.stringify({ inbound: { enabled: true } }), { status: 200 });
        }
        if (url === "https://api.telebee.ai/call/call_live_01/track") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { reply?: { text?: string } };
          if (parsed.reply?.text) {
            sentReply = parsed.reply.text;
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              event: "request",
              pending: { request_id: "req_fixture_01", prompt: "Is Alice free at 3 PM?" },
              caller: "Example Caller",
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      };

      const broker = new BrokerTelebee(vault, dir, fakeFetch);
      const status = await broker.saveApiKey("telebee_sk_fixture_live_12345", AbortSignal.timeout(5000));
      const event = await withProviderAuthority(async () => undefined, () =>
        broker.trackInbound(status.enrollment, "call_live_01", AbortSignal.timeout(5000)),
      );
      assert.equal(event.event, "request");
      assert.ok(event.ticket);

      let reviewCalled = false;
      await withProviderAuthority(async () => undefined, () =>
        broker.replyLookup(
          status.enrollment,
          event.ticket,
          "Free after 4 PM.",
          AbortSignal.timeout(5000),
          async (_target, text) => {
            reviewCalled = true;
            assert.equal(text, "Free after 4 PM.");
          },
        ),
      );
      assert.equal(reviewCalled, true);
      assert.equal(sentReply, "Free after 4 PM.");

      // Replaying the same ticket MUST fail.
      await assert.rejects(
        () =>
          withProviderAuthority(async () => undefined, () =>
            broker.replyLookup(status.enrollment, event.ticket, "Again", AbortSignal.timeout(5000), async () => undefined),
          ),
        /invalid or expired/i,
      );
    } finally {
      cleanup();
    }
  });

  it("refuses unattended Telebee writes inside TransactionReview", async () => {
    const { vault, cleanup } = tempVault();
    try {
      let confirmed = false;
      const txn = new TransactionReview(
        { revision: 1, confirmTransaction: async () => { confirmed = true; } },
        vault,
        { changed: () => undefined, reviewForTest: async () => "deny" },
      );
      await assert.rejects(
        () =>
          txn.connector(
            "telebee.callTool",
            {
              name: "place_call",
              args: {
                to: "+14155550123",
                recipient: "Example Co",
                on_behalf_of: "Alice Example",
                goal: "Check status",
                authority: { allow: [] },
              },
            },
            AbortSignal.timeout(5000),
            true,
            Date.now() + 30_000,
          ),
        /person/i,
      );
      assert.equal(confirmed, false);
    } finally {
      cleanup();
    }
  });
});

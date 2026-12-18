import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { LiveOwnerLeases } from "../server/broker/live-owner-leases.ts";
import { loadQuintTraces } from "./helpers/quint-itf.ts";
import {
  replayAccountRecoveryTrace,
  replayPermissionCommitTrace,
  replayVaultJournalTrace,
  type AccountRecoveryState,
  type PermissionCommitState,
  type VaultJournalState,
} from "./helpers/quint-replay-drivers.ts";

interface LiveLeaseEntry {
  browserId: string;
  channelId: string;
  ownerId: string;
  chatId: string;
  allowCommits: boolean;
  allowDelegation: boolean;
  shareResults: boolean;
  claimed: boolean;
  aborted: boolean;
  expiresAt: number;
}

interface LiveLeaseState extends Record<string, unknown> {
  leases: Map<number, LiveLeaseEntry>;
  now: number;
  nextId: number;
  authenticated: Set<string>;
  destroyedChannels: Set<string>;
  claimCounts: Map<number, number>;
  invalidHeartbeatExtended: boolean;
  lastAction: {
    op: string;
    id: number;
    browser: string;
    channel: string;
    owner: string;
    chat: string;
    consent: boolean;
    allowCommits: boolean;
    allowDelegation: boolean;
    reqShare: boolean;
  };
}

function makeFakeDuplex(): Duplex {
  const d = new Duplex({ read() {}, write(_chunk, _enc, cb) { cb(); } });
  d.on("error", () => {
    // Expected during intentional channel teardown replay.
  });
  return d;
}

const OWNER_UUIDS: Record<string, string> = {
  o1: "00000000-0000-4000-8000-000000000001",
  o2: "00000000-0000-4000-8000-000000000002",
};

function replayLiveLeaseTrace(t: TestContext, states: LiveLeaseState[]): void {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
  const channels = new Map<string, Duplex>([
    ["ch1", makeFakeDuplex()],
    ["ch2", makeFakeDuplex()],
  ]);
  const authenticated = new Set<string>(["b1", "b2"]);
  const leases = new LiveOwnerLeases((id) => authenticated.has(id), 10_000);
  const idMap = new Map<number, string>();

  try {
    for (let i = 1; i < states.length; i++) {
      const s = states[i]!;
      const prev = states[i - 1]!;
      const a = s.lastAction;

      if (a.op === "requestLease") {
        const res = leases.commit(
          a.browser,
          channels.get(a.channel)!,
          a.chat,
          "start",
          JSON.stringify({
            liveOwner: OWNER_UUIDS[a.owner],
            consentConfirmed: a.consent,
            selectedApps: ["TextEdit"],
            allowCommits: a.allowCommits,
            allowDelegation: a.allowDelegation,
            shareResults: a.reqShare,
          }),
        );
        if (a.id > 0) {
          assert.ok(typeof res === "string" && res.startsWith("glive_"), `step ${i} requestLease issued id`);
          idMap.set(a.id, res);
          const modeled = s.leases.get(a.id)!;
          assert.equal(modeled.shareResults, a.allowDelegation && a.reqShare);
        } else {
          assert.equal(res, undefined, `step ${i} requestLease refused`);
        }
      } else if (a.op === "heartbeat") {
        const realId = idMap.get(a.id)!;
        const res = leases.commit(
          a.browser,
          channels.get(a.channel)!,
          a.chat,
          "heartbeat",
          JSON.stringify({ liveOwner: OWNER_UUIDS[a.owner], sessionId: realId }),
        );
        const before = prev.leases.get(a.id)!;
        const after = s.leases.get(a.id)!;
        const expectedExtend = after.expiresAt > before.expiresAt ||
          (before.browserId === a.browser &&
            before.channelId === a.channel &&
            before.ownerId === a.owner &&
            before.chatId === a.chat &&
            !before.aborted &&
            !prev.destroyedChannels.has(before.channelId) &&
            prev.now < before.expiresAt &&
            prev.authenticated.has(before.browserId));
        assert.equal(res, expectedExtend ? realId : undefined, `step ${i} heartbeat`);
      } else if (a.op === "claimLease") {
        const realId = idMap.get(a.id)!;
        const before = prev.leases.get(a.id)!;
        const after = s.leases.get(a.id)!;
        const params = {
          sessionId: realId,
          chatId: a.chat,
          selectedApps: ["TextEdit"],
          allowCommits: before.allowCommits,
          allowDelegation: before.allowDelegation,
          shareResults: before.shareResults,
        };
        if (after.claimed && !before.claimed) {
          const claimed = leases.claim(channels.get(a.channel)!, params);
          assert.equal(claimed.allowCommits, before.allowCommits, `step ${i} claim allowCommits`);
          assert.equal(claimed.valid(), true, `step ${i} claim valid`);
        } else {
          assert.throws(() => leases.claim(channels.get(a.channel)!, params), `step ${i} claim rejected`);
        }
      } else if (a.op === "revokeBrowser") {
        leases.revoke((b) => b === a.browser);
        for (const [mId, g] of prev.leases) {
          if (g.browserId === a.browser) {
            const realId = idMap.get(mId);
            if (realId) {
              assert.throws(() =>
                leases.claim(channels.get(g.channelId)!, {
                  sessionId: realId,
                  chatId: g.chatId,
                  selectedApps: ["TextEdit"],
                  allowCommits: g.allowCommits,
                  allowDelegation: g.allowDelegation,
                  shareResults: g.shareResults,
                }),
              );
            }
          }
        }
      } else if (a.op === "deauthBrowser") {
        authenticated.delete(a.browser);
      } else if (a.op === "destroyChannel") {
        channels.get(a.channel)!.destroy();
      } else if (a.op === "tickAndPrune") {
        t.mock.timers.tick(4_000);
      } else {
        assert.fail("Unexpected lease action " + a.op);
      }
    }
  } finally {
    leases.revoke(() => true);
    for (const ch of channels.values()) ch.destroy();
  }
}

describe("Quint model-based ITF trace replay", () => {
  const pcTraces = loadQuintTraces<PermissionCommitState>("permission_commit");
  pcTraces.forEach((trace, idx) => {
    it(`replays permission_commit trace #${idx} (${trace.states.length} states)`, async (t) => {
      await replayPermissionCommitTrace(t, trace.states);
    });
  });

  const vaultTraces = loadQuintTraces<VaultJournalState>("vault_removal_journal");
  vaultTraces.forEach((trace, idx) => {
    it(`replays vault_removal_journal trace #${idx} (${trace.states.length} states)`, async (t) => {
      await replayVaultJournalTrace(t, trace.states);
    });
  });

  const recoveryTraces = loadQuintTraces<AccountRecoveryState>("account_recovery");
  recoveryTraces.forEach((trace, idx) => {
    it(`replays account_recovery trace #${idx} (${trace.states.length} states)`, async (t) => {
      await replayAccountRecoveryTrace(t, trace.states);
    });
  });

  const leaseTraces = loadQuintTraces<LiveLeaseState>("live_owner_leases");
  leaseTraces.forEach((trace, idx) => {
    it(`replays live_owner_leases trace #${idx} (${trace.states.length} states)`, (t) => {
      replayLiveLeaseTrace(t, trace.states);
    });
  });
});

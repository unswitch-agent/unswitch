import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { describe, it } from "node:test";
import fc from "fast-check";
import { LiveOwnerLeases } from "../server/broker/live-owner-leases.ts";
import {
  canWidenConnectionPolicy,
  isPolicyIncrease,
  reconcileAccountGrants,
  reportConnectionHealth,
  withdrawConnection,
} from "../server/connectors/connection-permissions.ts";
import { permissionRevision } from "../server/security/permission-revision.ts";
import { DATA_DIR, LOCAL_USER, resetUser, save, user } from "../server/store/db.ts";
import {
  clearPendingRevocation,
  commitWithHostApproval,
  PermissionSaveError,
  recordFailedRevocation,
  retryPendingRevocation,
  withdrawCredentialOwner,
} from "../server/store/permission-commit.ts";
import { isSealed } from "../server/store/sealed.ts";
import type { ConnectedAccount, Connection, ConnectionState } from "../shared/types.ts";
import { rejectReplacement } from "./helpers/storage-failure.ts";

const NUM_RUNS = 100;

function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    app: "gmail",
    name: "Gmail",
    vendor: "Google",
    description: "Fixture mail connector",
    connector: "composio",
    state: "ready",
    live: true,
    access: "ask",
    readPolicy: "allow",
    reviewActions: ["send", "share", "invite", "delete", "write"],
    standing: [],
    notes: [],
    accounts: [
      {
        id: "ca_gmail_primary",
        composioId: "ca_gmail_primary",
        label: "alice@example.test",
        status: "active",
        connectedAt: 1000,
      },
    ],
    ...overrides,
  };
}

function makeFakeDuplex(): Duplex {
  const d = new Duplex({ read() {}, write(_chunk, _enc, cb) { cb(); } });
  d.on("error", () => {
    // Ignore stream errors during intentional fault-injection destroys.
  });
  return d;
}

describe("property-based permission and lifecycle protocols", () => {
  describe("commitWithHostApproval and withdrawCredentialOwner fault injection", () => {
    it("enforces fail-closed ordering and AggregateError across all failure modes", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.boolean(),
          fc.boolean(),
          fc.boolean(),
          fc.boolean(),
          async (isIncrease, applyFails, commitFails, rollbackFails) => {
            const log: string[] = [];
            const applyErr = new Error("broker-apply-failed");
            const commitErr = new Error("runtime-commit-failed");
            const rollbackErr = new Error("broker-rollback-failed");

            const run = () =>
              commitWithHostApproval({
                isIncrease,
                applyBroker: async () => {
                  log.push("applyBroker");
                  if (applyFails) throw applyErr;
                },
                rollbackBroker: async () => {
                  log.push("rollbackBroker");
                  if (rollbackFails) throw rollbackErr;
                },
                commitRuntime: () => {
                  log.push("commitRuntime");
                  if (commitFails) throw commitErr;
                  return "committed";
                },
              });

            if (isIncrease) {
              if (applyFails) {
                await assert.rejects(run, (err) => err === applyErr);
                assert.deepEqual(log, ["applyBroker"]);
              } else if (commitFails) {
                await assert.rejects(run, (err: unknown) => {
                  if (!rollbackFails) return err === commitErr;
                  const agg = (err as Error).cause;
                  return agg instanceof AggregateError && agg.errors.includes(commitErr) && agg.errors.includes(rollbackErr);
                });
                assert.deepEqual(log, ["applyBroker", "commitRuntime", "rollbackBroker"]);
              } else {
                assert.equal(await run(), "committed");
                assert.deepEqual(log, ["applyBroker", "commitRuntime"]);
              }
            } else {
              if (commitFails) {
                await assert.rejects(run, (err: unknown) => {
                  if (!applyFails) return err === commitErr;
                  const agg = (err as Error).cause;
                  return agg instanceof AggregateError && agg.errors.includes(commitErr) && agg.errors.includes(applyErr);
                });
                assert.deepEqual(log, ["commitRuntime", "applyBroker"]);
              } else if (applyFails) {
                await assert.rejects(run, (err) => err === applyErr);
                assert.deepEqual(log, ["commitRuntime", "applyBroker"]);
              } else {
                assert.equal(await run(), "committed");
                assert.deepEqual(log, ["commitRuntime", "applyBroker"]);
              }
            }
          },
        ),
        { numRuns: 48 },
      );
    });

    it("always executes both runtime revocation and vault erasure in withdrawCredentialOwner", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.boolean(),
          fc.boolean(),
          fc.boolean(),
          async (revokeFails, eraseFails, cleanupFails) => {
            const log: string[] = [];
            const revokeErr = new Error("revoke-failed");
            const eraseErr = new Error("erase-failed");

            const run = () =>
              withdrawCredentialOwner({
                revokeRuntime: async () => {
                  log.push("revokeRuntime");
                  if (revokeFails) throw revokeErr;
                },
                eraseVault: async () => {
                  log.push("eraseVault");
                  if (eraseFails) throw eraseErr;
                  return "erased";
                },
                cleanup: async () => {
                  log.push("cleanup");
                  if (cleanupFails) throw new Error("cleanup-noise");
                },
              });

            if (revokeFails && eraseFails) {
              await assert.rejects(run, (err: unknown) => {
                const agg = (err as Error).cause;
                return agg instanceof AggregateError && agg.errors.includes(revokeErr) && agg.errors.includes(eraseErr);
              });
            } else if (eraseFails) {
              await assert.rejects(run, (err) => err === eraseErr);
            } else if (revokeFails) {
              await assert.rejects(run, (err) => err === revokeErr);
            } else {
              assert.equal(await run(), "erased");
            }
            assert.deepEqual(log, ["revokeRuntime", "eraseVault", "cleanup"]);
          },
        ),
        { numRuns: 24 },
      );
    });

    it("tracks pending revocation retries cleanly across persistence failures and recovery", () => {
      resetUser(LOCAL_USER);
      const owner = user(LOCAL_USER).connections[0]!;
      const key = "standing:fixture";
      assert.equal(retryPendingRevocation(owner, key), false);

      recordFailedRevocation(owner, key);
      save();
      const statePath = join(DATA_DIR, isSealed() ? "state.enc" : "state.json");
      const restore = rejectReplacement(statePath);
      try {
        assert.throws(() => retryPendingRevocation(owner, key), (err) => err instanceof PermissionSaveError);
      } finally {
        restore();
      }
      assert.equal(retryPendingRevocation(owner, key), true);
      assert.equal(retryPendingRevocation(owner, key), false);

      recordFailedRevocation(owner, key);
      clearPendingRevocation(owner, key);
      assert.equal(retryPendingRevocation(owner, key), false);
    });
  });

  describe("Connection permissions, health, account replacement, and withdrawal", () => {
    it("classifies policy widening strictly monotonically across access, readPolicy, disclosure, and grants", () => {
      const accessLevels = ["read", "ask", "write"] as const;
      const readLevels = ["each", "chat", "allow"] as const;

      fc.assert(
        fc.property(
          fc.integer({ min: 0, max: 2 }),
          fc.integer({ min: 0, max: 2 }),
          fc.integer({ min: 0, max: 2 }),
          fc.integer({ min: 0, max: 2 }),
          fc.constantFrom<"ask" | "trust">("ask", "trust"),
          fc.constantFrom<"ask" | "trust">("ask", "trust"),
          (curAcc, nextAcc, curRead, nextRead, curDisc, nextDisc) => {
            const conn = makeConnection({
              access: accessLevels[curAcc],
              readPolicy: readLevels[curRead],
              disclosurePolicy: curDisc,
              standing: [{ kind: "write", accountId: "ca_gmail_primary", connectedAt: 1000 }],
              accountReadGrants: [{ accountId: "ca_gmail_primary", connectedAt: 1000 }],
              attachmentStorage: [{ accountId: "ca_gmail_primary", connectedAt: 1000, policy: "block" }],
            });

            const widened = nextAcc > curAcc || nextRead > curRead || (curDisc !== "trust" && nextDisc === "trust");
            assert.equal(
              isPolicyIncrease(conn, {
                access: accessLevels[nextAcc],
                readPolicy: readLevels[nextRead],
                disclosurePolicy: nextDisc,
              }),
              widened,
            );

            // Adding a new standing grant or removing a block storage rule is always an increase.
            assert.equal(
              isPolicyIncrease(conn, {
                standing: [
                  ...conn.standing,
                  { kind: "send", accountId: "ca_gmail_primary", connectedAt: 1000 },
                ],
              }),
              true,
            );
            assert.equal(isPolicyIncrease(conn, { attachmentStorage: [] }), true);
            assert.equal(isPolicyIncrease(conn, { standing: [], accountReadGrants: [] }), false);
          },
        ),
        { numRuns: NUM_RUNS },
      );

      assert.equal(canWidenConnectionPolicy(makeConnection({ uninstalled: true })), false);
      assert.equal(canWidenConnectionPolicy(makeConnection({ disconnected: true })), false);
      assert.equal(canWidenConnectionPolicy(makeConnection({ live: false })), false);
      assert.equal(canWidenConnectionPolicy(makeConnection({ state: "needs-setup" })), false);
    });

    it("invalidates grants for replaced accounts (even with identical ID) while preserving unrelated enrollments", () => {
      fc.assert(
        fc.property(
          fc.integer({ min: 2000, max: 9000 }),
          fc.boolean(),
          (newConnectedAt, keepOtherAccount) => {
            const primaryOld: ConnectedAccount = {
              id: "ca_gmail_primary",
              composioId: "ca_gmail_primary",
              label: "alice@example.test",
              status: "active",
              connectedAt: 1000,
              readRevision: 1,
            };
            const otherAccount: ConnectedAccount = {
              id: "ca_gmail_alt",
              composioId: "ca_gmail_alt",
              label: "bob@example.test",
              status: "active",
              connectedAt: 1500,
              readRevision: 1,
            };

            const conn = makeConnection({
              readPolicy: "each",
              accountReadClock: 1,
              accounts: [primaryOld, otherAccount],
              standing: [
                { kind: "write", accountId: "ca_gmail_primary", connectedAt: 1000 },
                { kind: "write", accountId: "ca_gmail_alt", connectedAt: 1500 },
              ],
              accountReadGrants: [
                { accountId: "ca_gmail_primary", connectedAt: 1000 },
                { accountId: "ca_gmail_alt", connectedAt: 1500 },
              ],
              attachmentStorage: [
                { accountId: "ca_gmail_primary", connectedAt: 1000, policy: "allow" },
                { accountId: "ca_gmail_alt", connectedAt: 1500, policy: "allow" },
              ],
            });

            const primaryReplacement: ConnectedAccount = {
              ...primaryOld,
              connectedAt: newConnectedAt,
              readRevision: undefined,
            };
            const nextAccounts = keepOtherAccount ? [primaryReplacement, { ...otherAccount }] : [primaryReplacement];
            reconcileAccountGrants(conn, nextAccounts);

            assert.equal(conn.accountReadClock, 2);
            assert.equal(primaryReplacement.readRevision, 2);
            assert.equal(conn.standing.some((g) => g.accountId === "ca_gmail_primary"), false);
            assert.equal(conn.accountReadGrants?.some((g) => g.accountId === "ca_gmail_primary"), false);
            assert.equal(conn.attachmentStorage?.some((g) => g.accountId === "ca_gmail_primary"), false);

            assert.equal(conn.standing.some((g) => g.accountId === "ca_gmail_alt"), keepOtherAccount);
            assert.equal(Boolean(conn.accountReadGrants?.some((g) => g.accountId === "ca_gmail_alt")), keepOtherAccount);
            assert.equal(Boolean(conn.attachmentStorage?.some((g) => g.accountId === "ca_gmail_alt")), keepOtherAccount);
          },
        ),
        { numRuns: NUM_RUNS },
      );
    });

    it("never lets discovery health override userDisabled and always clears authority on withdrawal", () => {
      fc.assert(
        fc.property(
          fc.constantFrom<Exclude<ConnectionState, "disabled">>("ready", "needs-setup", "needs-attention"),
          fc.boolean(),
          fc.constantFrom<"uninstall" | "disconnect" | "sign-out">("uninstall", "disconnect", "sign-out"),
          fc.constantFrom<"read" | "ask" | "write">("read", "ask", "write"),
          (health, startsDisabled, reason, startAccess) => {
            const conn = makeConnection({
              state: startsDisabled ? "disabled" : "needs-setup",
              userDisabled: startsDisabled,
              access: startAccess,
              readPolicy: "chat",
              disclosurePolicy: "trust",
              webProtectionInstalled: true,
              standing: [{ kind: "write", accountId: "ca_gmail_primary", connectedAt: 1000 }],
              accountReadGrants: [{ accountId: "ca_gmail_primary", connectedAt: 1000 }],
              attachmentStorage: [{ accountId: "ca_gmail_primary", connectedAt: 1000, policy: "allow" }],
            });

            reportConnectionHealth(conn, health);
            if (startsDisabled && health === "ready") {
              assert.equal(conn.state, "disabled");
              assert.equal(conn.userDisabled, true);
            } else {
              assert.equal(conn.state, health);
            }

            const prevPermRev = permissionRevision(conn);
            const prevReadRev = conn.readPolicyRevision ?? 0;
            withdrawConnection(conn, reason);
            assert.equal(conn.live, false);
            assert.deepEqual(conn.standing, []);
            assert.equal(conn.attachmentStorage, undefined);
            assert.equal(conn.accountReadGrants, undefined);
            assert.equal(conn.disclosurePolicy, undefined);
            assert.equal(conn.accounts, undefined);
            assert.ok((conn.readPolicyRevision ?? 0) > prevReadRev);
            assert.ok(permissionRevision(conn) > prevPermRev);
            assert.equal(conn.access, reason === "sign-out" && startAccess === "read" ? "read" : "ask");
          },
        ),
        { numRuns: NUM_RUNS },
      );
    });
  });

  describe("LiveOwnerLeases state machine", () => {
    it("enforces single-claim, tab-bound heartbeat, cap=16, delegation gating, and revocation", () => {
      interface Model {
        authenticated: Set<string>;
        grants: Map<string, {
          browserId: string;
          channelIdx: number;
          owner: string;
          chatId: string;
          apps: string[];
          allowCommits: boolean;
          allowDelegation: boolean;
          shareResults: boolean;
          claimed: boolean;
          destroyed: boolean;
        }>;
      }

      fc.assert(
        fc.property(
          fc.array(
            fc.oneof(
              fc.record({
                op: fc.constant("start" as const),
                browserIdx: fc.integer({ min: 0, max: 1 }),
                channelIdx: fc.integer({ min: 0, max: 1 }),
                chatIdx: fc.integer({ min: 0, max: 1 }),
                consentConfirmed: fc.boolean(),
                allowCommits: fc.boolean(),
                allowDelegation: fc.boolean(),
                shareResults: fc.boolean(),
              }),
              fc.record({
                op: fc.constant("heartbeat" as const),
                grantSlot: fc.integer({ min: 0, max: 19 }),
                wrongChannel: fc.boolean(),
                wrongOwner: fc.boolean(),
                wrongBrowser: fc.boolean(),
              }),
              fc.record({
                op: fc.constant("claim" as const),
                grantSlot: fc.integer({ min: 0, max: 19 }),
                mismatchApp: fc.boolean(),
                mismatchChannel: fc.boolean(),
              }),
              fc.record({
                op: fc.constant("deauth" as const),
                browserIdx: fc.integer({ min: 0, max: 1 }),
              }),
              fc.record({
                op: fc.constant("destroyChannel" as const),
                channelIdx: fc.integer({ min: 0, max: 1 }),
              }),
              fc.record({
                op: fc.constant("revokeBrowser" as const),
                browserIdx: fc.integer({ min: 0, max: 1 }),
              }),
            ),
            { minLength: 5, maxLength: 35 },
          ),
          (steps) => {
            const browsers = ["browser-a", "browser-b"];
            const channels = [makeFakeDuplex(), makeFakeDuplex()];
            const chats = ["chat-1", "chat-2"];
            const model: Model = {
              authenticated: new Set(browsers),
              grants: new Map(),
            };
            const leases = new LiveOwnerLeases((id) => model.authenticated.has(id), 5_000);
            const issuedIds: string[] = [];

            try {
              for (const step of steps) {
                if (step.op === "start") {
                  const browserId = browsers[step.browserIdx]!;
                  const channel = channels[step.channelIdx]!;
                  const chatId = chats[step.chatIdx]!;
                  const owner = randomUUID();
                  const apps = ["TextEdit"];
                  const payload = JSON.stringify({
                    liveOwner: owner,
                    consentConfirmed: step.consentConfirmed,
                    selectedApps: apps,
                    allowCommits: step.allowCommits,
                    allowDelegation: step.allowDelegation,
                    shareResults: step.shareResults,
                  });
                  const id = leases.commit(browserId, channel, chatId, "start", payload);
                  const activeCount = [...model.grants.values()].filter((g) => !g.destroyed).length;
                  if (!step.consentConfirmed || step.allowCommits || activeCount >= 16) {
                    assert.equal(id, undefined);
                  } else {
                    assert.ok(typeof id === "string" && id.startsWith("glive_"));
                    assert.ok(!model.grants.has(id));
                    issuedIds.push(id);
                    model.grants.set(id, {
                      browserId,
                      channelIdx: step.channelIdx,
                      owner,
                      chatId,
                      apps,
                      allowCommits: step.allowCommits,
                      allowDelegation: step.allowDelegation,
                      shareResults: step.allowDelegation && step.shareResults,
                      claimed: false,
                      destroyed: false,
                    });
                  }
                } else if (step.op === "heartbeat" && issuedIds.length > 0) {
                  const id = issuedIds[step.grantSlot % issuedIds.length]!;
                  const m = model.grants.get(id)!;
                  const bId = step.wrongBrowser ? browsers[(browsers.indexOf(m.browserId) + 1) % 2]! : m.browserId;
                  const chIdx = step.wrongChannel ? (m.channelIdx + 1) % 2 : m.channelIdx;
                  const owner = step.wrongOwner ? randomUUID() : m.owner;
                  const res = leases.commit(
                    bId,
                    channels[chIdx]!,
                    m.chatId,
                    "heartbeat",
                    JSON.stringify({ liveOwner: owner, sessionId: id }),
                  );
                  const stillValid = !m.destroyed && model.authenticated.has(m.browserId) && !channels[m.channelIdx]!.destroyed;
                  const matches = !step.wrongBrowser && !step.wrongChannel && !step.wrongOwner;
                  assert.equal(res, stillValid && matches ? id : undefined);
                } else if (step.op === "claim" && issuedIds.length > 0) {
                  const id = issuedIds[step.grantSlot % issuedIds.length]!;
                  const m = model.grants.get(id)!;
                  const chIdx = step.mismatchChannel ? (m.channelIdx + 1) % 2 : m.channelIdx;
                  const params = {
                    sessionId: id,
                    chatId: m.chatId,
                    selectedApps: step.mismatchApp ? ["Notes"] : m.apps,
                    allowCommits: m.allowCommits,
                    allowDelegation: m.allowDelegation,
                    shareResults: m.shareResults,
                  };
                  const canClaim =
                    !m.claimed &&
                    !m.destroyed &&
                    !step.mismatchApp &&
                    !step.mismatchChannel &&
                    model.authenticated.has(m.browserId) &&
                    !channels[m.channelIdx]!.destroyed;

                  if (canClaim) {
                    const claimed = leases.claim(channels[chIdx]!, params);
                    assert.equal(claimed.allowCommits, m.allowCommits);
                    assert.equal(claimed.valid(), true);
                    m.claimed = true;
                  } else {
                    assert.throws(() => leases.claim(channels[chIdx]!, params));
                  }
                } else if (step.op === "deauth") {
                  model.authenticated.delete(browsers[step.browserIdx]!);
                } else if (step.op === "destroyChannel") {
                  channels[step.channelIdx]!.destroy();
                  for (const g of model.grants.values()) {
                    if (g.channelIdx === step.channelIdx) g.destroyed = true;
                  }
                } else if (step.op === "revokeBrowser") {
                  const target = browsers[step.browserIdx]!;
                  leases.revoke((b) => b === target);
                  for (const g of model.grants.values()) {
                    if (g.browserId === target) g.destroyed = true;
                  }
                }
              }
            } finally {
              leases.revoke(() => true);
              for (const ch of channels) ch.destroy();
            }
          },
        ),
        { numRuns: 50 },
      );
    });
  });
});

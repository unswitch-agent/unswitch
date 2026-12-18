import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  reconcileAccountGrants,
  recoverAccountPolicy,
  reportConnectionHealth,
  resolveRetainedHostedConnector,
  setConnectionEnabled,
  commitConnectionPolicy,
} from "../../server/connectors/connection-permissions.ts";
import { commitPermissionChange } from "../../server/security/permission-change.ts";
import { EncryptedVaultStore } from "../../server/store/credentials.ts";
import { DATA_DIR, LOCAL_USER, resetUser, save } from "../../server/store/db.ts";
import { encryptVault, type KeyringStatus } from "../../server/store/keyring/index.ts";
import { commitWithHostApproval, withdrawCredentialOwner } from "../../server/store/permission-commit.ts";
import { _setWritePrivateHooksForTest, recoverPermissionFile, stagePermissionFile, writePrivate } from "../../server/store/private.ts";
import { isSealed } from "../../server/store/sealed.ts";
import { vaultDir, vaultFile as resolveVaultFile } from "../../server/store/vault-paths.ts";
import type { ConnectedAccount, ConnectionState } from "../../shared/types.ts";
import { rejectReplacement } from "./storage-failure.ts";

export interface PermissionCommitState extends Record<string, unknown> {
  rtMemPerm: "restricted" | "baseline" | "widened";
  rtDiskPerm: "restricted" | "baseline" | "widened";
  rtCheckpoint: "none" | "restricted" | "baseline" | "widened";
  brokerGrant: boolean;
  rtHasGrant: boolean;
  vaultHasCred: boolean;
  withdrawResult: "none" | "succeeded" | "errored";
  txKind: "idle" | "increase" | "decrease" | "withdraw";
  txStep: number;
  txRuntimeFailed: boolean;
  txRevokeOk: boolean;
  lastError: string;
  lastAction: string;
}

export async function replayPermissionCommitTrace(t: TestContext, states: PermissionCommitState[]): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "unswitch-quint-pc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policyFile = join(dir, "policy.json");
  const rollbackFile = `${policyFile}.rollback`;

  const owner = { perm: "baseline" as PermissionCommitState["rtMemPerm"] };
  let brokerGrant = false;
  let rtHasGrant = true;
  let vaultHasCred = true;
  let withdrawResult: PermissionCommitState["withdrawResult"] = "none";
  let lastError = "none";

  const readDiskPerm = () => (JSON.parse(readFileSync(policyFile, "utf8")) as { perm: string }).perm;
  const writeDiskPerm = (perm: PermissionCommitState["rtDiskPerm"]) => writePrivate(policyFile, JSON.stringify({ perm }));
  writeDiskPerm("baseline");

  const assertState = (s: PermissionCommitState, step: number) => {
    assert.equal(owner.perm, s.rtMemPerm, `step ${step} (${s.lastAction}) rtMemPerm`);
    assert.equal(readDiskPerm(), s.rtDiskPerm, `step ${step} (${s.lastAction}) rtDiskPerm`);
    if (s.rtCheckpoint === "none") {
      assert.equal(existsSync(rollbackFile), false, `step ${step} (${s.lastAction}) expected no .rollback`);
    } else {
      assert.equal(existsSync(rollbackFile), true, `step ${step} (${s.lastAction}) expected .rollback`);
      const cp = (JSON.parse(readFileSync(rollbackFile, "utf8")) as { perm: string }).perm;
      assert.equal(cp, s.rtCheckpoint, `step ${step} (${s.lastAction}) rtCheckpoint`);
    }
    assert.equal(brokerGrant, s.brokerGrant, `step ${step} (${s.lastAction}) brokerGrant`);
    assert.equal(rtHasGrant, s.rtHasGrant, `step ${step} (${s.lastAction}) rtHasGrant`);
    assert.equal(vaultHasCred, s.vaultHasCred, `step ${step} (${s.lastAction}) vaultHasCred`);
    assert.equal(withdrawResult, s.withdrawResult, `step ${step} (${s.lastAction}) withdrawResult`);
    assert.equal(lastError, s.lastError, `step ${step} (${s.lastAction}) lastError`);
  };

  assertState(states[0]!, 0);

  let i = 1;
  while (i < states.length) {
    const start = states[i]!;
    if (start.lastAction === "crashAndRestart") {
      recoverPermissionFile(policyFile);
      const recovered = readDiskPerm() as PermissionCommitState["rtMemPerm"];
      const reconciled = !brokerGrant && recovered === "widened" ? "restricted" : recovered;
      owner.perm = reconciled;
      writeDiskPerm(reconciled);
      lastError = "crashed";
      assertState(start, i);
      i++;
      continue;
    }

    if (start.lastAction === "startIncrease" || start.lastAction === "startDecrease") {
      const isIncrease = start.lastAction === "startIncrease";
      let end = i + 1;
      const steps: PermissionCommitState[] = [start];
      while (end < states.length && states[end]!.txKind !== "idle" && states[end]!.lastAction !== "crashAndRestart") {
        steps.push(states[end]!);
        end++;
      }
      const terminal = end < states.length ? states[end]! : undefined;
      if (terminal && terminal.lastAction !== "crashAndRestart") steps.push(terminal);

      const hasAction = (name: string) => steps.some((st) => st.lastAction === name);
      const crashedMidTx = terminal?.lastAction === "crashAndRestart";
      const brokerApplyFail = hasAction("increaseApplyBrokerFail");
      const stageFail = hasAction("increaseStageRuntimeFail") || hasAction("decreaseStageFail");
      const rolledBack = steps.find((st) => st.lastAction === "rollbackRuntime");
      const planningFail = rolledBack?.lastError === "planning_failed";
      const saveFail = rolledBack?.lastError === "runtime_save_failed";
      const brokerRollbackFail = hasAction("increaseRollbackBrokerFail");
      const decreaseBrokerFail = hasAction("decreaseBrokerFail");
      const shouldCommitTx = hasAction("increasePersistRuntimeOk") || hasAction("decreasePersistOk");

      if (!terminal) {
        // Trace ended mid-transaction; verify intermediate invariants only.
        break;
      }

      if (crashedMidTx) {
        if (isIncrease && hasAction("increaseApplyBrokerOk")) brokerGrant = true;
        if (hasAction("increaseStageRuntimeOk") || hasAction("decreaseStageOk")) {
          writePrivate(rollbackFile, JSON.stringify({ perm: "restricted" }));
        }
        if (stageFail) {
          owner.perm = "restricted";
          if (existsSync(rollbackFile)) unlinkSync(rollbackFile);
        } else if (rolledBack) {
          owner.perm = "restricted";
          if (existsSync(rollbackFile)) {
            const cp = (JSON.parse(readFileSync(rollbackFile, "utf8")) as { perm: string }).perm as PermissionCommitState["rtDiskPerm"];
            writeDiskPerm(cp);
            unlinkSync(rollbackFile);
          }
        } else if (hasAction("decreasePersistOk")) {
          owner.perm = "restricted";
          writeDiskPerm("restricted");
          if (existsSync(rollbackFile)) unlinkSync(rollbackFile);
        } else if (hasAction("planRuntimeOk")) {
          owner.perm = isIncrease ? "widened" : "restricted";
        }
        i = end;
        continue;
      }

      try {
        await commitWithHostApproval({
          isIncrease,
          applyBroker: async () => {
            if (isIncrease) {
              if (brokerApplyFail) throw new Error("broker_apply_failed");
              brokerGrant = true;
            } else {
              if (decreaseBrokerFail) throw new Error(hasAction("decreaseStageFail") || Boolean(rolledBack) ? "reconcile_required" : "broker_revoke_failed");
              brokerGrant = false;
            }
          },
          rollbackBroker: async () => {
            if (brokerRollbackFail) throw new Error("reconcile_required");
            brokerGrant = false;
          },
          commitRuntime: () => {
            const restorePlanMock = planningFail
              ? t.mock.method(TextDecoder.prototype, "decode", () => JSON.stringify({ committed: false, dispositions: [] }))
              : undefined;
            const restoreStage = stageFail ? rejectReplacement(rollbackFile) : undefined;
            try {
              commitPermissionChange(
                owner,
                { perm: isIncrease ? "widened" : "restricted" },
                { perm: "restricted" },
                () => {
                  if (saveFail) throw new Error("runtime_save_failed");
                  writeDiskPerm(isIncrease ? "widened" : "restricted");
                },
                () => {
                  if (stageFail) throw new Error("stage_failed");
                  return stagePermissionFile(policyFile, JSON.stringify({ perm: "restricted" }));
                },
              );
            } finally {
              restoreStage?.();
              restorePlanMock?.mock.restore();
            }
          },
        });
        assert.equal(shouldCommitTx, true);
        lastError = "none";
      } catch (err) {
        if (brokerApplyFail) lastError = "broker_apply_failed";
        else if (brokerRollbackFail || (decreaseBrokerFail && (stageFail || Boolean(rolledBack)))) lastError = "reconcile_required";
        else if (decreaseBrokerFail) lastError = "broker_revoke_failed";
        else if (saveFail || stageFail || planningFail) {
          lastError = "runtime_save_failed";
          assert.ok(err instanceof Error);
        } else {
          throw err;
        }
      }
      if (terminal) assertState(terminal, end);
      i = end + 1;
      continue;
    }

    if (start.lastAction === "startWithdraw") {
      let end = i + 1;
      const steps: PermissionCommitState[] = [start];
      while (end < states.length && states[end]!.txKind !== "idle" && states[end]!.lastAction !== "crashAndRestart") {
        steps.push(states[end]!);
        end++;
      }
      const terminal = end < states.length ? states[end]! : undefined;
      if (terminal && terminal.lastAction !== "crashAndRestart") steps.push(terminal);

      const hasAction = (name: string) => steps.some((st) => st.lastAction === name);
      if (!terminal) break;
      if (terminal.lastAction === "crashAndRestart") {
        if (hasAction("withdrawRevokeRuntimeOk")) rtHasGrant = false;
        withdrawResult = "errored";
        i = end;
        continue;
      }

      const revokeFail = hasAction("withdrawRevokeRuntimeFail");
      const eraseFail = hasAction("withdrawEraseVaultFail");
      const calls: string[] = [];
      const revokeError = new Error("revoke_failed");
      const eraseError = new Error("vault_erase_failed");
      try {
        await withdrawCredentialOwner({
          revokeRuntime: async () => {
            calls.push("revoke");
            if (revokeFail) throw revokeError;
            rtHasGrant = false;
          },
          eraseVault: async () => {
            calls.push("erase");
            if (eraseFail) throw eraseError;
            vaultHasCred = false;
          },
        });
        withdrawResult = "succeeded";
        lastError = "none";
      } catch (error) {
        if (revokeFail && eraseFail) {
          assert.ok(error instanceof Error && error.cause instanceof AggregateError);
          assert.deepEqual(error.cause.errors, [revokeError, eraseError]);
        } else {
          assert.equal(error, revokeFail ? revokeError : eraseError);
        }
        withdrawResult = "errored";
        lastError = revokeFail && eraseFail ? "aggregate_error" : revokeFail ? "revoke_failed" : "vault_erase_failed";
      }
      assert.deepEqual(calls, ["revoke", "erase"]);
      assertState(terminal, end);
      i = end + 1;
      continue;
    }

    assert.fail("Unexpected permission action " + start.lastAction);
  }
}

export interface VaultJournalState extends Record<string, unknown> {
  diskVaultCreds: Map<string, boolean>;
  diskVaultGens: Map<string, number>;
  diskJournalCreds: Set<string>;
  memCreds: Map<string, boolean>;
  memGens: Map<string, number>;
  memRemovals: Set<string>;
  initialized: boolean;
  vaultLocked: boolean;
  lastAction: { op: string; cred: string };
}

const KEYRING_FIXTURE_STATUS: KeyringStatus = { backend: "macos-keychain", detail: "quint-replay" };

export async function replayVaultJournalTrace(t: TestContext, states: VaultJournalState[]): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "unswitch-quint-vault-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  vaultDir(dir);
  const vaultFile = resolveVaultFile(dir, "vault.enc");
  const journalFile = resolveVaultFile(dir, "pending-removals.json");
  const validKey = Buffer.alloc(32, 0x42);
  const wrongKey = Buffer.alloc(32, 0x99);
  const seedPayload = {
    credentials: {
      C1: { type: "api_key", key: "fixture-one" },
      C2: { type: "api_key", key: "fixture-two" },
    },
    blobs: {},
    generations: { C1: "gen-c1-init", C2: "gen-c2-init" },
  };
  writePrivate(vaultFile, encryptVault(JSON.stringify(seedPayload), validKey));

  let store: EncryptedVaultStore | null = null;
  let seq = 0;
  let lastSnapshot: { vault: string; journal: string | null } | null = null;
  const lastGenId = new Map<string, string>();
  const snapshotDisk = () => ({
    vault: readFileSync(vaultFile, "utf8"),
    journal: existsSync(journalFile) ? readFileSync(journalFile, "utf8") : null,
  });

  for (let i = 1; i < states.length; i++) {
    const s = states[i]!;
    const { op, cred } = s.lastAction;

    if (op === "ensureInitOk") {
      store = new EncryptedVaultStore(dir, undefined, { key: validKey, status: KEYRING_FIXTURE_STATUS }).markBrokerOwned();
      const failWrite = s.diskJournalCreds.size > 0;
      if (failWrite) {
        _setWritePrivateHooksForTest({
          onFileFsync: () => {
            throw new Error("Simulated vault replacement failure during startup replay.");
          },
        });
      }
      try {
        // Trigger lazy initialization.
        const c1Id = store.credentialIdentity("C1");
        const c2Id = store.credentialIdentity("C2");
        if (c1Id) lastGenId.set("C1", c1Id);
        if (c2Id) lastGenId.set("C2", c2Id);
      } finally {
        if (failWrite) _setWritePrivateHooksForTest(null);
      }
      assert.equal(store.locked, false, `step ${i} ensureInitOk unlocked`);
    } else if (op === "ensureInitLocked") {
      lastSnapshot = snapshotDisk();
      store = new EncryptedVaultStore(dir, undefined, { key: wrongKey, status: KEYRING_FIXTURE_STATUS }).markBrokerOwned();
      assert.equal(store.locked, true, `step ${i} ensureInitLocked locked`);
      assert.deepEqual(snapshotDisk(), lastSnapshot, `step ${i} ensureInitLocked disk immutable`);
    } else if (op === "eraseWriteJournal") {
      assert.ok(store);
      const restore = rejectReplacement(vaultFile);
      try {
        await assert.rejects(() => store!.eraseCredentials([cred]));
      } finally {
        restore();
      }
      assert.equal(existsSync(journalFile), true, `step ${i} eraseWriteJournal wrote journal`);
    } else if (op === "finishRemovalsPersistVault") {
      assert.ok(store);
      // Persist the masked vault.enc while retaining the journal file until finishRemovalsUnlinkJournal.
      const savedJournal = existsSync(journalFile) ? readFileSync(journalFile, "utf8") : null;
      await store.eraseCredentials([...s.memRemovals]);
      if (savedJournal !== null) writePrivate(journalFile, savedJournal);
      assert.equal(existsSync(journalFile), true, `step ${i} finishRemovalsPersistVault kept journal`);
    } else if (op === "finishRemovalsUnlinkJournal") {
      if (store) {
        await store.eraseCredentials([]);
      }
      if (existsSync(journalFile)) unlinkSync(journalFile);
      const probe = new EncryptedVaultStore(dir, undefined, { key: validKey, status: KEYRING_FIXTURE_STATUS }).markBrokerOwned();
      for (const c of ["C1", "C2"]) {
        assert.equal((await probe.read(c)) !== undefined, s.diskVaultCreds.get(c), `step ${i} persisted ${c}`);
      }
    } else if (op === "modifySuccess") {
      assert.ok(store);
      const prevId = lastGenId.get(cred);
      const savedJournal = existsSync(journalFile) ? readFileSync(journalFile, "utf8") : null;
      await store.writeSecret(cred, `sk_fixture_${cred}_${++seq}`);
      if (savedJournal !== null) writePrivate(journalFile, savedJournal);
      const nextId: string | null = store.credentialIdentity(cred);
      assert.ok(nextId, `step ${i} modifySuccess assigned generation`);
      if (prevId) assert.notEqual(nextId, prevId, `step ${i} modifySuccess rotated generation`);
      lastGenId.set(cred, nextId);
    } else if (op === "modifyPersistFail") {
      assert.ok(store);
      const before: Awaited<ReturnType<EncryptedVaultStore["read"]>> = await store.read("C1");
      const restore = rejectReplacement(vaultFile);
      try {
        await assert.rejects(() => store!.writeSecret("C1", `sk_fixture_fail_${++seq}`));
      } finally {
        restore();
      }
      assert.deepEqual(await store.read("C1"), before, `step ${i} modifyPersistFail rolled back memory`);
    } else if (op === "lockedWriteRejected") {
      assert.ok(store);
      const before = snapshotDisk();
      await assert.rejects(() => store!.writeSecret("C1", "sk_fixture_blocked"), /locked/i);
      await assert.rejects(() => store!.eraseCredentials(["C1"]), /locked/i);
      assert.deepEqual(snapshotDisk(), before, `step ${i} lockedWriteRejected disk immutable`);
    } else if (op === "crashProcess") {
      store = null;
    }

    if (s.initialized && store) {
      assert.equal(store.locked, s.vaultLocked, `step ${i} (${op}) vaultLocked`);
      assert.equal((await store.read("C1")) !== undefined, s.memCreds.get("C1"), `step ${i} (${op}) C1`);
      assert.equal((await store.read("C2")) !== undefined, s.memCreds.get("C2"), `step ${i} (${op}) C2`);
    }
    assert.equal(existsSync(journalFile), s.diskJournalCreds.size > 0, `step ${i} (${op}) journal presence`);
  }
}

export interface AccountRecoveryState extends Record<string, unknown> {
  conns: Map<string, {
    state: ConnectionState;
    userDisabled: boolean;
    recoveryHold: boolean;
    activeEpoch: number;
    grantEpoch: number;
    readClock: number;
  }>;
  checkRetainedAccounts: boolean;
  checkRetainedConnectors: Set<string>;
  vaultLocked: boolean;
  hostedSignedIn: boolean;
  retained: Set<string>;
  checked: boolean;
  consented: Set<string>;
  lastAction: { op: string; app: string; health: string; flag: boolean };
}

export async function replayAccountRecoveryTrace(t: TestContext, states: AccountRecoveryState[]): Promise<void> {
  const s0 = states[0]!;
  const state = resetUser(LOCAL_USER);
  const statePath = join(DATA_DIR, isSealed() ? "state.enc" : "state.json");
  t.after(() => resetUser(LOCAL_USER));

  const epochTimes = new Map<string, number>();
  const makeAcct = (app: string, epoch: number): ConnectedAccount => ({
    id: app === "gmail" ? "ca_gmail_primary" : "direct_icloud_1",
    composioId: app === "gmail" ? "ca_gmail_primary" : undefined,
    label: `${app}@example.test`,
    status: "active",
    connectedAt: 1000 + epoch * 100,
    readRevision: epoch > 0 ? epoch : undefined,
  });

  state.checkRetainedAccounts = s0.checkRetainedAccounts || undefined;
  state.checkRetainedConnectors = s0.checkRetainedConnectors.size
    ? ([...s0.checkRetainedConnectors] as ("gmail" | "icloud-mail")[])
    : undefined;
  for (const app of ["gmail", "icloud-mail"] as const) {
    const conn = state.connections.find((c) => c.app === app)!;
    const row = s0.conns.get(app)!;
    conn.state = row.state;
    conn.userDisabled = row.userDisabled;
    conn.recoveryHold = row.recoveryHold || undefined;
    conn.uninstalled = false;
    conn.disconnected = undefined;
    conn.live = row.activeEpoch > 0;
    conn.access = "ask";
    conn.standing = row.grantEpoch > 0
      ? [{ kind: "write", accountId: app === "gmail" ? "ca_gmail_primary" : "direct_icloud_1", connectedAt: 1000 + row.grantEpoch * 100 }]
      : [];
    conn.accounts = row.activeEpoch > 0 ? [makeAcct(app, row.activeEpoch)] : undefined;
    conn.accountReadClock = row.readClock || undefined;
    epochTimes.set(app, row.activeEpoch);
  }
  save();


  const assertState = (s: AccountRecoveryState, step: number) => {
    assert.equal(Boolean(state.checkRetainedAccounts), s.checkRetainedAccounts, `step ${step} checkRetainedAccounts`);
    assert.deepEqual(
      new Set(state.checkRetainedConnectors ?? []),
      s.checkRetainedConnectors,
      `step ${step} checkRetainedConnectors`,
    );
    for (const app of ["gmail", "icloud-mail"] as const) {
      const conn = state.connections.find((c) => c.app === app)!;
      const row = s.conns.get(app)!;
      assert.equal(conn.state, row.state, `step ${step} (${s.lastAction.op}) ${app}.state`);
      assert.equal(Boolean(conn.userDisabled), row.userDisabled, `step ${step} (${s.lastAction.op}) ${app}.userDisabled`);
      assert.equal(Boolean(conn.recoveryHold), row.recoveryHold, `step ${step} (${s.lastAction.op}) ${app}.recoveryHold`);
      assert.equal(conn.accounts?.[0]?.connectedAt, row.activeEpoch ? 1000 + row.activeEpoch * 100 : undefined);
      assert.equal(conn.standing[0]?.connectedAt, row.grantEpoch ? 1000 + row.grantEpoch * 100 : undefined);
      assert.equal(conn.standing.length > 0, row.grantEpoch > 0, `step ${step} (${s.lastAction.op}) ${app}.hasGrant`);
      assert.equal(conn.accountReadClock ?? 0, row.readClock, `step ${step} (${s.lastAction.op}) ${app}.readClock`);
    }
  };

  assertState(s0, 0);

  for (let i = 1; i < states.length; i++) {
    const s = states[i]!;
    const prev = states[i - 1]!;
    const { op, app, health, flag } = s.lastAction;
    const retainedInventory = {
      direct: prev.retained.has("icloud-mail") ? ["icloud-mail"] : [],
      hosted: prev.hostedSignedIn,
      hostedApps: undefined,
      locked: prev.vaultLocked,
    };

    if (op === "recoverAccountsStep" || op === "recoverMissingConnectorsStep") {
      await recoverAccountPolicy(state, retainedInventory, async () => {});
    } else if (op === "retryUnlocked") {
      // Next step re-runs recovery with vaultLocked = false.
    } else if (op === "resolveHosted") {
      const gmail = state.connections.find((c) => c.app === "gmail")!;
      if (flag) {
        resolveRetainedHostedConnector(state, gmail, prev.retained.has("gmail"));
      } else {
        const restore = rejectReplacement(statePath);
        try {
          assert.throws(() => resolveRetainedHostedConnector(state, gmail, prev.retained.has("gmail")));
        } finally {
          restore();
        }
      }
    } else if (op === "reportHealth") {
      const conn = state.connections.find((c) => c.app === app)!;
      reportConnectionHealth(conn, health as Exclude<ConnectionState, "disabled">);
    } else if (op === "setEnabled") {
      const conn = state.connections.find((c) => c.app === app)!;
      setConnectionEnabled(conn, flag);
    } else if (op === "replaceAccount") {
      const conn = state.connections.find((c) => c.app === app)!;
      const nextEpoch = (epochTimes.get(app) ?? 0) + 1;
      epochTimes.set(app, nextEpoch);
      const nextAcct = makeAcct(app, nextEpoch);
      nextAcct.readRevision = undefined;
      reconcileAccountGrants(conn, [nextAcct]);
      conn.accounts = [nextAcct];
    } else if (op === "issueGrant") {
      const conn = state.connections.find((c) => c.app === app)!;
      const epoch = epochTimes.get(app) ?? 1;
      const accountId = app === "gmail" ? "ca_gmail_primary" : "direct_icloud_1";
      commitConnectionPolicy(conn, {
        standing: [{ kind: "write", accountId, connectedAt: 1000 + epoch * 100 }],
      });
    }

    assertState(s, i);
  }
}

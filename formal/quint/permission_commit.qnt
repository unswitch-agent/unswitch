// Formal model of multi-owner permission transitions across:
// - server/security/permission-change.ts (`commitPermissionChange`, `recoverHostChange`)
// - server/store/permission-commit.ts (`commitWithHostApproval`, `withdrawCredentialOwner`)
module permission_commit {
  type PermLevel = str // "restricted" | "baseline" | "widened"
  type TxKind = str    // "idle" | "increase" | "decrease" | "withdraw"

  var rtMemPerm: PermLevel
  var rtDiskPerm: PermLevel
  var rtCheckpoint: str // "none" | PermLevel
  var brokerGrant: bool

  var rtHasGrant: bool
  var vaultHasCred: bool
  var withdrawResult: str // "none" | "succeeded" | "errored"

  var txKind: TxKind
  var txStep: int
  var txRuntimeFailed: bool
  var txRevokeOk: bool
  var lastError: str

  action init = all {
    rtMemPerm' = "baseline",
    rtDiskPerm' = "baseline",
    rtCheckpoint' = "none",
    brokerGrant' = false,
    rtHasGrant' = true,
    vaultHasCred' = true,
    withdrawResult' = "none",
    txKind' = "idle",
    txStep' = 0,
    txRuntimeFailed' = false,
    txRevokeOk' = false,
    lastError' = "none",
  }

  // --- Increase transaction (`commitWithHostApproval({ isIncrease: true, ... })`) ---

  action startIncrease = all {
    txKind == "idle",
    rtMemPerm != "widened",
    txKind' = "increase",
    txStep' = 1,
    txRuntimeFailed' = false,
    lastError' = "none",
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    brokerGrant' = brokerGrant,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action increaseApplyBrokerOk = all {
    txKind == "increase",
    txStep == 1,
    brokerGrant' = true,
    txStep' = 2,
    txKind' = txKind,
    txRuntimeFailed' = txRuntimeFailed,
    lastError' = lastError,
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action increaseApplyBrokerFail = all {
    txKind == "increase",
    txStep == 1,
    txKind' = "idle",
    txStep' = 0,
    lastError' = "broker_apply_failed",
    brokerGrant' = brokerGrant,
    txRuntimeFailed' = txRuntimeFailed,
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  // `commitPermissionChange` prepares a restrictive checkpoint before writing `next`.
  action increaseStageRuntimeOk = all {
    txKind == "increase",
    txStep == 2,
    rtCheckpoint' = "restricted",
    txStep' = 3,
    txKind' = txKind,
    brokerGrant' = brokerGrant,
    txRuntimeFailed' = txRuntimeFailed,
    lastError' = lastError,
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action increaseStageRuntimeFail = all {
    txKind == "increase",
    txStep == 2,
    rtMemPerm' = "restricted",
    rtCheckpoint' = "none",
    txStep' = 4,
    txKind' = txKind,
    brokerGrant' = brokerGrant,
    txRuntimeFailed' = txRuntimeFailed,
    lastError' = lastError,
    rtDiskPerm' = rtDiskPerm,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action increasePersistRuntimeOk = all {
    txKind == "increase",
    txStep == 3,
    rtMemPerm' = "widened",
    rtDiskPerm' = "widened",
    rtCheckpoint' = "none",
    txKind' = "idle",
    txStep' = 0,
    lastError' = "none",
    brokerGrant' = brokerGrant,
    txRuntimeFailed' = txRuntimeFailed,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action increasePersistRuntimeFail = all {
    txKind == "increase",
    txStep == 3,
    rtMemPerm' = "restricted",
    rtCheckpoint' = "none",
    txStep' = 4,
    txKind' = txKind,
    brokerGrant' = brokerGrant,
    txRuntimeFailed' = txRuntimeFailed,
    lastError' = lastError,
    rtDiskPerm' = rtDiskPerm,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action increaseRollbackBrokerOk = all {
    txKind == "increase",
    txStep == 4,
    brokerGrant' = false,
    txKind' = "idle",
    txStep' = 0,
    lastError' = "runtime_save_failed",
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    txRuntimeFailed' = txRuntimeFailed,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action increaseRollbackBrokerFail = all {
    txKind == "increase",
    txStep == 4,
    txKind' = "idle",
    txStep' = 0,
    lastError' = "reconcile_required",
    brokerGrant' = brokerGrant,
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    txRuntimeFailed' = txRuntimeFailed,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  // --- Decrease transaction (`commitWithHostApproval({ isIncrease: false, ... })`) ---

  action startDecrease = all {
    txKind == "idle",
    txKind' = "decrease",
    txStep' = 1,
    txRuntimeFailed' = false,
    lastError' = "none",
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    brokerGrant' = brokerGrant,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  // Step 1a: `stagePermissionRecovery` succeeds and writes `.rollback` with the restriction.
  action decreaseStageOk = all {
    txKind == "decrease",
    txStep == 1,
    rtCheckpoint' = "restricted",
    txStep' = 2,
    txKind' = txKind,
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    brokerGrant' = brokerGrant,
    txRuntimeFailed' = txRuntimeFailed,
    lastError' = lastError,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  // Step 1b: `stagePermissionRecovery` itself fails before `.rollback` reaches disk;
  // `commitPermissionChange` still keeps the restriction active in memory and proceeds to broker revoke.
  action decreaseStageFail = all {
    txKind == "decrease",
    txStep == 1,
    rtMemPerm' = "restricted",
    rtCheckpoint' = "none",
    txRuntimeFailed' = true,
    txStep' = 3,
    txKind' = txKind,
    rtDiskPerm' = rtDiskPerm,
    brokerGrant' = brokerGrant,
    lastError' = lastError,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action decreasePersistOk = all {
    txKind == "decrease",
    txStep == 2,
    rtMemPerm' = "restricted",
    rtDiskPerm' = "restricted",
    rtCheckpoint' = "none",
    txRuntimeFailed' = false,
    txStep' = 3,
    txKind' = txKind,
    brokerGrant' = brokerGrant,
    lastError' = lastError,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  // When `savePermissions` fails after `stagePermissionRecovery`, `finish(false)` runs
  // `recoverPermissionFile` which renames `.rollback` over `stateFile()`, persisting `"restricted"`.
  action decreasePersistFail = all {
    txKind == "decrease",
    txStep == 2,
    rtMemPerm' = "restricted",
    rtDiskPerm' = if (rtCheckpoint != "none") rtCheckpoint else rtDiskPerm,
    rtCheckpoint' = "none",
    txRuntimeFailed' = true,
    txStep' = 3,
    txKind' = txKind,
    brokerGrant' = brokerGrant,
    lastError' = lastError,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action decreaseBrokerOk = all {
    txKind == "decrease",
    txStep == 3,
    brokerGrant' = false,
    txKind' = "idle",
    txStep' = 0,
    lastError' = if (txRuntimeFailed) "runtime_save_failed" else "none",
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    txRuntimeFailed' = txRuntimeFailed,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action decreaseBrokerFail = all {
    txKind == "decrease",
    txStep == 3,
    txKind' = "idle",
    txStep' = 0,
    lastError' = if (txRuntimeFailed) "reconcile_required" else "broker_revoke_failed",
    brokerGrant' = brokerGrant,
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    txRuntimeFailed' = txRuntimeFailed,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  // --- Multi-owner credential withdrawal (`withdrawCredentialOwner`) ---

  action startWithdraw = all {
    txKind == "idle",
    txKind' = "withdraw",
    txStep' = 1,
    txRevokeOk' = false,
    withdrawResult' = "none",
    lastError' = "none",
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    brokerGrant' = brokerGrant,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    txRuntimeFailed' = txRuntimeFailed,
  }

  action withdrawRevokeRuntimeOk = all {
    txKind == "withdraw",
    txStep == 1,
    rtHasGrant' = false,
    txRevokeOk' = true,
    txStep' = 2,
    txKind' = txKind,
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    brokerGrant' = brokerGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRuntimeFailed' = txRuntimeFailed,
    lastError' = lastError,
  }

  action withdrawRevokeRuntimeFail = all {
    txKind == "withdraw",
    txStep == 1,
    txRevokeOk' = false,
    txStep' = 2,
    txKind' = txKind,
    rtHasGrant' = rtHasGrant,
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    brokerGrant' = brokerGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRuntimeFailed' = txRuntimeFailed,
    lastError' = lastError,
  }

  action withdrawEraseVaultOk = all {
    txKind == "withdraw",
    txStep == 2,
    vaultHasCred' = false,
    txKind' = "idle",
    txStep' = 0,
    withdrawResult' = if (txRevokeOk) "succeeded" else "errored",
    lastError' = if (txRevokeOk) "none" else "revoke_failed",
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    brokerGrant' = brokerGrant,
    rtHasGrant' = rtHasGrant,
    txRuntimeFailed' = txRuntimeFailed,
    txRevokeOk' = txRevokeOk,
  }

  action withdrawEraseVaultFail = all {
    txKind == "withdraw",
    txStep == 2,
    txKind' = "idle",
    txStep' = 0,
    withdrawResult' = "errored",
    lastError' = if (txRevokeOk) "vault_erase_failed" else "aggregate_error",
    vaultHasCred' = vaultHasCred,
    rtMemPerm' = rtMemPerm,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    brokerGrant' = brokerGrant,
    rtHasGrant' = rtHasGrant,
    txRuntimeFailed' = txRuntimeFailed,
    txRevokeOk' = txRevokeOk,
  }

  // --- Arbitrary crash & restart recovery (`recoverPermissionFile` + startup reconciliation) ---
  // Note: Quint verification uncovered that `noUnpersistedIncrease` across a pre-checkpoint
  // disk failure (`decreaseStageFail`) followed by crash+restart relies on startup reconciliation:
  // `reconcileFoldersWithBroker` (`server/index.ts:120`) enforces this for shared folders;
  // `icloud-drive` still fails closed at the broker via `brokerGrant == false` (`host-permissions.ts`),
  // though its runtime `Connection` row has no matching startup reconciliation hook.

  action crashAndRestart = {
    val recovered = if (rtCheckpoint != "none") rtCheckpoint else rtDiskPerm
    val reconciled = if (not(brokerGrant) and recovered == "widened") "restricted" else recovered
    all {
      rtMemPerm' = reconciled,
      rtDiskPerm' = reconciled,
      rtCheckpoint' = "none",
      txKind' = "idle",
      txStep' = 0,
      txRuntimeFailed' = false,
      txRevokeOk' = false,
      withdrawResult' = if (txKind == "withdraw") "errored" else withdrawResult,
      lastError' = "crashed",
      brokerGrant' = brokerGrant,
      rtHasGrant' = rtHasGrant,
      vaultHasCred' = vaultHasCred,
    }
  }

  action step = any {
    startIncrease,
    increaseApplyBrokerOk,
    increaseApplyBrokerFail,
    increaseStageRuntimeOk,
    increaseStageRuntimeFail,
    increasePersistRuntimeOk,
    increasePersistRuntimeFail,
    increaseRollbackBrokerOk,
    increaseRollbackBrokerFail,
    startDecrease,
    decreaseStageOk,
    decreaseStageFail,
    decreasePersistOk,
    decreasePersistFail,
    decreaseBrokerOk,
    decreaseBrokerFail,
    startWithdraw,
    withdrawRevokeRuntimeOk,
    withdrawRevokeRuntimeFail,
    withdrawEraseVaultOk,
    withdrawEraseVaultFail,
    crashAndRestart,
  }

  // Invariant 1: Runtime memory never holds an unpersisted or unconfirmed permission increase.
  val noUnpersistedIncrease =
    (txKind == "idle") implies (rtMemPerm == "widened" implies (rtDiskPerm == "widened" and brokerGrant))

  // Invariant 2: When a permission save fails while idle, no unconfirmed increase survives in memory,
  // and a failed decrease leaves restrictions enforced in memory.
  val restrictionsSurviveFailure =
    (txKind == "idle" and lastError == "runtime_save_failed") implies (rtMemPerm == "restricted")

  // Invariant 3: A completed withdrawal never reports success unless both runtime and vault erased ownership.
  val withdrawalConsistentOrErrored =
    (withdrawResult == "succeeded") implies (not(rtHasGrant) and not(vaultHasCred))
}

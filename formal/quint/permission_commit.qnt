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
  var lastAction: str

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
    lastAction' = "init",
  }

  // --- Increase transaction (`commitWithHostApproval({ isIncrease: true, ... })`) ---

  action startIncrease = all {
    txKind == "idle",
    rtMemPerm != "widened",
    txKind' = "increase",
    txStep' = 1,
    txRuntimeFailed' = false,
    lastError' = "none",
    lastAction' = "startIncrease",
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
    lastAction' = "increaseApplyBrokerOk",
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
    lastAction' = "increaseApplyBrokerFail",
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
    lastAction' = "increaseStageRuntimeOk",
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
    txStep' = 5,
    txKind' = txKind,
    brokerGrant' = brokerGrant,
    txRuntimeFailed' = true,
    lastError' = lastError,
    lastAction' = "increaseStageRuntimeFail",
    rtDiskPerm' = rtDiskPerm,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  // Both directions first stage a restrictive checkpoint. Only a valid WASM
  // plan allows the synchronous tentative assignment used by savePermissions.
  val planning = (txKind == "increase" and txStep == 3) or (txKind == "decrease" and txStep == 2)
  val persisting = (txKind == "increase" and txStep == 4) or (txKind == "decrease" and txStep == 3)

  action planRuntimeOk = all {
    planning,
    rtMemPerm' = if (txKind == "increase") "widened" else "restricted",
    txStep' = txStep + 1,
    txKind' = txKind,
    rtDiskPerm' = rtDiskPerm,
    rtCheckpoint' = rtCheckpoint,
    brokerGrant' = brokerGrant,
    txRuntimeFailed' = txRuntimeFailed,
    lastError' = lastError,
    lastAction' = "planRuntimeOk",
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  // A missing or invalid plan and a failed save take the same JS rollback.
  // finish(false) restores the staged file without calling the kernel again.
  action rollbackRuntime = all {
    planning or persisting,
    rtMemPerm' = "restricted",
    rtDiskPerm' = rtCheckpoint,
    rtCheckpoint' = "none",
    txStep' = if (txKind == "increase") 5 else 4,
    txKind' = txKind,
    brokerGrant' = brokerGrant,
    txRuntimeFailed' = true,
    lastError' = if (planning) "planning_failed" else "runtime_save_failed",
    lastAction' = "rollbackRuntime",
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action increasePersistRuntimeOk = all {
    txKind == "increase",
    txStep == 4,
    rtMemPerm' = "widened",
    rtDiskPerm' = "widened",
    rtCheckpoint' = "none",
    txKind' = "idle",
    txStep' = 0,
    lastError' = "none",
    lastAction' = "increasePersistRuntimeOk",
    brokerGrant' = brokerGrant,
    txRuntimeFailed' = txRuntimeFailed,
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action increaseRollbackBrokerOk = all {
    txKind == "increase",
    txStep == 5,
    brokerGrant' = false,
    txKind' = "idle",
    txStep' = 0,
    lastError' = "runtime_save_failed",
    lastAction' = "increaseRollbackBrokerOk",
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
    txStep == 5,
    txKind' = "idle",
    txStep' = 0,
    lastError' = "reconcile_required",
    lastAction' = "increaseRollbackBrokerFail",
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
    lastAction' = "startDecrease",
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
    lastAction' = "decreaseStageOk",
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
    txStep' = 4,
    txKind' = txKind,
    rtDiskPerm' = rtDiskPerm,
    brokerGrant' = brokerGrant,
    lastError' = lastError,
    lastAction' = "decreaseStageFail",
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action decreasePersistOk = all {
    txKind == "decrease",
    txStep == 3,
    rtMemPerm' = "restricted",
    rtDiskPerm' = "restricted",
    rtCheckpoint' = "none",
    txRuntimeFailed' = false,
    txStep' = 4,
    txKind' = txKind,
    brokerGrant' = brokerGrant,
    lastError' = lastError,
    lastAction' = "decreasePersistOk",
    rtHasGrant' = rtHasGrant,
    vaultHasCred' = vaultHasCred,
    withdrawResult' = withdrawResult,
    txRevokeOk' = txRevokeOk,
  }

  action decreaseBrokerOk = all {
    txKind == "decrease",
    txStep == 4,
    brokerGrant' = false,
    txKind' = "idle",
    txStep' = 0,
    lastError' = if (txRuntimeFailed) "runtime_save_failed" else "none",
    lastAction' = "decreaseBrokerOk",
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
    txStep == 4,
    txKind' = "idle",
    txStep' = 0,
    lastError' = if (txRuntimeFailed) "reconcile_required" else "broker_revoke_failed",
    lastAction' = "decreaseBrokerFail",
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
    lastAction' = "startWithdraw",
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
    lastAction' = "withdrawRevokeRuntimeOk",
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
    lastAction' = "withdrawRevokeRuntimeFail",
  }

  action withdrawEraseVaultOk = all {
    txKind == "withdraw",
    txStep == 2,
    vaultHasCred' = false,
    txKind' = "idle",
    txStep' = 0,
    withdrawResult' = if (txRevokeOk) "succeeded" else "errored",
    lastError' = if (txRevokeOk) "none" else "revoke_failed",
    lastAction' = "withdrawEraseVaultOk",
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
    lastAction' = "withdrawEraseVaultFail",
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
  // For shared folders, `noUnpersistedIncrease` across a pre-checkpoint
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
      lastAction' = "crashAndRestart",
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
    planRuntimeOk,
    rollbackRuntime,
    increaseRollbackBrokerOk,
    increaseRollbackBrokerFail,
    startDecrease,
    decreaseStageOk,
    decreaseStageFail,
    decreasePersistOk,
    decreaseBrokerOk,
    decreaseBrokerFail,
    startWithdraw,
    withdrawRevokeRuntimeOk,
    withdrawRevokeRuntimeFail,
    withdrawEraseVaultOk,
    withdrawEraseVaultFail,
    crashAndRestart,
  }

  // Invariant 1: No unpersisted or unconfirmed increase survives a transaction.
  val noUnpersistedIncrease =
    (txKind == "idle") implies (rtMemPerm == "widened" implies (rtDiskPerm == "widened" and brokerGrant))

  // Invariant 2: Restrictions apply immediately on any runtime failure, even if broker rollback fails.
  val restrictionsSurviveFailure =
    txRuntimeFailed implies (rtMemPerm == "restricted" and rtCheckpoint == "none")

  // Invariant 3: A completed withdrawal never reports success unless both runtime and vault erased ownership.
  val withdrawalConsistentOrErrored =
    (withdrawResult == "succeeded") implies (not(rtHasGrant) and not(vaultHasCred))

  run invalidPlanTest = init
    .then(startIncrease)
    .then(increaseApplyBrokerOk)
    .then(increaseStageRuntimeOk)
    .expect(planning and rtCheckpoint == "restricted" and rtMemPerm == "baseline")
    .then(rollbackRuntime)
    .expect(lastError == "planning_failed" and txRuntimeFailed and restrictionsSurviveFailure and rtDiskPerm == "restricted")
    .then(increaseRollbackBrokerFail)
    .expect(lastError == "reconcile_required" and restrictionsSurviveFailure and noUnpersistedIncrease)

  run saveFailureTest = init
    .then(startIncrease)
    .then(increaseApplyBrokerOk)
    .then(increaseStageRuntimeOk)
    .then(planRuntimeOk)
    .expect(persisting and rtMemPerm == "widened" and rtDiskPerm == "baseline")
    .then(rollbackRuntime)
    .then(increaseRollbackBrokerOk)
    .expect(not(brokerGrant) and restrictionsSurviveFailure and rtDiskPerm == "restricted")

  run revokeWithInvalidPlanTest = init
    .then(startIncrease)
    .then(increaseApplyBrokerOk)
    .then(increaseStageRuntimeOk)
    .then(planRuntimeOk)
    .then(increasePersistRuntimeOk)
    .expect(rtMemPerm == "widened" and noUnpersistedIncrease)
    .then(startDecrease)
    .then(decreaseStageOk)
    .then(rollbackRuntime)
    .expect(lastError == "planning_failed" and txRuntimeFailed and restrictionsSurviveFailure)
    .then(decreaseBrokerOk)
    .then(crashAndRestart)
    .expect(not(brokerGrant) and rtMemPerm == "restricted" and rtDiskPerm == "restricted")

  run successfulLifecycleTest = init
    .then(startIncrease).then(increaseApplyBrokerOk).then(increaseStageRuntimeOk)
    .then(planRuntimeOk).then(increasePersistRuntimeOk)
    .expect(rtDiskPerm == "widened")
    .then(startDecrease).then(decreaseStageOk).then(planRuntimeOk)
    .then(decreasePersistOk).then(decreaseBrokerOk)
    .then(startWithdraw).then(withdrawRevokeRuntimeOk).then(withdrawEraseVaultOk)
    .then(crashAndRestart)
    .expect(rtMemPerm == "restricted" and not(vaultHasCred))
}

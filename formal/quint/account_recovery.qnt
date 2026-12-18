// Startup account reconciliation and account replacement in
// server/connectors/connection-permissions.ts and server/store/db.ts.
module account_recovery {
  pure val HOSTED = "gmail"
  pure val DIRECT = "icloud-mail"
  pure val APPS = Set(HOSTED, DIRECT)

  type ConnRow = {
    state: str,
    userDisabled: bool,
    recoveryHold: bool,
    activeEpoch: int,
    grantEpoch: int,  // 0 means no grant. Each replacement gets a new epoch, even for the same ID.
    readClock: int,
  }

  var conns: str -> ConnRow
  var checkRetainedAccounts: bool
  var checkRetainedConnectors: Set[str]
  var vaultLocked: bool
  var hostedSignedIn: bool
  var retained: Set[str] // Actual enrollments, even when the provider inventory is unavailable.
  var checked: bool      // The listener opens only after the startup check runs.
  var consented: Set[str]
  var lastAction: { op: str, app: str, health: str, flag: bool }

  // A fresh user needs full recovery. A catalog migration seeds only missing rows
  // and preserves consent and grants on surviving rows.
  action boot(full: bool, missing: Set[str], accounts: Set[str], signedIn: bool, locked: bool): bool = {
    val surviving = if (full) Set() else APPS.exclude(missing)
    all {
      conns' = APPS.mapBy(a => {
        val saved = a.in(surviving) and a.in(accounts)
        {
          state: if (saved) "ready" else "needs-setup",
          userDisabled: false,
          recoveryHold: false,
          activeEpoch: if (saved) 1 else 0,
          grantEpoch: if (saved) 1 else 0,
          readClock: if (saved) 1 else 0,
        }
      }),
      checkRetainedAccounts' = full,
      checkRetainedConnectors' = if (full) Set() else missing,
      vaultLocked' = locked,
      hostedSignedIn' = (signedIn or HOSTED.in(accounts)),
      retained' = accounts,
      checked' = false,
      consented' = surviving,
      lastAction' = { op: "boot", app: "", health: "", flag: full },
    }
  }

  action init = {
    nondet full = oneOf(Set(true, false))
    nondet missing = oneOf(Set(Set(DIRECT), Set(HOSTED), APPS))
    nondet accounts = oneOf(APPS.powerset())
    nondet signedIn = oneOf(Set(true, false))
    nondet locked = oneOf(Set(true, false))
    boot(full, missing, accounts, signedIn, locked)
  }

  pure def disable(row: ConnRow, hold: bool): ConnRow =
    { ...row, userDisabled: true, recoveryHold: hold, state: if (row.state == "ready") "disabled" else row.state }

  // Only a tentative hold can be released by an empty inventory. Explicit Off survives.
  pure def recoveryDecision(row: ConnRow, unknown: bool, present: bool): ConnRow =
    if (unknown) {
      if (row.userDisabled or row.state == "disabled") row else disable(row, true)
    } else if (present) disable(row, false)
    else if (row.recoveryHold) {
      { ...row, userDisabled: false, recoveryHold: false, state: if (row.state == "disabled") "needs-setup" else row.state }
    } else row

  action recoverAccountsStep = all {
    not(checked),
    checkRetainedAccounts,
    conns' = APPS.mapBy(a => {
      val row = conns.get(a)
      if (vaultLocked or a.in(retained) or (a == HOSTED and hostedSignedIn)) disable(row, false) else row
    }),
    checkRetainedAccounts' = vaultLocked,
    checkRetainedConnectors' = Set(),
    hostedSignedIn' = (vaultLocked and hostedSignedIn),
    vaultLocked' = vaultLocked,
    retained' = retained,
    checked' = true,
    consented' = consented,
    lastAction' = { op: "recoverAccountsStep", app: "", health: "", flag: false },
  }

  // When signed in to the hosted provider the startup check has no per-app inventory.
  // Direct enrollments are known as soon as the vault is available.
  action recoverMissingConnectorsStep = {
    val unresolved = checkRetainedConnectors.filter(a => vaultLocked or (a == HOSTED and hostedSignedIn))
    all {
      not(checked),
      not(checkRetainedAccounts),
      checkRetainedConnectors != Set(),
      conns' = APPS.mapBy(a => {
        val row = conns.get(a)
        if (a.in(checkRetainedConnectors)) recoveryDecision(row, a.in(unresolved), a.in(retained)) else row
      }),
      checkRetainedConnectors' = unresolved,
      checkRetainedAccounts' = false,
      hostedSignedIn' = hostedSignedIn,
      vaultLocked' = vaultLocked,
      retained' = retained,
      checked' = true,
      consented' = consented,
      lastAction' = { op: "recoverMissingConnectorsStep", app: "", health: "", flag: false },
    }
  }

  // Retry saved markers after a restart with an unlocked vault.
  action retryUnlocked = all {
    checked,
    vaultLocked,
    vaultLocked' = false,
    checked' = false,
    conns' = conns,
    checkRetainedAccounts' = checkRetainedAccounts,
    checkRetainedConnectors' = checkRetainedConnectors,
    hostedSignedIn' = hostedSignedIn,
    retained' = retained,
    consented' = consented,
    lastAction' = { op: "retryUnlocked", app: "", health: "", flag: false },
  }

  // A failed commit preserves the marker and any restriction. Releasing a hold must wait for persistence.
  action resolveHosted(persistOk: bool): bool = {
    val present = HOSTED.in(retained)
    val row = conns.get(HOSTED)
    all {
      checked,
      not(checkRetainedAccounts),
      HOSTED.in(checkRetainedConnectors),
      not(vaultLocked),
      conns' = if (present or persistOk) conns.set(HOSTED, recoveryDecision(row, false, present)) else conns,
      checkRetainedConnectors' = if (persistOk) checkRetainedConnectors.exclude(Set(HOSTED)) else checkRetainedConnectors,
      checkRetainedAccounts' = checkRetainedAccounts,
      hostedSignedIn' = hostedSignedIn,
      vaultLocked' = vaultLocked,
      retained' = retained,
      checked' = checked,
      consented' = consented,
      lastAction' = { op: "resolveHosted", app: HOSTED, health: "", flag: persistOk },
    }
  }

  action preserveRecovery = all {
    checked,
    checked' = checked,
    checkRetainedAccounts' = checkRetainedAccounts,
    checkRetainedConnectors' = checkRetainedConnectors,
    hostedSignedIn' = hostedSignedIn,
    vaultLocked' = vaultLocked,
    retained' = retained,
  }

  action reportHealth(a: str, health: str): bool = {
    val row = conns.get(a)
    val off = row.userDisabled or row.state == "disabled"
    all {
      preserveRecovery,
      conns' = conns.set(a, { ...row, userDisabled: off, state: if (off and health == "ready") "disabled" else health }),
      consented' = consented,
      lastAction' = { op: "reportHealth", app: a, health: health, flag: false },
    }
  }

  action setEnabled(a: str, isEnabled: bool): bool = {
    val row = conns.get(a)
    all {
      preserveRecovery,
      row.state == "disabled" or row.state == "ready",
      conns' = conns.set(a, {
        ...row,
        userDisabled: not(isEnabled),
        recoveryHold: false,
        state: if (isEnabled) "ready" else "disabled",
      }),
      consented' = if (isEnabled) consented.union(Set(a)) else consented.exclude(Set(a)),
      lastAction' = { op: "setEnabled", app: a, health: "", flag: isEnabled },
    }
  }

  action replaceAccount(a: str): bool = {
    val row = conns.get(a)
    all {
      preserveRecovery,
      not(vaultLocked),
      conns' = conns.set(a, { ...row, activeEpoch: row.activeEpoch + 1, grantEpoch: 0, readClock: if (row.activeEpoch > 0) row.readClock + 1 else row.readClock }),
      consented' = consented,
      lastAction' = { op: "replaceAccount", app: a, health: "", flag: false },
    }
  }

  action issueGrant(a: str): bool = {
    val row = conns.get(a)
    all {
      preserveRecovery,
      not(vaultLocked),
      row.state == "ready",
      not(row.userDisabled),
      row.activeEpoch > 0,
      conns' = conns.set(a, { ...row, grantEpoch: row.activeEpoch }),
      consented' = consented,
      lastAction' = { op: "issueGrant", app: a, health: "", flag: false },
    }
  }

  action step = {
    nondet a = oneOf(APPS)
    nondet health = oneOf(Set("ready", "needs-setup", "needs-attention"))
    nondet choice = oneOf(Set(true, false))
    any {
      recoverAccountsStep,
      recoverMissingConnectorsStep,
      retryUnlocked,
      resolveHosted(choice),
      reportHealth(a, health),
      setEnabled(a, choice),
      replaceAccount(a),
      issueGrant(a),
    }
  }

  val noUnconsentedRetainedAccountActive =
    checked implies APPS.forall(a =>
      ((a.in(retained) or a.in(checkRetainedConnectors) or checkRetainedAccounts) and not(a.in(consented)))
        implies (conns.get(a).userDisabled and conns.get(a).state != "ready")
    )

  val replacedAccountInvalidatesGrants =
    APPS.forall(a => conns.get(a).grantEpoch > 0 implies conns.get(a).grantEpoch == conns.get(a).activeEpoch)

  val healthNeverOverridesUserDisabled =
    APPS.forall(a => conns.get(a).userDisabled implies conns.get(a).state != "ready")

  run lockedFreshRecoveryTest = boot(true, APPS, APPS, true, true)
    .then(recoverAccountsStep)
    .expect(checkRetainedAccounts and noUnconsentedRetainedAccountActive)
    .then(retryUnlocked)
    .then(recoverAccountsStep)
    .expect(not(checkRetainedAccounts) and not(hostedSignedIn) and noUnconsentedRetainedAccountActive)

  run missingRowsTest = boot(false, APPS, APPS, true, true)
    .then(recoverMissingConnectorsStep)
    .expect(checkRetainedConnectors == APPS and APPS.forall(a => conns.get(a).recoveryHold))
    .then(retryUnlocked)
    .then(recoverMissingConnectorsStep)
    .expect(checkRetainedConnectors == Set(HOSTED) and not(conns.get(DIRECT).recoveryHold))
    .then(resolveHosted(true))
    .then(reportHealth(HOSTED, "ready"))
    .expect(checkRetainedConnectors == Set() and not(conns.get(HOSTED).recoveryHold) and noUnconsentedRetainedAccountActive)

  run emptyInventoryTest = boot(false, Set(HOSTED), Set(DIRECT), true, false)
    .then(recoverMissingConnectorsStep)
    .expect(conns.get(DIRECT).state == "ready" and conns.get(HOSTED).recoveryHold)
    .then(resolveHosted(false))
    .expect(checkRetainedConnectors == Set(HOSTED) and conns.get(HOSTED).recoveryHold)
    .then(resolveHosted(true))
    .expect(checkRetainedConnectors == Set() and not(conns.get(HOSTED).userDisabled) and not(conns.get(HOSTED).recoveryHold))
    .then(replaceAccount(DIRECT))
    .expect(conns.get(DIRECT).grantEpoch == 0 and conns.get(DIRECT).readClock == 2)

  run explicitOffTest = boot(false, Set(HOSTED), Set(), true, false)
    .then(recoverMissingConnectorsStep)
    .then(reportHealth(HOSTED, "ready"))
    .then(setEnabled(HOSTED, false))
    .then(resolveHosted(true))
    .then(reportHealth(HOSTED, "ready"))
    .expect(checkRetainedConnectors == Set() and conns.get(HOSTED).state == "disabled" and conns.get(HOSTED).userDisabled)
}

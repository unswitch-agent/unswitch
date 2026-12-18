// Formal model of startup account recovery, userDisabled precedence, and same-ID account
// replacement (`server/connectors/connection-permissions.ts`).
module account_recovery {
  pure val APPS = Set("gmail", "icloud")

  type ConnRow = {
    state: str,          // "ready" | "disabled" | "needs_setup"
    userDisabled: bool,
    recoveryHold: bool,
    activeEpoch: int,    // 0 if no active account; increments on enrollment/replacement
    grantEpoch: int,     // epoch bound to saved standing/read/storage grants (0 = none)
    readClock: int,
  }

  var conns: str -> ConnRow
  var checkRetainedAccounts: bool
  var checkRetainedConnectors: Set[str]
  var vaultLocked: bool
  var retainedInVault: str -> bool
  var explicitUserEnable: str -> bool

  action init = all {
    conns' = APPS.mapBy(a => {
      state: "ready",
      userDisabled: false,
      recoveryHold: false,
      activeEpoch: 1,
      grantEpoch: 1,
      readClock: 1,
    }),
    checkRetainedAccounts' = true,
    checkRetainedConnectors' = Set("gmail", "icloud"),
    vaultLocked' = false,
    retainedInVault' = APPS.mapBy(a => true),
    explicitUserEnable' = APPS.mapBy(a => false),
  }

  // `recoverAccountPolicy` when `checkRetainedAccounts == true` (e.g. fresh/damaged state file).
  action recoverAccountsStep = all {
    checkRetainedAccounts,
    conns' = APPS.mapBy(a => {
      val row = conns.get(a)
      val affected = vaultLocked or retainedInVault.get(a)
      if (affected) {
        ...row,
        userDisabled: true,
        state: if (row.state == "ready") "disabled" else row.state,
      } else row
    }),
    checkRetainedAccounts' = if (vaultLocked) true else false,
    checkRetainedConnectors' = if (vaultLocked) checkRetainedConnectors else Set(),
    vaultLocked' = vaultLocked,
    retainedInVault' = retainedInVault,
    explicitUserEnable' = explicitUserEnable,
  }

  // `recoverAccountPolicy` when `checkRetainedConnectors` is non-empty.
  action recoverMissingConnectorsStep = all {
    not(checkRetainedAccounts),
    checkRetainedConnectors != Set(),
    conns' = APPS.mapBy(a => {
      val row = conns.get(a)
      if (not(a.in(checkRetainedConnectors))) row
      else if (vaultLocked) {
        ...row,
        userDisabled: true,
        recoveryHold: false,
        state: if (row.state == "ready") "disabled" else row.state,
      } else if (retainedInVault.get(a)) {
        ...row,
        userDisabled: true,
        recoveryHold: false,
        state: if (row.state == "ready") "disabled" else row.state,
      } else if (row.recoveryHold) {
        {
          ...row,
          userDisabled: false,
          recoveryHold: false,
          state: if (row.state == "disabled") "needs_setup" else row.state,
        }
      } else row
    }),
    checkRetainedConnectors' = if (vaultLocked) checkRetainedConnectors else Set(),
    checkRetainedAccounts' = checkRetainedAccounts,
    vaultLocked' = vaultLocked,
    retainedInVault' = retainedInVault,
    explicitUserEnable' = explicitUserEnable,
  }

  // `resolveRetainedHostedConnector` for a specific connector when provider reports status.
  action resolveHosted = {
    nondet a = oneOf(APPS)
    all {
      not(checkRetainedAccounts),
      a.in(checkRetainedConnectors),
      not(vaultLocked),
      val row = conns.get(a)
      val hasRetained = retainedInVault.get(a)
      val nextRow = if (hasRetained) {
        { ...row, userDisabled: true, recoveryHold: false, state: if (row.state == "ready") "disabled" else row.state }
      } else if (row.recoveryHold) {
        { ...row, userDisabled: false, recoveryHold: false, state: if (row.state == "disabled") "needs_setup" else row.state }
      } else row
      all {
        conns' = conns.set(a, nextRow),
        checkRetainedConnectors' = checkRetainedConnectors.exclude(Set(a)),
        checkRetainedAccounts' = checkRetainedAccounts,
        vaultLocked' = vaultLocked,
        retainedInVault' = retainedInVault,
        explicitUserEnable' = explicitUserEnable,
      }
    }
  }

  // `reportConnectionHealth`: discovery health must never clear `userDisabled`.
  action reportHealth = {
    nondet a = oneOf(APPS)
    nondet health = oneOf(Set("ready", "needs_setup"))
    val row = conns.get(a)
    val nextState = if (row.userDisabled and health == "ready") "disabled" else health
    all {
      conns' = conns.set(a, { ...row, state: nextState }),
      checkRetainedAccounts' = checkRetainedAccounts,
      checkRetainedConnectors' = checkRetainedConnectors,
      vaultLocked' = vaultLocked,
      retainedInVault' = retainedInVault,
      explicitUserEnable' = explicitUserEnable,
    }
  }

  // `setConnectionEnabled`: explicit user toggle clears `recoveryHold` and sets `userDisabled`.
  action setEnabled = {
    nondet a = oneOf(APPS)
    nondet isEnabled = oneOf(Set(true, false))
    all {
      not(checkRetainedAccounts),
      not(a.in(checkRetainedConnectors)),
      val row = conns.get(a)
      all {
        conns' = conns.set(a, {
          ...row,
          userDisabled: not(isEnabled),
          recoveryHold: false,
          state: if (isEnabled) "ready" else "disabled",
        }),
        explicitUserEnable' = explicitUserEnable.set(a, isEnabled),
        checkRetainedAccounts' = checkRetainedAccounts,
        checkRetainedConnectors' = checkRetainedConnectors,
        vaultLocked' = vaultLocked,
        retainedInVault' = retainedInVault,
      }
    }
  }

  // `reconcileAccountGrants`: replaces active account (even with identical ID) at a new epoch
  // and strips all standing/read/storage grants bound to the superseded epoch.
  action replaceAccount = {
    nondet a = oneOf(APPS)
    val row = conns.get(a)
    val nextEpoch = row.activeEpoch + 1
    all {
      conns' = conns.set(a, {
        ...row,
        activeEpoch: nextEpoch,
        grantEpoch: 0,
        readClock: row.readClock + 1,
      }),
      checkRetainedAccounts' = checkRetainedAccounts,
      checkRetainedConnectors' = checkRetainedConnectors,
      vaultLocked' = vaultLocked,
      retainedInVault' = retainedInVault,
      explicitUserEnable' = explicitUserEnable,
    }
  }

  // Granting a permission binds it strictly to the current active account epoch.
  action issueGrant = {
    nondet a = oneOf(APPS)
    val row = conns.get(a)
    all {
      row.state == "ready",
      not(row.userDisabled),
      row.activeEpoch > 0,
      conns' = conns.set(a, { ...row, grantEpoch: row.activeEpoch }),
      checkRetainedAccounts' = checkRetainedAccounts,
      checkRetainedConnectors' = checkRetainedConnectors,
      vaultLocked' = vaultLocked,
      retainedInVault' = retainedInVault,
      explicitUserEnable' = explicitUserEnable,
    }
  }

  action toggleVaultLock = {
    nondet locked = oneOf(Set(true, false))
    all {
      vaultLocked' = locked,
      conns' = conns,
      checkRetainedAccounts' = checkRetainedAccounts,
      checkRetainedConnectors' = checkRetainedConnectors,
      retainedInVault' = retainedInVault,
      explicitUserEnable' = explicitUserEnable,
    }
  }

  action step = any {
    recoverAccountsStep,
    recoverMissingConnectorsStep,
    resolveHosted,
    reportHealth,
    setEnabled,
    replaceAccount,
    issueGrant,
    toggleVaultLock,
  }

  // Invariant 1: After account recovery runs (or when vault is locked during recovery),
  // retained accounts stay disabled until explicit user re-enable.
  val noUnconsentedRetainedAccountActive =
    not(checkRetainedAccounts) implies APPS.forall(a =>
      (retainedInVault.get(a) and not(explicitUserEnable.get(a))) implies conns.get(a).state != "ready"
    )

  // Invariant 2: Superseded enrollments never retain grants from an older epoch.
  val replacedAccountInvalidatesGrants =
    APPS.forall(a => conns.get(a).grantEpoch > 0 implies conns.get(a).grantEpoch == conns.get(a).activeEpoch)

  // Invariant 3: Provider health updates never flip a userDisabled connection back to ready.
  val healthNeverOverridesUserDisabled =
    APPS.forall(a => conns.get(a).userDisabled implies conns.get(a).state != "ready")
}

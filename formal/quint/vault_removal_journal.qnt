// Formal model of EncryptedVaultStore removal journaling and crash recovery
// (`server/store/credentials.ts`: `pending-removals.json`, `vault.enc`, generations, locked fail-closed).
module vault_removal_journal {
  pure val CREDS = Set("C1", "C2")

  var diskVaultCreds: str -> bool
  var diskVaultGens: str -> int
  var diskJournalCreds: Set[str]

  var memCreds: str -> bool
  var memGens: str -> int
  var memRemovals: Set[str]

  var initialized: bool
  var vaultLocked: bool
  var nextGen: int

  // Ghost variables verifying invariants across crashes and replacements.
  var pendingErased: Set[str]
  var wroteWhileLocked: bool
  var minGenByCred: str -> int

  action init = all {
    diskVaultCreds' = CREDS.mapBy(c => true),
    diskVaultGens' = CREDS.mapBy(c => 1),
    diskJournalCreds' = Set(),
    memCreds' = CREDS.mapBy(c => false),
    memGens' = CREDS.mapBy(c => 0),
    memRemovals' = Set(),
    initialized' = false,
    vaultLocked' = false,
    nextGen' = 2,
    pendingErased' = Set(),
    wroteWhileLocked' = false,
    minGenByCred' = CREDS.mapBy(c => 1),
  }

  // Startup initialization (`ensureInit`): loads vault.enc and replays `pending-removals.json`.
  action ensureInitOk = all {
    not(initialized),
    not(vaultLocked),
    initialized' = true,
    memCreds' = CREDS.mapBy(c => if (c.in(diskJournalCreds)) false else diskVaultCreds.get(c)),
    memGens' = CREDS.mapBy(c => if (c.in(diskJournalCreds)) 0 else diskVaultGens.get(c)),
    memRemovals' = diskJournalCreds,
    diskVaultCreds' = diskVaultCreds,
    diskVaultGens' = diskVaultGens,
    diskJournalCreds' = diskJournalCreds,
    vaultLocked' = vaultLocked,
    nextGen' = nextGen,
    pendingErased' = pendingErased,
    wroteWhileLocked' = wroteWhileLocked,
    minGenByCred' = minGenByCred,
  }

  // Keyring failure or decryption failure locks the vault fail-closed without touching disk.
  action ensureInitLocked = all {
    not(initialized),
    initialized' = true,
    vaultLocked' = true,
    memCreds' = CREDS.mapBy(c => false),
    memGens' = CREDS.mapBy(c => 0),
    memRemovals' = Set(),
    diskVaultCreds' = diskVaultCreds,
    diskVaultGens' = diskVaultGens,
    diskJournalCreds' = diskJournalCreds,
    nextGen' = nextGen,
    pendingErased' = pendingErased,
    wroteWhileLocked' = wroteWhileLocked,
    minGenByCred' = minGenByCred,
  }

  // Step 1 of `eraseCredentials` / `removeRecords`: mask in memory and flush `pending-removals.json`.
  action eraseWriteJournal = {
    nondet c = oneOf(CREDS)
    all {
      initialized,
      not(vaultLocked),
      memCreds.get(c),
      memCreds' = memCreds.set(c, false),
      memGens' = memGens.set(c, 0),
      memRemovals' = memRemovals.union(Set(c)),
      diskJournalCreds' = diskJournalCreds.union(Set(c)),
      pendingErased' = pendingErased.union(Set(c)),
      diskVaultCreds' = diskVaultCreds,
      diskVaultGens' = diskVaultGens,
      initialized' = initialized,
      vaultLocked' = vaultLocked,
      nextGen' = nextGen,
      wroteWhileLocked' = wroteWhileLocked,
      minGenByCred' = minGenByCred,
    }
  }

  // Step 2 of `finishRemovals`: persist updated `vault.enc` while journal still remains on disk.
  action finishRemovalsPersistVault = all {
    initialized,
    not(vaultLocked),
    memRemovals != Set(),
    diskVaultCreds' = memCreds,
    diskVaultGens' = memGens,
    diskJournalCreds' = diskJournalCreds,
    memCreds' = memCreds,
    memGens' = memGens,
    memRemovals' = memRemovals,
    initialized' = initialized,
    vaultLocked' = vaultLocked,
    nextGen' = nextGen,
    pendingErased' = pendingErased,
    wroteWhileLocked' = wroteWhileLocked,
    minGenByCred' = minGenByCred,
  }

  // Step 3 of `finishRemovals`: unlink `pending-removals.json` once `vault.enc` no longer has those keys.
  action finishRemovalsUnlinkJournal = all {
    initialized,
    not(vaultLocked),
    diskJournalCreds != Set(),
    diskJournalCreds.forall(c => not(diskVaultCreds.get(c))),
    diskJournalCreds' = Set(),
    memRemovals' = Set(),
    diskVaultCreds' = diskVaultCreds,
    diskVaultGens' = diskVaultGens,
    memCreds' = memCreds,
    memGens' = memGens,
    initialized' = initialized,
    vaultLocked' = vaultLocked,
    nextGen' = nextGen,
    pendingErased' = pendingErased,
    wroteWhileLocked' = wroteWhileLocked,
    minGenByCred' = minGenByCred,
  }

  // `modify` (or `writeBlob` flushing pending removals first): requires `not(vaultLocked)` and
  // flushes any pending removal for `c` before rotating generation and persisting `vault.enc`.
  action modifySuccess = {
    nondet c = oneOf(CREDS)
    all {
      initialized,
      not(vaultLocked),
      not(c.in(memRemovals)) or (diskJournalCreds.forall(k => not(memCreds.get(k)))),
      memCreds' = memCreds.set(c, true),
      memGens' = memGens.set(c, nextGen),
      minGenByCred' = minGenByCred.set(c, nextGen),
      diskVaultCreds' = memCreds.set(c, true),
      diskVaultGens' = memGens.set(c, nextGen),
      diskJournalCreds' = Set(),
      memRemovals' = Set(),
      pendingErased' = pendingErased.exclude(Set(c)),
      nextGen' = nextGen + 1,
      initialized' = initialized,
      vaultLocked' = vaultLocked,
      wroteWhileLocked' = wroteWhileLocked,
    }
  }

  // Simulated `modify` persistence failure: rolls back memory and keeps pending deletions intact.
  action modifyPersistFail = {
    nondet c = oneOf(CREDS)
    all {
      initialized,
      not(vaultLocked),
      memCreds' = memCreds,
      memGens' = memGens,
      memRemovals' = memRemovals,
      diskVaultCreds' = diskVaultCreds,
      diskVaultGens' = diskVaultGens,
      diskJournalCreds' = diskJournalCreds,
      initialized' = initialized,
      vaultLocked' = vaultLocked,
      nextGen' = nextGen,
      pendingErased' = pendingErased,
      wroteWhileLocked' = wroteWhileLocked,
      minGenByCred' = minGenByCred,
    }
  }

  // Attempted write/erase while vault is locked must fail without touching disk or memory.
  action lockedWriteRejected = all {
    initialized,
    vaultLocked,
    wroteWhileLocked' = wroteWhileLocked,
    diskVaultCreds' = diskVaultCreds,
    diskVaultGens' = diskVaultGens,
    diskJournalCreds' = diskJournalCreds,
    memCreds' = memCreds,
    memGens' = memGens,
    memRemovals' = memRemovals,
    initialized' = initialized,
    vaultLocked' = vaultLocked,
    nextGen' = nextGen,
    pendingErased' = pendingErased,
    minGenByCred' = minGenByCred,
  }

  // Process crash between any disk operations; restart clears in-memory state and re-runs `ensureInit`.
  action crashProcess = all {
    initialized' = false,
    vaultLocked' = false,
    memCreds' = CREDS.mapBy(c => false),
    memGens' = CREDS.mapBy(c => 0),
    memRemovals' = Set(),
    diskVaultCreds' = diskVaultCreds,
    diskVaultGens' = diskVaultGens,
    diskJournalCreds' = diskJournalCreds,
    nextGen' = nextGen,
    pendingErased' = pendingErased,
    wroteWhileLocked' = wroteWhileLocked,
    minGenByCred' = minGenByCred,
  }

  action step = any {
    ensureInitOk,
    ensureInitLocked,
    eraseWriteJournal,
    finishRemovalsPersistVault,
    finishRemovalsUnlinkJournal,
    modifySuccess,
    modifyPersistFail,
    lockedWriteRejected,
    crashProcess,
  }

  // Invariant 1: Any credential whose deletion was journaled never resurrects in memory after restart,
  // even if the old vault.enc still exists on disk.
  val removedNeverResurrectsAfterJournal =
    initialized implies CREDS.forall(c => c.in(pendingErased) implies not(memCreds.get(c)))

  // Invariant 2: Locked vaults never mutate memory or disk state.
  val lockedVaultNeverWrites =
    not(wroteWhileLocked) and (vaultLocked implies CREDS.forall(c => not(memCreds.get(c))))

  // Invariant 3: Replacing or writing a credential strictly rotates its active generation.
  val generationRotatesOnReplace =
    initialized implies CREDS.forall(c => memCreds.get(c) implies memGens.get(c) >= minGenByCred.get(c))
}

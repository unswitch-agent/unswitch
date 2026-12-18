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
  var minGenByCred: str -> int

  // Observe each transition independently of the action's lock guard. Include both
  // entering the locked state and leaving it on a crash in the disk comparison.
  type Disk = { creds: str -> bool, gens: str -> int, journal: Set[str] }
  var previousDisk: Disk
  var previouslyLocked: bool
  var lastAction: { op: str, cred: str }
  val disk = { creds: diskVaultCreds, gens: diskVaultGens, journal: diskJournalCreds }
  action rememberDisk = all {
    previousDisk' = disk,
    previouslyLocked' = vaultLocked,
  }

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
    previousDisk' = { creds: CREDS.mapBy(c => true), gens: CREDS.mapBy(c => 1), journal: Set() },
    previouslyLocked' = false,
    minGenByCred' = CREDS.mapBy(c => 1),
    lastAction' = { op: "init", cred: "" },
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
    rememberDisk,
    minGenByCred' = minGenByCred,
    lastAction' = { op: "ensureInitOk", cred: "" },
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
    rememberDisk,
    minGenByCred' = minGenByCred,
    lastAction' = { op: "ensureInitLocked", cred: "" },
  }

  // Step 1 of `eraseCredentials` / `removeRecords`: mask in memory and flush `pending-removals.json`.
  action eraseWriteJournal(c: str): bool = all {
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
    rememberDisk,
    minGenByCred' = minGenByCred,
    lastAction' = { op: "eraseWriteJournal", cred: c },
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
    rememberDisk,
    minGenByCred' = minGenByCred,
    lastAction' = { op: "finishRemovalsPersistVault", cred: "" },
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
    rememberDisk,
    minGenByCred' = minGenByCred,
    lastAction' = { op: "finishRemovalsUnlinkJournal", cred: "" },
  }

  // `modify` finishes a pending removal for the same credential before reenrollment.
  // An unrelated write can persist a masked record but leaves the journal intact.
  action modifySuccess(c: str): bool = all {
    initialized,
    not(vaultLocked),
    not(c.in(memRemovals)),
    memCreds' = memCreds.set(c, true),
    memGens' = memGens.set(c, nextGen),
    minGenByCred' = minGenByCred.set(c, memGens.get(c) + 1),
    diskVaultCreds' = memCreds.set(c, true),
    diskVaultGens' = memGens.set(c, nextGen),
    diskJournalCreds' = diskJournalCreds,
    memRemovals' = memRemovals,
    pendingErased' = pendingErased.exclude(Set(c)),
    nextGen' = nextGen + 1,
    initialized' = initialized,
    vaultLocked' = vaultLocked,
    rememberDisk,
    lastAction' = { op: "modifySuccess", cred: c },
  }

  // Simulated `modify` persistence failure: rolls back memory and keeps pending deletions intact.
  action modifyPersistFail = all {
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
    rememberDisk,
    minGenByCred' = minGenByCred,
    lastAction' = { op: "modifyPersistFail", cred: "" },
  }

  // Attempted write/erase while vault is locked must fail without touching disk or memory.
  action lockedWriteRejected = all {
    initialized,
    vaultLocked,
    rememberDisk,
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
    lastAction' = { op: "lockedWriteRejected", cred: "" },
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
    rememberDisk,
    minGenByCred' = minGenByCred,
    lastAction' = { op: "crashProcess", cred: "" },
  }

  action step = any {
    ensureInitOk,
    ensureInitLocked,
    { nondet c = oneOf(CREDS) eraseWriteJournal(c) },
    finishRemovalsPersistVault,
    finishRemovalsUnlinkJournal,
    { nondet c = oneOf(CREDS) modifySuccess(c) },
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
    ((previouslyLocked or vaultLocked) implies disk == previousDisk) and
    (vaultLocked implies (memRemovals == Set() and CREDS.forall(c => not(memCreds.get(c)) and memGens.get(c) == 0)))

  // Invariant 3: Replacing or writing a credential strictly rotates its active generation.
  val generationRotatesOnReplace =
    initialized implies CREDS.forall(c => memCreds.get(c) implies memGens.get(c) >= minGenByCred.get(c))

  run lockedJournalTest = init
    .then(ensureInitOk)
    .then(eraseWriteJournal("C1"))
    .then(crashProcess)
    .then(ensureInitLocked)
    .expect(vaultLocked and lockedVaultNeverWrites and diskJournalCreds == Set("C1"))
    .then(lockedWriteRejected)
    .expect(previouslyLocked and lockedVaultNeverWrites)
    .then(crashProcess)
    .expect(previouslyLocked and lockedVaultNeverWrites)
    .then(ensureInitOk)
    .expect(removedNeverResurrectsAfterJournal and not(memCreds.get("C1")) and memCreds.get("C2"))

  // Negative control outside step. Changing only the journal while locked must trip the invariant.
  run lockedMutationDetectedTest = init
    .then(ensureInitLocked)
    .then(all {
      rememberDisk,
      diskJournalCreds' = Set("C2"),
      diskVaultCreds' = diskVaultCreds,
      diskVaultGens' = diskVaultGens,
      memCreds' = memCreds,
      memGens' = memGens,
      memRemovals' = memRemovals,
      initialized' = initialized,
      vaultLocked' = vaultLocked,
      nextGen' = nextGen,
      pendingErased' = pendingErased,
      minGenByCred' = minGenByCred,
      lastAction' = { op: "negativeControl", cred: "C2" },
    })
    .expect(not(lockedVaultNeverWrites))

  run replacementTest = init
    .then(ensureInitOk)
    .then(eraseWriteJournal("C1"))
    .then(modifySuccess("C2"))
    .expect(diskJournalCreds == Set("C1") and memGens.get("C2") > 1 and generationRotatesOnReplace)
    .then(finishRemovalsPersistVault)
    .then(finishRemovalsUnlinkJournal)
    .then(modifySuccess("C1"))
    .expect(diskJournalCreds == Set() and memGens.get("C1") > 1 and generationRotatesOnReplace)
}

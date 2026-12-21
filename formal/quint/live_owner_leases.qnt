// Formal model of LiveOwnerLeases (`server/broker/live-owner-leases.ts`):
// single-claim, tab/channel/owner-bound heartbeat, max 16 leases, delegation-gated result sharing,
// and revocation/expiry invalidation.
module live_owner_leases {
  pure val TTL = 10
  pure val MAX_GRANTS = 16
  pure val BROWSERS = Set("b1", "b2")
  pure val CHANNELS = Set("ch1", "ch2")
  pure val OWNERS = Set("o1", "o2")
  pure val CHATS = Set("c1", "c2")

  type Lease = {
    browserId: str,
    channelId: str,
    ownerId: str,
    chatId: str,
    allowCommits: bool,
    allowDelegation: bool,
    shareResults: bool,
    claimed: bool,
    aborted: bool,
    expiresAt: int,
  }

  var leases: int -> Lease
  var now: int
  var nextId: int
  var authenticated: Set[str]
  var destroyedChannels: Set[str]

  // Ghost verification counters.
  var claimCounts: int -> int
  var invalidHeartbeatExtended: bool
  type ActionRecord = {
    op: str,
    id: int,
    browser: str,
    channel: str,
    owner: str,
    chat: str,
    consent: bool,
    allowCommits: bool,
    allowDelegation: bool,
    reqShare: bool,
  }
  var lastAction: ActionRecord
  pure def noopAction(name: str, b: str, ch: str): ActionRecord =
    { op: name, id: 0, browser: b, channel: ch, owner: "", chat: "", consent: false, allowCommits: false, allowDelegation: false, reqShare: false }

  pure def isLeaseValid(l: Lease, curNow: int, auth: Set[str], deadCh: Set[str]): bool =
    not(l.aborted) and not(l.channelId.in(deadCh)) and curNow < l.expiresAt and l.browserId.in(auth)

  action init = all {
    leases' = Map(),
    now' = 0,
    nextId' = 1,
    authenticated' = BROWSERS,
    destroyedChannels' = Set(),
    claimCounts' = Map(),
    invalidHeartbeatExtended' = false,
    lastAction' = noopAction("init", "", ""),
  }

  action startLease = {
    nondet b = oneOf(BROWSERS)
    nondet ch = oneOf(CHANNELS)
    nondet own = oneOf(OWNERS)
    nondet chat = oneOf(CHATS)
    nondet consent = oneOf(Set(true, false))
    nondet allowCommits = oneOf(Set(true, false))
    nondet allowDelegation = oneOf(Set(true, false))
    nondet reqShare = oneOf(Set(true, false))
    requestLease(b, ch, own, chat, consent, allowCommits, allowDelegation, reqShare)
  }

  action requestLease(b: str, ch: str, own: str, chat: str, consent: bool,
                      allowCommits: bool, allowDelegation: bool, reqShare: bool): bool = {
    if (not(consent) or allowCommits or leases.keys().size() >= MAX_GRANTS) {
      // Refused start leaves leases unchanged.
      all {
        leases' = leases,
        now' = now,
        nextId' = nextId,
        authenticated' = authenticated,
        destroyedChannels' = destroyedChannels,
        claimCounts' = claimCounts,
        invalidHeartbeatExtended' = invalidHeartbeatExtended,
        lastAction' = { op: "requestLease", id: 0, browser: b, channel: ch, owner: own, chat: chat, consent: consent, allowCommits: allowCommits, allowDelegation: allowDelegation, reqShare: reqShare },
      }
    } else {
      val entry: Lease = {
        browserId: b,
        channelId: ch,
        ownerId: own,
        chatId: chat,
        allowCommits: false,
        allowDelegation: allowDelegation,
        shareResults: allowDelegation and reqShare,
        claimed: false,
        aborted: false,
        expiresAt: now + TTL,
      }
      all {
        leases' = leases.put(nextId, entry),
        claimCounts' = claimCounts.put(nextId, 0),
        nextId' = nextId + 1,
        now' = now,
        authenticated' = authenticated,
        destroyedChannels' = destroyedChannels,
        invalidHeartbeatExtended' = invalidHeartbeatExtended,
        lastAction' = { op: "requestLease", id: nextId, browser: b, channel: ch, owner: own, chat: chat, consent: consent, allowCommits: allowCommits, allowDelegation: allowDelegation, reqShare: reqShare },
      }
    }
  }

  action heartbeatLease = all {
    leases.keys() != Set(),
    {
      nondet id = oneOf(leases.keys())
      nondet b = oneOf(BROWSERS)
      nondet ch = oneOf(CHANNELS)
      nondet own = oneOf(OWNERS)
      nondet chat = oneOf(CHATS)
      heartbeat(id, b, ch, own, chat)
    },
  }

  action heartbeat(id: int, b: str, ch: str, own: str, chat: str): bool = {
    val g = leases.get(id)
    val matches = g.browserId == b and g.channelId == ch and g.ownerId == own and g.chatId == chat
    val valid = isLeaseValid(g, now, authenticated, destroyedChannels)
    val expiration = if (valid and matches) now + TTL else g.expiresAt
    all {
      leases' = leases.set(id, { ...g, expiresAt: expiration }),
      invalidHeartbeatExtended' = (invalidHeartbeatExtended or
        (expiration > g.expiresAt and (not(matches) or not(valid)))),
      now' = now,
      nextId' = nextId,
      authenticated' = authenticated,
      destroyedChannels' = destroyedChannels,
      claimCounts' = claimCounts,
      lastAction' = { op: "heartbeat", id: id, browser: b, channel: ch, owner: own, chat: chat, consent: false, allowCommits: false, allowDelegation: false, reqShare: false },
    }
  }

  action claimLease = all {
    leases.keys() != Set(),
    {
      nondet id = oneOf(leases.keys())
      nondet ch = oneOf(CHANNELS)
      nondet chat = oneOf(CHATS)
      claim(id, ch, chat)
    },
  }

  action claim(id: int, ch: str, chat: str): bool = {
      val g = leases.get(id)
      val canClaim = not(g.claimed) and isLeaseValid(g, now, authenticated, destroyedChannels) and
        g.channelId == ch and g.chatId == chat
      if (canClaim) {
        all {
          leases' = leases.set(id, { ...g, claimed: true }),
          claimCounts' = claimCounts.set(id, claimCounts.get(id) + 1),
          now' = now,
          nextId' = nextId,
          authenticated' = authenticated,
          destroyedChannels' = destroyedChannels,
          invalidHeartbeatExtended' = invalidHeartbeatExtended,
          lastAction' = { op: "claimLease", id: id, browser: "", channel: ch, owner: "", chat: chat, consent: false, allowCommits: false, allowDelegation: false, reqShare: false },
        }
      } else {
        all {
          leases' = leases,
          claimCounts' = claimCounts,
          now' = now,
          nextId' = nextId,
          authenticated' = authenticated,
          destroyedChannels' = destroyedChannels,
          invalidHeartbeatExtended' = invalidHeartbeatExtended,
          lastAction' = { op: "claimLease", id: id, browser: "", channel: ch, owner: "", chat: chat, consent: false, allowCommits: false, allowDelegation: false, reqShare: false },
        }
      }
  }

  action revokeBrowser = {
    nondet b = oneOf(BROWSERS)
    val keep = leases.keys().filter(id => leases.get(id).browserId != b)
    all {
      leases' = keep.mapBy(id => leases.get(id)),
      now' = now,
      nextId' = nextId,
      authenticated' = authenticated,
      destroyedChannels' = destroyedChannels,
      claimCounts' = claimCounts,
      invalidHeartbeatExtended' = invalidHeartbeatExtended,
      lastAction' = noopAction("revokeBrowser", b, ""),
    }
  }

  action deauthBrowser = {
    nondet b = oneOf(BROWSERS)
    all {
      authenticated' = authenticated.exclude(Set(b)),
      leases' = leases,
      now' = now,
      nextId' = nextId,
      destroyedChannels' = destroyedChannels,
      claimCounts' = claimCounts,
      invalidHeartbeatExtended' = invalidHeartbeatExtended,
      lastAction' = noopAction("deauthBrowser", b, ""),
    }
  }

  action destroyChannel = {
    nondet ch = oneOf(CHANNELS)
    all {
      destroyedChannels' = destroyedChannels.union(Set(ch)),
      leases' = leases,
      now' = now,
      nextId' = nextId,
      authenticated' = authenticated,
      claimCounts' = claimCounts,
      invalidHeartbeatExtended' = invalidHeartbeatExtended,
      lastAction' = noopAction("destroyChannel", "", ch),
    }
  }

  // Models `setTimeout(expire)` pruning expired/invalidated leases as time advances.
  action tickAndPrune = {
    val nextNow = now + 4
    val keep = leases.keys().filter(id => isLeaseValid(leases.get(id), nextNow, authenticated, destroyedChannels))
    all {
      now' = nextNow,
      leases' = keep.mapBy(id => leases.get(id)),
      nextId' = nextId,
      authenticated' = authenticated,
      destroyedChannels' = destroyedChannels,
      claimCounts' = claimCounts,
      invalidHeartbeatExtended' = invalidHeartbeatExtended,
      lastAction' = noopAction("tickAndPrune", "", ""),
    }
  }

  action step = any {
    startLease,
    heartbeatLease,
    claimLease,
    revokeBrowser,
    deauthBrowser,
    destroyChannel,
    tickAndPrune,
  }

  // Invariant 1: Every grant is claimed at most once.
  val singleClaimOnly =
    claimCounts.keys().forall(id => claimCounts.get(id) <= 1)

  // Invariant 2: Only the exact owning browser/channel/owner/chat extends a valid lease.
  val onlyOwningTabExtends =
    not(invalidHeartbeatExtended)

  // Invariant 3: `shareResults` can never be enabled without `allowDelegation`.
  val shareResultsRequiresDelegation =
    leases.keys().forall(id => leases.get(id).shareResults implies leases.get(id).allowDelegation)

  // Invariant 4: Active leases never exceed 16.
  val boundedGrants =
    leases.keys().size() <= MAX_GRANTS

  // Invariant 5: Live can never authorize sensitive submissions.
  val noLiveCommits =
    leases.keys().forall(id => not(leases.get(id).allowCommits))

  run manualCommitTest = init
    .then(requestLease("b1", "ch1", "o1", "c1", true, true, true, true))
    .expect(leases.keys() == Set() and nextId == 1)
    .then(requestLease("b1", "ch1", "o1", "c1", true, false, true, true))
    .expect(leases.keys() == Set(1) and noLiveCommits)
    .then(claim(1, "ch1", "c1"))
    .expect(leases.get(1).claimed and noLiveCommits)

  run heartbeatTest = init
    .then(requestLease("b1", "ch1", "o1", "c1", true, false, false, true))
    .expect(not(leases.get(1).shareResults))
    .then(tickAndPrune)
    .then(heartbeat(1, "b1", "ch1", "o2", "c1"))
    .expect(leases.get(1).expiresAt == TTL and onlyOwningTabExtends)
    .then(heartbeat(1, "b1", "ch1", "o1", "c1"))
    .expect(leases.get(1).expiresAt == now + TTL)
    .then(3.reps(i => tickAndPrune))
    .expect(leases.keys() == Set())

  run leaseLimitTest = init
    .then(MAX_GRANTS.reps(i => requestLease("b1", "ch1", "o1", "c1", true, false, true, true)))
    .expect(leases.keys().size() == MAX_GRANTS)
    .then(requestLease("b2", "ch2", "o2", "c2", true, false, true, true))
    .expect(boundedGrants and nextId == MAX_GRANTS + 1)

  run ownerClaimTest = init
    .then(requestLease("b1", "ch1", "o1", "c1", true, false, true, true))
    .then(tickAndPrune)
    .then(heartbeat(1, "b1", "ch1", "o1", "c1"))
    .expect(leases.get(1).expiresAt > TTL)
    .then(claim(1, "ch1", "c1"))
    .then(claim(1, "ch1", "c1"))
    .expect(leases.get(1).claimed and claimCounts.get(1) == 1)
}

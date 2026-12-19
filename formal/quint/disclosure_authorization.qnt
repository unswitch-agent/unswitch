// One reviewed call. A failed consume also spends its one-shot binding.
module disclosure_authorization {
  var lastAction: str
  var deliveries: int
  var spent: bool
  var stale: bool
  var accepted: bool
  var currentDisclosureChanged: bool
  var exactTargetChanged: bool
  var currentTrustChanged: bool

  action init = all {
    lastAction' = "review", deliveries' = 0, spent' = false, stale' = false, accepted' = false,
    currentDisclosureChanged' = false,
    exactTargetChanged' = false,
    currentTrustChanged' = false,
  }

  action perform(op: str): bool = {
    val send = op == "dispatch" and not(spent) and not(stale)
    all {
      lastAction' = op, accepted' = send, spent' = (spent or op == "dispatch"),
      deliveries' = if (send) deliveries + 1 else deliveries,
      stale' = (stale or op == "newSource" or op == "sameSource" or op == "untrusted" or op == "redirect" or op == "withdrawTrust"),
      currentDisclosureChanged' = (currentDisclosureChanged or op == "newSource" or op == "sameSource" or op == "untrusted"),
      exactTargetChanged' = (exactTargetChanged or op == "redirect"),
      currentTrustChanged' = (currentTrustChanged or op == "withdrawTrust"),
    }
  }

  action step = any {
    perform("newSource"),
    perform("sameSource"),
    perform("untrusted"),
    perform("redirect"),
    perform("withdrawTrust"),
    perform("unrelated"),
    perform("dispatch"),
  }

  val singleUse = deliveries <= 1
  val currentDisclosure = not(accepted and currentDisclosureChanged)
  val exactTarget = not(accepted and exactTargetChanged)
  val currentTrust = not(accepted and currentTrustChanged)

  run unchangedTest = init.then(perform("dispatch")).expect(accepted)
  run addedTest = init.then(perform("newSource")).then(perform("dispatch")).expect(not(accepted))
  run sameSourceTest = init.then(perform("sameSource")).then(perform("dispatch")).expect(not(accepted))
  run untrustedTest = init.then(perform("untrusted")).then(perform("dispatch")).expect(not(accepted))
  run targetTest = init.then(perform("redirect")).then(perform("dispatch")).expect(not(accepted))
  run trustTest = init.then(perform("withdrawTrust")).then(perform("dispatch")).expect(not(accepted))
  run independentTest = init.then(perform("unrelated")).then(perform("dispatch")).expect(accepted)
}

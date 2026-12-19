// One reviewed call. A failed consume also spends its one-shot binding.
module account_authorization {
  var lastAction: str
  var deliveries: int
  var spent: bool
  var stale: bool
  var accepted: bool
  var sameEnrollmentChanged: bool
  var currentPermissionChanged: bool

  action init = all {
    lastAction' = "review", deliveries' = 0, spent' = false, stale' = false, accepted' = false,
    sameEnrollmentChanged' = false,
    currentPermissionChanged' = false,
  }

  action perform(op: str): bool = {
    val send = op == "dispatch" and not(spent) and not(stale)
    all {
      lastAction' = op, accepted' = send, spent' = (spent or op == "dispatch"),
      deliveries' = if (send) deliveries + 1 else deliveries,
      stale' = (stale or op == "replace" or op == "reconnect" or op == "returnHome" or op == "revokeRestore"),
      sameEnrollmentChanged' = (sameEnrollmentChanged or op == "replace" or op == "reconnect" or op == "returnHome"),
      currentPermissionChanged' = (currentPermissionChanged or op == "revokeRestore"),
    }
  }

  action step = any {
    perform("replace"),
    perform("reconnect"),
    perform("returnHome"),
    perform("revokeRestore"),
    perform("unrelated"),
    perform("dispatch"),
  }

  val singleUse = deliveries <= 1
  val sameEnrollment = not(accepted and sameEnrollmentChanged)
  val currentPermission = not(accepted and currentPermissionChanged)

  run unchangedTest = init.then(perform("dispatch")).expect(accepted)
  run replacementTest = init.then(perform("replace")).then(perform("dispatch")).expect(not(accepted))
  run reconnectTest = init.then(perform("reconnect")).then(perform("dispatch")).expect(not(accepted))
  run restoredTest = init.then(perform("replace")).then(perform("returnHome")).then(perform("dispatch")).expect(not(accepted))
  run withdrawnTest = init.then(perform("revokeRestore")).then(perform("dispatch")).expect(not(accepted))
  run independentTest = init.then(perform("unrelated")).then(perform("dispatch")).expect(accepted)
  run duplicateTest = init.then(perform("dispatch")).then(perform("dispatch")).expect(not(accepted))
}

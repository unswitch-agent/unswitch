// One reviewed call. A failed consume also spends its one-shot binding.
module scheduled_authorization {
  var lastAction: str
  var deliveries: int
  var spent: bool
  var stale: bool
  var accepted: bool
  var scheduledScopeValidChanged: bool
  var taskCurrentChanged: bool
  var sameEnrollmentChanged: bool

  action init = all {
    lastAction' = "review", deliveries' = 0, spent' = false, stale' = false, accepted' = false,
    scheduledScopeValidChanged' = false,
    taskCurrentChanged' = false,
    sameEnrollmentChanged' = false,
  }

  action perform(op: str): bool = {
    val send = op == "dispatch" and not(spent) and not(stale)
    all {
      lastAction' = op, accepted' = send, spent' = (spent or op == "dispatch"),
      deliveries' = if (send) deliveries + 1 else deliveries,
      stale' = (stale or op == "disable" or op == "cycle" or op == "edit" or op == "restoreTask" or op == "replace"),
      scheduledScopeValidChanged' = (scheduledScopeValidChanged or op == "disable" or op == "cycle"),
      taskCurrentChanged' = (taskCurrentChanged or op == "edit" or op == "restoreTask"),
      sameEnrollmentChanged' = (sameEnrollmentChanged or op == "replace"),
    }
  }

  action step = any {
    perform("disable"),
    perform("cycle"),
    perform("edit"),
    perform("restoreTask"),
    perform("replace"),
    perform("unrelated"),
    perform("dispatch"),
  }

  val singleUse = deliveries <= 1
  val scheduledScopeValid = not(accepted and scheduledScopeValidChanged)
  val taskCurrent = not(accepted and taskCurrentChanged)
  val sameEnrollment = not(accepted and sameEnrollmentChanged)

  run unchangedTest = init.then(perform("dispatch")).expect(accepted)
  run disabledTest = init.then(perform("disable")).then(perform("dispatch")).expect(not(accepted))
  run cycleTest = init.then(perform("cycle")).then(perform("dispatch")).expect(not(accepted))
  run editedTest = init.then(perform("edit")).then(perform("dispatch")).expect(not(accepted))
  run restoredTest = init.then(perform("edit")).then(perform("restoreTask")).then(perform("dispatch")).expect(not(accepted))
  run replacementTest = init.then(perform("replace")).then(perform("dispatch")).expect(not(accepted))
  run independentTest = init.then(perform("unrelated")).then(perform("dispatch")).expect(accepted)
}

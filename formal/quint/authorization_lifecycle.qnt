// One scheduled action with two broker requests. The first cannot be undone.
// Each event advances only the relevant live generation.
module authorization_lifecycle {
  var lastAction: str
  var phase: str
  var starts: int
  var deliveries: int
  var account: int
  var exposure: int
  var scope: int
  var task: int
  var elapsed: int
  var accepted: bool

  action init = all {
    phase' = "reviewed", lastAction' = "review", starts' = 0, deliveries' = 0,
    account' = 0, exposure' = 0, scope' = 0, task' = 0, elapsed' = 0, accepted' = false,
  }

  action change(op: str): bool = all {
    lastAction' = op, phase' = phase, starts' = starts, deliveries' = deliveries, accepted' = false,
    account' = if (op == "replace" or op == "reconnect") account + 1 else account,
    exposure' = if (op == "sameSource" or op == "newSource") exposure + 1 else exposure,
    scope' = if (op == "cycle") scope + 1 else scope,
    task' = if (op == "edit") task + 1 else task,
    elapsed' = if (op == "expire") 300 else elapsed,
  }

  action attempt(op: str): bool = {
    val initial = phase == "reviewed" and op == "start"
    val followup = phase == "active" and op == "finish"
    val send = (initial or followup) and account + exposure + scope + task == 0 and elapsed < 300
    all {
      lastAction' = op, accepted' = send,
      phase' = if (initial and send) "active" else if (initial or followup) "closed" else phase,
      starts' = if (initial and send) starts + 1 else starts,
      deliveries' = if (send) deliveries + 1 else deliveries,
      account' = account, exposure' = exposure, scope' = scope, task' = task, elapsed' = elapsed,
    }
  }

  action step = any {
    attempt("start"), all { phase == "active", attempt("finish") },
    change("replace"), change("reconnect"), change("sameSource"), change("newSource"),
    change("cycle"), change("edit"), change("expire"), change("unrelated"),
  }

  val singleUse = starts <= 1 and deliveries <= 2 * starts
  val noDispatchAfterRevocation = not(accepted) or (account == 0 and exposure == 0 and scope == 0 and task == 0)
  val unexpired = not(accepted) or elapsed < 300
  val ordered = not(accepted) or ((lastAction == "start" and deliveries == 1) or (lastAction == "finish" and deliveries == 2))

  run successTest = init.then(attempt("start")).then(change("unrelated")).then(attempt("finish")).expect(deliveries == 2)
  run duplicateTest = init.then(attempt("start")).then(attempt("start")).expect(not(accepted)).then(attempt("finish")).expect(deliveries == 2)
  run combinedTest = init.then(change("cycle")).then(change("sameSource")).then(change("replace")).then(attempt("start")).expect(deliveries == 0)
  run reconnectTest = init.then(attempt("start")).then(change("reconnect")).then(attempt("finish")).expect(deliveries == 1 and not(accepted))
  run replaceTest = init.then(attempt("start")).then(change("replace")).then(attempt("finish")).expect(deliveries == 1 and not(accepted))
  run sameSourceTest = init.then(attempt("start")).then(change("sameSource")).then(attempt("finish")).expect(deliveries == 1 and not(accepted))
  run newSourceTest = init.then(attempt("start")).then(change("newSource")).then(attempt("finish")).expect(deliveries == 1 and not(accepted))
  run editTest = init.then(attempt("start")).then(change("edit")).then(attempt("finish")).expect(deliveries == 1 and not(accepted))
  run cycleTest = init.then(attempt("start")).then(change("cycle")).then(attempt("finish")).expect(deliveries == 1 and not(accepted))
  run expireTest = init.then(attempt("start")).then(change("expire")).then(attempt("finish")).expect(deliveries == 1 and not(accepted))
}

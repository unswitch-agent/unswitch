// One signed web_request. Each consume attempt spends the ticket, even on mismatch.
module web_approval {
  var phase: str
  var consumed: int
  var accepted: bool
  var invalidDispatch: bool
  var lastAction: str

  action init = all {
    phase' = "pending", consumed' = 0, accepted' = false,
    invalidDispatch' = false, lastAction' = "stage",
  }

  action decide(op: str): bool = all {
    phase' = if (op == "discard" or op == "expire") "closed"
      else if (op == "approve" and phase == "pending") "approved" else phase,
    consumed' = consumed, accepted' = false, invalidDispatch' = invalidDispatch, lastAction' = op,
  }

  action dispatch(op: str): bool = {
    val ok = phase == "approved" and op == "consume"
    all {
      accepted' = ok, phase' = "closed", lastAction' = op,
      consumed' = if (ok) consumed + 1 else consumed,
      invalidDispatch' = (invalidDispatch or (ok and (phase != "approved" or op != "consume"))),
    }
  }

  action step = any {
    decide("approve"), decide("badHash"), decide("expire"), decide("discard"),
    dispatch("consume"), dispatch("otherChat"), dispatch("otherUrl"),
  }

  val singleUse = consumed <= 1
  val exactApproval = not(invalidDispatch)

  run onceTest = init.then(decide("approve")).then(dispatch("consume")).expect(accepted)
    .then(dispatch("consume")).expect(not(accepted))
  run revokeTest = init.then(decide("approve")).then(decide("discard"))
    .then(dispatch("consume")).expect(not(accepted))
  run staleTest = init.then(decide("approve")).then(decide("expire"))
    .then(dispatch("consume")).expect(not(accepted))
  run wrongPayloadTest = init.then(decide("badHash")).then(dispatch("consume")).expect(not(accepted))
  run wrongChatTest = init.then(decide("approve")).then(dispatch("otherChat")).expect(not(accepted))
  run wrongUrlTest = init.then(decide("approve")).then(dispatch("otherUrl")).expect(not(accepted))
}

import { test } from "node:test";
import { loadQuintTraces } from "./helpers/quint-itf.ts";
import { replayAuthorization, type AuthorizationStep } from "./helpers/authorization.ts";

for (const [index, trace] of loadQuintTraces<AuthorizationStep>("account_authorization").entries()) {
  test("account authorization replay " + index, () => replayAuthorization(trace));
}

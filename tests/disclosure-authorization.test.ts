import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { BrokerClient } from "../server/broker/client.ts";
import { test } from "node:test";
import { loadQuintTraces } from "./helpers/quint-itf.ts";
import { authorizationFixture, replayAuthorization, type AuthorizationStep } from "./helpers/authorization.ts";

for (const [index, trace] of loadQuintTraces<AuthorizationStep>("disclosure_authorization").entries()) {
  test("disclosure authorization replay " + index, () => replayAuthorization(trace, true));
}

test("new evidence from an existing source stops a child request before broker IPC", async () => {
  const { session, tool, approve, change } = authorizationFixture(true);
  let writes = 0;
  const client = new BrokerClient(new Duplex({
    read() {},
    write(_data, _encoding, done) { writes++; done(new Error("Unexpected broker write")); },
  }));
  tool.run = async () => {
    change("sameSource");
    await client.call("composio.listTools", { app: "gmail" });
    return { text: "Updated", summary: "Updated" };
  };
  try {
    await approve();
    const result = await session.execute("one", tool.name, {});
    assert.equal(result.isError, true);
    assert.match(result.text, /chat context changed/);
    assert.equal(writes, 0);
  } finally {
    client.close();
    session.stop();
  }
});

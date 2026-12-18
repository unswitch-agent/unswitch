import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { BrokerClient } from "../../server/broker/client.ts";
import { MacCalendar } from "../../server/broker/mac-calendar.ts";
import { syncDirectAccountsFromBroker, syncDirectConnections } from "../../server/connectors/direct/store.ts";
import { LOCAL_USER } from "../../server/store/db.ts";
import type { MacCalendarChoice } from "../../shared/types/connections.ts";

/** Leave the picker, single-use enrollment and account selection in production code.
 * Substitute only the macOS process so these checks never touch the host's calendars. */
export function mockMacCalendarEnrollment(t: TestContext, client: BrokerClient) {
  const calendars = [
    { id: "1".repeat(64), title: "Work", source: "Fixture A", writable: true },
    { id: "2".repeat(64), title: "Personal", source: "Fixture B", writable: true },
  ];
  t.mock.method(MacCalendar.prototype, "run", async (input: Record<string, unknown>) => {
    if (input.op === "calendars") return { calendars };
    assert.equal(input.op, "verify");
    assert.ok(calendars.some(row => row.id === input.id));
    return { ok: true };
  });
  return async (alias: "Work" | "Personal") => {
    const choices = await client.call<{ calendars: MacCalendarChoice[] }>("direct.macCalendars");
    const selected = choices.calendars.find(row => row.title === alias);
    assert.ok(selected);
    const { token } = await client.call<{ token: string }>("direct.macCalendarVerify", { id: selected.id });
    const saved = await client.call<{ id: string }>("direct.macCalendarActivate", { token, alias });
    assert.ok(await syncDirectAccountsFromBroker());
    syncDirectConnections(LOCAL_USER, "mac-calendar");
    return saved;
  };
}

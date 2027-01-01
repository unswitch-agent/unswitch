// One rule for every connector whose reads have a scheduled choice:
//   a chat reads without a card     exactly when chat allows it, whatever schedules may do
//   an automatic run reads silently exactly when its own choice allows it, or it follows a chat that does
//   a routine edit in an automatic run follows chat too, except under Ask first
// Checked through the signed Settings routes, the runtime's review and the vault process, in every state.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { it } from "node:test";
import { registerBuiltInPlugins, SERVER_PLUGINS } from "../plugins/index.ts";
import { ProviderCheckChannel } from "../server/broker/provider-authority.ts";
import { digest } from "../server/broker/read-scopes.ts";
import { effectiveAccountScope } from "../server/connectors/composio/operations.ts";
import { registerHealthConnectionProbe, reviewHealthRead, scheduledHealthReadPolicy, setHealthReadPolicies } from "../server/connectors/health-consent.ts";
import { reviewPluginRead, setPluginReadPolicy } from "../server/connectors/plugin-consent.ts";
import { planAccountReads } from "../server/connectors/read-policy.ts";
import { unconfirmedReads } from "../server/connectors/unconfirmed-reads.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { scheduledComposioDisclosurePolicy, setComposioDisclosurePolicies } from "../server/connectors/composio/policy.ts";
import { canScheduleConnector, clearScheduledAccess, runConnection, runConnections, scheduledReadChoice, setScheduledAccess, setScheduledReadChoice } from "../server/schedules/connectors.ts";
import { _reloadFromDiskForTest, flush, LOCAL_USER, user } from "../server/store/db.ts";
import { isScheduledCapabilityLocked, SCHEDULED_CAPABILITY_META } from "../shared/capabilities.ts";
import { CATALOG_READ_TOOLS } from "../shared/connector-policy-tables.mjs";
import { PLUGIN_READ_POLICIES } from "../shared/consent-registry.ts";
import { SCHEDULE_DEFAULTS, SCHEDULED_PERMISSIONS, SCHEDULED_READ_CHOICES, scheduledPermission, type ScheduledReadChoice } from "../shared/scheduled-connectors.ts";
import { HEALTH_PROVIDERS } from "../shared/types/connections.ts";
import { changeAllowedWithoutReview } from "../shared/standing-grants.ts";
import { APP_IDS, isDirectApp, type AppId } from "../shared/types/policy-primitives.ts";
import { pairedReadFixture } from "./helpers/paired-read.ts";

const uid = LOCAL_USER;
interface Subject {
  id: string;
  chat: (allow: boolean) => Promise<void>;
  schedule: (choice: ScheduledReadChoice) => Promise<void>;
  /** The runtime would show a card. */
  asks: (scheduled: boolean) => boolean;
  /** The vault process lets the read through. Absent where the runtime alone owns the read. */
  read?: (scheduled: boolean) => Promise<unknown>;
  /** Only apps can make routine edits. Garmin, Oura and OpenBudget are read only. */
  edits?: {
    save: (patch: object) => Promise<unknown>;
    exception: { kind: "write"; accountId: string; connectedAt: number };
    /** The runtime makes the edit without a card. */
    runs: (scheduled: boolean) => boolean;
    /** The vault's own copy covers it. */
    signed?: (scheduled: boolean) => boolean;
    /** The vault's copy as it was saved before routine edits said that they cover schedules. */
    older: () => void;
    /** Settings allows the edit, and the vault never confirmed it. */
    unsigned: () => void;
  };
}

it("every scheduled connector is classified, and reads are exactly the connectors that ask before reading", () => {
  assert.deepEqual(Object.keys(SCHEDULED_PERMISSIONS).sort(), Object.keys(SCHEDULE_DEFAULTS).sort());
  const readers = [...APP_IDS, ...HEALTH_PROVIDERS, ...Object.keys(PLUGIN_READ_POLICIES)].filter(id => !isScheduledCapabilityLocked(id));
  assert.deepEqual(Object.keys(SCHEDULED_PERMISSIONS).filter(id => scheduledPermission(id) === "reads").sort(), readers.sort());
  for (const [id, { lockedOff }] of Object.entries(SCHEDULED_CAPABILITY_META)) assert.equal(scheduledPermission(id) === "locked", lockedOff, id);
  for (const id of ["other:fixture", "mcp:fixture", "constructor"]) assert.equal(scheduledPermission(id), "review", id);
});

it("chat and scheduled reads follow one rule for every connector, in the runtime and in the vault", { timeout: 60_000 }, async t => {
  // Each state saves the vault several times. Surviving a power cut is not what this checks.
  t.mock.method(fs, "fsyncSync", () => {});
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const { broker, sign } = await pairedReadFixture(t);
  registerBuiltInPlugins();
  const state = user(uid);
  const tx = broker.broker["transactions"];
  const channel = new ProviderCheckChannel(() => assert.fail("Unexpected provider challenge"));
  const signal = AbortSignal.timeout(55_000);
  const run = (scheduled: boolean, work: () => Promise<unknown>) => tx.grants.run({ type: "req", id: 1, method: "connector.dispatch", chatId: "law",
    ...(scheduled ? { task: "job." + "3".repeat(64), unattended: true } : {}) }, channel, signal, work);
  const later = () => Date.now() + 5000;
  const context = (scheduled: boolean): ToolContext => ({ userId: uid, chatId: "law", projectId: null, scheduled, chatTitle: "Fixture", memoryAllowed: false });
  const choose = (id: string, extra: object = {}) => (policy: ScheduledReadChoice) =>
    sign("settings/scheduled-connectors", { id, policy, ...extra }, "PATCH");
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });

  const chat = { id: "law", title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null, running: false, waiting: null,
    pinned: false, memoryPaused: true, preview: "" };
  const app = (id: AppId): Subject => {
    const direct = isDirectApp(id), accountId = direct ? "local_primary" : "ca_fixture_primary", connectedAt = 128, email = "primary@example.test";
    const account = { app: id, id: "local_primary", connectedAt, email, status: "active" as const, label: "Primary", ...(direct ? {} : { composioId: accountId }) };
    const conn = state.connections.find(c => c.app === id)!;
    Object.assign(conn, { accounts: [account], state: "ready", connectedAt, userDisabled: false, live: true, disconnected: false,
      uninstalled: false, readPolicy: "each", accountReadGrants: [] });
    if (direct) broker.vault.writeBlob("direct:accounts", [account]);
    const readAccounts = direct ? {} : { readAccounts: [accountId] };
    const operation = direct ? id.includes("calendar") ? "PROPFIND" : "search" : CATALOG_READ_TOOLS[id][0]!;
    const edit = { app: id, fingerprint: digest(accountId), connectedAt, changes: [{ kind: "write" as const }] };
    return {
      id,
      edits: {
        save: patch => sign("connections/" + id, patch, "PATCH"),
        exception: { kind: "write", accountId, connectedAt },
        runs: scheduled => changeAllowedWithoutReview(runConnection(state, conn, { scheduled }), "write", accountId),
        ...(id === "icloud-drive" ? {} : { signed: (scheduled: boolean) => Boolean(tx.grants.changes.covered([edit], scheduled)) }),
        older: () => { tx.grants.changes.clear(); tx.grants.changes.save(edit); },
        unsigned: () => tx.grants.changes.clear(),
      },
      chat: allow => sign("connections/" + id, allow ? { readPolicy: "allow", ...readAccounts } : { readPolicy: "each" }, "PATCH"),
      schedule: choose(id, readAccounts),
      asks: scheduled => planAccountReads([{ app: id, accountId, connectedAt, providerScope: effectiveAccountScope(id, {}), label: email, operation: "read", args: {} }],
        runConnections(state, { scheduled }), chat).reviews.length > 0,
      // The files worker owns iCloud Drive's folder. It has no account call to the vault.
      ...(id === "icloud-drive" ? {} : { read: (scheduled: boolean) => run(scheduled, () => direct
        ? tx.direct("read", { app: id, accountId, connectedAt, op: operation }, email, signal, scheduled, later())
        : tx.connector("composio.callTool", { name: "COMPOSIO_MULTI_EXECUTE_TOOL",
          args: { tools: [{ tool_slug: operation, connected_account_id: accountId, arguments: {} }] } }, signal, scheduled, later())) }),
    };
  };
  const health = (id: (typeof HEALTH_PROVIDERS)[number]): Subject => {
    registerHealthConnectionProbe(id, async () => true);
    if (id === "garmin") broker.vault.writeBlob("garmin:auth", { apiKey: "law-device-key-fixture", region: "global" });
    else broker.vault.writeBlob("oura:oauth", { accessToken: "law-access-token-fixture", enrollment: "law-ring" });
    const route = `connections/health/${id}/policy`;
    return {
      id,
      chat: allow => sign(route, { readPolicy: allow ? "allow" : "chat" }, "PATCH"),
      schedule: choice => sign(route, { scheduledReadPolicy: choice === "ask" ? "chat" : choice }, "PATCH"),
      asks: scheduled => reviewHealthRead(id, id, context(scheduled)).outcome === "ask",
      read: scheduled => run(scheduled, () => tx.connector("http." + id, { path: "/sleep" }, signal, scheduled, later())),
    };
  };
  const budget = (): Subject => {
    broker.vault.writeBlob("openbudget:oauth", { enrollment: "law-budget" });
    state.pluginSettings.openbudget = { enrollment: "law-budget" };
    return {
      id: "openbudget",
      // The plugin route needs a live provider. Its signed action and saved policy are the parts under test.
      chat: async allow => {
        tx.grants.budgetDecision({ readPolicy: allow ? "allow" : "each", readVersion: "law" }, undefined, () => true)?.();
        setPluginReadPolicy(uid, "openbudget", allow ? "allow" : "each");
      },
      schedule: choose("openbudget"),
      asks: scheduled => reviewPluginRead(context(scheduled), "openbudget", { title: "Read", fields: [] }).outcome === "ask",
      read: scheduled => run(scheduled, () => tx.connector("openbudget.callTool", { name: "list_accounts", args: {}, enrollment: "law-budget" }, signal, scheduled, later())),
    };
  };
  for (const id of Object.keys(SERVER_PLUGINS)) state.enabledExtensions[id] = true;
  for (const id of HEALTH_PROVIDERS) state.pluginSettings[id] = {};

  const editLaw = async ({ id, schedule }: Subject, { save, exception, runs, signed, older, unsigned }: NonNullable<Subject["edits"]>) => {
    const unconfirmed = () => unconfirmedReads(uid, tx.grants.snapshot().saved).edits.includes(id);
    // Account-wide, asking, then one account's exception. Each is a choice in the app's Changes section.
    for (const [allow, patches] of [[true, [{ access: "write" }]], [false, [{ access: "ask" }]],
      [true, [{ standingDecision: { ...exception, allow: true } }]], [false, [{ standingDecision: { ...exception, allow: false } }]], [true, [{ access: "write" }]]] as const) {
      for (const patch of patches) await save(patch);
      for (const choice of SCHEDULED_READ_CHOICES) {
        await schedule(choice);
        const where = JSON.stringify([id, patches, choice]);
        assert.deepEqual([runs(false), runs(true)], [allow, allow && choice !== "ask"], where);
        // The vault keeps chat's answer for both. Ask first stops in the runtime, before the vault is asked.
        if (signed) assert.deepEqual([signed(false), signed(true)], [allow, allow], where + " vault");
        assert.equal(unconfirmed(), false, where + " is confirmed by its own settings");
      }
    }
    if (!signed) return;
    await schedule("inherit");
    older();
    assert.deepEqual([runs(true), signed(false), signed(true), unconfirmed()], [true, true, true, false], id + ": an older choice covers tasks, with nothing to confirm");
    await schedule("ask");
    assert.deepEqual([runs(false), runs(true)], [true, false], id + ": Ask first still stops an older choice in tasks alone");
    await schedule("inherit");
    unsigned();
    assert.deepEqual([signed(false), signed(true), unconfirmed()], [false, false, true], id + ": Settings admits what the vault never confirmed");
    await save({ access: "write" });
    assert.deepEqual([signed(true), unconfirmed()], [true, false], id + ": saving the same choice again confirms it");
    await save({ access: "read" });
    assert.deepEqual([runs(true), signed(false), signed(true), unconfirmed()], [false, false, false, false], id + ": Read only");
    await save({ access: "ask" });
  };

  const covered: string[] = [];
  for (const make of [...APP_IDS.map(id => () => app(id)), ...HEALTH_PROVIDERS.map(id => () => health(id)), budget]) {
    const subject = make();
    setScheduledAccess(state, "composio", true);
    setScheduledAccess(state, subject.id, true);
    // The first state comes last too, so every choice is both widened and narrowed.
    const states = [true, false].flatMap(allow => SCHEDULED_READ_CHOICES.map(choice => ({ allow, choice })));
    for (const { allow, choice } of [...states, states[0]!]) {
      const where = JSON.stringify([subject.id, { chat: allow, choice }]);
      await subject.chat(allow);
      await subject.schedule(choice);
      for (const scheduled of [false, true]) {
        const expected = !scheduled || choice === "inherit" ? allow : choice === "allow";
        const vault = await subject.read?.(scheduled).then(() => true, (error: Error) => {
          assert.match(error.message, /declined|manually/, where);
          return false;
        });
        assert.equal(!subject.asks(scheduled), expected, where + (scheduled ? " runtime, schedule" : " runtime, chat"));
        // The vault cannot see a stricter Ask first for schedules. The runtime enforces that one by stopping before it asks.
        if (vault !== undefined && (expected || !scheduled || !allow)) assert.equal(vault, expected, where + (scheduled ? " vault, schedule" : " vault, chat"));
      }
    }
    // Settings must admit it when the vault never confirmed a read they allow, such as a default or an older choice.
    const gaps = () => { const { chats, schedules } = unconfirmedReads(uid, tx.grants.snapshot().saved); return [chats, schedules].map(ids => ids.includes(subject.id)); };
    assert.deepEqual(gaps(), [false, false], subject.id + " is confirmed by its own settings");
    if (subject.read) {
      await subject.schedule("inherit");
      tx.grants["remove"]([]);
      assert.deepEqual(gaps(), [true, true], subject.id + " has no signed copy");
      for (const scheduled of [false, true]) await assert.rejects(subject.read(scheduled), /declined|manually/, subject.id);
      await subject.chat(true);
      assert.deepEqual(gaps(), [false, false], subject.id + " is confirmed by saving the same choice again");
      for (const scheduled of [false, true]) await subject.read(scheduled);
    }
    if (subject.edits) await editLaw(subject, subject.edits);
    // Turning the connector off withdraws the wider choice, so turning it on again starts from chat.
    await subject.chat(false);
    await subject.schedule("allow");
    await sign("settings/scheduled-connectors", { id: subject.id, enabled: false }, "PATCH");
    await sign("settings/scheduled-connectors", { id: subject.id, enabled: true }, "PATCH");
    assert.equal(subject.asks(true), true, subject.id);
    if (subject.read) await assert.rejects(subject.read(true), /manually/, subject.id);
    covered.push(subject.id);
  }
  assert.deepEqual(covered.sort(), Object.keys(SCHEDULED_PERMISSIONS).filter(id => scheduledPermission(id) === "reads").sort());
});

it("turning a connector off for schedules holds whichever save fails, also after a restart", async t => {
  const { request } = await pairedReadFixture(t);
  const rename = fs.renameSync;
  let saves = 0, refused = 0;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    // A change is published from a temporary file. Other renames look for a copy that an earlier run left.
    if (/\.tmp-/.test(String(from)) && /[\\/]state\.(enc|json)$/.test(String(to)) && ++saves === refused) throw new Error("The disk is full.");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const off = (id: string) => async () => (await request("settings/scheduled-connectors", { id, enabled: false }, "PATCH")).status;
  const health = { widen: () => { setHealthReadPolicies(uid, "garmin", { scheduledReadPolicy: "allow" }); }, wide: () => scheduledHealthReadPolicy(uid, "garmin") === "allow" };
  const reads = (id: string) => ({ widen: () => setScheduledReadChoice(user(uid), id, "allow"), wide: () => scheduledReadChoice(user(uid), id) !== "inherit" });
  const cases = {
    gmail: { ...reads("gmail"), stop: off("gmail") },
    garmin: { ...health, stop: off("garmin") },
    composio: { widen: () => { setComposioDisclosurePolicies(uid, { scheduledPolicy: "trust" }); }, wide: () => scheduledComposioDisclosurePolicy(user(uid)) === "trust", stop: off("composio") },
    // Its server was removed.
    "mcp:law": { ...reads("mcp:law"), stop: async () => { try { clearScheduledAccess(user(uid), "mcp:law"); return 200; } catch { return 500; } } },
  };
  for (const [id, { widen, wide, stop }] of Object.entries(cases)) {
    for (let fail = 0, total = 1; fail <= total; fail++) {
      const where = `${id}, save ${fail} of ${total} fails`;
      refused = 0;
      const state = user(uid);
      if (id === "mcp:law") state.mcpServers = [{ id: "law", name: "Law", url: "https://mcp.example.test", transport: "http", enabled: true, access: "ask", createdAt: 1 }];
      setScheduledAccess(state, id, true);
      widen();
      flush();
      assert.deepEqual([canScheduleConnector(state, id), wide()], [true, true], where);
      saves = 0;
      refused = fail;
      const status = await stop();
      if (!fail) total = saves;
      assert.equal(status, fail ? 500 : 200, where);
      assert.deepEqual([canScheduleConnector(user(uid), id), wide()], [false, false], where);
      refused = 0;
      _reloadFromDiskForTest();
      assert.deepEqual([canScheduleConnector(user(uid), id), wide()], [false, false], where + ", after a restart");
    }
  }
});

it("Always allow for schedules is saved only for the accounts that are connected now", async t => {
  const { broker, request } = await pairedReadFixture(t);
  const { grants } = broker.broker["transactions"];
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  const state = user(uid), conn = state.connections.find(c => c.app === "gmail")!;
  const account = (composioId: string, status: "active" | "inactive" = "active") => ({ app: "gmail" as const, id: composioId, composioId, connectedAt: 128, status,
    label: composioId, email: composioId + "@example.test" });
  Object.assign(conn, { state: "ready", live: true, userDisabled: false, disconnected: false, uninstalled: false,
    accounts: [account("ca_work"), account("ca_home"), account("ca_gone", "inactive")] });
  for (const id of ["composio", "gmail", "imap-mail"]) setScheduledAccess(state, id, true);
  const allow = (id: string, body: object) => request("settings/scheduled-connectors", { id, policy: "allow", ...body }, "PATCH");
  for (const body of [{}, { readAccounts: [] }, { readAccounts: "ca_work" }, { readAccounts: ["ca_work"] }, { readAccounts: ["ca_work", "ca_old"] },
    { readAccounts: ["ca_work", "ca_work"] }, { readAccounts: ["ca_work", "ca_home", "ca_gone"] }]) {
    const response = await allow("gmail", body), where = JSON.stringify(body);
    assert.deepEqual([response.status, await response.json()], [409, { error: "The accounts changed. Refresh Connections." }], where);
    assert.deepEqual([scheduledReadChoice(state, "gmail"), grants.snapshot().saved], ["inherit", []], where + " saves nothing on either side");
  }
  assert.equal((await allow("gmail", { readAccounts: ["ca_home", "ca_work"] })).status, 200);
  assert.deepEqual([scheduledReadChoice(state, "gmail"), grants.snapshot().saved.length], ["allow", 2]);
  // Another account is connected later. The same choice covers it once it is confirmed again.
  conn.accounts!.push(account("ca_new"));
  assert.equal((await allow("gmail", { readAccounts: ["ca_home", "ca_work"] })).status, 409);
  assert.ok(unconfirmedReads(uid, grants.snapshot().saved).schedules.includes("gmail"));
  assert.equal((await allow("gmail", { readAccounts: ["ca_home", "ca_work", "ca_new"] })).status, 200);
  assert.ok(!unconfirmedReads(uid, grants.snapshot().saved).schedules.includes("gmail"));
  // An account kept on this computer is not named by the browser. The vault knows its own.
  assert.equal((await allow("imap-mail", {})).status, 200);
});

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import type { AppId, OtherApp } from "../shared/types.ts";
import { applyConnectionStates } from "../server/connectors/composio/status.ts";
import { recoverAccountPolicy } from "../server/connectors/connection-permissions.ts";
import { canScheduleConnector } from "../server/schedules/connectors.ts";
import { _reloadFromDiskForTest, DATA_DIR, flush, LOCAL_USER, resetUser, user } from "../server/store/db.ts";

function oldState() {
  const state = resetUser(LOCAL_USER);
  state.connections = state.connections.filter(c => !["google-meet", "microsoft-teams", "zoom"].includes(c.app));
  return state;
}
const row = (id: string, access: OtherApp["access"] = "ask"): OtherApp =>
  ({ id, name: id, access, disclosurePolicy: "trust", seenAt: 123 });
const connection = (app: AppId) => user().connections.find(c => c.app === app)!;
const reload = () => {
  flush();
  _reloadFromDiskForTest();
  return user();
};
const checkAccounts = () => recoverAccountPolicy(user(), { direct: [], hosted: true, locked: false },
  async () => assert.fail("a promotion must not disconnect other accounts"));
const status = (toolkit: string, value: unknown) => applyConnectionStates(LOCAL_USER, { results: { [toolkit]: value } });

it("merges aliases, preserves Off and read-only choices, and retires old trust and grants", async () => {
  const old = oldState();
  old.otherApps = [row("googlemeet"), row("google_meet", "off"), row("microsoft_teams"), row("microsoftteams", "read"),
    row("zoom"), row("zoom_chat"), row("zoom_phone", "off")];
  old.knownComposioToolkits = old.otherApps.map(a => a.id);
  for (const other of old.otherApps) old.settings.scheduledConnectors["other:" + other.id] = true;
  const grant = (id: string) => JSON.stringify(["other-app", id, null, 123]);
  old.chats.push({
    id: "fixture", title: "Fixture", projectId: null, model: null, pinned: false, memoryPaused: false, createdAt: 1,
    updatedAt: 1, preview: "", running: false, waiting: null, readGrants: [grant("zoom"), grant("microsoft_teams"), grant("zoom_chat")],
  });
  const state = reload();
  assert.deepEqual(state.otherApps, [row("zoom_chat"), row("zoom_phone", "off")]);
  assert.deepEqual(state.knownComposioToolkits, ["zoom_chat", "zoom_phone"]);
  assert.deepEqual(state.chats[0].readGrants, [grant("zoom_chat")]);
  assert.equal(connection("google-meet").userDisabled, true);
  assert.equal(connection("microsoft-teams").access, "read");
  assert.equal(connection("zoom").access, "ask");
  assert.equal(canScheduleConnector(state, "other:zoom_chat"), true);
  assert.deepEqual(state.checkRetainedConnectors, ["microsoft-teams", "zoom"]);
  for (const app of ["google-meet", "microsoft-teams", "zoom"] as const) {
    const conn = connection(app);
    assert.equal(conn.readPolicy, "each");
    assert.equal(conn.disclosurePolicy, undefined);
    assert.deepEqual(conn.standing, []);
    assert.equal(canScheduleConnector(state, app), false);
  }
  assert.deepEqual(Object.keys(state.settings.scheduledConnectors).filter(k => k.startsWith("other:")), ["other:zoom_chat", "other:zoom_phone"]);
  await checkAccounts();
  status("googlemeet", { connected_accounts: [{ id: "ca_meet_fixture", status: "ACTIVE" }] });
  status("microsoft_teams", { connected_accounts: [{ id: "ca_teams_fixture", status: "ACTIVE" }] });
  status("zoom", { connected_accounts: [{ id: "ca_zoom_fixture", status: "INACTIVE" }] });
  assert.equal(state.checkRetainedConnectors, undefined);
  reload();
  status("zoom", { connected_accounts: [{ id: "ca_zoom_fixture", status: "ACTIVE" }] });
  for (const app of ["google-meet", "microsoft-teams", "zoom"] as const) {
    assert.equal(connection(app).state, "disabled", app);
    assert.equal(connection(app).userDisabled, true, app);
    assert.equal(connection(app).readPolicy, "each", app);
    assert.equal(connection(app).readPolicyRevision, 1, app);
    assert.equal(canScheduleConnector(user(), app), false, app);
  }
});

it("keeps unresolved accounts restricted until a complete inventory and leaves new apps usable", async () => {
  const old = oldState();
  old.otherApps = [row("zoom")];
  old.settings.scheduledConnectors["other:google_meet"] = true;
  reload();
  await checkAccounts();
  status("zoom", { connected_accounts: [], has_more: true });
  status("googlemeet", { connected_accounts: [{ successful: false, error: "Fixture error" }] });
  for (const app of ["google-meet", "microsoft-teams", "zoom"] as const) {
    assert.ok(user().checkRetainedConnectors?.includes(app));
    assert.equal(connection(app).recoveryHold, true, app);
    assert.equal(connection(app).userDisabled, true, app);
  }
  reload();
  for (const toolkit of ["googlemeet", "microsoft_teams", "zoom"]) status(toolkit, { connected_accounts: [] });
  const state = reload();
  assert.equal(state.checkRetainedConnectors, undefined);
  for (const app of ["google-meet", "microsoft-teams", "zoom"] as const) {
    assert.equal(connection(app).recoveryHold, undefined, app);
    assert.ok(!connection(app).userDisabled, app);
    assert.equal(connection(app).state, "needs-setup", app);
    assert.equal(canScheduleConnector(state, app), app === "microsoft-teams");
  }
});

it("keeps migrated scheduling off across the v1 reset and later preserves explicit new choices", () => {
  const old = oldState();
  old.otherApps = [row("zoom")];
  old.settings.scheduledConnectors = { "other:zoom": true, "other:microsoftteams": true, "other:fixture": true };
  flush();
  writeFileSync(join(DATA_DIR, "state.json"), JSON.stringify({ version: 1, users: { [LOCAL_USER]: old } }));
  _reloadFromDiskForTest();
  const state = reload();
  assert.deepEqual(state.settings.scheduledConnectors, { zoom: false, "microsoft-teams": false });
  assert.equal(connection("zoom").readPolicy, "each");
  state.settings.scheduledConnectors.zoom = true;
  Object.assign(connection("zoom"), { live: true, readPolicy: "chat", disclosurePolicy: "trust" });
  const next = reload();
  assert.equal(canScheduleConnector(next, "zoom"), true);
  assert.equal(connection("zoom").readPolicy, "chat");
  assert.equal(connection("zoom").disclosurePolicy, "trust");
});

it("honors an older alias restriction even if a saved built-in account also exists", () => {
  const old = resetUser(LOCAL_USER);
  Object.assign(connection("microsoft-teams"), { live: true, state: "ready", disclosurePolicy: "trust", access: "write",
    readPolicy: "chat", accountReadGrants: [{ accountId: "ca_teams_work", connectedAt: 123, providerScope: "me" }],
    accounts: [{ id: "ca_teams_work", composioId: "ca_teams_work", label: "Fixture", status: "active", connectedAt: 123 }] });
  old.otherApps = [row("microsoftteams", "off")];
  reload();
  const teams = connection("microsoft-teams");
  assert.equal(teams.accounts?.[0].id, "ca_teams_work");
  assert.equal(teams.userDisabled, true);
  assert.equal(teams.state, "disabled");
  assert.equal(teams.access, "ask");
  assert.equal(teams.disclosurePolicy, undefined);
  assert.equal(teams.readPolicy, "each");
  assert.equal(teams.accountReadGrants, undefined);
  assert.equal(canScheduleConnector(user(), "microsoft-teams"), false);
});

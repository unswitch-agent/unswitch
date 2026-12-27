import { listChatReadGrants } from "../server/connectors/read-policy.ts";
import { deferred } from "./helpers/deferred.ts";
import { rejectReplacement } from "./helpers/storage-failure.ts";
// End-to-end verification of Disconnect, Uninstall, Account Removal, Sign-out, and Reconnect
// across every connector category:
// 1. All Composio-backed apps (even while signed in to Composio, across syncs and restarts)
// 2. All direct mail, calendar and drive connections
// 3. Built-in connectors (web_search, web_fetch remain always-available 409)
// 4. Other Composio apps, Custom MCP servers, and health plugins (Garmin & Oura)

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { Hono } from "hono";
import { DIRECT_APP_IDS, type AppId } from "../shared/types/connections.ts";
import { _setBrokerClientForTest } from "../server/broker/client.ts";
import { judge, setOtherApp } from "../server/connectors/access.ts";
import { applyConnectionStates, clearConnections } from "../server/connectors/composio/status.ts";
import { connectSignedIn, syncComposioStatusFromBroker } from "../server/connectors/composio/oauth.ts";
import { listDirectSecrets, upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import { healthScope } from "../server/connectors/health-consent.ts";
import { addMcpServer } from "../server/connectors/mcp.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { mcpRoutes } from "../server/routes/mcp.ts";
import { DATA_DIR, flush, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { garminPlugin } from "../plugins/garmin/server.ts";
import { ouraPlugin } from "../plugins/oura/server.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { enrollDropbox } from "./helpers/dropbox.ts";
import { mockMacCalendarEnrollment } from "./helpers/mac-calendar.ts";

const COMPOSIO_APPS: { app: AppId; toolkit: string; readSlug: string; writeSlug: string }[] = [
  { app: "gmail", toolkit: "gmail", readSlug: "GMAIL_FETCH_EMAILS", writeSlug: "GMAIL_SEND_EMAIL" },
  { app: "outlook", toolkit: "outlook", readSlug: "OUTLOOK_LIST_MESSAGES", writeSlug: "OUTLOOK_SEND_EMAIL" },
  { app: "google-calendar", toolkit: "googlecalendar", readSlug: "GOOGLECALENDAR_EVENTS_LIST", writeSlug: "GOOGLECALENDAR_CREATE_EVENT" },
  { app: "google-drive", toolkit: "googledrive", readSlug: "GOOGLEDRIVE_LIST_FILES", writeSlug: "GOOGLEDRIVE_CREATE_PERMISSION" },
  { app: "google-docs", toolkit: "googledocs", readSlug: "GOOGLEDOCS_SEARCH_DOCUMENTS", writeSlug: "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT" },
  { app: "google-sheets", toolkit: "googlesheets", readSlug: "GOOGLESHEETS_GET_SHEET_NAMES", writeSlug: "GOOGLESHEETS_VALUES_UPDATE" },
  { app: "google-slides", toolkit: "googleslides", readSlug: "GOOGLESLIDES_PRESENTATIONS_GET", writeSlug: "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE" },
  { app: "onedrive", toolkit: "one_drive", readSlug: "ONE_DRIVE_ONEDRIVE_LIST_ITEMS", writeSlug: "ONE_DRIVE_MOVE_ITEM" },
  { app: "slack", toolkit: "slack", readSlug: "SLACK_LIST_CONVERSATIONS", writeSlug: "SLACK_SEND_MESSAGE" },
  { app: "notion", toolkit: "notion", readSlug: "NOTION_SEARCH_NOTION_PAGE", writeSlug: "NOTION_UPDATE_PAGE" },
  { app: "google-meet", toolkit: "googlemeet", readSlug: "GOOGLEMEET_LIST_CONFERENCE_RECORDS", writeSlug: "GOOGLEMEET_CREATE_MEET" },
  { app: "microsoft-teams", toolkit: "microsoft_teams", readSlug: "MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS", writeSlug: "MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE" },
  { app: "zoom", toolkit: "zoom", readSlug: "ZOOM_LIST_MEETINGS", writeSlug: "ZOOM_CREATE_A_MEETING" },
];

const brokerDir = mkdtempSync(join(tmpdir(), "unswitch-disconnect-broker-"));
const icloudDir = join(brokerDir, "CloudDocs");
mkdirSync(icloudDir, { recursive: true });
const broker = await startTestBroker({ dataDir: brokerDir });
_setBrokerClientForTest(broker.client);

const app = new Hono();
app.route("/api", connectionRoutes);
app.route("/api", mcpRoutes);

after(async () => {
  _setBrokerClientForTest(null);
  await broker.close();
  rmSync(brokerDir, { recursive: true, force: true });
});

beforeEach(async () => {
  resetUser(LOCAL_USER);
  await broker.client.call("direct.clearAll");
  await broker.client.call("composio.signOut").catch(() => undefined);
  await syncComposioStatusFromBroker();
});

it("restores the exact sensitive rule and drops unscoped legacy calendar invitations when restarting with an account disabled", () => {
  const cal = user().connections.find(c => c.app === "google-calendar")!;
  const account = { id: "ca_work", composioId: "ca_work", label: "Work", status: "active" as const, connectedAt: 7 };
  const binding = { accountId: account.id, connectedAt: account.connectedAt };
  Object.assign(cal, { live: true, state: "disabled", access: "ask", accounts: [account], standing: [
    { ...binding, kind: "invite" },
    { ...binding, kind: "share", sensitive: { effect: "calendarPublic", target: "team" } },
    { ...binding, connectedAt: 5, kind: "share", sensitive: { effect: "calendarGuestEdit", target: null } },
  ] });
  flush();
  const restored = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    'import { user } from "./server/store/db.ts"; const cal = user().connections.find(c => c.app === "google-calendar"); process.stdout.write(JSON.stringify({ state: cal.state, standing: cal.standing }));'],
    { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.UNSWITCH_DATA_DIR, UNSWITCH_DATA_DIR: process.env.UNSWITCH_DATA_DIR } }));
  assert.deepEqual(restored, { state: "disabled", standing: [
    { ...binding, kind: "share", sensitive: { effect: "calendarPublic", target: "team" } },
  ] });
});

async function signInComposioInBroker() {
  // Seed a non-expired Composio OAuth blob inside the test broker's vault so connectSignedIn() === true.
  broker.vault.writeBlob("composio:oauth", {
    serverUrl: "https://connect.composio.dev/mcp",
    tokens: { access_token: "test-access-token", token_type: "Bearer", refresh_token: "test-refresh" },
    tokensExpireAt: Date.now() + 3_600_000,
    clientInformation: { client_id: "test-client" },
  });
  await syncComposioStatusFromBroker();
  assert.equal(connectSignedIn(), true, "expected broker to report Composio signed in");
}

describe("Disconnect, uninstall, and account removal across all connectors", () => {
  it("disconnects every Composio app cleanly while signed into Composio, resists background sync & restart, and blocks tool calls", async () => {
    await signInComposioInBroker();

    const state = user(LOCAL_USER);
    state.chats.push({
      id: "chat-disc-1",
      title: "Disconnect check",
      projectId: null,
      createdAt: 1,
      updatedAt: 1,
      model: null,
      pinned: false,
      memoryPaused: false,
      running: false,
      waiting: null,
      preview: "",
      readGrants: [],
    });

    for (const item of COMPOSIO_APPS) {
      const acctId = `ca_${item.toolkit}_1`;
      applyConnectionStates(LOCAL_USER, {
        results: {
          [item.toolkit]: {
            has_active_connection: true,
            status: "ACTIVE",
            connected_accounts: [{ id: acctId, status: "ACTIVE", email: `${item.toolkit}@example.test` }],
          },
        },
      });
      const conn = state.connections.find((c) => c.app === item.app)!;
      assert.equal(conn.state, "ready", `${item.app} should be ready after sync`);
      assert.equal(conn.webProtectionInstalled, true);

      // Configure non-default permissions, standing grant, and per-chat read grant.
      conn.access = "ask";
      conn.readPolicy = "chat";
      conn.disclosurePolicy = "trust";
      const connectedAt = conn.accounts![0].connectedAt!;
      conn.standing = [{ kind: "write", accountId: acctId, connectedAt }];
      const revBefore = conn.readPolicyRevision ?? 0;
      const grantKey = JSON.stringify([item.app, acctId, connectedAt, revBefore, "chat", ...(["gmail", "outlook", "slack", "onedrive", "microsoft-teams", "zoom"].includes(item.app) ? ["me"] : [])]);
      state.chats[0].readGrants!.push(grantKey);
      assert.ok(listChatReadGrants(LOCAL_USER).some((g) => g.app === item.app));

      // Click Disconnect -> POST /api/connections/:app/disconnect must succeed (200), never 409!
      const res = await app.request(`/api/connections/${item.app}/disconnect`, { method: "POST" });
      assert.equal(res.status, 200, `${item.app} disconnect must return 200 even while signed into Composio`);
      const body = (await res.json()) as typeof conn;
      assert.equal(body.state, "needs-setup");
      assert.equal(body.disconnected, true);
      assert.equal(body.live, false);
      assert.equal(body.accounts, undefined);
      assert.equal(body.account, undefined);
      assert.equal(body.access, "ask");
      assert.equal(body.readPolicy, "allow");
      assert.equal(body.disclosurePolicy, undefined);
      assert.deepEqual(body.standing, []);
      assert.equal(body.readPolicyRevision, revBefore + 1);
      assert.equal(body.webProtectionInstalled, true, "disconnect keeps web protection until uninstall");
      assert.equal(listChatReadGrants(LOCAL_USER).some((g) => g.app === item.app), false);

      // Background Composio sync must NOT resurrect the disconnected app.
      applyConnectionStates(LOCAL_USER, {
        results: {
          [item.toolkit]: {
            has_active_connection: true,
            status: "ACTIVE",
            connected_accounts: [{ id: acctId, status: "ACTIVE", email: `${item.toolkit}@example.test` }],
          },
        },
      });
      assert.equal(conn.state, "needs-setup", `${item.app} must stay disconnected after background Composio sync`);
      assert.equal(conn.disconnected, true);

      // Tool calls (both reads and writes) must be refused by judge().
      const [readVerdict, writeVerdict] = judge(LOCAL_USER, [
        { slug: item.readSlug, args: {} },
        { slug: item.writeSlug, args: {} },
      ]);
      assert.equal(readVerdict.verdict, "refuse", `${item.app} read must be refused while disconnected`);
      assert.equal(writeVerdict.verdict, "refuse", `${item.app} write must be refused while disconnected`);

      // Single-account removal on Composio still returns 409 with helpful hint pointing to Disconnect & dashboard.
      const singleRes = await app.request(`/api/connections/${item.app}/accounts/${acctId}`, { method: "DELETE" });
      assert.equal(singleRes.status, 409);
      const singleErr = (await singleRes.json()) as { error: string };
      assert.match(singleErr.error, /connect\.composio\.dev/i);
      assert.match(singleErr.error, /Disconnect/);
    }

    // Verify disconnected state persists across a runtime restart (db.migrate).
    flush();
    const restored = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `import { user } from "./server/store/db.ts";
           import { applyConnectionStates } from "./server/connectors/composio/status.ts";
           applyConnectionStates("local", { results: { gmail: { has_active_connection: true, status: "ACTIVE", connected_accounts: [{ id: "ca_gmail_1", status: "ACTIVE" }] } } });
           const g = user().connections.find(c => c.app === "gmail");
           process.stdout.write(JSON.stringify({ state: g.state, disconnected: g.disconnected, webProtectionInstalled: g.webProtectionInstalled }));`,
        ],
        { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.UNSWITCH_DATA_DIR, UNSWITCH_DATA_DIR: process.env.UNSWITCH_DATA_DIR } },
      ),
    ) as { state: string; disconnected?: boolean; webProtectionInstalled?: boolean };
    assert.deepEqual(restored, { state: "needs-setup", disconnected: true, webProtectionInstalled: true });

    // Uninstall clears both disconnected and webProtectionInstalled, and resets readPolicy too.
    const uninstallRes = await app.request("/api/connections/gmail/installation", { method: "DELETE" });
    assert.equal(uninstallRes.status, 200);
    const gmailAfterUninstall = (await uninstallRes.json()) as {
      uninstalled?: boolean;
      disconnected?: boolean;
      webProtectionInstalled?: boolean;
      readPolicy?: string;
    };
    assert.equal(gmailAfterUninstall.uninstalled, true);
    assert.equal(gmailAfterUninstall.disconnected, undefined);
    assert.equal(gmailAfterUninstall.webProtectionInstalled, false);
    assert.equal(gmailAfterUninstall.readPolicy, "allow");

    // An explicit disconnect survives provider sign-out and a later account refresh.
    clearConnections(LOCAL_USER);
    assert.equal(user(LOCAL_USER).connections.find((c) => c.app === "slack")?.disconnected, true);
  });

  it("keeps an uninstalled connector unavailable during enrollment and until its permission is saved", async t => {
    await signInComposioInBroker();
    const path = "/api/connections/gmail";
    assert.equal((await app.request(path + "/installation", { method: "DELETE" })).status, 200);
    const conn = user().connections.find(c => c.app === "gmail")!;
    const started = deferred(), finish = deferred();
    const receipt = { toolkit: "gmail", accounts: [{ id: "ca_fixture", status: "ACTIVE" }] };
    const actualCall = broker.client.call.bind(broker.client);
    t.mock.method(broker.client, "call", async (...args: Parameters<typeof actualCall>) => {
      if (args[0] === "composio.listTools") return [{ name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: { action: { enum: ["list"] } } } }];
      if (args[0] === "composio.callTool") { started.resolve(); await finish.promise; return { structured: receipt, text: "" }; }
      return actualCall(...args);
    });
    const connect = () => app.request(path + "/connect", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const enrolling = connect();
    await started.promise;
    applyConnectionStates(LOCAL_USER, receipt);
    assert.equal(conn.uninstalled, true);
    assert.equal(conn.accounts, undefined);
    const restore = rejectReplacement(join(DATA_DIR, "state.json"));
    try {
      finish.resolve();
      assert.equal((await enrolling).status, 502);
      assert.equal(conn.uninstalled, true);
      assert.equal(conn.accounts, undefined);
    } finally { restore(); }
    assert.equal((await connect()).status, 200);
    assert.equal(conn.uninstalled, false);
    assert.equal(conn.state, "ready");
  });

  it("preserves the disconnected flag if Composio connect fails before linking, and rejects disconnect for built-in web connectors", async () => {
    await signInComposioInBroker();
    const state = user(LOCAL_USER);
    const gmail = state.connections.find((c) => c.app === "gmail")!;
    gmail.live = true;
    gmail.state = "ready";
    gmail.accounts = [{ id: "ca_g1", composioId: "ca_g1", label: "a@example.test", status: "active", connectedAt: 100 }];

    assert.equal((await app.request("/api/connections/gmail/disconnect", { method: "POST" })).status, 200);
    assert.equal(gmail.disconnected, true);

    // Clicking Connect when Composio cannot be reached (mocked offline inside test broker) returns 502 and preserves disconnected: true.
    const connectRes = await app.request("/api/connections/gmail/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(connectRes.status, 502);
    assert.equal(gmail.disconnected, true, "failed reconnect must preserve disconnected flag");
    assert.equal(gmail.state, "needs-setup");

    // Built-in connectors still refuse disconnect with 409.
    for (const builtIn of ["web_search", "web_fetch"]) {
      const res = await app.request(`/api/connections/${builtIn}/disconnect`, { method: "POST" });
      assert.equal(res.status, 409);
    }
  });

  it("disconnects, removes individual accounts, and uninstalls all direct apps cleanly in the Vault Broker", async t => {
    const enrollCalendar = mockMacCalendarEnrollment(t, broker.client);
    for (const directApp of DIRECT_APP_IDS) {
      const server = directApp === "imap-mail" ? { imapHost: "imap.example.test", smtpHost: "smtp.example.test" }
        : directApp === "caldav-calendar" ? { caldavUrl: "https://calendar.example.test/" } : {};
      const defaultPolicy = directApp === "imap-mail" || directApp === "caldav-calendar" || directApp === "mac-calendar" || directApp === "dropbox" ? "chat" : "allow";
      const first =
        directApp === "mac-calendar" ? await enrollCalendar("Work") : directApp === "dropbox" ? await enrollDropbox(t, broker.client) : directApp === "icloud-drive"
          ? await upsertDirectSecretAsync(LOCAL_USER, { app: directApp, folderPath: icloudDir, alias: "Primary" })
          : await upsertDirectSecretAsync(LOCAL_USER, {
              app: directApp,
              ...server,
              email: `one@${directApp}.example`,
              password: "app-password-1",
              alias: "Work",
            });

      const conn = user(LOCAL_USER).connections.find((c) => c.app === directApp)!;
      assert.equal(conn.state, "ready", `${directApp} should be ready after enrollment`);
      assert.equal(conn.readPolicy ?? "allow", defaultPolicy);
      assert.equal(listDirectSecrets(directApp).length, 1);

      // Multi-account single removal test for mail/calendar apps.
      if (directApp !== "icloud-drive") {
        const second = directApp === "mac-calendar" ? await enrollCalendar("Personal")
          : directApp === "dropbox" ? await enrollDropbox(t, broker.client, "home@example.test") : await upsertDirectSecretAsync(LOCAL_USER, {
          app: directApp,
          ...server,
          email: `two@${directApp}.example`,
          password: "app-password-2",
          alias: "Personal",
        });
        assert.equal(listDirectSecrets(directApp).length, 2);

        const rmOne = await app.request(`/api/connections/${directApp}/accounts/${first.id}`, { method: "DELETE" });
        assert.equal(rmOne.status, 200);
        assert.equal(listDirectSecrets(directApp).length, 1);
        assert.equal(listDirectSecrets(directApp)[0].id, second.id);
        assert.equal(conn.state, "ready");
      }

      // Set non-default review choices and standing grant before Disconnect.
      conn.access = "write";
      conn.readPolicy = "each";
      conn.disclosurePolicy = "trust";
      const activeId = conn.accounts![0].id;
      const connectedAt = conn.accounts![0].connectedAt!;
      conn.standing = [{ kind: "write", accountId: activeId, connectedAt }];
      const revBefore = conn.readPolicyRevision ?? 0;

      // Disconnect removes all broker accounts and clears all review choices.
      const discRes = await app.request(`/api/connections/${directApp}/disconnect`, { method: "POST" });
      assert.equal(discRes.status, 200, `${directApp} disconnect must succeed`);
      const body = (await discRes.json()) as typeof conn;
      assert.equal(body.state, "needs-setup");
      assert.equal(body.accounts, undefined);
      assert.equal(body.access, "ask");
      assert.equal(body.readPolicy, defaultPolicy);
      assert.equal(body.disclosurePolicy, undefined);
      assert.deepEqual(body.standing, []);
      assert.ok((body.readPolicyRevision ?? 0) > revBefore);
      assert.equal(listDirectSecrets(directApp).length, 0);
      const brokerList = await broker.client.call<unknown[]>("direct.listAccounts", { app: directApp });
      assert.equal(brokerList.length, 0, `${directApp} credentials must be wiped from broker vault`);

      // Re-enroll and test Uninstall connector too.
      if (directApp === "icloud-drive") {
        await upsertDirectSecretAsync(LOCAL_USER, { app: directApp, folderPath: icloudDir });
      } else if (directApp === "mac-calendar") {
        await enrollCalendar("Work");
      } else if (directApp === "dropbox") {
        await enrollDropbox(t, broker.client);
      } else {
        await upsertDirectSecretAsync(LOCAL_USER, { app: directApp, email: `three@${directApp}.example`, password: "pw3", ...server });
      }
      conn.readPolicy = "each";
      const uninstRes = await app.request(`/api/connections/${directApp}/installation`, { method: "DELETE" });
      assert.equal(uninstRes.status, 200);
      const uninst = (await uninstRes.json()) as typeof conn;
      assert.equal(uninst.uninstalled, true);
      assert.equal(uninst.webProtectionInstalled, false);
      assert.equal(uninst.readPolicy, defaultPolicy);
      assert.equal(listDirectSecrets(directApp).length, 0);
    }

    // An uninstalled connector must still ask before reading when enrolled after a restart.
    flush();
    const restored = JSON.parse(execFileSync(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e",
      'import { user } from "./server/store/db.ts";' +
        'process.stdout.write(JSON.stringify(user().connections.filter(c => c.uninstalled && c.connector === "direct").map(c => [c.app, c.readPolicy])));',
    ], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: DATA_DIR, UNSWITCH_DATA_DIR: DATA_DIR } }));
    const policies = new Map<string, string>(restored);
    for (const id of ["mac-calendar", "caldav-calendar", "imap-mail", "dropbox"]) assert.equal(policies.get(id), "chat", id);
  });

  it("removes Other Composio Apps, Custom MCP servers, and disconnects Garmin & Oura health plugins cleanly", async () => {
    // 1. Other Composio App
    setOtherApp(LOCAL_USER, "github", "ask", "trust");
    assert.equal(user(LOCAL_USER).otherApps.length, 1);
    const rmOther = await app.request("/api/other-apps/github", { method: "DELETE" });
    assert.equal(rmOther.status, 200);
    assert.equal(user(LOCAL_USER).otherApps.length, 0);

    // 2. Custom MCP server
    const srv = await addMcpServer(LOCAL_USER, {
      name: "Linear MCP",
      transport: "http",
      url: "https://mcp.linear.app/sse",
      access: "ask",
      disclosurePolicy: "trust",
    });
    const rmMcp = await app.request(`/api/mcp/servers/${srv.id}`, { method: "DELETE" });
    assert.equal(rmMcp.status, 200);
    assert.equal(user(LOCAL_USER).mcpServers.length, 0);

    // 3. Garmin & Oura health plugin disconnects revoke chat health consents and broker state
    registerBuiltInPlugins();
    const state = user(LOCAL_USER);
    const garminScope = healthScope(LOCAL_USER, "garmin");
    const ouraScope = healthScope(LOCAL_USER, "oura");
    state.chats.push({
      id: "chat-health-1",
      title: "Health chat",
      projectId: null,
      createdAt: 1,
      updatedAt: 1,
      model: null,
      pinned: false,
      memoryPaused: false,
      running: false,
      waiting: null,
      preview: "",
      readGrants: [garminScope, ouraScope],
    });
    const pluginCtx = {
      userId: LOCAL_USER,
      getSetting: (k: string) => state.pluginSettings.garmin?.[k],
      setSetting: (k: string, v: unknown) => {
        const bag = (state.pluginSettings.garmin ??= {});
        if (v === undefined) delete bag[k];
        else bag[k] = v;
      },
      notifyCatalogChanged: () => {},
    };
    const pluginRuntime = { contextFor: () => pluginCtx } as unknown as Parameters<NonNullable<typeof garminPlugin.routes>>[0];
    const garminApp = new Hono();
    garminApp.route("/garmin", garminPlugin.routes!(pluginRuntime));
    const ouraApp = new Hono();
    ouraApp.route("/oura", ouraPlugin.routes!(pluginRuntime));

    assert.equal((await garminApp.request("/garmin/key", { method: "DELETE" })).status, 200);
    assert.equal((await ouraApp.request("/oura/connection?clearClient=1", { method: "DELETE" })).status, 200);
    assert.deepEqual(state.chats[0].readGrants, [], "Garmin & Oura disconnects must revoke chat health consents");
  });
});

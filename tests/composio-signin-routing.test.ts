import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import type { ComposioAppId } from "../shared/types.ts";
import { _setBrokerClientForTest, BrokerClient } from "../server/broker/client.ts";
import { dropClient } from "../server/connectors/composio/client.ts";
import { syncComposioStatusFromBroker } from "../server/connectors/composio/oauth.ts";
import { applyConnectionStates, consentLinks, syncConnect } from "../server/connectors/composio/status.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";

const toolkits = {
  gmail: "gmail", "google-calendar": "googlecalendar", "google-docs": "googledocs", "google-drive": "googledrive",
  "google-sheets": "googlesheets", "google-slides": "googleslides", outlook: "outlook", onedrive: "one_drive",
  slack: "slack", notion: "notion", "google-meet": "googlemeet", "microsoft-teams": "microsoft_teams", zoom: "zoom",
} satisfies Record<ComposioAppId, string>;
const search = "COMPOSIO_SEARCH_TOOLS", manage = "COMPOSIO_MANAGE_CONNECTIONS";
const wait = "COMPOSIO_WAIT_FOR_CONNECTIONS";
const actions = { toolkits: { type: "array", items: { type: "object", properties: {
  name: { type: "string" }, action: { enum: ["add", "rename", "list", "remove"], default: "add" }, alias: { type: "string" },
} } } };
const dashboard = { redirectUrl: "https://connect.composio.dev", viaDashboard: true };
const pending = (redirect_url: string) => ({ status: "INITIATED", redirect_url });
const link = (id: string) => "https://connect.composio.dev/s/" + id;

async function fixture(t: TestContext) {
  const client = new BrokerClient(new PassThrough());
  const previous = _setBrokerClientForTest(client);
  t.after(async () => { _setBrokerClientForTest(previous); client.close(); await dropClient(); });
  const requests: { name: string; args: Record<string, unknown> }[] = [];
  const data = {
    properties: { toolkits: {}, allow_multiple: {} } as Record<string, unknown>,
    accounts: [] as { id: string; status: string }[],
    response: {} as unknown,
    waitForCalendar: false,
    text: "",
  };
  t.mock.method(client, "call", async (method: string, req: typeof requests[number]) => {
    if (method === "composio.status") return { signedIn: true, expiresAt: Date.now() + 3_600_000 };
    if (method === "web.protectConnectors" || method === "composio.renew") return;
    if (method === "composio.listTools") return [
      { name: search, inputSchema: { type: "object", properties: { toolkits: {} } } },
      { name: manage, inputSchema: { type: "object", properties: data.properties } },
      ...(data.waitForCalendar ? [{ name: wait, inputSchema: { type: "object", properties: { toolkits: { type: "array" } } } }] : []),
    ];
    assert.equal(method, "composio.callTool");
    requests.push(req);
    if (req.name === wait) {
      data.response = { data: { results: { googlecalendar: { toolkit: "googlecalendar", status: "active", accounts: [
        { id: "googlecalendar_fixture_original", status: "active" }, { id: "googlecalendar_fixture_new", status: "active" },
      ] } } } };
      return { text: "", structured: { results: { googlecalendar: { status: "active", connected_account_id: "ca_calendar_wait" } } } };
    }
    if (req.name === search) {
      const [toolkit] = req.args.toolkits as string[];
      const accounts = data.accounts;
      return { text: "", structured: { data: { toolkit_connection_statuses: [
        { toolkit, accounts, has_active_connection: accounts.some(a => a.status === "ACTIVE") },
      ] } } };
    }
    assert.equal(req.name, manage);
    return { text: data.text, structured: data.response };
  });
  resetUser(LOCAL_USER);
  await syncComposioStatusFromBroker();
  const connect = async (app: string, body: object = {}) => {
    const result = await connectionRoutes.request("/connections/" + app + "/connect", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(result.status, 200, app);
    return result.json();
  };
  return { data, requests, connect };
}

it("requests exactly the selected toolkit for every hosted connector, even when other links appear first", async t => {
  const { data, requests, connect } = await fixture(t);
  for (const [app, toolkit] of Object.entries(toolkits)) {
    const url = link(toolkit);
    data.response = { data: { results: {
      extra_first: pending(link("first")), extra_second: pending(link("second")), extra_third: pending(link("third")),
      extra_fourth: pending(link("fourth")), [toolkit]: pending(url),
    } } };
    data.text = "Connect another app at " + link("first");
    assert.deepEqual(await connect(app), { redirectUrl: url }, app);
    assert.deepEqual(requests.splice(0), [
      { name: search, args: { queries: [{ use_case: "Find tools for " + toolkit }], session: { generate_id: true }, toolkits: [toolkit] } },
      { name: manage, args: { toolkits: [toolkit] } },
    ]);
  }
});

it("retries abandoned Calendar and Meet sign-ins with a fresh, scoped link and stops once the account is active", async t => {
  const { data, requests, connect } = await fixture(t);
  for (const app of ["google-calendar", "google-meet"] as const) {
    const toolkit = toolkits[app];
    data.accounts = [];
    for (const attempt of ["first", "INITIATED", "PENDING", "FAILED"]) {
      if (attempt !== "first") data.accounts.push({ id: "ca_" + toolkit + "_" + attempt.toLowerCase(), status: attempt });
      const url = link(toolkit + "_" + attempt.toLowerCase());
      data.response = { data: { results: { gmail: pending(link("other")), [toolkit]: pending(url) } } };
      assert.deepEqual(await connect(app), { redirectUrl: url }, app + " " + attempt);
      assert.deepEqual(requests.map(r => r.name), [search, manage]);
      assert.deepEqual(requests[1]?.args, { toolkits: [toolkit] });
      assert.equal(user().connections.find(c => c.app === app)?.state, "needs-setup");
      requests.length = 0;
    }
    const active = "ca_" + toolkit + "_active";
    data.accounts.push({ id: active, status: "ACTIVE" });
    const { connection, redirectUrl } = await connect(app);
    assert.equal(redirectUrl, undefined);
    assert.equal(connection.state, "ready");
    assert.deepEqual(connection.accounts.map((account: { id: string }) => account.id), [active]);
    assert.deepEqual(requests.splice(0).map(r => r.name), [search]);
  }
});

it("unfinished attempts alongside an expired account still require repair, never a replacement connection", async t => {
  const { data, requests, connect } = await fixture(t);
  data.accounts = [{ id: "ca_fixture_expired", status: "EXPIRED" }, { id: "ca_fixture_retry", status: "PENDING" }];
  assert.deepEqual(await connect("google-meet"), dashboard);
  assert.deepEqual(requests.map(r => r.name), [search]);
  assert.equal(user().connections.find(c => c.app === "google-meet")?.state, "needs-attention");
});

it("never labels an unbound link or a Yahoo result as Google Calendar", async t => {
  const { data, connect } = await fixture(t);
  const other = "https://connect.composio.dev/link/ln_other";
  const calendar = { toolkit: "googlecalendar", status: "initiated" };
  data.text = "Connect Yahoo Mail here " + other;
  for (const response of [
    {},
    pending(other),
    pending(other + "?toolkit=googlecalendar"),
    { yahoo: pending(other) },
    { results: { yahoo: pending(other) } },
    { results: { googlecalendar: { toolkit: "yahoo", ...pending(other) } } },
    { results: { googlecalendar: { ...calendar, current_user_info: { website: other } } } },
    { ...calendar, accounts: [{ toolkit: "googlecalendar", ...pending(other) }] },
    { ...calendar, message: JSON.stringify({ ...calendar, ...pending(other) }) },
    { ...calendar, redirect_url: [other] },
    { ...calendar, redirect_url: "Yahoo Mail " + other },
    { ...calendar, redirect_url: other + "?toolkitSlug=yahoo" },
    { ...calendar, redirect_url: other + "?app=yahoo" },
    { ...calendar, redirect_url: other + "?redirect_url=https%3A%2F%2Flogin.yahoo.com" },
    { ...calendar, redirect_url: "https://connect.composio.dev/oauth/yahoo" },
    { ...calendar, redirect_url: "https://docs.composio.dev/toolkits/yahoo" },
    { ...calendar, redirect_url: "https://login.yahoo.com/" },
    { results: { googlecalendar: pending(other), yahoo: pending(other) } },
  ]) {
    data.response = response;
    assert.deepEqual(await connect("google-calendar"), dashboard, JSON.stringify(response));
  }
  const redirect_url = "https://connect.composio.dev/link/ln_calendar";
  data.response = { successful: true, data: { results: { yahoo: pending(other), googlecalendar: { ...calendar, redirect_url } } } };
  assert.deepEqual(await connect("google-calendar"), { redirectUrl: redirect_url });
  data.response = {};
  data.text = JSON.stringify({ data: { results: [{ ...calendar, redirect_url }] } });
  assert.deepEqual(await connect("google-calendar"), { redirectUrl: redirect_url });
});

it("checks the Google Calendar scope and Composio callback on a direct Google sign-in", () => {
  const callback = "https://backend.composio.dev/api/v3/toolkits/auth/callback";
  const google = (scope: string, redirect_uri = callback) => {
    const params = new URLSearchParams({
      client_id: "fixture", response_type: "code", redirect_uri, scope: "openid https://www.googleapis.com/auth/" + scope,
    });
    const redirect_url = "https://accounts.google.com/o/oauth2/v2/auth?" + params;
    return consentLinks({ toolkit: "googlecalendar", redirect_url }, new Map(), ["googlecalendar"]).map(link => link.app);
  };
  assert.deepEqual(google("calendar.events"), ["google-calendar"]);
  assert.deepEqual(google("calendar", "https://backend.composio.dev/api/v1/auth-apps/add"), ["google-calendar"]);
  assert.deepEqual(google("gmail.readonly"), []);
  assert.deepEqual(google("calendar", "https://connect.composio.dev/oauth/yahoo"), []);
});

it("does not redirect to a different provider, reuse stale consent, or install an unrelated active account", async t => {
  const { data, connect } = await fixture(t);
  for (const response of [
    { data: { results: { gmail: pending(link("gmail")) } } },
    { toolkit: "zoom", ...pending("https://github.com/AsamK/signal-cli") },
    { toolkit: "zoom", ...pending(link("mismatch") + "?toolkit=gmail") },
    { results: { zoom: { toolkit: "notion", ...pending(link("wrong")) } } },
    { results: [{ toolkit: "zoom", ...pending(link("one")) }, { toolkit: "zoom", ...pending(link("two")) }] },
    { results: { other_app: pending(link("other")), gmail: { status: "ACTIVE", connected_account_id: "ca_gmail_extra" } } },
  ]) {
    data.response = response;
    data.text = "Sign in at " + link("gmail");
    assert.deepEqual(await connect("zoom"), dashboard);
    assert.equal(user().connections.find(c => c.app === "gmail")?.state, "needs-setup");
  }
  data.text = "";
  data.response = { results: { zoom: { status: "ACTIVE", connected_account_id: "ca_zoom_fixture", redirect_url: link("stale") } } };
  applyConnectionStates(LOCAL_USER, data.response);
  assert.deepEqual(await connect("zoom", { addAnother: true }), dashboard);
});

it("uses additive enrollment for a second account and falls back to the dashboard if that option is absent", async t => {
  const { data, requests, connect } = await fixture(t);
  applyConnectionStates(LOCAL_USER, { results: { microsoft_teams: { status: "ACTIVE", connected_account_id: "ca_teams_work" } } });
  data.response = { results: { microsoft_teams: pending(link("second_account")), googlemeet: pending(link("other")) } };
  assert.deepEqual(await connect("microsoft-teams", { addAnother: true }), { redirectUrl: link("second_account") });
  assert.deepEqual(requests.splice(0), [{ name: manage, args: { toolkits: ["microsoft_teams"], allow_multiple: true } }]);
  assert.equal(user().connections.find(c => c.app === "microsoft-teams")?.accounts?.[0].id, "ca_teams_work");
  data.properties = { toolkit: {}, reinitiate_all: {} };
  await dropClient();
  assert.deepEqual(await connect("microsoft-teams", { addAnother: true }), dashboard);
  assert.deepEqual(requests, []);
});

it("uses the authoritative list after Wait, without confusing an alternate selector for a third Calendar account", async t => {
  const { data, requests, connect } = await fixture(t);
  const first = "googlecalendar_fixture_original";
  applyConnectionStates(LOCAL_USER, { results: { googlecalendar: { accounts: [{ id: first, status: "active" }] } } });
  const calendar = user().connections.find(c => c.app === "google-calendar")!;
  const original = structuredClone(calendar.accounts?.[0]);
  data.properties = actions;
  data.waitForCalendar = true;
  data.response = { data: { results: { googlecalendar: {
    toolkit: "googlecalendar", accounts: [], ...pending(link("new_calendar")),
  } } } };
  assert.deepEqual(await connect("google-calendar", { addAnother: true, alias: "Personal" }), { redirectUrl: link("new_calendar") });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [
    { name: manage, args: { toolkits: [{ name: "googlecalendar", action: "add", alias: "Personal" }] } },
    { name: wait, args: { toolkits: ["googlecalendar"] } },
    { name: manage, args: { toolkits: [{ name: "googlecalendar", action: "list" }] } },
  ]);
  assert.deepEqual(calendar.accounts?.map(a => a.id), [first, "googlecalendar_fixture_new"]);
  assert.deepEqual(calendar.accounts?.[0], original);
  assert.equal(calendar.accounts?.[1].alias, "Personal");
});

it("accepts a verified Calendar inventory even if an unrelated app fails in the same list response", async () => {
  resetUser(LOCAL_USER);
  await syncConnect(LOCAL_USER, { discover: true }, {
    listTools: async () => [{ name: manage, inputSchema: { type: "object", properties: actions } }],
    callTool: async () => ({ text: "", structured: { successful: true, data: { results: {
      googlecalendar: { toolkit: "googlecalendar", status: "active", accounts: [{ id: "googlecalendar_fixture_work", status: "active" }] },
      googlemeet: { toolkit: "googlemeet", status: "active", error: "unavailable", accounts: [{ id: "googlemeet_fixture_work", status: "active" }] },
    } } } }),
    protectConnectors: async () => undefined,
  });
  assert.equal(user().connections.find(c => c.app === "google-calendar")?.state, "ready");
  assert.equal(user().connections.find(c => c.app === "google-meet")?.state, "needs-setup");
});

it("keeps chat and Other app consent links scoped to named toolkits, including stringified results", () => {
  const results = { googlemeet: pending(link("meet")), linear: pending(link("linear")), zoom: pending(link("zoom")) };
  const links = (ids: string[]) => consentLinks(JSON.stringify({ results }), new Map(), ids).map(r => r.url);
  assert.deepEqual(links(["linear"]), [link("linear")]);
  assert.deepEqual(links(["zoom", "googlemeet"]), [link("zoom"), link("meet")]);
  assert.deepEqual(links(["microsoft_teams"]), []);
  assert.deepEqual(links(["another_app"]), []);
  assert.deepEqual(consentLinks("Open " + link("unknown"), new Map(), ["zoom", "googlemeet"]), []);
  assert.deepEqual(consentLinks({ toolkit: "zoom", has_active_connection: true, redirect_url: link("old") }, new Map(), ["zoom"]), []);
});

it("requires a matching result row for direct authorization on a shared OAuth host", async t => {
  const { data, connect } = await fixture(t);
  for (const [app, toolkit, other, base] of [
    ["google-meet", "googlemeet", "gmail", "https://accounts.google.com/o/oauth2/v2/auth"],
    ["microsoft-teams", "microsoft_teams", "outlook", "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"],
  ]) {
    const url = base + "?client_id=fixture&response_type=code&redirect_uri=" + encodeURIComponent("https://backend.composio.dev/oauth/callback");
    data.response = pending(url);
    assert.deepEqual(await connect(app), dashboard);
    data.response = { toolkit: other, ...pending(url) };
    assert.deepEqual(await connect(app), dashboard);
    data.response = { toolkit: { slug: toolkit }, ...pending(url) };
    assert.deepEqual(await connect(app), { redirectUrl: url });
  }
});

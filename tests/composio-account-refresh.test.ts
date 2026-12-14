import assert from "node:assert/strict";
import { it } from "node:test";
import { providerAccountRoute } from "../server/connectors/composio/account-routing.ts";
import { applyConnectionStates, manageArgs, observeBuiltInAccountHandles, syncConnect } from "../server/connectors/composio/status.ts";
import { _reloadFromDiskForTest, flush, LOCAL_USER, resetUser, user } from "../server/store/db.ts";

const manage = {
  name: "COMPOSIO_MANAGE_CONNECTIONS",
  inputSchema: { type: "object", properties: { toolkits: { type: "array" }, reinitiate_all: { type: "boolean" } } },
};
const list = { ...manage, inputSchema: { type: "object", properties: { action: { enum: ["list"] }, toolkits: { type: "array" } } } };
const search = { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } };
const work = "googlesheets_fixture_work", home = "googlesheets_fixture_home";
const pair = [{ id: work, status: "ACTIVE" }, { id: home, status: "ACTIVE" }];
const sheets = () => user(LOCAL_USER).connections.find(c => c.app === "google-sheets")!;
const update = (status: object) => applyConnectionStates(LOCAL_USER, { results: { googlesheets: status } });

function enroll() {
  resetUser(LOCAL_USER);
  update({ accounts: pair });
  const conn = sheets();
  for (const account of conn.accounts!) {
    conn.standing.push({ kind: "write", accountId: account.id, connectedAt: account.connectedAt! });
  }
  conn.accounts![0].alias = "Office";
  return conn;
}

it("keeps verified Sheets enrollments and their grants through restart and partial provider summaries", async () => {
  const before = enroll();
  const grants = structuredClone(before.standing);
  before.accounts![1].providerAliases = ["googlesheets_fixture_alias"];
  flush();
  _reloadFromDiskForTest();
  const conn = sheets();
  assert.notEqual(conn, before);
  for (const structured of [
    { data: { toolkit_connection_statuses: [{ toolkit: "googlesheets", has_active_connection: true }] } },
    { results: [{ toolkit: "googlesheets", status: "already_active", active_connection_id: home }] },
    { results: [{ toolkit: "googlesheets", status: "ACTIVE", active_connection: { id: home } }] },
    { results: { googlesheets: { active_connection_count: 2, active_connections: [home] } } },
    { results: { googlesheets: { status: "ACTIVE", accounts: [], active_connection_id: home } } },
    { results: { googlesheets: { status: "INITIATED", redirect_url: "https://connect.composio.dev/link/fixture" } } },
    { successful: false, results: { googlesheets: { accounts: [] } } },
  ]) {
    await syncConnect(LOCAL_USER, undefined, {
      listTools: async () => [list],
      callTool: async (name, args) => {
        assert.equal(name, manage.name);
        assert.deepEqual(args, { action: "list", toolkits: ["googlesheets"] });
        return { structured, text: "" };
      },
      protectConnectors: async () => undefined,
    });
    assert.equal(conn.state, "ready");
    assert.deepEqual(conn.standing, grants);
    assert.deepEqual(conn.accounts?.map(a => a.id), [work, home]);
    assert.equal(providerAccountRoute(conn, "Office", "account")?.id, work);
    assert.equal(providerAccountRoute(conn, "googlesheets_fixture_alias", "account")?.id, home);
    assert.throws(() => providerAccountRoute(conn, undefined, "account"));
  }
});

it("keeps lost accounts visible, retires only affected grants and accepts a fresh activation", () => {
  const conn = enroll();
  const original = structuredClone(conn.standing);
  update({ active_connections: [home] });
  assert.equal(conn.accounts?.find(a => a.id === work)?.status, "inactive");
  assert.deepEqual(conn.standing, [original[1]]);
  update({ has_active_connection: true });
  assert.throws(() => providerAccountRoute(conn, undefined, "account"));
  assert.throws(() => providerAccountRoute(conn, "Office", "account"));
  assert.equal(providerAccountRoute(conn, home, "account")?.id, home);
  const unknown = "googlesheets_fixture_different";
  observeBuiltInAccountHandles(LOCAL_USER, { toolkit_connection_statuses: [{
    toolkit: "googlesheets", accounts: [{ id: unknown, status: "ACTIVE", is_default: true }],
  }] });
  assert.throws(() => providerAccountRoute(conn, unknown, "account"));
  update({ accounts: pair });
  assert.equal(providerAccountRoute(conn, "Office", "account")?.id, work);
  assert.notEqual(conn.accounts?.find(a => a.id === work)?.connectedAt, original[0].connectedAt);
  assert.deepEqual(conn.standing, [original[1]]);
  update({ status: "EXPIRED", has_active_connection: false });
  assert.equal(conn.state, "needs-attention");
  assert.deepEqual(conn.standing, []);
  update({ has_active_connection: true });
  assert.equal(conn.state, "needs-attention");
  assert.throws(() => providerAccountRoute(conn, home, "account"));
  update({ accounts: [], has_active_connection: false });
  assert.equal(conn.state, "needs-setup");
  assert.equal(conn.accounts, undefined);
});

it("does not replace a working sibling to repair or add an account", () => {
  assert.deepEqual(manageArgs(manage, ["googlesheets"], { addAnother: true }), { toolkits: ["googlesheets"] });
  assert.deepEqual(manageArgs(manage, ["googlesheets"]), { toolkits: ["googlesheets"] });
});

it("refreshes exact known handles from account status without initiating OAuth or forwarding local labels", async () => {
  const conn = enroll();
  const original = structuredClone(conn.standing);
  update({ accounts: [{ id: work, status: "INACTIVE" }, pair[1]] });
  const calls: string[] = [];
  await syncConnect(LOCAL_USER, undefined, {
    listTools: async () => [manage, search],
    callTool: async (name, args) => {
      calls.push(name);
      assert.deepEqual(args, { queries: [{ use_case: "Find tools for googlesheets" }], session: { generate_id: true } });
      return { text: "", structured: { successful: true, data: {
        toolkit_connection_statuses: [
          { toolkit: "gmail", accounts: [{ id: "ca_gmail_fixture", status: "ACTIVE" }] },
          { toolkit: "googlesheets", has_active_connection: true, accounts: [
            { id: home, status: "ACTIVE", user_info: { email: "home@example.test" } },
            { id: work, status: "ACTIVE", user_info: { email: "office@example.test" }, created_at: "2026-02-20T17:19:04Z" },
          ] },
        ],
      } } };
    },
    protectConnectors: async () => undefined,
  });
  assert.deepEqual(calls, [search.name]);
  assert.equal(user(LOCAL_USER).connections.find(c => c.app === "gmail")?.accounts, undefined);
  assert.equal(providerAccountRoute(conn, "office@example.test", "account")?.id, work);
  assert.equal(providerAccountRoute(conn, "Office", "account")?.id, work);
  assert.equal(providerAccountRoute(conn, "home@example.test", "account")?.id, home);
  assert.deepEqual(conn.standing, [original[1]]);
});

it("keeps the existing inventory without starting OAuth if discovery is incomplete, mismatched or failed", async () => {
  const conn = enroll();
  const original = structuredClone(conn.standing);
  for (const accounts of [
    [pair[1]],
    [pair[1], pair[1]],
    [pair[1], { id: "googlesheets_fixture_unknown", status: "ACTIVE" }],
    [pair[1], { id: work, status: "ACTIVE", error: "fixture" }],
    [pair[1], { id: work, status: "ACTIVE", is_active: false }],
    [pair[0], { id: home, connected_account_id: "ca_sheets_conflict", status: "ACTIVE" }],
  ]) {
    const calls: string[] = [];
    await assert.rejects(syncConnect(LOCAL_USER, { force: true, app: "google-sheets" }, {
      listTools: async () => [search, manage],
      callTool: async name => {
        calls.push(name);
        if (name === search.name) return { text: "", structured: { data: {
          toolkit_connection_statuses: [{ toolkit: "googlesheets", has_active_connection: true, accounts }],
        } } };
        return { text: "", structured: { results: [{ toolkit: "googlesheets", status: "ACTIVE" }] } };
      },
      protectConnectors: async () => undefined,
    }), /could not check/);
    assert.deepEqual(calls, [search.name]);
    assert.deepEqual(conn.standing, original);
    assert.deepEqual(conn.accounts?.map(a => a.id), [work, home]);
  }
});

it("never chooses an implicit default when Composio reports more active accounts than it identifies", () => {
  for (const partial of [{ active_connection_count: 2 }, { active_connection_count: 2, active_connections: [home] }]) {
    resetUser(LOCAL_USER);
    update(partial);
    const conn = sheets();
    assert.ok(conn.accounts?.some(a => a.status === "needs-attention"));
    assert.throws(() => providerAccountRoute(conn, undefined, "account"));
    update({ accounts: pair });
    assert.deepEqual(conn.accounts?.map(a => a.id), [work, home]);
  }
});

it("does not report a successful manual refresh on a failed provider check", async () => {
  const conn = enroll();
  await assert.rejects(syncConnect(LOCAL_USER, { force: true, app: "google-sheets" }, {
    listTools: async () => [list],
    callTool: async () => ({ text: "", structured: { successful: false, error: "fixture" } }),
  }), /could not check/);
  assert.equal(conn.standing.length, 2);
});

it("does not narrow to a single account on a partial page, failed row or lost sibling", () => {
  const conn = enroll();
  const grants = structuredClone(conn.standing);
  update({ accounts: [pair[1]], next_cursor: "fixture_more" });
  update({ accounts: [{ id: work, successful: false, error: "fixture" }, pair[1]] });
  assert.throws(() => providerAccountRoute(conn, undefined, "account"));
  assert.deepEqual(conn.standing, grants);
  update({ connected_accounts: [pair[1]] });
  assert.throws(() => providerAccountRoute(conn, undefined, "account"));
  assert.deepEqual(conn.standing, [grants[1]]);
  update({ accounts: [pair[1], { id: "googlesheets_fixture_new", status: "ACTIVE" }] });
  assert.deepEqual(conn.accounts?.map(a => a.id), [home, "googlesheets_fixture_new"]);
});

it("ignores stale discovery after a newer revocation and handles an exact all-expired response", async () => {
  for (const stale of [true, false]) {
    const conn = enroll();
    const calls: string[] = [];
    await syncConnect(LOCAL_USER, undefined, {
      listTools: async () => [manage, search],
      callTool: async name => {
        calls.push(name);
        if (stale) update({ accounts: pair.map(a => ({ ...a, status: "REVOKED" })) });
        const accounts = stale ? pair : pair.map(a => ({ ...a, status: "EXPIRED" }));
        return { text: "", structured: { data: { toolkit_connection_statuses: [
          { toolkit: "googlesheets", has_active_connection: stale, accounts },
        ] } } };
      },
      protectConnectors: async () => undefined,
    });
    assert.deepEqual(calls, [search.name]);
    assert.equal(conn.state, "needs-attention");
    assert.deepEqual(conn.standing, []);
    assert.throws(() => providerAccountRoute(conn, work, "account"));
  }
});

const profile = { sub: "fixture-work-subject", email_verified: true, email: "work@example.test" };
const inventory = (accounts: object[]) => ({ data: { toolkit_connection_statuses: [
  { toolkit: "googlesheets", has_active_connection: true, accounts },
] } });
const refresh = (accounts: object[]) => syncConnect(LOCAL_USER, { force: true, app: "google-sheets" }, {
  listTools: async () => [manage, search],
  callTool: async name => {
    assert.equal(name, search.name);
    return { structured: inventory(accounts), text: "" };
  },
  protectConnectors: async () => undefined,
});

it("discovers existing provider accounts on an empty machine using read-only lookups, without restoring grants or withdrawn apps", async () => {
  const state = resetUser(LOCAL_USER);
  const gmail = state.connections.find(c => c.app === "gmail")!;
  const drive = state.connections.find(c => c.app === "google-drive")!;
  const slack = state.connections.find(c => c.app === "slack")!;
  gmail.disconnected = true;
  drive.uninstalled = true;
  slack.userDisabled = true;
  const queried: string[] = [];
  const protectedApps: string[] = [];
  const conn = sheets();
  const check = () => syncConnect(LOCAL_USER, { force: true, discover: true }, {
    listTools: async () => [search, manage],
    callTool: async (name, args) => {
      assert.equal(name, search.name);
      const queries = args.queries as { use_case: string }[];
      const toolkits = queries.map(q => q.use_case.replace("Find tools for ", ""));
      queried.push(...toolkits);
      return { text: "", structured: { data: { toolkit_connection_statuses: [
        ...toolkits.map(toolkit => toolkit === "googlesheets"
          ? { toolkit, has_active_connection: true, accounts: [{ ...pair[0], user_info: profile }, pair[1]] }
          : { toolkit, has_active_connection: false, accounts: [] }),
        { toolkit: "gmail", accounts: [{ id: "ca_gmail_elsewhere", status: "ACTIVE" }] },
      ] } } };
    },
    protectConnectors: async apps => { protectedApps.push(...apps); },
  });
  await check();
  assert.ok(queried.includes("googlesheets"));
  assert.ok(!queried.some(t => ["gmail", "googledrive", "slack"].includes(t)));
  assert.equal(gmail.accounts, undefined);
  assert.equal(drive.accounts, undefined);
  assert.equal(slack.accounts, undefined);
  assert.equal(conn.state, "ready");
  assert.deepEqual(conn.accounts?.map(a => a.id), [work, home]);
  assert.deepEqual(conn.standing, []);
  assert.equal(conn.access, "ask");
  assert.equal(conn.accounts?.[0].label, profile.email);
  assert.ok(!JSON.stringify(conn).includes(profile.sub));
  assert.ok(protectedApps.includes("google-sheets"));
  const activations = conn.accounts?.map(a => a.connectedAt);
  await check();
  assert.deepEqual(conn.accounts?.map(a => a.connectedAt), activations);
});

it("clears a never-enrolled legacy handle without hiding a genuinely unavailable sibling", async () => {
  const conn = enroll();
  const grants = structuredClone(conn.standing);
  const stale = "googlesheets_fixture_attempt";
  update({ accounts: [...pair, { id: stale, status: "INACTIVE" }] });
  assert.equal(conn.accounts?.length, 3);
  const duplicates = pair.map(a => ({ ...a, user_info: profile }));
  for (const accounts of [duplicates, ...["PENDING", "INITIATED", "FAILED"].map(status =>
    [...duplicates, { id: stale, status, created_at: "2026-02-20T17:19:04Z" }])]) {
    await refresh(accounts);
    assert.deepEqual(conn.accounts?.map(a => [a.id, a.status]), [[work, "active"], [home, "active"]]);
    assert.deepEqual(conn.standing, grants);
    assert.throws(() => providerAccountRoute(conn, stale, "account"));
    assert.throws(() => providerAccountRoute(conn, profile.email, "account"));
  }
  await refresh([...duplicates, { id: stale, status: "EXPIRED", user_info: { ...profile, sub: "fixture-distinct" } }]);
  assert.equal(conn.accounts?.find(a => a.id === stale)?.status, "needs-attention");
});

it("recognizes a verified replacement in either order across restarts, without moving grants or aliases", async () => {
  const conn = enroll();
  const original = structuredClone(conn.standing);
  conn.accounts![0].providerAliases = ["googlesheets_fixture_previous"];
  const retired = { id: work, status: "EXPIRED", user_info: profile };
  const replacement = { id: "googlesheets_fixture_replacement", status: "ACTIVE", user_info: profile };
  await refresh([retired, replacement, pair[1]]);
  const activation = conn.accounts?.find(a => a.id === replacement.id)?.connectedAt;
  assert.ok(activation && activation !== original[0].connectedAt);
  flush();
  _reloadFromDiskForTest();
  for (const rows of [[replacement, pair[1], retired], [pair[1], replacement]]) {
    await refresh(rows);
    const current = sheets();
    assert.equal(current.state, "ready");
    assert.deepEqual(current.standing, [original[1]]);
    assert.equal(current.accounts?.length, 2);
    assert.equal(current.accounts?.find(a => a.id === replacement.id)?.connectedAt, activation);
    for (const selector of ["Office", work, "googlesheets_fixture_previous"]) {
      assert.throws(() => providerAccountRoute(current, selector, "account"));
    }
    assert.equal(providerAccountRoute(current, profile.email, "account")?.id, replacement.id);
  }
  await refresh([{ ...replacement, status: "REVOKED" }, pair[1], retired]);
  assert.equal(sheets().accounts?.filter(a => a.status !== "active").length, 2);
});

it("never substitutes an unrelated account, an unverified email or a matching display name for a missing one", async () => {
  const conn = enroll();
  const unavailable = { id: work, status: "REVOKED", user_info: { email: profile.email, email_verified: false, name: "Team" } };
  await refresh([unavailable, { ...pair[1], user_info: { ...profile, name: "Team" } }]);
  assert.equal(conn.accounts?.find(a => a.id === work)?.status, "needs-attention");
  await assert.rejects(refresh([pair[1], { id: "googlesheets_fixture_other", status: "ACTIVE" }]), /could not check/);
  assert.equal(conn.accounts?.find(a => a.id === work)?.status, "needs-attention");
  assert.throws(() => providerAccountRoute(conn, undefined, "account"));
});

const created = "2026-02-20T17:19:04.123Z";
const workHandle = { ...pair[0], user_info: profile, created_at: created };
const canonical = { ...workHandle, id: "ca_sheets_work" };

it("joins the Search handle and Wait ID of one Google sign-in without moving a grant or losing the sibling", async () => {
  const conn = enroll();
  const original = structuredClone(conn.standing);
  await refresh([workHandle, pair[1]]);
  update({ status: "ACTIVE", connected_account_id: canonical.id, current_user_info: profile, created_at: created });
  const check = () => {
    const current = sheets();
    assert.equal(current.state, "ready");
    assert.equal(current.accounts?.length, 2);
    assert.deepEqual(current.standing, [original[1]]);
    assert.equal(providerAccountRoute(current, home, "account")?.id, home);
    for (const selector of [work, canonical.id, profile.email]) {
      assert.equal(providerAccountRoute(current, selector, "account")?.id, canonical.id);
    }
  };
  check();
  const activation = conn.accounts?.find(a => a.id === canonical.id)?.connectedAt;
  flush();
  _reloadFromDiskForTest();
  for (const rows of [[workHandle, pair[1]], [canonical, workHandle, pair[1]], [pair[1], canonical]]) {
    await refresh(rows);
    check();
    assert.equal(sheets().accounts?.find(a => a.id === canonical.id)?.connectedAt, activation);
  }
  const active = sheets().accounts!.find(a => a.id === canonical.id)!;
  delete active.providerAliases;
  sheets().accounts!.push({ ...active, id: work, composioId: work });
  await refresh([workHandle, pair[1]]);
  check();
  for (const changed of [{ created_at: "2026-02-20T17:19:04.124Z" }, { user_info: { sub: "fixture-changed" } }]) {
    await assert.rejects(refresh([{ ...workHandle, ...changed }, pair[1]]), /could not check/);
    assert.throws(() => providerAccountRoute(sheets(), work, "account"));
    await refresh([workHandle, pair[1]]);
    check();
  }
});

it("preserves separate active grants if discovery omits one sign-in or disagrees about a selector's status", async () => {
  resetUser(LOCAL_USER);
  const second = { ...canonical, id: "ca_sheets_second", created_at: "2026-02-20T17:19:04.124Z" };
  await refresh([canonical, second]);
  const conn = sheets();
  for (const a of conn.accounts!) conn.standing.push({ kind: "write", accountId: a.id, connectedAt: a.connectedAt! });
  const before = structuredClone(conn.standing);
  for (const rows of [[canonical], [canonical, second, { ...workHandle, status: "EXPIRED" }]]) {
    await assert.rejects(refresh(rows), /could not check/);
    assert.deepEqual(conn.standing, before);
    assert.throws(() => providerAccountRoute(conn, undefined, "account"));
  }
});

it("requires an unambiguous Google identity and exact enrollment time to combine distinct selectors", async () => {
  for (const rows of [[canonical, workHandle], [workHandle, canonical]]) {
    resetUser(LOCAL_USER);
    await refresh(rows);
    assert.deepEqual(sheets().accounts?.map(a => a.id), [canonical.id]);
    assert.equal(providerAccountRoute(sheets(), work, "account")?.id, canonical.id);
    assert.equal(providerAccountRoute(sheets(), undefined, "account")?.id, canonical.id);
  }
  for (const rows of [
    [canonical, { ...workHandle, created_at: "2026-02-20T17:19:04.124Z" }],
    [canonical, { ...workHandle, user_info: { ...profile, sub: "fixture-another" } }],
    [canonical, { ...workHandle, user_info: { email: profile.email } }],
    [canonical, { ...workHandle, created_at: undefined }],
    [canonical, { ...canonical, id: "ca_sheets_second" }],
    [workHandle, { ...workHandle, id: home }],
    [workHandle, canonical, { ...canonical, id: "ca_sheets_second" }],
  ]) {
    resetUser(LOCAL_USER);
    await refresh(rows);
    assert.deepEqual(sheets().accounts?.map(a => a.id), rows.map(a => a.id));
    assert.throws(() => providerAccountRoute(sheets(), undefined, "account"));
  }
});

import { rejectReplacement } from "./helpers/storage-failure.ts";
import { deferred } from "./helpers/deferred.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import type { Chat } from "../shared/types.ts";
import { garminPlugin } from "../plugins/garmin/server.ts";
import { podcastPlugin } from "../plugins/podcast/server.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { currentDisclosurePolicy, setPodcastDisclosurePolicy } from "../plugins/podcast/settings.ts";
import { pluginContextFor, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { setOtherApp } from "../server/connectors/access.ts";
import { addMcpServer, updateMcpServer } from "../server/connectors/mcp.ts";
import { addVerifiedFolder, patchFolder } from "../server/files/grants.ts";
import { createSchedule, updateSchedule } from "../server/schedules/store.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { mcpRoutes } from "../server/routes/mcp.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { DATA_DIR, LOCAL_USER, flush, resetUser, subscribe, user } from "../server/store/db.ts";
import { vaultFile } from "../server/store/vault-paths.ts";
import { voiceRoutes } from "../server/voice/index.ts";
import { permissionDeliveries } from "./helpers/permission-dispatch.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const body = (method: string, data?: object) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
beforeEach(() => resetUser(LOCAL_USER));

test("plugin, connector, folder, recording and schedule owners apply the same failed-save rule", async t => {
  const broker = startTestBroker();
  t.after(() => broker.close());
  registerBuiltInPlugins();
  const uid = LOCAL_USER, state = user(uid);
  const folder = addVerifiedFolder(uid, join(DATA_DIR, "sample-documents"), "read")[0];
  const task = createSchedule(uid, { name: "Fixture", prompt: "Local task", enabled: false, schedule: { kind: "daily", time: "09:00" } });
  const mcp = await addMcpServer(uid, { name: "Fixture", transport: "http", url: "https://fixture.example/mcp", enabled: false });
  const ctx = pluginContextFor(uid, "podcast");
  await broker.vault.writeSecret("elevenlabs", "fixture-only");
  const cases: { owner: string; set: (allow: boolean) => unknown; allowed: () => boolean }[] = [
    { owner: "folder", set: b => patchFolder(uid, folder.id, { mode: b ? "write" : "read" }), allowed: () => folder.mode === "write" },
    { owner: "schedule", set: b => updateSchedule(uid, task.id, { enabled: b }), allowed: () => task.enabled },
    { owner: "other app", set: b => setOtherApp(uid, "github", b ? "ask" : "off"), allowed: () => state.otherApps.find(a => a.id === "github")?.access === "ask" },
    { owner: "custom MCP", set: b => updateMcpServer(uid, mcp.id, { enabled: b }), allowed: () => state.mcpServers.find(s => s.id === mcp.id)!.enabled },
    { owner: "plugin", set: b => setExtensionEnabledAsync(uid, "podcast", b), allowed: () => state.enabledExtensions.podcast === true },
    { owner: "recording", set: b => setPodcastDisclosurePolicy(ctx, b ? "trust" : "ask"), allowed: () => currentDisclosurePolicy(ctx) === "trust" },
  ];
  for (const entry of cases) await entry.set(false);
  for (const allow of [true, false]) {
    const restore = rejectReplacement(join(DATA_DIR, "state.json"));
    try {
      for (const entry of cases) {
        await assert.rejects(async () => entry.set(allow), entry.owner);
        assert.equal(entry.allowed(), false, entry.owner);
      }
    } finally { restore(); }
    for (const entry of cases) {
      await entry.set(allow);
      assert.equal(entry.allowed(), allow, entry.owner);
    }
  }
});

for (const owner of ["voice", "podcast", "garmin", "mcp-token", "mcp-server"] as const) {
  test(owner + " removal reports storage failure, disables the credential, and survives retry and restart", async t => {
    const broker = startTestBroker({ providerFetch: async () => assert.fail("Removal must not contact the provider") });
    t.after(() => broker.close());
    const state = user(LOCAL_USER);
    const voice = owner === "voice" || owner === "podcast";
    const ctx = (id: string) => ({ contextFor: () => pluginContextFor(LOCAL_USER, id) }) as Parameters<NonNullable<typeof podcastPlugin.routes>>[0];
    let request: () => Promise<Response>;
    let id: string;
    if (voice) {
      await broker.vault.writeSecret("elevenlabs", "fixture-only");
      state.settings.voice = { ttsProvider: "elevenlabs" };
      state.pluginSettings.podcast = { quality: "hyper" };
      const app = owner === "voice" ? voiceRoutes : podcastPlugin.routes!(ctx("podcast"));
      request = async () => app.request(owner === "voice" ? "/elevenlabs-key" : "/voice/key", body("DELETE"));
      id = "elevenlabs";
    } else if (owner === "garmin") {
      id = "garmin-personal-api";
      await broker.vault.writeSecret(id, "old-fixture");
      broker.vault.writeBlob("garmin:auth", { region: "global", apiKey: "fixture-only" });
      const app = garminPlugin.routes!(ctx("garmin"));
      request = async () => app.request("/key", body("DELETE"));
    } else {
      const server = await addMcpServer(LOCAL_USER, { name: "Fixture", transport: "http", url: "https://fixture.example/mcp", authToken: "fixture-token" });
      id = "mcp:" + server.id;
      const path = "/mcp/servers/" + server.id;
      request = async () => mcpRoutes.request(path, owner === "mcp-token" ? body("PATCH", { authToken: "" }) : body("DELETE"));
    }
    const authorized = broker.vault.bindCredentials([id]);
    assert.ok(authorized());
    const restore = rejectReplacement(vaultFile(DATA_DIR, "vault.enc"));
    try {
      assert.ok((await request()).status >= 400);
      assert.equal(await broker.vault.readSecret(id), undefined);
      assert.equal(authorized(), false);
      if (voice) {
        assert.notEqual(state.settings.voice?.ttsProvider, "elevenlabs");
        assert.equal(state.pluginSettings.podcast.quality, "standard");
      } else if (owner === "garmin") {
        assert.deepEqual(await broker.client.call("http.garmin", { action: "status" }), { connected: false });
      } else {
        const server = state.mcpServers[0];
        assert.equal(server.enabled, false);
        assert.equal(server.credentialCleanupPending, true);
        assert.equal((await mcpRoutes.request("/mcp/servers/" + server.id + "/test", body("POST"))).status, 400);
      }
    } finally { restore(); }
    // The old encrypted file is present again. A fresh broker must honor the pending erasure before its first read.
    const restarted = new EncryptedVaultStore(DATA_DIR).markBrokerOwned();
    assert.equal(await restarted.readSecret(id), undefined);
    if (owner === "garmin") assert.equal(restarted.readBlob("garmin:auth"), undefined);
    assert.equal((await request()).status, 200);
    assert.equal(await new EncryptedVaultStore(DATA_DIR).markBrokerOwned().readSecret(id), undefined);
    if (owner === "mcp-server") assert.equal(state.mcpServers.length, 0);
    if (owner === "mcp-token") {
      assert.equal(state.mcpServers[0].hasAuth, false);
      assert.equal(state.mcpServers[0].credentialCleanupPending, undefined);
    }
  });
}

test("permission routes keep revocations effective on write failure and confirm a retry only after a fresh runtime can read it", async () => {
  const state = user(LOCAL_USER);
  state.settings.modelDisclosure = { memory: "allow", sensitive: "trust" };
  state.settings.scheduledConnectors = { notes: true, gmail: true };
  Object.assign(state.connections.find(c => c.app === "gmail")!, { state: "ready", readPolicy: "chat",
    accounts: [{ id: "work", connectedAt: 1, label: "Work", status: "active" }] });

  const grantKey = JSON.stringify(["gmail", "work", 1, 0, "chat", "me"]);
  const chat: Chat = { id: "grants", title: "Grants", projectId: null, createdAt: 1, updatedAt: 1, pinned: false, model: null,
    running: false, memoryPaused: false, waiting: null, preview: "", readGrants: [grantKey] };
  state.chats.push(chat);
  assert.deepEqual(await permissionDeliveries(), ["model", "notes", "gmail"]);
  const events: string[] = [];
  const stop = subscribe(LOCAL_USER, e => events.push(e.type));
  const requests = [
    () => connectionRoutes.request("/connections/model-context", body("PUT", { category: "memory", policy: "ask" })),
    () => connectionRoutes.request("/connections/model-context", body("PUT", { sensitive: "ask" })),
    () => connectionRoutes.request("/connections/chat-reads", body("DELETE", { kind: "connector", chatId: chat.id, grantKey })),
    () => settingsRoutes.request("/settings/scheduled-connectors", body("PATCH", { id: "notes", enabled: false })),
  ];
  flush();
  const file = join(DATA_DIR, "state.json"), restore = rejectReplacement(file);
  try {
    for (const request of requests) assert.ok((await request()).status >= 400);
    assert.equal(state.settings.modelDisclosure, undefined);
    assert.equal(state.settings.scheduledConnectors.notes, false);
    assert.deepEqual(chat.readGrants, []);
    assert.deepEqual(events, []);
    assert.deepEqual(await permissionDeliveries(), []);
  } finally { restore(); stop(); }
  for (const request of requests) {
    const response = await request();
    assert.equal(response.status, 200);
    assert.notEqual((await response.json()).ok, false);
  }
  const persisted = JSON.parse(readFileSync(file, "utf8")).users[LOCAL_USER];
  assert.equal(persisted.settings.scheduledConnectors.notes, false);
  const probe = `import {permissionDeliveries} from './tests/helpers/permission-dispatch.ts';
    console.log(JSON.stringify(await permissionDeliveries()));`;
  const fresh = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", probe], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(fresh), []);
});

test("a speech or health provider loses its pending send when its credential is erased during lookup", async t => {
  const { withProviderDispatch } = await import("../server/broker/client.ts");
  const broker = startTestBroker({ providerFetch: async () => assert.fail("Revoked credential reached the provider") });
  t.after(() => broker.close());
  for (const provider of ["elevenlabs", "garmin"] as const) {
    if (provider === "garmin") {
      broker.vault.writeBlob("garmin:auth", { apiKey: "fixture-only", region: "global" });
      const originalBlob = broker.vault.readBlob.bind(broker.vault);
      let erased = false;
      const hook = t.mock.method(broker.vault, "readBlob", <T>(slot: string): T | undefined => {
        const val = originalBlob<T>(slot);
        if (slot === "garmin:auth" && !erased) {
          erased = true;
          void broker.client.call("http.garmin", { action: "disconnect" });
        }
        return val;
      });
      await assert.rejects(
        withProviderDispatch(() => {}, undefined, () => broker.client.call("http.garmin", { verifyOnly: true })),
        /changed/,
      );
      hook.mock.restore();
    } else {
      const id = "elevenlabs";
      await broker.vault.writeSecret(id, "fixture-only");
      const original = broker.vault.readSecret.bind(broker.vault);
      const hook = t.mock.method(broker.vault, "readSecret", async (slot: string) => {
        const key = await original(slot);
        if (slot === id) {
          await broker.client.call("vault.deleteSecret", { id });
        }
        return key;
      });
      await assert.rejects(
        withProviderDispatch(() => {}, undefined, () => broker.client.call("http.elevenlabs", { path: "/voices" })),
        /changed/,
      );
      hook.mock.restore();
    }
  }
});

for (const source of ["voice", "podcast"] as const) {
  for (const newer of ["remove", "local", "replace"] as const) {
    test(source + " verification cannot overwrite a newer " + newer + " choice on the other voice settings screen", { timeout: 5000 }, async t => {
      const { promise: started, resolve: start } = deferred();
      const { promise: finish, resolve: release } = deferred();
      let first = true;
      const broker = startTestBroker({ providerFetch: async () => {
        if (first) { first = false; start(); await finish; }
        return Response.json({ voices: [{ voice_id: "fixturevoice", name: "Fixture" }] });
      } });
      t.after(() => { release(); broker.close(); });
      await broker.vault.delete("elevenlabs");
      const podcast = podcastPlugin.routes!({ contextFor: () => pluginContextFor(LOCAL_USER, "podcast") } as Parameters<NonNullable<typeof podcastPlugin.routes>>[0]);
      const voiceSave = (key?: string) => voiceRoutes.request("/settings", body("PUT", { provider: key ? "elevenlabs" : "none", apiKey: key }));
      const podcastSave = (key?: string) => podcast.request("/voice", body("POST", { quality: key ? "hyper" : "standard", key }));
      const old = (source === "voice" ? voiceSave : podcastSave)("older-disposable-voice");
      await started;
      const next = newer === "remove"
        ? await (source === "voice" ? podcast.request("/voice/key", body("DELETE")) : voiceRoutes.request("/elevenlabs-key", body("DELETE")))
        : await (source === "voice" ? podcastSave : voiceSave)(newer === "replace" ? "newer-disposable-voice" : undefined);
      assert.equal(next.status, 200, await next.text());
      release();
      assert.ok((await old).status >= 400);
      const vault = new EncryptedVaultStore(DATA_DIR).markBrokerOwned();
      assert.equal(await vault.readSecret("elevenlabs"), newer === "replace" ? "newer-disposable-voice" : undefined);
      if (source === "voice") assert.notEqual(user(LOCAL_USER).settings.voice?.ttsProvider, "elevenlabs");
      else assert.notEqual(user(LOCAL_USER).pluginSettings.podcast?.quality, "hyper");
    });
  }
}

test("Pi verification uses the broker's current credential enrollment at commit", async t => {
  const broker = startTestBroker();
  t.after(() => broker.close());
  const pi = (broker.broker as unknown as { piModels: { completeSimple: () => Promise<unknown>; getModel: () => unknown } }).piModels;
  t.mock.method(pi, "getModel", () => ({}));
  const verify = (key: string) => broker.client.call("llm.completeSimple", { providerId: "google", modelId: "fixture", context: { messages: [] }, apiKeyOverride: key, saveIfOk: true });
  for (const newer of ["removal", "replacement"]) {
    const { promise: started, resolve: start } = deferred();
    const { promise: finish, resolve: release } = deferred();
    let first = true;
    const mock = t.mock.method(pi, "completeSimple", async () => {
      if (first) { first = false; start(); await finish; }
      return { stopReason: "stop", content: [] };
    });
    const old = verify("earlier");
    await started;
    if (newer === "removal") await broker.client.call("llm.removeKey", { providerId: "google" });
    else await verify("later");
    release();
    await assert.rejects(old, /setup changed/i);
    assert.equal(await new EncryptedVaultStore(DATA_DIR).markBrokerOwned().readSecret("google"), newer === "removal" ? undefined : "later");
    mock.mock.restore();
  }
});

for (const kind of ["oura-token", "oura-client", "direct-one", "direct-all"] as const) {
  test(kind + " erasure is scoped, retryable and honored on reopening a failed vault replacement", async t => {
    const { upsertDirectSecretAsync } = await import("../server/connectors/direct/store.ts");
    const broker = startTestBroker();
    t.after(() => broker.close());
    const kept = { clientId: "client", clientSecret: "fixture" };
    broker.vault.writeBlob("oura:oauth", { ...kept, accessToken: "fixture", refreshToken: "fixture" });
    const one = await upsertDirectSecretAsync(LOCAL_USER, { app: "yahoo-mail", email: "one@example.invalid", password: "demo" });
    const two = await upsertDirectSecretAsync(LOCAL_USER, { app: "yahoo-mail", email: "two@example.invalid", password: "demo" });
    const other = await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-mail", email: "another@example.invalid", password: "demo" });
    const isOura = kind.startsWith("oura");
    async function remove() {
      if (isOura) return broker.client.call("http.oura", { action: kind === "oura-token" ? "disconnect" : "clearCredentials" });
      const url = "/connections/yahoo-mail/" + (kind === "direct-all" ? "disconnect" : "accounts/" + one.id);
      const res = await connectionRoutes.request(url, body(kind === "direct-all" ? "POST" : "DELETE"));
      if (!res.ok) throw new Error("Removal failed: " + res.status);
    }
    function assertMasked(vault: EncryptedVaultStore) {
      if (isOura) assert.deepEqual(vault.readBlob("oura:oauth"), kind === "oura-token" ? kept : undefined);
      const rows = vault.readBlob<{id: string}[]>("direct:accounts")!;
      assert.ok(rows.some(r => r.id === other.id));
      assert.equal(rows.some(r => r.id === one.id), isOura);
      assert.equal(rows.some(r => r.id === two.id), kind !== "direct-all");
    }
    const restore = rejectReplacement(vaultFile(DATA_DIR, "vault.enc"));
    try {
      await assert.rejects(remove());
      assertMasked(broker.vault);
      if (!isOura) assert.ok(!user(LOCAL_USER).connections.find(c => c.app === "yahoo-mail")?.accounts?.some(a => a.id === one.id));
    } finally { restore(); }
    assertMasked(new EncryptedVaultStore(DATA_DIR).markBrokerOwned());
    await remove();
    assertMasked(new EncryptedVaultStore(DATA_DIR).markBrokerOwned());
  });
}

test("folder and scheduled restrictions are effective on failure and durable before a successful response or event", async () => {
  const { folderRoutes } = await import("../server/routes/folders.ts");
  const { scheduleRoutes } = await import("../server/routes/schedules.ts");
  const { createSchedule } = await import("../server/schedules/store.ts");
  const state = user(LOCAL_USER);
  state.folders = [{ id: "folder", name: "Fixture", mode: "write", writePolicy: "never", path: "/example", addedAt: 1 }];
  const create = (name: string) => createSchedule(LOCAL_USER, { name, prompt: "Water plants", schedule: { kind: "daily", time: "10:00" } });
  const paused = create("Pause"), deleted = create("Delete");
  const requests = [
    () => folderRoutes.request("/folders/folder", body("PATCH", { writePolicy: "ask" })),
    () => scheduleRoutes.request("/schedules/" + paused.id, body("PATCH", { enabled: false })),
    () => scheduleRoutes.request("/schedules/" + deleted.id, body("DELETE")),
  ];
  const file = join(DATA_DIR, "state.json");
  const events: string[] = [];
  const stop = subscribe(LOCAL_USER, e => {
    if (e.type === "folders" || e.type === "schedules") {
      const disk = JSON.parse(readFileSync(file, "utf8")).users[LOCAL_USER];
      assert.deepEqual(disk[e.type], JSON.parse(JSON.stringify(state[e.type])));
      events.push(e.type);
    }
  });
  try {
    const restore = rejectReplacement(file);
    try {
      for (const request of requests) assert.ok((await request()).status >= 400);
      assert.equal(state.folders[0].writePolicy, "ask");
      assert.equal(paused.enabled, false);
      assert.ok(!state.schedules.includes(deleted));
      assert.deepEqual(events, []);
    } finally { restore(); }
    for (const request of requests) assert.equal((await request()).status, 200);
    assert.deepEqual(events, ["folders", "schedules", "schedules"]);
  } finally { stop(); }
});

test("the credential owner rejects a voice setup ticket after broker-side removal or replacement", async t => {
  const broker = startTestBroker();
  t.after(() => broker.close());
  for (const remove of [true, false]) {
    const id = "elevenlabs";
    const enrollment = await broker.client.call("voice.beginKeySetup");
    if (remove) await broker.client.call("vault.deleteSecret", { id });
    else await broker.client.call("vault.setSecret", { id, value: "later" });
    await assert.rejects(broker.client.call("vault.setSecret", { id, enrollment, value: "earlier" }), /setup changed/i);
    assert.equal(await broker.vault.readSecret(id), remove ? undefined : "later");
  }
});

test("permission increases require a successful save before dispatch, including mixed connector changes", async () => {
  const state = user(LOCAL_USER);
  const gmail = state.connections.find(c => c.app === "gmail")!;
  Object.assign(gmail, { live: true, state: "ready", readPolicy: "each", access: "write", disclosurePolicy: "ask",
    accounts: [{ id: "work", connectedAt: 1, label: "Work", status: "active" }] });
  state.chats.push({ id: "grants", title: "Grants", projectId: null, model: null, updatedAt: 1, createdAt: 1, waiting: null,
    memoryPaused: false, pinned: false, preview: "", running: false });
  state.settings.scheduledConnectors = { notes: false, gmail: true };
  state.settings.defaultModel = { provider: "fixture", id: "fixture" };
  const grant = [
    () => connectionRoutes.request("/connections/model-context", body("PUT", { category: "memory", policy: "allow" })),
    () => connectionRoutes.request("/connections/model-context", body("PUT", { sensitive: "trust" })),
    () => settingsRoutes.request("/settings/scheduled-connectors", body("PATCH", { id: "notes", enabled: true })),
    () => connectionRoutes.request("/connections/gmail", body("PATCH", { access: "read", readPolicy: "allow", disclosurePolicy: "trust" })),
  ];
  assert.deepEqual(await permissionDeliveries(), []);
  flush();
  const restore = rejectReplacement(join(DATA_DIR, "state.json"));
  try {
    for (const request of grant) assert.ok((await request()).status >= 400);
    assert.equal(gmail.access, "read", "retain the restrictive part of a mixed edit");
    assert.equal(gmail.readPolicy, "each");
    assert.notEqual(gmail.disclosurePolicy, "trust");
    assert.equal(state.settings.modelDisclosure?.sensitive, undefined);
    assert.deepEqual(await permissionDeliveries(), []);
  } finally { restore(); }
  flush();
  const reopened = () => JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    'import {permissionDeliveries} from "./tests/helpers/permission-dispatch.ts"; console.log(JSON.stringify(await permissionDeliveries()))'], { encoding: "utf8" }));
  assert.deepEqual(reopened(), []);
  for (const request of grant) assert.equal((await request()).status, 200);
  assert.deepEqual(reopened(), ["model", "notes", "gmail"]);
});

for (const scope of ["current", "others"] as const) {
  test("paired browser withdrawal survives a failed vault replacement and reopening: " + scope, async t => {
    const broker = startTestBroker();
    t.after(() => broker.close());
    const pair = async () => (await broker.client.call<{ rawToken: string }>("sessions.exchangePairingToken",
      { key: broker.broker.mintPairingToken(), label: "Fixture", origin: "http://127.0.0.1:8787" })).rawToken;
    const a = await pair(), b = await pair();
    const method = scope === "current" ? "sessions.revokeCurrent" : "sessions.revokeOthers";
    const remaining = scope === "current" ? b : a, removed = scope === "current" ? a : b;
    const verify = (client: typeof broker.client, cookieToken: string) => client.call<{ valid: boolean }>("sessions.verifyCookie", { cookieToken });
    const restore = rejectReplacement(vaultFile(DATA_DIR, "vault.enc"));
    try {
      await assert.rejects(broker.client.call(method, { cookieToken: a }));
      assert.equal((await verify(broker.client, removed)).valid, false);
      assert.equal((await verify(broker.client, remaining)).valid, true);
    } finally { restore(); }
    const reopened = startTestBroker();
    t.after(() => reopened.close());
    assert.equal((await verify(reopened.client, removed)).valid, false);
    assert.equal((await verify(reopened.client, remaining)).valid, true);
  });
}

test("Composio sign-out reports unconfirmed cleanup and the credential owner completes withdrawal on reopen", async t => {
  const broker = startTestBroker();
  t.after(() => broker.close());
  broker.vault.writeBlob("composio:oauth", { tokens: { access_token: "fixture" } });
  const signOut = () => connectionRoutes.request("/connections/composio/signout", body("POST"));
  const restore = rejectReplacement(vaultFile(DATA_DIR, "vault.enc"));
  try {
    assert.ok((await signOut()).status >= 400);
    assert.equal(user(LOCAL_USER).composioSignOutPending, true);
    assert.equal((await broker.client.call<{ signedIn: boolean }>("composio.status")).signedIn, false);
  } finally { restore(); }
  assert.equal(new EncryptedVaultStore(DATA_DIR).markBrokerOwned().readBlob("composio:oauth"), undefined);
  assert.equal((await signOut()).status, 200);
  assert.equal(user(LOCAL_USER).composioSignOutPending, undefined);
});

test("fresh, missing and damaged runtime policy reconcile surviving accounts before accepting reads", async t => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const probe = `
    import { LOCAL_USER, user } from "./server/store/db.ts";
    import { recoverAccountPolicy, reportConnectionHealth } from "./server/connectors/connection-permissions.ts";
    import { planAccountReads } from "./server/connectors/read-policy.ts";
    const state = user(LOCAL_USER), retained = process.argv[1] === "retained", initial = !!state.checkRetainedAccounts;
    let signedOut = 0;
    await recoverAccountPolicy(state, { direct: retained ? ["yahoo-mail"] : [], hosted: retained, locked: false }, async () => { signedOut++; });
    const conn = state.connections.find(c => c.app === "yahoo-mail");
    reportConnectionHealth(conn, "ready");
    let readable = true;
    try { planAccountReads([{app: conn.app, accountId: "one", operation:"read", args:{}}], state.connections, {}, "en"); } catch { readable = false; }
    console.log(JSON.stringify({ initial, signedOut, readable }));
  `;
  for (const condition of ["first install", "missing", "damaged"]) {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-policy-recovery-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    if (condition === "damaged") writeFileSync(join(dir, "state.json"), "{");
    const retained = condition !== "first install";
    const run = () => JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", probe, retained ? "retained" : "empty"],
      { env: { ...process.env, UNSWITCH_DATA_DIR: dir }, encoding: "utf8" }));
    assert.deepEqual(run(), { initial: true, signedOut: Number(retained), readable: !retained });
    assert.deepEqual(run(), { initial: false, signedOut: 0, readable: !retained });
  }
});

test("an OAuth store and transport belong to one enrollment even when an erasure is retried", async () => {
  const vault = new EncryptedVaultStore(DATA_DIR);
  const record = "composio:oauth";
  const unaffected = vault.bindBlobEnrollment("other:fixture");
  vault.writeBlob(record, { tokens: { access_token: "first fixture" } });
  const old = vault.bindBlobEnrollment(record);
  const writeRefresh = () => { old(); vault.writeBlob(record, { tokens: { access_token: "refreshed fixture" } }); };
  const restore = rejectReplacement(vaultFile(DATA_DIR, "vault.enc"));
  try {
    assert.throws(() => vault.eraseBlobs([record]));
    assert.throws(writeRefresh);
  } finally { restore(); }
  vault.eraseBlobs([record]);
  const fresh = vault.bindBlobEnrollment(record);
  assert.doesNotThrow(unaffected);
  assert.doesNotThrow(fresh);
  assert.throws(writeRefresh);
  vault.writeBlob(record, { tokens: { access_token: "new fixture" } });
  assert.throws(old);
  await vault.forgetCredentials();
  assert.throws(fresh);
});

for (const operation of ["remove account", "forget all credentials"] as const) {
  test(operation + " takes effect while a credential refresh is still waiting", async () => {
    const vault = new EncryptedVaultStore(DATA_DIR);
    await vault.writeSecret("fixture-account", "first");
    await vault.writeSecret("fixture-sibling", "sibling");
    const stillEnrolled = vault.bindCredentials(["fixture-account"]);
    const started = deferred(), finish = deferred();
    const refresh = vault.modify("fixture-account", async () => {
      started.resolve();
      await finish.promise;
      return { type: "api_key", key: "old refresh" };
    });
    await started.promise;
    const withdrawn = operation === "remove account" ? vault.delete("fixture-account") : vault.forgetCredentials();
    const rejected = assert.rejects(refresh, /sign-in changed/);
    try {
      assert.equal(stillEnrolled(), false);
      assert.equal(await vault.readSecret("fixture-account"), undefined);
    } finally { finish.resolve(); }
    await Promise.all([withdrawn, rejected]);
    const reopened = new EncryptedVaultStore(DATA_DIR);
    assert.equal(await reopened.readSecret("fixture-account"), undefined);
    assert.equal(await reopened.readSecret("fixture-sibling"), operation === "remove account" ? "sibling" : undefined);
    await vault.writeSecret("fixture-account", "explicit enrollment");
    assert.equal(await vault.readSecret("fixture-account"), "explicit enrollment");
  });
}

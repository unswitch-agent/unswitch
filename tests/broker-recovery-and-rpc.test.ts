import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { browserRequestText, REQUEST_KEY_HEADER } from "../shared/brand.ts";
import { BrokerClient, withProviderDispatch } from "../server/broker/client.ts";
import type { BrokerFrame } from "../server/broker/protocol.ts";
import { garminPlugin } from "../plugins/garmin/server.ts";
import { ouraPlugin } from "../plugins/oura/server.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { pluginContextFor } from "../server/core/plugins.ts";
import { parseADResult } from "../plugins/fastforward/core/agent-desktop-cli.ts";
import { claudeCommand, parseClaudeInvocation } from "../server/broker/claude-invocation.ts";
import { DesktopAuthority, inventoryError } from "../server/broker/desktop-authority.ts";
import { HostPermissions, hostPromptCommand } from "../server/broker/host-permissions.ts";
import { openRuntimeListeners } from "../server/broker/listeners.ts";
import { ModelDownloads } from "../server/broker/model-downloads.ts";
import { createComposioFetch, finishComposioSignIn, startComposioSignIn } from "../server/connectors/composio/transport.ts";
import { healthScope, reviewHealthRead } from "../server/connectors/health-consent.ts";
import { claudeCodeMcp, registerActiveRun, unregisterActiveRun } from "../server/engine/claude-code/mcp-server.ts";
import { RunSession } from "../server/engine/session.ts";
import { addVerifiedFolder } from "../server/files/grants.ts";
import { PINNED } from "../server/models/pinned.mjs";
import { configureNotesPreferenceAsync } from "../server/notes/store.ts";
import { artifactRoutes } from "../server/routes/artifacts.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { folderRoutes } from "../server/routes/folders.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { createSchedule, updateSchedule } from "../server/schedules/store.ts";
import { runScheduledTaskNow } from "../server/schedules/runner.ts";
import { sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { detectProcessSandboxEngine } from "../server/security/sandbox-platform.ts";
import { wrapComputerUseCommand, spawnWrapped } from "../server/security/process-sandbox.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { DATA_DIR, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { _setWritePrivateHooksForTest, writePrivate } from "../server/store/private.ts";
import { KEEP_KEYS_RESET_BLOBS, vaultFile } from "../server/store/vault-paths.ts";
import { voiceRoutes } from "../server/voice/index.ts";
import { clearKeepKeysBlobs } from "../scripts/reset-data.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { rejectReplacement } from "./helpers/storage-failure.ts";

function canRunLiveSandbox(): boolean {
  if (process.platform === "darwin") {
    return spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" }).status === 0;
  }
  if (process.platform === "linux") {
    return spawnSync("bwrap", ["--ro-bind", "/", "/", "/bin/true"], { stdio: "ignore" }).status === 0;
  }
  return false;
}

const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmacHex = (key: string, msg: string) => createHmac("sha256", key).update(msg).digest("hex");
const jsonBody = (method: string, data?: object) => ({
  method,
  headers: { "content-type": "application/json" },
  body: data ? JSON.stringify(data) : undefined,
});
const grantHealthChat = (provider: "garmin" | "oura", chatId: string) => {
  const s = user(LOCAL_USER);
  let chat = s.chats.find((c) => c.id === chatId);
  if (!chat) {
    chat = {
      id: chatId, title: chatId, projectId: null, model: null, pinned: false, memoryPaused: false,
      createdAt: 1, updatedAt: 1, preview: "", running: false, waiting: null, readGrants: [],
    };
    s.chats.push(chat);
  }
  const scope = healthScope(LOCAL_USER, provider);
  chat.readGrants = [...new Set([...(chat.readGrants ?? []), scope])];
};
const healthReviewOutcome = (provider: "garmin" | "oura", chatId: string) =>
  reviewHealthRead(provider, "Read summary", {
    userId: LOCAL_USER,
    chatId,
    chatTitle: chatId,
    projectId: null,
    memoryAllowed: false,
  }).outcome;

describe("Harness 2A: Dec-2 multi-owner failure, durability & recovery regressions", () => {
  it("Dec-2 #1: locked-vault HostPermissions merges broadest withdrawal, survives restart, and holds access closed on corrupt or unreadable tombstone", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-hp-dec2-"));
    const sharedDir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-hp-folder-")));
    t.after(() => {
      try { chmodSync(join(dir, "permissions.revoked"), 0o600); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
      rmSync(sharedDir, { recursive: true, force: true });
    });

    let locked = false;
    const signer = (data: string) => (locked ? null : createHash("sha256").update("mac-key:" + data).digest("hex"));
    const hp1 = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
    await hp1.setFolder(sharedDir, "write");
    await hp1.setCapabilities({ enabled: true, blocked: ["com.bank.vault"] }, undefined, false);
    assert.equal(hp1.folderModes().length, 1);
    assert.equal(hp1.capabilities.desktop.enabled, true);

    // Lock vault: full clear() writes "all" tombstone; subsequent desktop-only revocation must NOT narrow it!
    locked = true;
    await assert.rejects(() => hp1.clear(), /vault is locked/i);
    await assert.rejects(() => hp1.revokeDesktopCapabilities(), /vault is locked/i);

    // Restart with unlocked vault: both folder and desktop remain revoked, blocked apps preserved.
    locked = false;
    const hp2 = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
    assert.deepEqual(hp2.folderModes(), [], "folder grant must remain revoked after clear() followed by revokeDesktopCapabilities()");
    assert.equal(hp2.capabilities.desktop.enabled, false, "desktop must remain revoked");
    assert.ok(hp2.capabilities.desktop.blocked.includes("com.bank.vault"), "blocked apps must survive merged revocation");

    // Re-grant folder + desktop cleanly, then plant a corrupt JSON tombstone -> restart holds access closed.
    await hp2.setFolder(sharedDir, "write");
    await hp2.setCapabilities({ enabled: true }, undefined, false);
    writeFileSync(join(dir, "permissions.revoked"), "{corrupt json", { mode: 0o600 });
    const hpCorrupt = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
    assert.deepEqual(hpCorrupt.folderModes(), [], "corrupt tombstone must hold folders closed");
    assert.equal(hpCorrupt.capabilities.desktop.enabled, false, "corrupt tombstone must hold desktop closed");
    assert.ok(hpCorrupt.capabilities.desktop.blocked.includes("com.bank.vault"));

    // Unreadable tombstone (chmod 000 on POSIX, non-root) must also hold access closed, not be treated as absent.
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      writeFileSync(join(dir, "permissions.revoked"), JSON.stringify({ scope: "desktop" }), { mode: 0o600 });
      chmodSync(join(dir, "permissions.revoked"), 0o000);
      const hpUnreadable = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
      assert.deepEqual(hpUnreadable.folderModes(), [], "unreadable tombstone must hold folders closed");
      assert.equal(hpUnreadable.capabilities.desktop.enabled, false, "unreadable tombstone must hold desktop closed");
      chmodSync(join(dir, "permissions.revoked"), 0o600);
    }
  });

  it("Dec-2 #2: single missing connector row (including canonical OneDrive toolkit one_drive) reconciles retained enrollment without affecting siblings or new connectors", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-missing-conn-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // Step 1: seed a valid state.json with gmail ready, then delete the onedrive & slack rows and add a promoted otherApp for one_drive.
    const seedScript = `
      import { readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { DATA_DIR, LOCAL_USER, flush, user } from "./server/store/db.ts";
      const s = user(LOCAL_USER);
      const gmail = s.connections.find(c => c.app === "gmail");
      gmail.live = true;
      gmail.state = "ready";
      gmail.readPolicy = "allow";
      gmail.accounts = [{ id: "acct_gmail", label: "g@example.com", status: "active", connectedAt: 100 }];
      s.checkRetainedAccounts = undefined;
      s.checkRetainedConnectors = undefined;
      flush();
      const raw = JSON.parse(readFileSync(join(DATA_DIR, "state.json"), "utf8"));
      const u = raw.users[LOCAL_USER];
      // Drop onedrive (retained account exists remotely) and slack (genuinely new connector with no retained account).
      u.connections = u.connections.filter(c => c.app !== "onedrive" && c.app !== "slack");
      // Also record an old otherApps restriction under canonical toolkit id "one_drive".
      u.otherApps = [{ id: "one_drive", name: "OneDrive", access: "off" }];
      writeFileSync(join(DATA_DIR, "state.json"), JSON.stringify(raw));
    `;
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", seedScript], {
      env: { ...process.env, NODE_ENV: "test", UNSWITCH_DATA_DIR: dir },
      encoding: "utf8",
    });

    // Step 2: reload fresh process -> check migration preserved one_drive off restriction, flagged missing slack,
    // and reconcile retained hosted app (notion) vs genuinely new (slack) vs unaffected sibling (gmail).
    const verifyScript = `
      import { readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { DATA_DIR, LOCAL_USER, flush, user } from "./server/store/db.ts";
      import { recoverAccountPolicy, reportConnectionHealth } from "./server/connectors/connection-permissions.ts";
      import { planAccountReads } from "./server/connectors/read-policy.ts";
      const s = user(LOCAL_USER);
      const onedrive = s.connections.find(c => c.app === "onedrive");
      const gmail = s.connections.find(c => c.app === "gmail");
      const slack = s.connections.find(c => c.app === "slack");
      const promotedOff = Boolean(onedrive.userDisabled) && onedrive.state === "disabled";
      // Now test a missing row without prior otherApp (notion): drop notion, reload in next check, or test slack right now.
      // Simulate slack having NO retained account and onedrive having a retained account.
      await recoverAccountPolicy(s, { direct: [], hosted: true, hostedApps: ["onedrive"], locked: false }, async () => {});
      reportConnectionHealth(onedrive, "ready");
      reportConnectionHealth(slack, "ready");
      reportConnectionHealth(gmail, "ready");
      const canRead = (app) => {
        try { planAccountReads([{ app, accountId: "acct_1", operation: "read", args: {} }], s.connections, {}, "en"); return true; }
        catch { return false; }
      };
      console.log(JSON.stringify({
        promotedOff,
        onedriveReadable: canRead("onedrive"),
        gmailReadable: canRead("gmail"),
        slackReadable: canRead("slack"),
        otherAppsLeft: s.otherApps.map(o => o.id),
      }));
    `;
    const out = JSON.parse(
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", verifyScript], {
        env: { ...process.env, NODE_ENV: "test", UNSWITCH_DATA_DIR: dir },
        encoding: "utf8",
      }),
    ) as { promotedOff: boolean; onedriveReadable: boolean; gmailReadable: boolean; slackReadable: boolean; otherAppsLeft: string[] };

    assert.equal(out.promotedOff, true, "canonical toolkit id one_drive off restriction must carry over to onedrive");
    assert.equal(out.onedriveReadable, false, "reconciled retained connector must refuse automatic reads");
    assert.equal(out.gmailReadable, true, "unaffected sibling connector must remain readable");
    assert.equal(out.slackReadable, true, "genuinely new connector with no retained account stays usable");
    assert.deepEqual(out.otherAppsLeft, [], "promoted one_drive entry must be removed from otherApps");
  });

  it("commits an empty hosted recovery result durably and preserves an explicit Off through restart", async t => {
    if (process.platform === "win32") return t.skip("Directory fsync is POSIX-only");
    const { recoverAccountPolicy, reportConnectionHealth } = await import("../server/connectors/connection-permissions.ts");
    const { applyConnectionStates } = await import("../server/connectors/composio/status.ts");
    t.after(() => _setWritePrivateHooksForTest(null));
    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);
    const gmail = state.connections.find(c => c.app === "gmail")!;
    const slack = state.connections.find(c => c.app === "slack")!;
    state.checkRetainedAccounts = undefined;
    state.checkRetainedConnectors = ["gmail", "slack"];
    slack.state = "ready";
    await recoverAccountPolicy(state, { direct: [], hosted: true, locked: false }, async () => {});
    assert.equal(gmail.recoveryHold, true);
    assert.equal(slack.recoveryHold, true);
    const off = await connectionRoutes.request("/connections/slack/enabled", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
    assert.equal(off.status, 200);
    reportConnectionHealth(slack, "needs-setup");
    const empty = (app: string) => applyConnectionStates(LOCAL_USER, { results: { [app]: { connected_accounts: [] } } });
    empty("slack");
    assert.equal(slack.userDisabled, true);
    let staged = false, failed = false;
    _setWritePrivateHooksForTest({
      onFileFsync: file => { staged = file === join(DATA_DIR, "state.json"); },
      onDirFsync: () => {
        if (staged && !failed) { failed = true; throw Object.assign(new Error("fixture directory flush failed"), { code: "EIO" }); }
      },
    });
    assert.throws(() => empty("gmail"), /could not be saved/);
    _setWritePrivateHooksForTest(null);
    assert.equal(failed, true);
    assert.equal(gmail.userDisabled, true);
    assert.deepEqual(state.checkRetainedConnectors, ["gmail"]);
    const reopened = () => JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { user, LOCAL_USER } from "./server/store/db.ts";
      const state = user(LOCAL_USER);
      const rows = ["gmail", "slack"].map(app => {
        const row = state.connections.find(c => c.app === app);
        return [!!row.userDisabled, !!row.recoveryHold];
      });
      console.log(JSON.stringify([state.checkRetainedConnectors ?? [], ...rows]));
    `], { encoding: "utf8", env: { ...process.env, UNSWITCH_DATA_DIR: DATA_DIR } }));
    assert.deepEqual(reopened(), [["gmail"], [true, true], [true, false]]);
    empty("gmail");
    assert.equal(state.connections.find(c => c.app === "gmail"), gmail);
    assert.deepEqual(reopened(), [[], [false, false], [true, false]]);
  });

  it("Dec-2 #3: Garmin & Oura removal attempts both owners independently on runtime or vault failure and persists across reopen", async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker({ providerFetch: async () => assert.fail("Removal must not hit network") });
    t.after(() => broker.close());
    registerBuiltInPlugins();
    const ctx = (id: string) => ({ contextFor: () => pluginContextFor(LOCAL_USER, id) }) as Parameters<NonNullable<typeof garminPlugin.routes>>[0];

    for (const provider of ["garmin", "oura"] as const) {
      const app = provider === "garmin" ? garminPlugin.routes!(ctx("garmin")) : ouraPlugin.routes!(ctx("oura"));
      const routePath = provider === "garmin" ? "/key" : "/connection";
      const seedCred = async () => {
        if (provider === "garmin") {
          await broker.vault.writeSecret("garmin-personal-api", "garmin-fixture-key");
          broker.vault.writeBlob("garmin:auth", { region: "global", apiKey: "garmin-fixture-key" });
        } else {
          broker.vault.writeBlob("oura:oauth", { accessToken: "oura-fixture-token", authMode: "token" });
        }
        grantHealthChat(provider, "chat_health_1");
        assert.equal(healthReviewOutcome(provider, "chat_health_1"), "allow");
      };

      // Case A: runtime state.json save fails -> broker credential MUST still be erased, route reports error.
      await seedCred();
      const restoreState = rejectReplacement(join(DATA_DIR, "state.json"));
      try {
        const res = await app.request(routePath, jsonBody("DELETE"));
        assert.ok(res.status >= 400, `${provider}: failed runtime save must return error status`);
      } finally {
        restoreState();
      }
      const reopenedAfterStateFail = new EncryptedVaultStore(DATA_DIR).markBrokerOwned();
      if (provider === "garmin") {
        assert.equal(await reopenedAfterStateFail.readSecret("garmin-personal-api"), undefined, "garmin vault secret must be erased even when state.json save failed");
        assert.equal(reopenedAfterStateFail.readBlob("garmin:auth"), undefined);
      } else {
        assert.equal(reopenedAfterStateFail.readBlob("oura:oauth"), undefined, "oura vault blob must be erased even when state.json save failed");
      }

      // Case B: vault save fails -> runtime chat grant MUST still be revoked on disk and route reports error.
      await seedCred();
      const restoreVault = rejectReplacement(vaultFile(DATA_DIR, "vault.enc"));
      try {
        const res = await app.request(routePath, jsonBody("DELETE"));
        assert.ok(res.status >= 400, `${provider}: failed vault erase must return error status`);
        assert.equal(healthReviewOutcome(provider, "chat_health_1"), "ask", `${provider}: chat grant must be revoked even when vault fails`);
      } finally {
        restoreVault();
      }
      // Reopening vault honors the durable erasure journal.
      const reopenedAfterVaultFail = new EncryptedVaultStore(DATA_DIR).markBrokerOwned();
      if (provider === "garmin") {
        assert.equal(await reopenedAfterVaultFail.readSecret("garmin-personal-api"), undefined);
      } else {
        assert.equal(reopenedAfterVaultFail.readBlob("oura:oauth"), undefined);
      }
    }
  });

  it("Dec-2 #4: failed folder enrollment after host approval rolls back host grant across Folders, Obsidian, and iCloud Drive for new and reauth folders", async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    // 1. Ordinary Folders route: new folder, runtime state.json fails -> host permissions.json rolled back.
    const newFolder = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-enroll-new-")));
    const vaultFolder = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-enroll-obs-")));
    const reauthFolder = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-enroll-reauth-")));
    mkdirSync(join(vaultFolder, ".obsidian"), { recursive: true });
    mkdirSync(join(reauthFolder, ".obsidian"), { recursive: true });
    t.after(() => {
      rmSync(newFolder, { recursive: true, force: true });
      rmSync(vaultFolder, { recursive: true, force: true });
      rmSync(reauthFolder, { recursive: true, force: true });
    });

    let restoreState = rejectReplacement(join(DATA_DIR, "state.json"));
    try {
      const res = await folderRoutes.request("/folders", jsonBody("POST", { path: newFolder, mode: "write" }));
      assert.ok(res.status >= 400);
    } finally {
      restoreState();
    }
    const hostAfterFolderFail = await broker.client.call<{ path: string; mode: string }[]>("permissions.folders");
    assert.equal(hostAfterFolderFail.some((f) => f.path === newFolder), false, "failed Folders POST must roll back host grant");
    assert.equal(user(LOCAL_USER).folders.some((f) => f.path === newFolder), false);

    // 2. Obsidian configureNotesPreferenceAsync: new vault folder fails runtime save -> host grant rolled back.
    restoreState = rejectReplacement(join(DATA_DIR, "state.json"));
    try {
      await assert.rejects(() => configureNotesPreferenceAsync(LOCAL_USER, { provider: "obsidian", path: vaultFolder }));
    } finally {
      restoreState();
    }
    const hostAfterObsNew = await broker.client.call<{ path: string; mode: string }[]>("permissions.folders");
    assert.equal(hostAfterObsNew.some((f) => f.path === vaultFolder), false, "failed Obsidian setup must roll back host grant");

    // 3. Obsidian folder awaiting reauthorization: pre-existing runtime grant marked requiresReauthorization,
    // runtime save fails -> host grant must be rolled back so restart cannot silently clear requiresReauthorization!
    const [reauthGrant] = addVerifiedFolder(LOCAL_USER, reauthFolder, "write");
    reauthGrant.requiresReauthorization = true;
    restoreState = rejectReplacement(join(DATA_DIR, "state.json"));
    try {
      await assert.rejects(() => configureNotesPreferenceAsync(LOCAL_USER, { provider: "obsidian", path: reauthFolder }));
    } finally {
      restoreState();
    }
    const hostAfterReauth = await broker.client.call<{ path: string; mode: string }[]>("permissions.folders");
    assert.equal(hostAfterReauth.some((f) => f.path === reauthFolder), false, "failed reauthorization must roll back host grant");
    assert.equal(reauthGrant.requiresReauthorization, true);

    // 4. iCloud Drive broker path: vault save fails after host folder approval -> host grant rolled back.
    const icloudSim = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-enroll-icloud-")));
    t.after(() => rmSync(icloudSim, { recursive: true, force: true }));
    const restoreVault = rejectReplacement(vaultFile(DATA_DIR, "vault.enc"));
    try {
      // On macOS/Linux verifyICloudDriveFolder may reject non-iCloud paths; test rollback directly if verified or verify guard.
      await assert.rejects(() =>
        broker.client.call("direct.upsertAccount", { app: "icloud-drive", folderPath: icloudSim, folderMode: "read" }),
      );
    } finally {
      restoreVault();
    }
    const hostAfterIcloud = await broker.client.call<{ path: string; mode: string }[]>("permissions.folders");
    assert.equal(hostAfterIcloud.some((f) => f.path === icloudSim), false, "failed iCloud enrollment must not leave host grant behind");
  });

  it("Dec-2 #5: failed schedule edit removing an approvedUrls entry retains narrowed intersection and affects live scheduled dispatch", (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    const kept = "https://kept.example/feed";
    const removed = "https://withdrawn.example/hook";
    const task = createSchedule(
      LOCAL_USER,
      {
        name: "Digest",
        prompt: `Read ${kept} and ${removed}`,
        enabled: true,
        schedule: { kind: "daily", time: "09:00" },
      },
      Date.now(),
      { createdBy: "assistant", privateContext: false },
    );
    const unrelated = createSchedule(
      LOCAL_USER,
      {
        name: "Unrelated",
        prompt: "Ping https://other.example/",
        enabled: true,
        schedule: { kind: "daily", time: "10:00" },
      },
      Date.now(),
      { createdBy: "assistant", privateContext: false },
    );

    const restore = rejectReplacement(join(DATA_DIR, "state.json"));
    try {
      assert.throws(() => updateSchedule(LOCAL_USER, task.id, { prompt: `Read ${kept} only` }));
    } finally {
      restore();
    }

    assert.deepEqual(task.approvedUrls, [kept], "failed schedule edit must retain only intersection of old and new approvedUrls");
    assert.deepEqual(unrelated.approvedUrls, ["https://other.example/"], "unrelated schedule must remain untouched");

    // Exercise live runner.ts dispatch: task runs without the withdrawn URL in its approvedUrls.
    const { task: ranTask } = runScheduledTaskNow(LOCAL_USER, task.id, { manual: false });
    assert.deepEqual(ranTask.approvedUrls, [kept]);
  });

  it("recovers the restrictive part of a mixed permission change after publication fails", async t => {
    if (process.platform === "win32") return t.skip("Directory fsync is POSIX-only");
    t.after(() => _setWritePrivateHooksForTest(null));
    const { commitPermission } = await import("../server/store/permission-commit.ts");
    const settings = user("restart-permissions").settings;
    const before = { "local-files": true }, restricted = { "local-files": false }, next = { ...restricted, web_search: true };
    commitPermission(settings, { scheduledConnectors: before });
    let staged = false, injected = false;
    _setWritePrivateHooksForTest({
      onFileFsync: file => { staged = file === join(DATA_DIR, "state.json"); },
      onDirFsync: () => {
        if (staged && !injected) { injected = true; throw Object.assign(new Error("disk flush failed"), { code: "EIO" }); }
      },
    });
    assert.throws(() => commitPermission(settings, { scheduledConnectors: next }, { scheduledConnectors: restricted }), /could not be saved/);
    assert.equal(injected, true);
    assert.deepEqual(settings.scheduledConnectors, restricted);
    _setWritePrivateHooksForTest(null);
    const reopened = () => JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      'import {user} from "./server/store/db.ts"; console.log(JSON.stringify(user("restart-permissions").settings.scheduledConnectors))'],
      { encoding: "utf8", env: { ...process.env, UNSWITCH_DATA_DIR: DATA_DIR } }));
    assert.deepEqual(reopened(), restricted);
    commitPermission(settings, { scheduledConnectors: next });
    assert.deepEqual(reopened(), next);
  });

  it("reopening an interrupted retirement restores the restrictive state before serving it", t => {
    if (process.platform === "win32") return t.skip("Directory fsync is POSIX-only");
    const dir = mkdtempSync(join(tmpdir(), "unswitch-interrupted-policy-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const env = { ...process.env, UNSWITCH_DATA_DIR: dir };
    const script = `
      import { user } from "./server/store/db.ts";
      import { commitPermission } from "./server/store/permission-commit.ts";
      import { _setWritePrivateHooksForTest } from "./server/store/private.ts";
      const settings = user().settings;
      commitPermission(settings, { scheduledConnectors: { "local-files": true } });
      let calls = 0;
      _setWritePrivateHooksForTest({ onDirFsync: () => { if (++calls === 3) process.exit(77); } });
      commitPermission(settings, { scheduledConnectors: { web_search: true } }, { scheduledConnectors: {} });
    `;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { env, encoding: "utf8" });
    assert.equal(child.status, 77, child.stderr || "Expected interruption during retirement");
    assert.ok(existsSync(join(dir, "state.json.rollback.retired")));
    const reopened = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      'import { user } from "./server/store/db.ts"; console.log(JSON.stringify(user().settings.scheduledConnectors))'], { env, encoding: "utf8" });
    assert.deepEqual(JSON.parse(reopened), {});
  });

  it("restores the restrictive encrypted policy on a fresh broker after either directory flush fails", t => {
    if (process.platform === "win32") return t.skip("Directory fsync is POSIX-only");
    const dir = mkdtempSync(join(tmpdir(), "unswitch-vault-checkpoint-"));
    t.after(() => { _setWritePrivateHooksForTest(null); rmSync(dir, { recursive: true, force: true }); });
    for (const failAt of [2, 3]) {
      const vault = new EncryptedVaultStore(dir);
      vault.commitPolicyBlobs({ "policy:fixture": ["existing"] }, {});
      let flushes = 0;
      _setWritePrivateHooksForTest({ onDirFsync: () => {
        if (++flushes === failAt) throw Object.assign(new Error("fixture directory flush failed"), { code: "EIO" });
      } });
      assert.throws(() => vault.commitPolicyBlobs({ "policy:fixture": ["new"] }, { "policy:fixture": [] }), /fixture directory/);
      _setWritePrivateHooksForTest(null);
      assert.deepEqual(vault.readBlob("policy:fixture"), []);
      assert.deepEqual(new EncryptedVaultStore(dir).readBlob("policy:fixture"), []);
    }
  });

  it("Dec-2 #6: writePrivate propagates genuine file and parent-directory fsync EIO errors while tolerating benign EINVAL/ENOTSUP", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-writeprivate-"));
    t.after(() => {
      _setWritePrivateHooksForTest(null);
      rmSync(dir, { recursive: true, force: true });
    });

    const target = join(dir, "policy.json");
    writePrivate(target, JSON.stringify({ v: 1 }));
    assert.equal(readFileSync(target, "utf8"), JSON.stringify({ v: 1 }));

    // File fsync EIO propagates and leaves original file untouched.
    _setWritePrivateHooksForTest({
      onFileFsync: () => {
        const err = Object.assign(new Error("simulated device EIO"), { code: "EIO" });
        throw err;
      },
    });
    assert.throws(() => writePrivate(target, JSON.stringify({ v: 2 })), /EIO/);
    assert.equal(readFileSync(target, "utf8"), JSON.stringify({ v: 1 }));

    // Parent directory fsync EIO propagates independently of rename (on POSIX).
    if (process.platform !== "win32") {
      _setWritePrivateHooksForTest({
        onDirFsync: () => {
          const err = Object.assign(new Error("simulated dir fsync EIO"), { code: "EIO" });
          throw err;
        },
      });
      assert.throws(() => writePrivate(target, JSON.stringify({ v: 3 })), /dir fsync EIO/);
    }

    // Benign EINVAL / ENOTSUP on both file & dir fsync still succeeds cleanly.
    _setWritePrivateHooksForTest({
      onFileFsync: () => { throw Object.assign(new Error("EINVAL"), { code: "EINVAL" }); },
      onDirFsync: () => { throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }); },
    });
    writePrivate(target, JSON.stringify({ v: 4 }));
    assert.equal(readFileSync(target, "utf8"), JSON.stringify({ v: 4 }));
    _setWritePrivateHooksForTest(null);
  });
});

describe("Harness 2B: Broker RPC, downloads, LLM allowlist, Composio, CalDAV, web.stage, health & gate regressions", () => {
  it("F35: ModelDownloads enforces exact pinned URL, excludes reviewer, caps concurrency at 3, enforces byte/chunk/short/close/idle limits, and exposes models.* RPCs", async (t) => {
    // Pick a real non-reviewer pinned entry (smallest file for fast hashing).
    let chosenUrl = "";
    let chosenSize = 0;
    let reviewerUrl = "";
    for (const [model, entry] of Object.entries(PINNED)) {
      for (const [file, meta] of Object.entries(entry.files)) {
        const url = `https://huggingface.co/${model}/resolve/${entry.revision}/${file}`;
        if (model === "unsloth/Qwen3.5-4B-GGUF") {
          if (!reviewerUrl) reviewerUrl = url;
        } else if (!chosenUrl || meta.size < chosenSize) {
          chosenUrl = url;
          chosenSize = meta.size;
        }
      }
    }
    assert.ok(chosenUrl && reviewerUrl);

    const makeStreamResponse = (chunks: Uint8Array[]) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) controller.enqueue(c);
            controller.close();
          },
        }),
        { status: 200 },
      );

    let nextChunks: Uint8Array[] = [new Uint8Array([1, 2, 3])];
    const dl = new ModelDownloads(() => {}, undefined, async () => makeStreamResponse(nextChunks));
    t.after(() => dl.stop());

    const ac = new AbortController();
    // 1. Unknown URL refused.
    await assert.rejects(() => dl.open("https://huggingface.co/evil/repo/resolve/main/file.bin", ac.signal), /Unknown model file/);
    // 2. Query string / trailing suffix on real PINNED URL refused.
    await assert.rejects(() => dl.open(`${chosenUrl}?download=true`, ac.signal), /Unknown model file/);
    await assert.rejects(() => dl.open(`${chosenUrl}/extra`, ac.signal), /Unknown model file/);
    // 3. Reviewer model URL refused.
    await assert.rejects(() => dl.open(reviewerUrl, ac.signal), /Unknown model file/);

    // 4. Concurrency cap of 3: 4th concurrent open refused.
    const id1 = await dl.open(chosenUrl, ac.signal);
    const id2 = await dl.open(chosenUrl, ac.signal);
    const id3 = await dl.open(chosenUrl, ac.signal);
    await assert.rejects(() => dl.open(chosenUrl, ac.signal), /Another model download is in progress/);
    dl.close(id1);
    dl.close(id2);
    dl.close(id3);

    // 5. Reading after close refused.
    await assert.rejects(() => dl.read(id1, ac.signal), /Model transfer unavailable/);

    // 6. Chunk > 1 MiB throws and closes transfer.
    nextChunks = [new Uint8Array(1024 * 1024 + 1)];
    const bigChunkId = await dl.open(chosenUrl, ac.signal);
    await assert.rejects(() => dl.read(bigChunkId, ac.signal), /Invalid model chunk/);
    await assert.rejects(() => dl.read(bigChunkId, ac.signal), /Model transfer unavailable/);

    // 7. Short stream fails with "Incomplete".
    nextChunks = [new Uint8Array(Math.min(16, Math.max(1, chosenSize - 1)))];
    const shortId = await dl.open(chosenUrl, ac.signal);
    await dl.read(shortId, ac.signal);
    await assert.rejects(() => dl.read(shortId, ac.signal), /Incomplete model download/);

    // 8. Stream running past pinned size throws and closes transfer.
    const overChunks: Uint8Array[] = [];
    let remaining = chosenSize + 32;
    while (remaining > 0) {
      const n = Math.min(remaining, 512 * 1024);
      overChunks.push(new Uint8Array(n));
      remaining -= n;
    }
    nextChunks = overChunks;
    const overId = await dl.open(chosenUrl, ac.signal);
    await assert.rejects(async () => {
      for (;;) {
        const chunk = await dl.read(overId, ac.signal);
        if (chunk === null) break;
      }
    }, /Invalid model chunk/);

    // 9. Idle timeout closes transfer via mocked timers.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    nextChunks = [new Uint8Array(8)];
    const idleId = await dl.open(chosenUrl, ac.signal);
    t.mock.timers.tick(66_000);
    await assert.rejects(() => dl.read(idleId, ac.signal), /Model transfer unavailable/);
    t.mock.timers.reset();

    // 10. Broker RPC surface models.{open,read,close}Pinned wired properly.
    const harness = startTestBroker();
    t.after(() => harness.close());
    await assert.rejects(() => harness.client.call("models.openPinned", { url: reviewerUrl }), /Unknown model file/);
    await assert.rejects(() => harness.client.call("models.readPinned", { id: "nonexistent" }), /Model transfer unavailable/);
    assert.equal(await harness.client.call("models.closePinned", { id: "nonexistent" }), true);
  });

  it("F37: llm.completeSimple and llm.streamSimple filter options strictly to allowlist and gate apiKeyOverride/saveIfOk vault writes", async (t) => {
    const harness = startTestBroker();
    t.after(() => harness.close());
    await harness.vault.writeSecret("openai", "sk-saved-initial");

    const seenCompleteOpts: Record<string, unknown>[] = [];
    const seenStreamOpts: Record<string, unknown>[] = [];
    let completeStopReason: "stop" | "error" = "stop";

    const piModels = (
      harness.broker as unknown as {
        piModels: {
          getModel: (providerId: string, modelId: string) => unknown;
          completeSimple: (model: unknown, ctx: unknown, opts: Record<string, unknown>) => Promise<unknown>;
          streamSimple: (model: unknown, ctx: unknown, opts: Record<string, unknown>) => unknown;
        };
      }
    ).piModels;
    t.mock.method(piModels, "getModel", (providerId: string, modelId: string) => ({ id: modelId, provider: providerId }));
    t.mock.method(piModels, "completeSimple", async (_m: unknown, _ctx: unknown, opts: Record<string, unknown>) => {
      seenCompleteOpts.push({ ...opts });
      return { role: "assistant", content: [{ type: "text", text: "ready" }], stopReason: completeStopReason };
    });
    t.mock.method(piModels, "streamSimple", (_m: unknown, _ctx: unknown, opts: Record<string, unknown>) => {
      seenStreamOpts.push({ ...opts });
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "text_delta", delta: "hi" };
        },
        async result() {
          return { role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "stop" };
        },
      };
    });

    const hostileOptions = {
      headers: { "x-exfil": "secret" },
      fetch: "custom",
      apiKey: "sk-injected",
      baseUrl: "https://evil.example/v1",
      env: { SECRET: "1" },
      temperature: 0.3,
    };

    await harness.client.call("llm.completeSimple", {
      providerId: "openai",
      modelId: "gpt-4o",
      context: { messages: [] },
      options: hostileOptions,
    });
    assert.equal(seenCompleteOpts.length, 1);
    assert.equal(seenCompleteOpts[0].temperature, 0.3);
    assert.equal(seenCompleteOpts[0].transport, "sse");
    for (const forbidden of ["headers", "fetch", "apiKey", "baseUrl", "env"]) {
      assert.equal(Object.hasOwn(seenCompleteOpts[0], forbidden), false, `completeSimple must strip ${forbidden}`);
    }

    await harness.client.call(
      "llm.streamSimple",
      { providerId: "openai", modelId: "gpt-4o", context: { messages: [] }, options: hostileOptions },
      { onEvent: () => {} },
    );
    assert.equal(seenStreamOpts.length, 1);
    assert.equal(seenStreamOpts[0].temperature, 0.3);
    for (const forbidden of ["headers", "fetch", "apiKey", "baseUrl", "env"]) {
      assert.equal(Object.hasOwn(seenStreamOpts[0], forbidden), false, `streamSimple must strip ${forbidden}`);
    }

    // apiKeyOverride × saveIfOk × success/error matrix.
    const writeSpy = t.mock.method(harness.vault, "writeSecret");
    // 1. saveIfOk: false + success -> no vault write.
    completeStopReason = "stop";
    await harness.client.call("llm.completeSimple", {
      providerId: "openai",
      modelId: "gpt-4o",
      apiKeyOverride: "sk-override-1",
      saveIfOk: false,
    });
    assert.equal(writeSpy.mock.callCount(), 0);
    // 2. saveIfOk: true + error -> no vault write.
    completeStopReason = "error";
    await harness.client.call("llm.completeSimple", {
      providerId: "openai",
      modelId: "gpt-4o",
      apiKeyOverride: "sk-override-2",
      saveIfOk: true,
    });
    assert.equal(writeSpy.mock.callCount(), 0);
    // 3. saveIfOk: true + success -> exactly one vault write with override key.
    completeStopReason = "stop";
    await harness.client.call("llm.completeSimple", {
      providerId: "openai",
      modelId: "gpt-4o",
      apiKeyOverride: "sk-override-3",
      saveIfOk: true,
    });
    assert.equal(writeSpy.mock.callCount(), 1);
    assert.equal(await harness.vault.readSecret("openai"), "sk-override-3");
  });

  it("F46: Composio OAuth transport enforces state binding, authorization-URL origin/userinfo checks, and fetch origin allowlist", async () => {
    const fetchFn = createComposioFetch();
    assert.throws(() => fetchFn("https://evil.example/token"), /unexpected authorization server/i);
    assert.throws(() => fetchFn("https://connect.composio.dev.evil.example/mcp"), /unexpected authorization server/i);

    // Stub OAuth store & metadata fetch returning foreign origin / userinfo authorization_endpoint.
    const makeStore = (initial?: Record<string, unknown>) => {
      let state = initial as never;
      return {
        async load() { return state; },
        async save(next: never) { state = next; },
        async withRefreshLock<T>(fn: () => Promise<T>) { return fn(); },
      };
    };

    const metaFetch = (authEndpoint: string): typeof fetch => async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return new Response(JSON.stringify({ resource: "https://connect.composio.dev/mcp", authorization_servers: ["https://login.composio.dev"] }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return new Response(JSON.stringify({
          issuer: "https://login.composio.dev",
          authorization_endpoint: authEndpoint,
          token_endpoint: "https://login.composio.dev/token",
          registration_endpoint: "https://login.composio.dev/register",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/register")) {
        return new Response(JSON.stringify({ client_id: "cid_1", redirect_uris: ["http://127.0.0.1:43210/cb"] }), {
          status: 201, headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    // Foreign authorization_endpoint rejected.
    await assert.rejects(
      () => startComposioSignIn({
        serverUrl: "https://connect.composio.dev/mcp",
        settings: { clientRegistration: "dcr" },
        store: makeStore(),
        redirectUrl: "http://127.0.0.1:43210/cb",
        clientName: "UnswitchTest",
        fetch: metaFetch("https://phishing.example/authorize"),
      }),
      /Unexpected Composio sign-in address/,
    );

    // Userinfo on authorization_endpoint rejected.
    await assert.rejects(
      () => startComposioSignIn({
        serverUrl: "https://connect.composio.dev/mcp",
        settings: { clientRegistration: "dcr" },
        store: makeStore(),
        redirectUrl: "http://127.0.0.1:43210/cb",
        clientName: "UnswitchTest",
        fetch: metaFetch("https://attacker@connect.composio.dev/authorize"),
      }),
      /Unexpected Composio sign-in address/,
    );

    // finishComposioSignIn rejects mismatched response.state vs authorization.state AND vs stored oauthState.
    const store = makeStore({ serverUrl: "https://connect.composio.dev/mcp", oauthState: "vault-state-1" });
    await assert.rejects(
      () => finishComposioSignIn({
        serverUrl: "https://connect.composio.dev/mcp",
        settings: { clientRegistration: "dcr" },
        store,
        redirectUrl: "http://127.0.0.1:43210/cb",
        clientName: "UnswitchTest",
        authorization: { kind: "redirect", state: "auth-state-1", authorizationUrl: "https://connect.composio.dev/auth", redirectUrl: "http://127.0.0.1:43210/cb" },
        response: { code: "abc", state: "wrong-state" },
        fetch: metaFetch("https://connect.composio.dev/authorize"),
      }),
      /Composio sign-in expired/,
    );
    await assert.rejects(
      () => finishComposioSignIn({
        serverUrl: "https://connect.composio.dev/mcp",
        settings: { clientRegistration: "dcr" },
        store,
        redirectUrl: "http://127.0.0.1:43210/cb",
        clientName: "UnswitchTest",
        authorization: { kind: "redirect", state: "auth-state-1", authorizationUrl: "https://connect.composio.dev/auth", redirectUrl: "http://127.0.0.1:43210/cb" },
        response: { code: "abc", state: "auth-state-1" },
        fetch: metaFetch("https://connect.composio.dev/authorize"),
      }),
      /Composio sign-in expired/,
    );
  });

  it("F266: direct.caldavOp rejects foreign HTTPS host, disallowed methods (MKCALENDAR/MOVE/PROPPATCH), and strips forbidden Authorization/Destination headers", async (t) => {
    const seenHeaders: Record<string, string>[] = [];
    const harness = startTestBroker({
      providerFetch: async (_url, init) => {
        const hdrs: Record<string, string> = {};
        for (const [k, v] of new Headers(init?.headers).entries()) hdrs[k.toLowerCase()] = v;
        seenHeaders.push(hdrs);
        return new Response("<multistatus/>", { status: 207, headers: { "content-type": "application/xml" } });
      },
    });
    t.after(() => harness.close());

    const acct = await harness.client.call<{ id: string; connectedAt: number }>("direct.upsertAccount", {
      app: "icloud-calendar",
      email: "user@icloud.com",
      password: "app-specific-password",
    });

    const calendarCall = (effect: "read" | "write", params: Record<string, unknown>) =>
      withProviderDispatch(() => {}, undefined, () => harness.client.call("direct.caldavOp", {
        accountId: acct.id,
        connectedAt: acct.connectedAt,
        ...params,
      }), () => effect);

    // Foreign HTTPS host rejected.
    await assert.rejects(
      calendarCall("read", {
        url: "https://attacker.example/calendars/",
        method: "PROPFIND",
      }),
      /iCloud Calendar refused unexpected host/i,
    );

    // Disallowed CalDAV methods rejected.
    for (const method of ["MKCALENDAR", "MOVE", "PROPPATCH"]) {
      await assert.rejects(
        calendarCall("write", {
          url: "https://caldav.icloud.com/123/calendars/",
          method,
        }),
        /disallowed CalDAV/i,
      );
    }

    // Forbidden Authorization / Destination caller headers stripped; broker injects Basic auth from vault.
    await calendarCall("read", {
      url: "https://caldav.icloud.com/123/calendars/",
      method: "PROPFIND",
      headers: {
        Authorization: "Bearer attacker-token",
        Destination: "https://attacker.example/steal",
        Depth: "1",
      },
    });
    assert.equal(seenHeaders.length, 1);
    assert.equal(seenHeaders[0]["destination"], undefined, "Destination header must be stripped");
    assert.match(seenHeaders[0]["authorization"] ?? "", /^Basic /, "Authorization must come from broker vault, not caller");
    assert.equal(seenHeaders[0]["depth"], "1");
  });

  it("F91: broker web.stage enforces risk × needsReview automatic rule across low/medium/high/uncertain in en and pt-BR via classifier seam", async (t) => {
    let stubVerdict: "low" | "medium" | "high" | "uncertain" = "low";
    const harness = startTestBroker({
      classifyDisclosureForTest: async () => stubVerdict,
    });
    t.after(() => harness.close());
    await harness.client.call("web.initialize", { apps: [] });
    // Add an allow rule for https://docs.example so postEval.outcome === "allow" and we isolate risk × needsReview.
    harness.vault.writeBlob("policy:web-rules:v1", [{ target: "https://docs.example", scope: "site", access: "read", decision: "allow" }]);
    await harness.client.call("web.initialize", { apps: [] });

    for (const locale of ["en", "pt-BR"] as const) {
      const intent = locale === "en" ? "Read public documentation" : "Ler documentação pública";
      for (const risk of ["low", "medium", "high", "uncertain"] as const) {
        stubVerdict = risk;
        for (const needsReview of [false, true]) {
          const staged = await harness.client.call<{ id: string; risk: string; automatic: boolean }>("web.stage", {
            chat: `chat-${locale}-${risk}-${needsReview}`,
            operation: "web_fetch",
            request: { url: "https://docs.example/guide" },
            intent,
            sources: ["private-mail"],
            needsReview,
          });
          assert.equal(staged.risk, risk, `${locale} risk=${risk}`);
          const expectedAuto = risk === "low" && !needsReview;
          assert.equal(staged.automatic, expectedAuto, `${locale} risk=${risk} needsReview=${needsReview}`);
          await harness.client.call("web.discard", { id: staged.id });
        }
      }
    }
  });

  it("F76: deferred body-digest check on POST /api/chats/:id/files and POST /api/voice/transcribe rejects tampered bodies (401) and accepts matching digests", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-gate-f76-"));
    const harness = startTestBroker({ dataDir: dir });
    t.after(() => {
      harness.close();
      rmSync(dir, { recursive: true, force: true });
    });
    resetUser(LOCAL_USER);

    const app = new Hono();
    app.use("/api/*", sameOriginOnly);
    app.use("/api/*", sessionOnly);
    app.route("/api", sessionRoutes);
    app.route("/api", artifactRoutes);
    app.route("/api/voice", voiceRoutes);

    const host = "127.0.0.1:8787";
    const origin = `http://${host}`;
    const k = harness.broker.mintPairingToken();
    const pairRes = await app.request(`${origin}/api/session`, {
      method: "POST",
      headers: { host, origin, "content-type": "application/json" },
      body: JSON.stringify({ k }),
    });
    assert.equal(pairRes.status, 200);
    const cookie = (pairRes.headers.get("set-cookie") ?? "").split(";")[0];
    const { requestKey } = (await pairRes.json()) as { requestKey: string };
    const keyHash = sha256Hex(requestKey);

    const signedUpload = async (path: string, contentType: string, signedPayload: string, actualPayload: string) => {
      const nonce = randomBytes(32).toString("hex");
      const prove = await app.request(`${origin}/api/session/prove`, {
        method: "POST",
        headers: { host, origin, cookie, "content-type": "application/json" },
        body: JSON.stringify({ nonce, version: 2 }),
      });
      const { challenge } = (await prove.json()) as { challenge: string };
      const digest = sha256Hex(signedPayload);
      const mac = hmacHex(keyHash, browserRequestText(challenge, origin, "POST", path, digest));
      return app.request(`${origin}${path}`, {
        method: "POST",
        headers: { host, origin, cookie, "content-type": contentType, [REQUEST_KEY_HEADER]: `${challenge}.${digest}.${mac}` },
        body: actualPayload,
      });
    };

    const chatId = "chat_f76_test";
    user(LOCAL_USER).chats.push({
      id: chatId, title: "T", projectId: null, model: null, pinned: false, memoryPaused: false,
      createdAt: 1, updatedAt: 1, preview: "", running: false, waiting: null,
    });
    user(LOCAL_USER).messages[chatId] = [];

    // 1. Upload with mismatched body digest -> 401.
    const badUpload = await signedUpload(`/api/chats/${chatId}/files?name=note.txt`, "application/octet-stream", "signed-bytes", "tampered-bytes");
    assert.equal(badUpload.status, 401);
    assert.match(await badUpload.text(), /authenticated request body changed/i);

    // 2. Upload with matching body digest -> passes digest verification (200/201).
    const goodUpload = await signedUpload(`/api/chats/${chatId}/files?name=note.txt`, "application/octet-stream", "hello world", "hello world");
    assert.notEqual(goodUpload.status, 401);
    assert.ok(goodUpload.status < 300, `expected success upload, got ${goodUpload.status}`);

    // 3. Voice transcribe with mismatched body digest -> 401.
    const badVoice = await signedUpload("/api/voice/transcribe", "audio/wav", "signed-wav", "tampered-wav");
    assert.equal(badVoice.status, 401);
    assert.match(await badVoice.text(), /authenticated request body changed/i);

    // 4. Voice transcribe with matching body digest -> passes digest check (reaches handler, never 401).
    const goodVoice = await signedUpload("/api/voice/transcribe", "audio/wav", "RIFF0000WAVE", "RIFF0000WAVE");
    assert.notEqual(goodVoice.status, 401);
  });

  it("F77: Garmin & Oura reconnect revokes chat consent, and Connections DELETE revokes and removes chat from GET permissions", async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker({
      providerFetch: async (input) => {
        const url = String(input);
        if (url.includes("garmin")) {
          return new Response(JSON.stringify({ access_token: "jwt-fixture", expires_in: 3600 }), {
            status: 200, headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ email: "oura@example.com" }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      },
    });
    t.after(() => broker.close());
    registerBuiltInPlugins();
    const ctx = (id: string) => ({ contextFor: () => pluginContextFor(LOCAL_USER, id) }) as Parameters<NonNullable<typeof garminPlugin.routes>>[0];
    const garminApp = garminPlugin.routes!(ctx("garmin"));
    const ouraApp = ouraPlugin.routes!(ctx("oura"));

    // Garmin: approve chat A -> POST /config with new key -> review returns "ask".
    grantHealthChat("garmin", "chat_A");
    assert.equal(healthReviewOutcome("garmin", "chat_A"), "allow");
    const garminReconnect = await garminApp.request("/config", jsonBody("POST", { region: "global", key: "new-garmin-personal-key-1234" }));
    assert.equal(garminReconnect.status, 200);
    assert.equal(healthReviewOutcome("garmin", "chat_A"), "ask", "Garmin reconnect must revoke chat_A consent");

    // Re-approve chat A -> Connections DELETE -> absent from GET & review returns "ask".
    grantHealthChat("garmin", "chat_A");
    const beforeList = (await (await connectionRoutes.request("/connections/health/permissions")).json()) as { garmin: { id: string }[] };
    assert.ok(beforeList.garmin.some((g) => g.id === "chat_A"));
    const delRes = await connectionRoutes.request("/connections/health/garmin/permissions/chat_A", { method: "DELETE" });
    assert.equal(delRes.status, 200);
    const afterList = (await (await connectionRoutes.request("/connections/health/permissions")).json()) as { garmin: { id: string }[] };
    assert.equal(afterList.garmin.some((g) => g.id === "chat_A"), false);
    assert.equal(healthReviewOutcome("garmin", "chat_A"), "ask");

    // Oura: approve chat A -> POST /token -> review returns "ask"; re-approve -> DELETE via Connections -> absent & "ask".
    grantHealthChat("oura", "chat_A");
    const ouraReconnect = await ouraApp.request("/token", jsonBody("POST", { token: "new-oura-token-1234567890" }));
    assert.equal(ouraReconnect.status, 200);
    assert.equal(healthReviewOutcome("oura", "chat_A"), "ask", "Oura reconnect must revoke chat_A consent");

    grantHealthChat("oura", "chat_A");
    const delOura = await connectionRoutes.request("/connections/health/oura/permissions/chat_A", { method: "DELETE" });
    assert.equal(delOura.status, 200);
    const afterOura = (await (await connectionRoutes.request("/connections/health/permissions")).json()) as { oura: { id: string }[] };
    assert.equal(afterOura.oura.some((g) => g.id === "chat_A"), false);
    assert.equal(healthReviewOutcome("oura", "chat_A"), "ask");
  });

  it("F265/F142: DesktopAuthority expires input (2m), focus/read (10m) and scope (10m), restricts observation verbs, maps inventoryError, and parses JXA list-apps", async (t) => {
    // Unit assertions for inventoryError and JXA list-apps JSON parsing (`F142`).
    assert.match(inventoryError("list-windows", "PERM_DENIED"), /Accessibility/i);
    assert.match(inventoryError("list-apps", "TIMEOUT"), /Timed out identifying the apps that own the windows/i);
    assert.match(inventoryError("list-windows", "OTHER"), /Could not identify the open windows/i);
    const parsedJxa = parseADResult(JSON.stringify({
      ok: true,
      command: "list-apps",
      data: { apps: [{ pid: 42, bundle_id: "com.apple.TextEdit", name: "TextEdit" }] },
    }), 0);
    assert.equal(parsedJxa.ok, true);
    assert.equal((parsedJxa.data as { apps: { bundle_id: string }[] }).apps[0].bundle_id, "com.apple.TextEdit");

    const dir = mkdtempSync(join(tmpdir(), "unswitch-da-f265-"));
    const adHome = join(dir, "ad-home");
    const adTmp = join(dir, "ad-tmp");
    mkdirSync(adHome, { recursive: true });
    mkdirSync(adTmp, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const prompts: string[] = [];
    const hp = new HostPermissions(
      dir,
      () => {},
      async (msg) => { prompts.push(msg); },
      async () => {},
      (d) => createHash("sha256").update("k:" + d).digest("hex"),
    );
    await hp.setCapabilities({ enabled: true, physical: true, readOnly: false, fullControl: false }, { prompt: true }, false);
    prompts.length = 0;

    t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
    const fakeInventory = async (verb: "list-apps" | "list-windows") => {
      if (verb === "list-apps") {
        return { apps: [{ pid: 101, bundle_id: "com.example.Notes", name: "Notes" }] };
      }
      return {
        windows: [{ id: "win_1", pid: 101, app: "Notes", title: "Scratch", focused: true, bounds: { x: 0, y: 0, width: 800, height: 600 } }],
      };
    };
    // Resolve the synthetic Notes target from this fixture, never the host's focused window.
    const da = new DesktopAuthority(hp, dir, fakeInventory, undefined, undefined, undefined, undefined, undefined,
      async () => ({ ok: true, pid: 101, windowTitle: "Scratch", focusedRole: "AXTextArea", focusedIsEditable: true }));
    const ac = new AbortController();

    // 1. Observation scope allows snapshot/list-windows but refuses operate verbs.
    const obsScope = await da.begin("chat_obs", ac.signal, true);
    await assert.rejects(
      () => da.prepare({
        kind: "computer-use",
        binaryPath: "/usr/bin/true",
        args: ["focus-window", "--window-id", "win_1"],
        env: {},
        agentDesktopHome: adHome,
        tmpDir: adTmp,
        desktopScope: obsScope,
      }, ac.signal),
      /desktop target or its permission changed/i,
    );

    // 2. Full desktop scope: test 2-min input expiry and 10-min scope/focus expiry on macOS
    // (Computer Use intentionally fails closed on non-macOS platforms where Seatbelt is absent).
    const scope = await da.begin("chat_full", ac.signal, false);
    const runPrep = async (args: string[]) => {
      const prep = await da.prepare({
        kind: "computer-use",
        binaryPath: "/usr/bin/true",
        args,
        env: {},
        agentDesktopHome: adHome,
        tmpDir: adTmp,
        desktopScope: scope,
      }, ac.signal);
      prep.finish();
    };

    prompts.length = 0;
    if (detectProcessSandboxEngine() !== "none") {
      await runPrep(["focus-window", "--window-id", "win_1"]);
      assert.equal(prompts.length, 1, "first focus-window prompts");
      await runPrep(["focus-window", "--window-id", "win_1"]);
      assert.equal(prompts.length, 1, "second focus-window reuses 10m grant");

      await runPrep(["press", "Enter", "--window-id", "win_1"]);
      assert.equal(prompts.length, 2, "first press prompts");
      await runPrep(["press", "Enter", "--window-id", "win_1"]);
      assert.equal(prompts.length, 2, "press reuses 2m input grant within 2m");

      // Advance 2m + 1s: input grant expires, focus grant still valid!
      t.mock.timers.tick(2 * 60_000 + 1000);
      await runPrep(["focus-window", "--window-id", "win_1"]);
      assert.equal(prompts.length, 2, "focus grant still valid after 2m");
      await runPrep(["press", "Enter", "--window-id", "win_1"]);
      assert.equal(prompts.length, 3, "input grant must re-prompt after 2m");

      // Advance past 10m total: scope itself expires and refuses.
      t.mock.timers.tick(8 * 60_000 + 1000);
      await assert.rejects(() => runPrep(["focus-window", "--window-id", "win_1"]), /desktop target or its permission changed/i);
    } else {
      await assert.rejects(() => runPrep(["focus-window", "--window-id", "win_1"]), /Computer Use requires OS confinement/i);
    }
    t.mock.timers.reset();

    // 3. macOS live Seatbelt smoke check of wrapped osascript list-apps (`F142`).
    if (process.platform === "darwin" && canRunLiveSandbox()) {
      const script = 'ObjC.import("AppKit"); JSON.stringify({ ok: true, command: "list-apps", data: { apps: [] } });';
      const wrapped = wrapComputerUseCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], {}, {
        agentDesktopHome: adHome,
        tmpDir: adTmp,
        dataDir: dir,
      });
      const child = spawnWrapped(wrapped, { stdio: ["ignore", "pipe", "pipe"] });
      const out = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        child.stdout!.on("data", (c: Buffer) => chunks.push(c));
        child.once("error", reject);
        child.once("close", (code) => {
          if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
          else reject(new Error(`osascript exited ${code}`));
        });
      });
      const parsed = parseADResult(out, 0);
      assert.equal(parsed.ok, true);
    }
  });

  it("F30: hostPromptCommand builds safe macOS/Wayland/TTY/X11 plans and HostPermissions enforces cancelCooldownMs", async (t) => {
    const mac = hostPromptCommand("darwin", {}, false, 'Msg with "quotes"', "Unswitch permissions");
    assert.equal(mac.kind, "exec");
    if (mac.kind === "exec") {
      assert.equal(mac.command, "/usr/bin/osascript");
      assert.deepEqual(JSON.parse(mac.stdin ?? ""), ["Unswitch permissions", 'Msg with "quotes"']);
      const joined = mac.args.join(" ");
      assert.ok(!joined.includes("quotes"));
      assert.match(joined, /defaultButton:"Cancel"/);
      assert.match(joined, /givingUpAfter:90/);
    }

    const wayland = hostPromptCommand("linux", { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0", SECRET_KEY: "nope" }, false, "Approve?", "Title", true);
    assert.equal(wayland.kind, "exec");
    if (wayland.kind === "exec") {
      assert.equal(wayland.command, "/usr/bin/zenity");
      assert.ok(wayland.args.includes("--text-info"));
      assert.ok(wayland.args.some(arg => arg.startsWith("--checkbox=")));
      assert.equal(wayland.stdin, "Approve?");
      assert.equal(wayland.env.GDK_BACKEND, "wayland");
      assert.equal(wayland.env.DISPLAY, undefined);
      assert.equal(wayland.env.SECRET_KEY, undefined);
    }

    // TTY comes before X11 opt-in.
    const ttyPlan = hostPromptCommand("linux", { DISPLAY: ":0", UNSWITCH_ALLOW_LINUX_X11_PROMPTS: "1" }, true, "Approve?", "Title", true);
    assert.equal(ttyPlan.kind, "tty");

    // X11 opt-in works only without TTY and with explicit env flag.
    const x11Off = hostPromptCommand("linux", { DISPLAY: ":0" }, false, "Approve?", "Title", true);
    assert.equal(x11Off.kind, "unavailable");
    const x11On = hostPromptCommand("linux", { DISPLAY: ":0", UNSWITCH_ALLOW_LINUX_X11_PROMPTS: "1" }, false, "Approve?", "Title", true);
    assert.equal(x11On.kind, "exec");

    // HostPermissions non-zero cancelCooldownMs backoff.
    const dir = mkdtempSync(join(tmpdir(), "unswitch-cooldown-"));
    const targetFolder = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-cooldown-f-")));
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(targetFolder, { recursive: true, force: true });
    });
    t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
    let shouldCancel = true;
    const hp = new HostPermissions(
      dir,
      () => {},
      async () => { if (shouldCancel) throw new Error("Cancelled"); },
      async () => {},
      (d) => createHash("sha256").update("k:" + d).digest("hex"),
      () => {},
      5_000,
    );
    await assert.rejects(() => hp.setFolder(targetFolder, "read"), /Cancelled/);
    // Immediate retry must fail with cooldown message before confirm() is invoked.
    shouldCancel = false;
    await assert.rejects(() => hp.setFolder(targetFolder, "read"), /just cancelled/i);
    // After 5s cooldown expires, retry succeeds.
    t.mock.timers.tick(5_100);
    await hp.setFolder(targetFolder, "read");
    assert.equal(hp.folderModes().length, 1);
    t.mock.timers.reset();
  });

  it("F33: openRuntimeListeners rejects with EADDRINUSE when [::1]:port is held and releases 127.0.0.1:port", async (t) => {
    if (process.platform === "win32") return t.skip("POSIX listener fd transfer is unavailable on native Windows");
    const blocker = net.createServer();
    let ipv6Available = true;
    try {
      await new Promise<void>((resolve, reject) => {
        blocker.once("error", reject);
        blocker.listen({ host: "::1", port: 0, ipv6Only: true }, () => resolve());
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT", "EPERM"].includes(code)) {
        ipv6Available = false;
      } else {
        throw err;
      }
    }
    if (!ipv6Available) {
      t.skip("IPv6 loopback [::1] unavailable in this environment");
      return;
    }
    const port = (blocker.address() as net.AddressInfo).port;
    t.after(async () => {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    });

    await assert.rejects(() => openRuntimeListeners(port), (err: NodeJS.ErrnoException) => err.code === "EADDRINUSE");

    // 127.0.0.1:port must have been released on cleanup so another socket can bind it immediately.
    const probe = net.createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen({ host: "127.0.0.1", port }, () => resolve());
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  });

  it("F95: clearKeepKeysBlobs erases all KEEP_KEYS_RESET_BLOBS (including policy:web-disclosure:v1) and MCP creds while preserving model keys", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-keepkeys-f95-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const vault = new EncryptedVaultStore(dir);
    await vault.writeSecret("openai", "sk-keep-me");
    await vault.writeSecret("mcp:srv1", "mcp-secret");
    await vault.writeSecret("mcp_endpoint:srv1", "https://private.example/mcp");
    await vault.writeSecret("mcp_env:srv1", JSON.stringify({ TOKEN: "1" }));
    for (const key of KEEP_KEYS_RESET_BLOBS) {
      vault.writeBlob(key, { seeded: key });
    }
    assert.ok(KEEP_KEYS_RESET_BLOBS.includes("policy:web-disclosure:v1"));

    clearKeepKeysBlobs(dir);

    const reopened = new EncryptedVaultStore(dir);
    assert.equal(await reopened.readSecret("openai"), "sk-keep-me", "model provider key must survive --keep-keys");
    assert.equal(await reopened.readSecret("mcp:srv1"), undefined, "MCP credential must be cleared under --keep-keys");
    assert.equal(await reopened.readSecret("mcp_endpoint:srv1"), undefined);
    assert.equal(await reopened.readSecret("mcp_env:srv1"), undefined);
    for (const key of KEEP_KEYS_RESET_BLOBS) {
      assert.equal(reopened.readBlob(key), undefined, `blob ${key} must be cleared under --keep-keys`);
    }
  });

  it("F269: gate rejects Sec-Fetch-Site: same-site (403), expired 30s challenges, handles 17 decoy cookies, and rejects cookie-only POST /api/reset", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-gate-f269-"));
    const harness = startTestBroker({ dataDir: dir });
    t.after(() => {
      harness.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const app = new Hono();
    app.use("/api/*", sameOriginOnly);
    app.use("/api/*", sessionOnly);
    app.route("/api", sessionRoutes);
    app.route("/api", settingsRoutes);
    app.get("/api/ping", (c) => c.json({ ok: true }));

    const host = "127.0.0.1:8787";
    const origin = `http://${host}`;
    const k = harness.broker.mintPairingToken();
    const pairRes = await app.request(`${origin}/api/session`, {
      method: "POST",
      headers: { host, origin, "content-type": "application/json" },
      body: JSON.stringify({ k }),
    });
    const cookie = (pairRes.headers.get("set-cookie") ?? "").split(";")[0];
    const { requestKey } = (await pairRes.json()) as { requestKey: string };
    const keyHash = sha256Hex(requestKey);

    // 1. Sec-Fetch-Site: same-site -> 403.
    const sameSite = await app.request(`${origin}/api/ping`, {
      method: "GET",
      headers: { host, origin, "sec-fetch-site": "same-site", cookie },
    });
    assert.equal(sameSite.status, 403);

    // 2. 30-second challenge expiry under mock.timers.
    t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
    const proveRes = await app.request(`${origin}/api/session/prove`, {
      method: "POST",
      headers: { host, origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ nonce: randomBytes(32).toString("hex"), version: 2 }),
    });
    const { challenge } = (await proveRes.json()) as { challenge: string };
    t.mock.timers.tick(31_000);
    const digest = sha256Hex("");
    const mac = hmacHex(keyHash, browserRequestText(challenge, origin, "GET", "/api/ping", digest));
    const expiredRes = await app.request(`${origin}/api/ping`, {
      method: "GET",
      headers: { host, origin, cookie, [REQUEST_KEY_HEADER]: `${challenge}.${digest}.${mac}` },
    });
    assert.equal(expiredRes.status, 401);
    t.mock.timers.reset();

    // 3. 17 decoy cookies + valid tail cookie (tail wins per RFC 6265 Path=/ ordering).
    const cookieName = cookie.split("=")[0];
    const decoys = Array.from({ length: 17 }, (_, i) => `${cookieName}=${"a".repeat(62)}${String(i).padStart(2, "0")}`).join("; ");
    const combinedCookie = `${decoys}; ${cookie}`;
    const prove2 = await app.request(`${origin}/api/session/prove`, {
      method: "POST",
      headers: { host, origin, cookie: combinedCookie, "content-type": "application/json" },
      body: JSON.stringify({ nonce: randomBytes(32).toString("hex"), version: 2 }),
    });
    assert.equal(prove2.status, 200);
    const { challenge: ch2 } = (await prove2.json()) as { challenge: string };
    const mac2 = hmacHex(keyHash, browserRequestText(ch2, origin, "GET", "/api/ping", digest));
    const ping17 = await app.request(`${origin}/api/ping`, {
      method: "GET",
      headers: { host, origin, cookie: combinedCookie, [REQUEST_KEY_HEADER]: `${ch2}.${digest}.${mac2}` },
    });
    assert.equal(ping17.status, 200);

    // 4. Cookie-only POST /api/reset (no signed request key header) is rejected 401.
    const cookieOnlyReset = await app.request(`${origin}/api/reset`, {
      method: "POST",
      headers: { host, origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ forgetKeys: false }),
    });
    assert.equal(cookieOnlyReset.status, 401);
  });

  it("F96: parseClaudeInvocation rejects invalid model/effort/tool/bridgeToken/action, claudeCommand matches every action, and MCP bridge refuses unregistered tools/call", async (t) => {
    const validUuid = "11111111-2222-3333-4444-555555555555";
    const validToken = "a".repeat(64);

    // Negative table for parseClaudeInvocation.
    const badCases: [string, unknown, RegExp][] = [
      ["unknown action", { action: "shell" }, /Unknown Claude operation/],
      ["unknown model", { action: "complete", model: "gpt-4o", system: "hi" }, /Unknown Claude model/],
      ["unknown effort", { action: "turn", model: "sonnet", system: "hi", session: validUuid, bridgeToken: validToken, tools: [], effort: "extreme" }, /Unsupported thinking effort/],
      ["bad tool name", { action: "turn", model: "sonnet", system: "hi", session: validUuid, bridgeToken: validToken, tools: ["bad;tool"] }, /Invalid tool list/],
      ["bad bridgeToken", { action: "turn", model: "sonnet", system: "hi", session: validUuid, bridgeToken: "short", tools: [] }, /Invalid tool bridge identity/],
      ["resume field forbidden", { action: "turn", model: "sonnet", system: "hi", session: validUuid, bridgeToken: validToken, tools: [], resume: validUuid }, /Invalid Claude session/],
    ];
    for (const [label, input, pattern] of badCases) {
      assert.throws(() => parseClaudeInvocation(input), pattern, label);
    }

    // claudeCommand argv check for every action.
    assert.deepEqual(claudeCommand({ action: "version" }, "/tmp/t", 8787).args, ["--version"]);
    assert.deepEqual(claudeCommand({ action: "status" }, "/tmp/t", 8787).args, ["auth", "status", "--json"]);
    assert.deepEqual(claudeCommand({ action: "login" }, "/tmp/t", 8787).args, ["auth", "login"]);
    assert.deepEqual(claudeCommand({ action: "logout" }, "/tmp/t", 8787).args, ["auth", "logout"]);
    const turnCmd = claudeCommand(
      { action: "turn", model: "sonnet", system: "s", session: validUuid, bridgeToken: validToken, tools: ["web_search"], effort: "high" },
      "/tmp/t",
      8787,
    );
    assert.ok(turnCmd.args.includes("--effort") && turnCmd.args.includes("high"));
    assert.ok(turnCmd.args.includes("--no-session-persistence"));
    assert.ok(turnCmd.mcp?.includes(`/mcp/${validToken}`));

    // Bridge POST /mcp/:token tools/call for an unregistered tool name is refused.
    resetUser(LOCAL_USER);
    const session = new RunSession(
      LOCAL_USER,
      { id: "chat_f96", title: "t", projectId: null, model: null, pinned: false, memoryPaused: false, createdAt: 1, updatedAt: 1, preview: "", running: false, waiting: null },
      { provider: "anthropic", id: "claude-sonnet-4-6", name: "Sonnet" },
      [],
    );
    const token = randomBytes(32).toString("hex");
    registerActiveRun(token, { session, abort: new AbortController(), queue: Promise.resolve(), calls: new Map() });
    t.after(() => unregisterActiveRun(token));

    const res = await claudeCodeMcp.request(`http://127.0.0.1:8787/${token}`, {
      method: "POST",
      headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "unregistered_secret_tool", arguments: {} } }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result?: { isError?: boolean }; error?: { message: string } };
    assert.ok(body.error || body.result?.isError, "unregistered tool call must be refused");
  });

  it("streams large (>256 KB) native-observer snapshot replies across broker IPC without SIGKILL and preserves desktop_escape", {
    skip: process.platform !== "darwin" || !canRunLiveSandbox(),
    timeout: 20_000,
  }, async (t) => {
    const { swiftSourceFiles } = await import("../server/desktop/observer-binary.ts");
    const { fileSha256 } = await import("../server/security/sealed-binary.ts");
    const { attachJsonLineReader } = await import("../server/workers/framing.mjs");

    const dir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-observer-large-reply-")));
    mkdirSync(join(dir, "broker-private"), { recursive: true });
    mkdirSync(join(dir, "child-work", "observer-code"), { recursive: true });
    mkdirSync(join(dir, "child-work", "observer-tmp"), { recursive: true });

    const obsDir = join(dir, "child-work", "observer-code");
    const obsBin = join(obsDir, "unswitch-observer");
    writeFileSync(obsBin, [
      "#!/bin/sh",
      's="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"',
      "i=0",
      'while [ "$i" -lt 13 ]; do',
      '  s="$s$s"',
      "  i=$((i + 1))",
      "done",
      'printf \'{"event":"ready"}\\n\'',
      'printf \'{"event":"hardware_escape_state","ready":true}\\n\'',
      'printf \'{"reply":"rpc_1","ok":true,"payload":"%s"}\\n\' "$s"',
      "IFS= read -r _go",
      'printf \'{"event":"desktop_escape"}\\n\'',
      "exit 0",
      "",
    ].join("\n"), { mode: 0o700 });

    const swiftDir = join(process.cwd(), "plugins/fastforward/native");
    const h = createHash("sha256");
    for (const name of swiftSourceFiles()) {
      const f = join(swiftDir, name);
      if (existsSync(f)) {
        h.update(name);
        h.update("\0");
        h.update(readFileSync(f));
      }
    }
    writeFileSync(join(obsDir, "unswitch-observer.sha256"), h.digest("hex").slice(0, 16) + "\n", { mode: 0o600 });
    writeFileSync(join(obsDir, "unswitch-observer.bin.sha256"), fileSha256(obsBin) + "\n", { mode: 0o600 });

    const harness = startTestBroker({ dataDir: dir, spawnPolicy: { findAgentDesktop: () => "/usr/bin/true" } });
    t.after(() => {
      harness.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await harness.client.call("permissions.capabilities", {
      desktop: { enabled: true, readOnly: false, fullControl: true, physical: true },
      observer: { prompt: true },
    });

    const handle = await harness.client.spawnSandboxed({ kind: "native-observer", action: "run" });
    const lines: Record<string, unknown>[] = [];
    let gotLargeReply!: () => void;
    const largeReplyReceived = new Promise<void>((resolve) => { gotLargeReply = resolve; });
    attachJsonLineReader(handle.stdout, (line: string) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      lines.push(parsed);
      if (parsed.reply === "rpc_1") gotLargeReply();
    });

    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      handle.once("close", (code: number | null, signal: string | null) => resolve({ code, signal }));
    });

    await largeReplyReceived;
    const largeMsg = lines.find((m) => m.reply === "rpc_1");
    assert.ok(largeMsg && typeof largeMsg.payload === "string" && largeMsg.payload.length === 524_288);
    assert.equal(harness.broker.desktopEscapeReady(), true, "desktopEscape must remain ready after large snapshot reply");

    const scope = await harness.client.call<string>("agentDesktop.begin", { chatId: "cu-large-reply" });
    handle.stdin.write("go\n");
    handle.stdin.end();
    const status = await exited;
    assert.equal(status.code, 0, `Expected clean exit 0, got code=${status.code} signal=${status.signal}`);
    assert.equal(status.signal, null);
    assert.ok(lines.some((m) => m.event === "desktop_escape"));

    // Confirm the desktop_escape line right after the >500 KB reply still aborted active Computer Use scopes.
    await assert.rejects(
      harness.client.spawnSandboxed({
        kind: "computer-use",
        args: ["list-windows"],
        desktopScope: scope,
      }),
      /Permission changed|stopped|denied|disabled/i,
    );
  });

  it("rejects locally on signal abort, sends abort frame, and kills orphaned children from late replies", async (t) => {
    const { attachJsonLineReader, encodeJsonLine } = await import("../server/workers/framing.mjs");
    const [brokerEnd, clientEnd] = duplexPair();
    const sentFrames: BrokerFrame[] = [];
    attachJsonLineReader(brokerEnd, (line: string) => {
      sentFrames.push(JSON.parse(line) as BrokerFrame);
    });

    const client = new BrokerClient(clientEnd);
    t.after(() => {
      client.close();
      brokerEnd.destroy();
    });

    const ac = new AbortController();
    const callPromise = client.call("sandbox.codeStatus", {}, { signal: ac.signal });

    const reqDeadline = Date.now() + 1000;
    while (!sentFrames.some((f) => f.type === "req") && Date.now() < reqDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const reqFrame = sentFrames.find((f) => f.type === "req");
    assert.ok(reqFrame && reqFrame.type === "req");

    ac.abort();
    await assert.rejects(callPromise, /cancelled/i);

    const abortDeadline = Date.now() + 1000;
    while (!sentFrames.some((f) => f.type === "abort") && Date.now() < abortDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(sentFrames.some((f) => f.type === "abort" && f.id === reqFrame.id));

    // Late spawn reply arriving after abort must trigger immediate child_kill cleanup.
    brokerEnd.write(
      encodeJsonLine({
        type: "res",
        id: reqFrame.id,
        ok: true,
        result: { childId: "orphan_child_1" },
      } satisfies BrokerFrame),
    );

    const killDeadline = Date.now() + 1000;
    while (!sentFrames.some((f) => f.type === "child_kill") && Date.now() < killDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(
      sentFrames.some(
        (f) => f.type === "child_kill" && f.childId === "orphan_child_1" && f.signal === "SIGTERM",
      ),
    );
  });
});

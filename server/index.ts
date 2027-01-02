import { recoverAccountPolicy } from "./connectors/connection-permissions.ts";
import { installedWebConnectors } from "../shared/web-policy.ts";
import type { WebPolicyState } from "./security/web-policy-ops.ts";
import { applyWebCommit } from "./store/web-permissions.ts";
import { clearRunFiles } from "./engine/claude-code/cli.ts";
// Local HTTP runtime entrypoint: wires providers, connectors, built-in plugins, security
// middleware, API routes and startup checks. In production the broker serves the built UI.

import "./env.ts";
import { createAdaptorServer } from "@hono/node-server";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { brandCopy, envName } from "../shared/brand.ts";
import { MAX_UPLOAD_MS } from "../shared/connector-files.ts";
import type { ProcessIsolation } from "../shared/types.ts";
import { createRuntimeApp } from "./app.ts";
import { getBrokerClient, initBrokerClient } from "./broker/client.ts";
import {
  connectSignedIn,
  onConnectReady,
  registerComposioConnector,
  signOutConnect,
  syncComposioStatusFromBroker,
  syncConnect,
} from "./connectors/composio/index.ts";
import {
  registerDirectConnectors,
  syncDirectAccountsFromBroker,
  syncDirectConnections,
} from "./connectors/direct/index.ts";
import { registerCustomMcpConnector } from "./connectors/mcp.ts";
import "./alerts/runs.ts";
import { processIsolation, setProcessIsolation } from "./security/isolation.ts";
import { notifyPluginsBrokerReady, notifyPluginsStart } from "./core/plugins.ts";
import { listProviders } from "./core/providers.ts";
import {
  registerClaudeCodeProvider,
  syncClaudeCodeLinkedFromBroker,
} from "./engine/claude-code/index.ts";
import { registerLocalModelsProvider, tryWarmupLocalModel } from "./engine/local-models.ts";
import { registerPiProviders } from "./engine/models.ts";
import { loadOwnServers, registerOwnServers } from "./engine/own-servers.ts";
import { onSignInAttention } from "./engine/renewal.ts";
import { connectionChanged } from "./engine/run.ts";
import { onSignedIn } from "./engine/signin.ts";
import { dropUnsafeGrants, reconcileFoldersWithBroker, restrictHostFolders } from "./files/grants.ts";
import { refreshFileMenus } from "./files/handed.ts";
import { probeSandbox } from "./files/sandbox/index.ts";
import "./files/tools.ts";
import "./notes/tools.ts";
import "./schedules/tools.ts";
import { settleMemorySearch } from "./memory/search.ts";
import { expireStaleMemories } from "./memory/store.ts";
import { checkNotesChangesAndReindex } from "./notes/search.ts";
import { bringNotesHome } from "./notes/store.ts";
import { adoptDefaultModel } from "./routes/providers.ts";
import { announcePermission, runtimeStatus } from "./routes/session.ts";
import { recoverToday } from "./today/store.ts";
import { sweepDocks } from "./docks/store.ts";
import { runPrivateDraft } from "./jobs/private-draft.ts";
import { recoverDelivery } from "./jobs/delivery.ts";
import { registerJobExecutor, recoverJobsOnStartup, tickJobs } from "./jobs/runner.ts";
import { pollTriggers } from "./triggers/evaluator.ts";
import { onSchedulerTick, startScheduler } from "./schedules/runner.ts";
import {
  configureLanHttpsProxy,
  PORT,
} from "./security/gate.ts";
import { keyringStatus, setBrokerVaultStatus } from "./store/credentials.ts";
import type { KeyringStatus } from "./store/keyring/index.ts";
import { keepOnly } from "./pages/mail-store.ts";
import { noticeChange } from "./pages/noticed-changes.ts";
import { forgetDisconnected } from "./pages/shown-accounts.ts";
import { settleTiles } from "./tiles/settle.ts";
import { DATA_DIR, emit, flushBeforeExit, LOCAL_USER, subscribe, user } from "./store/db.ts";
import { privateDir, scrubLogMessage } from "./store/private.ts";
import "./tools/index.ts";

const HOST = "127.0.0.1";
const uid = LOCAL_USER;
const appName = brandCopy().name;

// Register model providers, external connectors, and code-backed plugins.
registerClaudeCodeProvider();
registerPiProviders();
registerLocalModelsProvider();
registerOwnServers();
registerComposioConnector();
registerDirectConnectors();
registerCustomMcpConnector();
registerBuiltInPlugins();

const app = createRuntimeApp();


// Startup hygiene and subsystem initialization.
privateDir(DATA_DIR);
clearRunFiles();

await initBrokerClient();
// The broker started this process and checked its sandbox; only it can say how that went.
setProcessIsolation(await getBrokerClient().call<ProcessIsolation>("runtime.isolation"));
// Subscribe BEFORE fetching initial proxy config so late boot-time Tailscale startup or
// IP/hostname recovery pushes never race with startup.
getBrokerClient().onHostEvent((event, payload) => {
  if (event === "permissions_changed") {
    announcePermission(payload?.permission as import("../shared/dispatch-permissions.ts").DispatchPermission | null,
      payload?.live as import("../shared/dispatch-permissions.ts").LivePermission | undefined);
  }
});
getBrokerClient().onLanProxyConfig((cfg) => configureLanHttpsProxy(cfg));
const lanProxy = await getBrokerClient().call<{ httpsPort: number; proxySecret: string; hostname: string } | null>("runtime.lanProxyConfig");
configureLanHttpsProxy(lanProxy);
const vaultStatus = await getBrokerClient().call<{ locked: boolean; keyring: KeyringStatus }>("vault.status");
setBrokerVaultStatus(vaultStatus);
if (user(uid).composioSignOutPending && !vaultStatus.locked) await signOutConnect();
if (user(uid).checkRetainedAccounts || user(uid).checkRetainedConnectors?.length) {
  const direct = vaultStatus.locked ? [] : await getBrokerClient().call<{ app: string }[]>("direct.listAccounts");
  const hosted = vaultStatus.locked ? undefined : await getBrokerClient().call<{ signedIn: boolean; stillSignedIn: boolean }>("composio.status");
  await recoverAccountPolicy(user(uid), { direct: direct.map(a => a.app), hosted: Boolean(hosted?.signedIn || hosted?.stillSignedIn), locked: vaultStatus.locked },
    () => getBrokerClient().call<void>("composio.signOut"));
}
// Mail that an earlier profile kept here is not this one's.
keepOnly(user(uid), user(uid).pages?.inbox ?? []);
// A page looks again at an account that was changed through the app, whoever changed it.
getBrokerClient().onAnswer(noticeChange);
// An account that was disconnected takes what a page read from it along.
subscribe(uid, event => { if (event.type === "connections") forgetDisconnected(uid); });
settleTiles(uid);
// The right-click menus of this computer name the skills that can be started now.
subscribe(uid, event => { if (event.type === "saved-skills" || event.type === "settings" || event.type === "reset") refreshFileMenus(); });
refreshFileMenus();
if (!vaultStatus.locked) {
  const apps = () => installedWebConnectors(user(uid).connections).map(c => c.app);
  const authoritative = await getBrokerClient().call<WebPolicyState>(
    "web.initialize", { apps: apps() });
  applyWebCommit(uid, { revision: 0, state: authoritative });
  subscribe(uid, event => {
    if (event.type === "connections") void getBrokerClient().call("web.protectConnectors", { apps: apps() }).catch(() => {});
  });
}
await Promise.all([
  loadOwnServers(),
  syncClaudeCodeLinkedFromBroker(),
  syncComposioStatusFromBroker(),
  syncDirectAccountsFromBroker(),
  notifyPluginsBrokerReady(),
]);
const dropped = dropUnsafeGrants(uid);
if (dropped.length) console.log(`[folders] removed ${dropped.length} unsafe shared folder grant(s) (whole home or system directories are not permitted).`);
reconcileFoldersWithBroker(uid, await restrictHostFolders(uid));
const isolation = processIsolation();
if (isolation.state !== "enforced") throw new Error("The runtime requires a verified OS sandbox.");
console.log(`[isolation] runtime sandbox active (${isolation.engine})`);

const sandbox = await probeSandbox();
const sandboxTag =
  sandbox.level === "os"
    ? `operating-system limits active (${sandbox.engine})`
    : "fail-closed (local folder tools disabled)";
console.log(`[sandbox] ${sandboxTag}: ${sandbox.detail}`);

const kr = keyringStatus();
console.log(`[vault] ${kr.backend}: ${kr.detail}`);

syncDirectConnections(uid);
if (connectSignedIn()) {
  syncConnect(uid, { discover: true }).catch((err) => console.warn("[connections]", scrubLogMessage(err)));
}
onConnectReady((userId, appId) => connectionChanged(userId, appId));
onSignInAttention((id) => {
  if (id === "composio") emit(uid, { type: "runtime", runtime: runtimeStatus() });
  else void listProviders().then((providers) => emit(uid, { type: "providers", providers }));
});
expireStaleMemories(uid);
settleMemorySearch(uid);
await bringNotesHome(uid);
if (!user(uid).settings.memorySearch) void checkNotesChangesAndReindex(uid);
tryWarmupLocalModel(user(uid).settings.defaultModel);
notifyPluginsStart(uid);
recoverToday(uid);
try {
  sweepDocks(uid);
} catch (err) {
  console.warn("[docks] could not remove unlisted files:", scrubLogMessage(err));
}
registerJobExecutor("chat", runPrivateDraft);
recoverJobsOnStartup(uid);
for (const run of user(uid).jobs?.occurrences ?? []) {
  if (run.state === "uncertain") {
    await recoverDelivery(uid, run.runId).catch(() => console.warn("[jobs] Submission receipt unavailable"));
  }
}
onSchedulerTick((userId) => {
  void checkNotesChangesAndReindex(userId, { minIntervalMs: 60_000 });
  void pollTriggers(userId);
  void tickJobs(userId).catch(() => console.warn("[jobs] Admission failed"));
});
startScheduler(uid);
onSignedIn((providerId) => {
  if (providerId !== "composio") return void adoptDefaultModel(providerId);
  emit(uid, { type: "runtime", runtime: runtimeStatus() });
  syncConnect(uid, { discover: true, force: true }).catch((err) => console.warn("[connections]", scrubLogMessage(err)));
});

// Production inherits only the private API listener. Development receives loopback sockets
// even in a private Linux network namespace. Missing descriptors stop startup.
const ipv6 = process.env[envName("IPV6_LISTENER")] === "1";
const createApiServer = () => createAdaptorServer({ fetch: app.fetch, serverOptions: { requestTimeout: MAX_UPLOAD_MS } });
if (ipv6) createApiServer().listen({ fd: 5 });
createApiServer().listen({ fd: 4 }, () => {
  console.log(`${appName} runtime listening on http://${HOST}:${PORT}${ipv6 ? ` and http://[::1]:${PORT}` : ""}`);

});

let runtimeShuttingDown = false;
const shutdownRuntime = () => {
  if (runtimeShuttingDown) return;
  runtimeShuttingDown = true;
  try {
    flushBeforeExit();
  } catch (err) {
    console.error("[store] failed to flush state on shutdown:", scrubLogMessage(err));
  }
  process.exit(0);
};
getBrokerClient().onShutdown(shutdownRuntime);
process.on("SIGINT", shutdownRuntime);
process.on("SIGTERM", shutdownRuntime);

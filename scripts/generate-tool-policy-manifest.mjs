// Generates or checks `formal/tool-policy-manifest.json`, capturing the security policy attributes of every static
// built-in, connector and plugin tool, and of the calls the app makes itself, deterministically. What it lists is
// compared with every tool the source defines, so neither can gain or lose one alone.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareEntryPoints, missingOwners, POLICY_OWNERS, toolRegistrations } from "./tool-entry-points.ts";
import { kernelDecisions, locateFunctions } from "./tool-kernel-decisions.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = path.join(ROOT, "formal/tool-policy-manifest.json");

function describeTool(spec, provider) {
  return {
    name: spec.name,
    provider,
    app: spec.app ?? null,
    pluginId: spec.pluginId ?? null,
    scheduledConnector: spec.scheduledConnector ?? null,
    hasScheduledScopes: typeof spec.scheduledScopes === "function",
    live: Boolean(spec.live),
    memory: Boolean(spec.memory),
    brokeredHttp: Boolean(spec.brokeredHttp),
    readsPrivateData: spec.readsPrivateData === undefined ? "default" : Boolean(spec.readsPrivateData),
    readsUntrustedExternal:
      spec.readsUntrustedExternal === undefined
        ? "default"
        : typeof spec.readsUntrustedExternal === "function"
          ? "dynamic"
          : Boolean(spec.readsUntrustedExternal),
    dismissesDesktopSession: Boolean(spec.dismissesDesktopSession),
    hasReview: typeof spec.review === "function",
    hasSources: typeof spec.sources === "function",
    hasAccountReads: typeof spec.accountReads === "function",
    recheckBeforeRun: Boolean(spec.recheckBeforeRun),
    hasDisclosurePayload: typeof spec.disclosurePayload === "function",
    hasOutboundDisclosure: typeof spec.outboundDisclosure === "function",
    targetReadsAccount: Boolean(spec.targetReadsAccount),
    hasDispatchPolicyKey: typeof spec.dispatchPolicyKey === "function",
    hasTargetIdentity: typeof spec.targetIdentity === "function",
    hasOnApprove: typeof spec.onApprove === "function",
    hasOnAlways: typeof spec.onAlways === "function",
  };
}

/** Providers whose tools are known only at runtime. Each file registers them in one place. */
const dynamicProviders = [
  {
    id: "custom-mcp",
    source: "server/connectors/mcp.ts",
    app: "mcp",
    scheduledConnector: "mcp",
    live: true,
    readsPrivateData: true,
    readsUntrustedExternal: true,
    hasReview: true,
  },
];

/** The tools that exist only while a chat runs, built without starting a guest or reaching a broker. */
async function runtimeTools(userId) {
  const [{ _setBrokerClientForTest }, { codeSession }, { ToolCatalog }, { TOOLS }, { telebeeInboundToolsFor }, { normalizeTelebeeInboundSettings }] = await Promise.all([
    import("../server/broker/client.ts"),
    import("../server/engine/code-session.ts"),
    import("../server/engine/tool-catalog.ts"),
    import("../server/tools/index.ts"),
    import("../plugins/telebee/inbound-tools.ts"),
    import("../shared/telebee.ts"),
  ]);
  const environment = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  const previous = _setBrokerClientForTest({ call: async () => true });
  let workspace;
  try {
    workspace = await codeSession({ stopSignal: new AbortController().signal, onStop: () => {} });
  } finally {
    _setBrokerClientForTest(previous);
    if (environment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = environment;
  }
  assert.ok(workspace, "run_code was not registered");
  const offered = new Map(TOOLS.map(spec => [spec.name, spec]));
  new ToolCatalog("").install(offered);
  const lookups = telebeeInboundToolsFor(userId, normalizeTelebeeInboundSettings({
    mode: "live-lookups",
    calendarAvailability: { enabled: true, accounts: [{ app: "google-calendar", accountId: "ca_calendar_primary" }], horizonDays: 7 },
    notes: { enabled: true, allowedPaths: ["Example.md"] },
  }, true));
  assert.ok(lookups.length, "No Telebee lookup tools were enumerated");
  return { code: workspace.tool, loader: offered.get("load_tools"), lookups };
}

/** The calls the app makes itself, each built by the code that sends it. No model can ask for one. */
async function internalCalls(userId, notesWrite) {
  const [{ user }, { RunMount }, { noteAppendSpec }, { TelegramChat }, { SlackDmChat }, { TelebeeInboundMonitor }] = await Promise.all([
    import("../server/store/db.ts"),
    import("../server/files/run-mount.ts"),
    import("../server/docks/note-append.ts"),
    import("../plugins/telegram/chat.ts"),
    import("../plugins/slack-channel/chat.ts"),
    import("../plugins/telebee/inbound-chat.ts"),
  ]);
  let commit;
  const mount = new RunMount({ state: user(userId), callAdapter: async spec => { commit = spec; return { isError: false, text: "" }; } });
  // No folder is shared here, and the call is only built, never sent.
  mount.location = name => ({ path: "/shared" + name, grant: { path: "/shared" } });
  await mount.commit("write", "/example.txt", { kind: "missing" }, new AbortController().signal, () => {}, undefined, Buffer.from("example"));
  assert.ok(commit, "files_commit was not registered");
  return [
    [commit, "local-files"],
    [noteAppendSpec(notesWrite, () => ""), "notes"],
    [new TelegramChat({ enrollment: "example", username: "example_bot", owner: 1 }, () => true, () => {}).reply("ticket", "Example"), "plugin:telegram"],
    [new SlackDmChat(userId).replySpec("example", "ticket", "Example"), "plugin:slack-channel"],
    [new TelebeeInboundMonitor(userId).replySpec("example", "call", "request", "ticket", "Example"), "plugin:telebee"],
  ];
}

async function collectManifest() {
  const tempDir = fs.mkdtempSync(path.join(tmpdir(), "unswitch-tool-manifest-"));
  const previousDataDir = process.env.UNSWITCH_DATA_DIR;
  process.env.UNSWITCH_DATA_DIR = tempDir;

  try {
    const [
      { LOCAL_USER, user },
      { TOOLS },
      { WEB_REQUEST, WEB_TOOLS },
      { FILE_TOOLS },
      { buildNotesTools },
      { buildScheduleTools },
      { buildDockTools },
      { buildTileTools },
      { buildScreenTools },
      { skillSave },
      { buildTodayTools, todayReportTool },
      { allDirectToolSpecs },
      { composioSpecs },
      { PLUGIN_IDS },
      { SERVER_PLUGINS },
      { telegramReadTools },
      { setHostCapabilities },
    ] = await Promise.all([
      import("../server/store/db.ts"),
      import("../server/tools/index.ts"),
      import("../server/tools/web.ts"),
      import("../server/files/tools.ts"),
      import("../server/notes/tools.ts"),
      import("../server/schedules/tools.ts"),
      import("../server/docks/tools.ts"),
      import("../server/tiles/tools.ts"),
      import("../server/screen/tools.ts"),
      import("../server/saved-skills/tools.ts"),
      import("../server/today/tools.ts"),
      import("../server/connectors/direct/index.ts"),
      import("../server/connectors/composio/index.ts"),
      import("../shared/capabilities.ts"),
      import("../plugins/index.ts"),
      import("../plugins/telegram/server.ts"),
      import("../plugins/fastforward/settings.ts"),
    ]);

    const entries = [];
    const internal = [];
    const reviews = new Map();
    const specs = new Map();
    const describe = (spec, provider, list = entries) => {
      const entry = describeTool(spec, provider);
      if (entry.hasReview) reviews.set(entry, spec.review);
      specs.set(entry, spec);
      list.push(entry);
    };
    const push = (specs, provider) => {
      for (const spec of specs) describe(spec, provider);
    };

    push(TOOLS, "built-in");
    push([...WEB_TOOLS, WEB_REQUEST], "web");
    push(FILE_TOOLS, "local-files");
    push(buildNotesTools(LOCAL_USER), "notes");
    push(buildScheduleTools(LOCAL_USER), "schedules");
    push(buildDockTools(), "canvas");
    push(buildTileTools(), "tiles");
    push(buildScreenTools(), "screen");
    push([skillSave], "saved-skills");
    push([...buildTodayTools(LOCAL_USER), todayReportTool(LOCAL_USER)], "today");

    for (const spec of allDirectToolSpecs()) {
      describe(spec, `direct:${spec.app ?? "unknown"}`);
    }

    // Seed synthetic ready connections in the disposable temp user state so transfer tools and file readers are enumerated.
    const state = user(LOCAL_USER);
    for (const app of ["gmail", "outlook", "onedrive", "google-drive"]) {
      const conn = state.connections.find((c) => c.app === app);
      assert.ok(conn, `No connection is registered for ${app}`);
      conn.state = "ready";
      conn.access = "ask";
      const id = "ca_" + app.replace("-", "_") + "_primary";
      conn.accounts = [{ id, composioId: id, label: "Example", status: "active", connectedAt: 1 }];
    }
    // The readers are offered only where Composio lets a call choose its account.
    const accountChoice = { type: "object", properties: { tools: { type: "array", items: { type: "object", properties: { account: { type: "string" } } } } } };
    const syntheticOffered = [
      "COMPOSIO_SEARCH_TOOLS",
      "COMPOSIO_GET_TOOL_SCHEMAS",
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      "COMPOSIO_MANAGE_CONNECTIONS",
      "COMPOSIO_WAIT_FOR_CONNECTIONS",
      "COMPOSIO_REMOTE_WORKBENCH",
    ].map((name) => ({ name, description: "", inputSchema: name === "COMPOSIO_MULTI_EXECUTE_TOOL" ? accountChoice : { type: "object", properties: {} } }));
    const stubCall = async () => ({ successful: false, error: "offline-manifest" });
    push(composioSpecs(LOCAL_USER, syntheticOffered, stubCall), "composio");

    for (const pluginId of PLUGIN_IDS) {
      const plugin = SERVER_PLUGINS[pluginId];
      if (!plugin.tools && pluginId !== "telegram") continue;
      const ctx = {
        userId: LOCAL_USER,
        locale: "en",
        getSetting: (key) => {
          if (pluginId === "podcast" && key === "quality") return "hyper";
          return undefined;
        },
        setSetting: () => {},
        notifyCatalogChanged: () => {},
      };
      // Computer Use exposes its tools only while the host allows the desktop.
      setHostCapabilities({ desktop: { enabled: true, fullControl: true, commitGate: true } });
      const specs = pluginId === "telegram" ? telegramReadTools("en") : plugin.tools(ctx);
      setHostCapabilities(undefined);
      assert.ok(specs.length > 0, `No tools were enumerated for plugin ${pluginId}`);
      for (const spec of specs) {
        const normalized = spec.pluginId ? spec : { ...spec, pluginId: plugin.manifest.id };
        describe(normalized, `plugin:${pluginId}`);
      }
    }

    const { code, loader, lookups } = await runtimeTools(LOCAL_USER);
    describe(code, "code");
    describe(loader, "catalog");
    push(lookups, "plugin:telebee");
    const notesWrite = [...specs.values()].find(spec => spec.name === "notes_write");
    for (const [spec, provider] of await internalCalls(LOCAL_USER, notesWrite)) describe(spec, provider, internal);

    // Which kernel decisions each review can reach. An empty list means the review is TypeScript only.
    const reached = kernelDecisions(ROOT, [...reviews.values()]);
    for (const [i, entry] of [...reviews.keys()].entries()) entry.reviewKernelDecisions = reached[i];

    for (const list of [entries, internal]) {
      list.sort((a, b) => a.name.localeCompare(b.name) || a.provider.localeCompare(b.provider));
      const names = new Set();
      for (const item of list) {
        assert.ok(!names.has(item.name), `Duplicate tool name in manifest: ${item.name}`);
        names.add(item.name);
      }
    }

    // The functions of each tool say which registration in the source it came from.
    const functions = [...specs].flatMap(([entry, spec]) => [spec.running, spec.run].map(fn => ({ entry, fn })));
    const places = locateFunctions(functions.map(({ fn }) => fn));
    const { problems, operations } = compareEntryPoints(ROOT, toolRegistrations(ROOT), [...specs.keys()].map(entry => ({
      name: entry.name, internal: internal.includes(entry), at: places.filter((_, i) => functions[i].entry === entry),
    })), dynamicProviders.map(({ source }) => source));
    for (const [list, owners] of [[entries, POLICY_OWNERS.tools], [internal, POLICY_OWNERS.internalCalls]]) {
      for (const entry of list) {
        if (list === internal) entry.brokerOperation = operations.get(entry.name) ?? null;
        if (Object.hasOwn(owners, entry.name)) entry.policyOwners = owners[entry.name];
        else if (list === internal) problems.push(`${entry.name} is an internal call without a policy owner. Add it to scripts/tool-entry-points.ts.`);
      }
      const listed = new Set(list.map(entry => entry.name));
      for (const name of Object.keys(owners)) if (!listed.has(name)) problems.push(`${name} has a policy owner, but it is not in the manifest.`);
      for (const owner of missingOwners(ROOT, [...new Set(Object.values(owners).flat())])) problems.push(`The policy owner ${owner} does not exist.`);
    }
    if (problems.length) throw new Error("The tool policy manifest does not match the source:\n- " + problems.join("\n- "));

    return {
      version: 3,
      toolCount: entries.length,
      dynamicProviders,
      internalCalls: internal,
      tools: entries,
    };
  } finally {
    if (previousDataDir === undefined) delete process.env.UNSWITCH_DATA_DIR;
    else process.env.UNSWITCH_DATA_DIR = previousDataDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

const isCheck = process.argv.includes("--check");
const isUpdate = process.argv.includes("--update");
if (!isCheck && !isUpdate) {
  throw new Error("Usage: generate-tool-policy-manifest.mjs --check | --update");
}

const manifest = await collectManifest();
const rendered = JSON.stringify(manifest, null, 2) + "\n";

if (isUpdate) {
  fs.writeFileSync(MANIFEST_PATH, rendered, "utf8");
  console.log(`Updated formal/tool-policy-manifest.json (${manifest.toolCount} tools, ${manifest.internalCalls.length} internal calls).`);
} else {
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error("Missing formal/tool-policy-manifest.json. Run: npm run update:tool-manifest");
  }
  const existing = fs.readFileSync(MANIFEST_PATH, "utf8");
  if (existing !== rendered) {
    throw new Error("Tool policy manifest drift detected in formal/tool-policy-manifest.json. Run: npm run update:tool-manifest");
  }
  console.log(`Tool policy manifest verified (${manifest.toolCount} tools, ${manifest.internalCalls.length} internal calls).`);
}

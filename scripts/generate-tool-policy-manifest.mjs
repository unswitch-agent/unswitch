// Generates or checks `formal/tool-policy-manifest.json`, capturing every static
// built-in, connector, and plugin tool's security policy attributes deterministically.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { kernelDecisions } from "./tool-kernel-decisions.ts";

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
      import("../server/today/tools.ts"),
      import("../server/connectors/direct/index.ts"),
      import("../server/connectors/composio/index.ts"),
      import("../shared/capabilities.ts"),
      import("../plugins/index.ts"),
      import("../plugins/telegram/server.ts"),
      import("../plugins/fastforward/settings.ts"),
    ]);

    const entries = [];
    const reviews = new Map();
    const describe = (spec, provider) => {
      const entry = describeTool(spec, provider);
      if (entry.hasReview) reviews.set(entry, spec.review);
      entries.push(entry);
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
    push([...buildTodayTools(LOCAL_USER), todayReportTool(LOCAL_USER)], "today");

    for (const spec of allDirectToolSpecs()) {
      describe(spec, `direct:${spec.app ?? "unknown"}`);
    }

    // Seed synthetic ready connections in the disposable temp user state so transfer tools are enumerated.
    const state = user(LOCAL_USER);
    for (const app of ["gmail", "onedrive", "google-drive"]) {
      const conn = state.connections.find((c) => c.app === app);
      if (conn) {
        conn.state = "ready";
        conn.access = "ask";
      }
    }
    const syntheticOffered = [
      "COMPOSIO_SEARCH_TOOLS",
      "COMPOSIO_GET_TOOL_SCHEMAS",
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      "COMPOSIO_MANAGE_CONNECTIONS",
      "COMPOSIO_WAIT_FOR_CONNECTIONS",
      "COMPOSIO_REMOTE_WORKBENCH",
    ].map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } }));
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

    // Which kernel decisions each review can reach. An empty list means the review is TypeScript only.
    const reached = kernelDecisions(ROOT, [...reviews.values()]);
    for (const [i, entry] of [...reviews.keys()].entries()) entry.reviewKernelDecisions = reached[i];

    entries.sort((a, b) => a.name.localeCompare(b.name) || a.provider.localeCompare(b.provider));
    const names = new Set();
    for (const item of entries) {
      assert.ok(!names.has(item.name), `Duplicate tool name in manifest: ${item.name}`);
      names.add(item.name);
    }

    return {
      version: 2,
      toolCount: entries.length,
      dynamicProviders: [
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
      ],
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
  console.log(`Updated formal/tool-policy-manifest.json (${manifest.toolCount} tools).`);
} else {
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error("Missing formal/tool-policy-manifest.json. Run: npm run update:tool-manifest");
  }
  const existing = fs.readFileSync(MANIFEST_PATH, "utf8");
  if (existing !== rendered) {
    throw new Error("Tool policy manifest drift detected in formal/tool-policy-manifest.json. Run: npm run update:tool-manifest");
  }
  console.log(`Tool policy manifest verified (${manifest.toolCount} tools).`);
}

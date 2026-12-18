import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { SERVER_PLUGINS } from "../plugins/index.ts";
import { isConnectorRequest } from "../server/broker/connector-requests.ts";
import { PLUGIN_READ_POLICIES, isLookupDisclosurePlugin } from "../shared/consent-registry.ts";
import { TOOLKIT } from "../server/connectors/composio/toolkits.ts";
import { pluginContextFor } from "../server/core/plugins.ts";
import type { ToolSpec } from "../server/core/tools.ts";
import { buildScheduleTools } from "../server/schedules/tools.ts";
import { LOCAL_USER } from "../server/store/db.ts";
import { seedConnections } from "../server/store/seed.ts";
import { TOOLS } from "../server/tools/index.ts";
import { WEB_REQUEST, WEB_TOOLS } from "../server/tools/web.ts";
import {
  ALL_SCHEDULE_DEFAULT_IDS,
  BUILT_IN_SCHEDULE_IDS,
  PLUGIN_CAPABILITY_META,
  PLUGIN_IDS,
  isScheduledCapabilityLocked,
} from "../shared/capabilities.ts";
import { SCHEDULE_DEFAULTS, scheduledConnectorEnabled } from "../shared/scheduled-connectors.ts";
import { APP_IDS, BUILT_IN_CONNECTOR_IDS, COMPOSIO_APP_IDS, DIRECT_APP_IDS } from "../shared/types.ts";

describe("Built-in connector, plugin, schedule default, and ToolSpec uniformity", () => {
  it("keeps APP_IDS, DIRECT_APP_IDS, COMPOSIO_APP_IDS, seedConnections(), and TOOLKIT aligned", () => {
    const directSet = new Set<string>(DIRECT_APP_IDS);
    const composioSet = new Set<string>(COMPOSIO_APP_IDS);
    for (const id of directSet) {
      assert.equal(composioSet.has(id), false, `App ${id} cannot be both direct and Composio`);
    }
    assert.deepEqual([...directSet, ...composioSet].sort(), [...APP_IDS].sort());

    const seeded = seedConnections();
    assert.deepEqual(
      seeded.map((c) => c.app).sort(),
      [...APP_IDS].sort(),
    );
    for (const conn of seeded) {
      assert.ok(conn.description.trim().length > 0, `Empty description for ${conn.app}`);
      assert.ok(conn.description.length <= 140, `Description over 140 chars for ${conn.app}: ${conn.description.length}`);
    }

    for (const app of COMPOSIO_APP_IDS) {
      const slug = TOOLKIT[app];
      assert.equal(typeof slug, "string", `Missing TOOLKIT slug for ${app}`);
      assert.ok(slug && slug.trim().length > 0, `Empty TOOLKIT slug for ${app}`);
    }
    for (const directApp of DIRECT_APP_IDS) {
      assert.equal(TOOLKIT[directApp], undefined, `Direct app ${directApp} must not be in Composio TOOLKIT`);
    }
  });

  it("keeps PLUGIN_IDS, SERVER_PLUGINS, client imports, manifests, and plugin disclosure/external metadata aligned", () => {
    assert.deepEqual(Object.keys(SERVER_PLUGINS).sort(), [...PLUGIN_IDS].sort());
    assert.deepEqual(Object.keys(PLUGIN_CAPABILITY_META).sort(), [...PLUGIN_IDS].sort());

    const clientPluginsSrc = fs.readFileSync(path.join(process.cwd(), "src/app/plugins.ts"), "utf8");
    const imports = [...clientPluginsSrc.matchAll(/^import\s+["'](@plugins\/[^"']+\/client)["']/gm)].map(match => match[1]);
    assert.deepEqual(imports.sort(), PLUGIN_IDS.map(id => `@plugins/${id}/client`).sort());
    for (const pluginId of PLUGIN_IDS) {
      assert.ok(
        fs.existsSync(path.join(process.cwd(), "plugins", pluginId, "manifest.ts")),
        `Missing manifest.ts for plugin ${pluginId}`,
      );
      assert.ok(
        fs.existsSync(path.join(process.cwd(), "plugins", pluginId, "locales/pt-BR.json")),
        `Missing locales/pt-BR.json for plugin ${pluginId}`,
      );
    }

    assert.equal(typeof SERVER_PLUGINS.podcast.disclosure?.isTrusted, "function");
    assert.equal(typeof SERVER_PLUGINS.podcast.disclosure?.applyTrust, "function");
    assert.equal(typeof SERVER_PLUGINS.standup.disclosure?.isTrusted, "function");
    assert.equal(typeof SERVER_PLUGINS.standup.disclosure?.applyTrust, "function");
    assert.equal(typeof SERVER_PLUGINS.music.disclosure?.isTrusted, "function");
    assert.equal(typeof SERVER_PLUGINS.music.disclosure?.applyTrust, "function");
    assert.equal(PLUGIN_CAPABILITY_META.garmin.externalDestination, true);
    assert.equal(PLUGIN_CAPABILITY_META.oura.externalDestination, true);
    assert.equal(PLUGIN_CAPABILITY_META.telegram.externalDestination, true);
    assert.equal(PLUGIN_CAPABILITY_META.telegram.modelDisclosureCategory, "tools");
  });

  it("does not register retired plugins, their permissions or their broker calls", () => {
    for (const id of ["signal", "uber"]) {
      for (const registry of [SERVER_PLUGINS, PLUGIN_READ_POLICIES, SCHEDULE_DEFAULTS]) {
        assert.equal(Object.hasOwn(registry, id), false);
      }
      assert.equal(isLookupDisclosurePlugin(id), false);
    }
    assert.equal(isConnectorRequest("http.signalRead", {}), false);
    assert.equal(isConnectorRequest("uber.call", {}), false);
    assert.equal(isConnectorRequest("telegram.poll", {}), true);
  });

  it("covers all schedule defaults and keeps interactive plugins locked off", () => {
    const expectedIds = [...APP_IDS, ...BUILT_IN_CONNECTOR_IDS, ...BUILT_IN_SCHEDULE_IDS];
    assert.deepEqual([...ALL_SCHEDULE_DEFAULT_IDS].sort(), expectedIds.sort());
    for (const id of expectedIds) {
      assert.equal(Object.hasOwn(SCHEDULE_DEFAULTS, id), true, `Missing SCHEDULE_DEFAULTS entry for ${id}`);
    }

    for (const id of ["desktop", "fastforward", "browser", "telegram"]) {
      assert.equal(isScheduledCapabilityLocked(id), true);
      assert.equal(scheduledConnectorEnabled({ [id]: true }, id), false);
    }
  });

  it("enforces retired ToolSpec.approval and explicit taint flags across built-in and plugin tools", () => {
    const assertNoLegacyApproval = (spec: ToolSpec) => {
      assert.equal(
        Object.getOwnPropertyDescriptor(spec, "approval"),
        undefined,
        `Tool ${spec.name} still carries retired approval property`,
      );
      assert.equal("approval" in spec, false, `Tool ${spec.name} must not expose "approval" property`);
    };

    const assertExplicitTaintFlags = (spec: ToolSpec) => {
      assert.equal(typeof spec.readsPrivateData, "boolean", `Tool ${spec.name} missing explicit readsPrivateData boolean`);
      assert.equal(
        typeof spec.readsUntrustedExternal,
        "boolean",
        `Tool ${spec.name} missing explicit readsUntrustedExternal boolean`,
      );
    };

    const coreSpecs: ToolSpec[] = [
      ...TOOLS,
      ...WEB_TOOLS,
      WEB_REQUEST,
      ...buildScheduleTools(LOCAL_USER),
    ];
    assert.ok(coreSpecs.length > 0);
    for (const spec of coreSpecs) {
      assertNoLegacyApproval(spec);
      assertExplicitTaintFlags(spec);
    }

    const pluginTools: ToolSpec[] = [
      ...(SERVER_PLUGINS.podcast.tools?.(pluginContextFor(LOCAL_USER, "podcast")) ?? []),
      ...(SERVER_PLUGINS.standup.tools?.(pluginContextFor(LOCAL_USER, "standup")) ?? []),
      ...(SERVER_PLUGINS.music.tools?.(pluginContextFor(LOCAL_USER, "music")) ?? []),
      ...(SERVER_PLUGINS.visuals.tools?.(pluginContextFor(LOCAL_USER, "visuals")) ?? []),
      ...(SERVER_PLUGINS.telegram.tools?.(pluginContextFor(LOCAL_USER, "telegram")) ?? []),
    ];
    assert.ok(pluginTools.length > 0);
    for (const spec of pluginTools) {
      assertNoLegacyApproval(spec);
      assertExplicitTaintFlags(spec);
    }
  });
});

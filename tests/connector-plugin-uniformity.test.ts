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
    const imports = [...clientPluginsSrc.matchAll(/^import\s+["'](@plugins\/[^"']+\/client)["']/gm),
      ...clientPluginsSrc.matchAll(/^loadPluginSettings\("([^"]+)", \(\) => import\("(@plugins\/\1\/client)"\)\);$/gm)].map(match => match.at(-1));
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
    assert.equal(typeof SERVER_PLUGINS.shop.disclosure?.isTrusted, "function");
    assert.equal(typeof SERVER_PLUGINS.shop.disclosure?.applyTrust, "function");
    assert.equal(PLUGIN_CAPABILITY_META.shop.externalDestination, true);
    assert.equal(PLUGIN_CAPABILITY_META.shop.modelDisclosureCategory, "tools");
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

    const pluginTools = PLUGIN_IDS.flatMap(id => SERVER_PLUGINS[id].tools?.(pluginContextFor(LOCAL_USER, id)) ?? []);
    assert.ok(pluginTools.length > 0);
    for (const spec of pluginTools) {
      assertNoLegacyApproval(spec);
      assertExplicitTaintFlags(spec);
    }
  });
});

// A new plugin needs a tested owner for each kind of reusable choice. Session
// and one-time tools must not silently acquire a cross-chat account policy.
it("every plugin has an explicit permission owner and each saved choice is scoped and revocable", async t => {
  const { registerBuiltInPlugins } = await import("../plugins/index.ts");
  const { SHOP_TARGET, setShopDisclosurePolicy } = await import("../plugins/shop/settings.ts");
  const { resetUser } = await import("../server/store/db.ts");
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const { commitPluginSettings } = await import("../server/core/plugins.ts");
  const { setPluginReadPolicy, pluginReadPolicy, reviewPluginRead } = await import("../server/connectors/plugin-consent.ts");
  const { reviewHealthRead, setHealthReadPolicies } = await import("../server/connectors/health-consent.ts");
  const { HEALTH_PROVIDERS } = await import("../shared/types/connections.ts");
  const { LOOKUP_DISCLOSURE_PLUGINS } = await import("../shared/consent-registry.ts");
  const uid = LOCAL_USER;
  const state = resetUser(uid);
  const broker = startTestBroker();
  t.after(broker.close);
  registerBuiltInPlugins();
  await broker.vault.writeSecret("elevenlabs", "fixture-audio-credential");
  const covered: string[] = [];
  const scopes = Object.keys(PLUGIN_READ_POLICIES);
  assert.deepEqual([...scopes, ...HEALTH_PROVIDERS].sort(), [...LOOKUP_DISCLOSURE_PLUGINS].sort());
  for (const id of PLUGIN_IDS) {
    const plugin = SERVER_PLUGINS[id];
    state.pluginSettings[id] = { enrollment: "fixture", readSince: 10, quality: "hyper" };
    state.enabledExtensions[id] = true;
    if (id === "garmin" || id === "oura" || id === "openbudget" || id === "telegram" || id === "telebee") {
      const ctx = { userId: uid, chatId: "first", chatTitle: "Fixture", projectId: null, memoryAllowed: false, scheduled: false };
      if (id === "garmin" || id === "oura") {
        const review = () => reviewHealthRead(id, id, ctx);
        assert.equal(review().outcome, "ask", id);
        setHealthReadPolicies(uid, id, { readPolicy: "allow" });
        for (const chatId of ["first", "second"]) {
          ctx.chatId = chatId;
          assert.equal(review().outcome, "allow", id);
        }
        setHealthReadPolicies(uid, id, { readPolicy: "chat" });
        assert.equal(review().outcome, "ask", id);
      } else {
        for (const key of PLUGIN_READ_POLICIES[id]) {
          const review = (): ReturnType<typeof reviewPluginRead> => reviewPluginRead(ctx, id, { title: "Read", fields: [] }, key);
          assert.equal(review().outcome, "ask", id);
          setPluginReadPolicy(uid, id, "allow", key);
          for (const chatId of ["first", "second"]) {
            ctx.chatId = chatId;
            assert.equal(review().outcome, "allow", id);
          }
          for (const other of PLUGIN_READ_POLICIES[id]) {
            if (other !== key) assert.equal(pluginReadPolicy(uid, id, other), "each");
          }
          setPluginReadPolicy(uid, id, "each", key);
          assert.equal(review().outcome, "ask", id);
        }
      }
    } else if (id === "music" || id === "standup" || id === "podcast" || id === "shop") {
      const hooks = plugin.disclosure!;
      const target = id === "shop" ? SHOP_TARGET : "elevenlabs:" + broker.vault.credentialIdentity("elevenlabs");
      assert.equal(hooks.isTrusted(state, target), false, id);
      await hooks.applyTrust(uid, target, () => true);
      assert.equal(hooks.isTrusted(state, target), true, id);
      assert.equal(hooks.isTrusted(state, "another-target"), false, id);
      if (id === "shop") setShopDisclosurePolicy(uid, "ask");
      else {
        const clear = { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined };
        commitPluginSettings(uid, id, clear, clear);
      }
      assert.equal(hooks.isTrusted(state, target), false, id);
    } else {
      const dedicated: Record<typeof id, boolean> = { browser: true, fastforward: true, "slack-channel": true, visuals: false };
      assert.ok(Object.hasOwn(dedicated, id), "Missing permission coverage for " + id);
      assert.equal(PLUGIN_CAPABILITY_META[id].lockedOffScheduled, dedicated[id], id);
      assert.equal(plugin.disclosure, undefined, id);
      assert.equal(isLookupDisclosurePlugin(id), false, id);
      assert.equal(Object.hasOwn(PLUGIN_READ_POLICIES, id), false, id);
    }
    covered.push(id);
  }
  assert.deepEqual(covered, [...PLUGIN_IDS]);
});

it("exhaustive trust graph for independent outbound plugin owners", async t => {
  const { DISCLOSURE_TRUST_OWNERS, LOOKUP_DISCLOSURE_PLUGINS } = await import("../shared/consent-registry.ts");
  const { SHOP_TARGET, setShopDisclosurePolicy } = await import("../plugins/shop/settings.ts");
  const { resetUser, user, _reloadFromDiskForTest } = await import("../server/store/db.ts");
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const { commitPluginSettings } = await import("../server/core/plugins.ts");
  const uid = LOCAL_USER;
  const state = resetUser(uid);
  const broker = startTestBroker();
  t.after(broker.close);
  await broker.vault.writeSecret("elevenlabs", "fixture-audio-credential");
  const owners = ["music", "podcast", "shop", "standup"] as const;
  assert.deepEqual(PLUGIN_IDS.filter(id => SERVER_PLUGINS[id].disclosure).sort(), owners);
  assert.deepEqual(Object.keys(DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints).sort(),
    [...LOOKUP_DISCLOSURE_PLUGINS, ...owners].sort());
  for (const id of owners) {
    state.enabledExtensions[id] = true;
    state.pluginSettings[id] = { quality: "hyper" };
  }
  const target = (id: typeof owners[number]) =>
    id === "shop" ? SHOP_TARGET : "elevenlabs:" + broker.vault.credentialIdentity("elevenlabs");
  const set = async (id: typeof owners[number], allow: boolean) => {
    if (allow) await SERVER_PLUGINS[id].disclosure!.applyTrust(uid, target(id), () => true);
    else if (id === "shop") setShopDisclosurePolicy(uid, "ask");
    else {
      const clear = { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined };
      commitPluginSettings(uid, id, clear, clear);
    }
  };
  let edges = 0;
  for (let mask = 0; mask < 2 ** owners.length; mask++) {
    for (const [i, id] of owners.entries()) await set(id, !!(mask & (1 << i)));
    for (const [i, id] of owners.entries()) {
      for (const value of [true, false]) {
        const next = value ? mask | (1 << i) : mask & ~(1 << i);
        await set(id, value);
        _reloadFromDiskForTest();
        for (const [j, other] of owners.entries()) {
          const hooks = SERVER_PLUGINS[other].disclosure!;
          const trace = JSON.stringify({ mask, id, value, other });
          assert.equal(hooks.isTrusted(user(uid), target(other)), !!(next & (1 << j)), trace);
          assert.equal(hooks.isTrusted(user(uid), "other-target"), false, trace);
        }
        edges++;
        if (mask !== next) await set(id, !value);
      }
    }
  }
  assert.equal(edges, 128);
  t.diagnostic("16 joint plugin states, 128 edits, 1024 target checks after reload");
});

// Automated doc-invariant checks preventing security & architecture docs from drifting behind code (Phase 9).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { en } from "../src/locales/en.ts";
import { SERVER_PLUGINS } from "../plugins/index.ts";
import { DESKTOP_GRANT_CLASSES } from "../server/broker/desktop-authority.ts";
import { GEMINI_LIVE_MODEL } from "../server/broker/gemini-live-protocol.ts";
import { LIVE_DELEGATE_MODEL } from "../server/desktop/live-models.ts";
import { ENV_FILE_SETTING_SUFFIXES } from "../server/env.ts";
import { KEEP_KEYS_CLEAR_CREDENTIAL_PREFIXES, KEEP_KEYS_RESET_BLOBS } from "../server/store/vault-paths.ts";
import { BUILT_IN_SCHEDULE_IDS, PLUGIN_IDS, type BuiltInScheduleId, type PluginId } from "../shared/capabilities.ts";
import { BUILT_IN_CONNECTOR_IDS, type BuiltInConnectorId } from "../shared/types.ts";

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("Documentation & architecture invariants (Phase 9)", () => {
  it("keeps server/env.ts allowlist in exact 1:1 parity with .env.example", () => {
    const example = read(".env.example");
    const documented = new Set<string>();
    for (const match of example.matchAll(/^#\s*(UNSWITCH_[A-Z0-9_]+)=/gm)) {
      documented.add(match[1]);
    }
    const allowed = new Set(ENV_FILE_SETTING_SUFFIXES.map((s) => `UNSWITCH_${s}`));
    assert.deepEqual(
      [...documented].sort(),
      [...allowed].sort(),
      ".env.example settings must match server/env.ts ENV_FILE_SETTING_SUFFIXES exactly",
    );
    // Regression check for F293: default voice language follows app locale (pt for pt-BR, else en), not "auto".
    assert.ok(
      !/default:\s*"auto"/i.test(example),
      ".env.example must not claim UNSWITCH_VOICE_LANGUAGE defaults to auto",
    );
  });

  it("documents every ApprovedSpawn kind in SECURITY.md Section 0 with accurate module paths", () => {
    const spawnPolicy = read("server/broker/spawn-policy.ts");
    const typeBlock = spawnPolicy.match(/export type ApprovedSpawn\s*=([\s\S]*?)\n    \};/);
    assert.ok(typeBlock, "Could not locate ApprovedSpawn union in server/broker/spawn-policy.ts");
    const kinds = [...typeBlock[1].matchAll(/kind:\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.equal(kinds.length, 8, `Expected 8 ApprovedSpawn kinds, got ${kinds.length}: ${kinds.join(", ")}`);

    const security = read("SECURITY.md");
    const tableSection = security.split("```mermaid")[0];
    const kindToTableMarker: Record<string, RegExp> = {
      "native-observer": /native-observer.*wrapObserverCommand/i,
      "run-guest": /Gondolin host controller, daemon and QEMU/i,
      "document-worker": /Document Renderer Worker.*server\/documents\/worker\.mjs/i,
      "file-worker": /File & Notes Worker.*server\/files\/worker\.mjs/i,
      "stdio-mcp": /Custom stdio MCP servers.*stdio-mcp/i,
      "claude-code": /Claude Code subscription CLI/i,
      "ml-worker": /Voice & Memory ML Workers.*server\/voice\/worker\.mjs.*server\/memory\/index-worker\.mjs/i,
      "computer-use": /Computer Use.*server\/broker\/desktop-authority\.ts/i,
    };
    for (const kind of kinds) {
      const pattern = kindToTableMarker[kind];
      assert.ok(pattern, `ApprovedSpawn kind "${kind}" is missing a SECURITY.md table mapping in doc-invariants.test.ts`);
      assert.match(tableSection, pattern, `SECURITY.md Section 0 table must accurately document ApprovedSpawn kind "${kind}"`);
    }
    // Regression checks for F295 / F242: stale paths removed from Section 0 table.
    assert.ok(!tableSection.includes("plugins/fastforward/core/agent-desktop.ts"), "Section 0 must cite desktop-authority.ts, not agent-desktop.ts");
    assert.ok(!tableSection.includes("server/workers/runtime.mjs"), "Section 0 ML row must cite voice/worker.mjs and memory/index-worker.mjs");
  });

  it("documents broker-private/ authoritative stores in both SECURITY.md and docs/architecture.md", () => {
    const security = read("SECURITY.md");
    const arch = read("docs/architecture.md");
    for (const doc of [
      { name: "SECURITY.md", text: security },
      { name: "docs/architecture.md", text: arch },
    ]) {
      assert.ok(doc.text.includes("broker-private/vault.enc"), `${doc.name} must document broker-private/vault.enc`);
      assert.ok(doc.text.includes("broker-private/permissions.json"), `${doc.name} must document broker-private/permissions.json`);
    }
    // Regression for F299: architecture.md must not claim state.json stores authoritative shared folder grants.
    const stateBullet = arch.match(/- `state\.json`[^\n]+/)?.[0] ?? "";
    assert.ok(!/shared folder grants/i.test(stateBullet), "docs/architecture.md state.json bullet must not list shared folder grants");
    assert.ok(security.includes("child-work/claude-config"), "SECURITY.md must list child-work/claude-config in plaintext-at-rest disclosure");
  });

  it("documents every DesktopAuthority grant class in SECURITY.md", () => {
    const security = read("SECURITY.md");
    const cuSection = security.slice(security.indexOf("### 6. Opt-In Desktop"));
    assert.ok(cuSection.length > 0);
    for (const cls of DESKTOP_GRANT_CLASSES) {
      assert.ok(
        cuSection.includes("`" + cls + "`"),
        `SECURITY.md Section 6 must document Computer Use grant class \`${cls}\` (F101)`,
      );
    }
  });

  it("documents experimental Live Desktop separately from local dictation and ordinary Computer Use", () => {
    const security = read("SECURITY.md").split("#### Experimental Live Desktop")[1]?.split("\n### ")[0];
    assert.ok(security, "Missing Live Desktop security boundary");
    for (const id of [GEMINI_LIVE_MODEL.replace(/^models\//, ""), LIVE_DELEGATE_MODEL.id]) {
      assert.ok(security.includes(`\`${id}\``), `Live Desktop security section must name ${id}`);
    }
    for (const path of ["README.md", "plugins/fastforward/README.md"]) {
      const doc = read(path);
      assert.ok(doc.includes("docs/memory-and-voice.md#live-desktop"), `${path} must link to the Live sharing guide`);
      assert.doesNotMatch(doc, /nothing watches your screen continuously/i);
    }
    const guide = read("docs/memory-and-voice.md").split("## Live Desktop\n")[1];
    assert.ok(guide, "Missing Live Desktop guide");
    for (const text of [security, guide]) {
      assert.match(text, /unlabeled buttons/i);
      assert.match(text, /initiating tab|tab that started Live/i);
      assert.match(text, /removing or replacing/i);
      assert.match(text, /four seconds/i);
      for (const term of [/macOS/, /Google/, /mic(rophone)? audio/i, /off-screen/i, /indicator/i, /Esc/, /Always trust/i]) {
        assert.match(text, term);
      }
    }
  });

  it("documents every broker loopback listener site in SECURITY.md", () => {
    const security = read("SECURITY.md");
    const brokerDir = join(ROOT, "server/broker");
    const listenerFiles = readdirSync(brokerDir)
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => /\.\s*listen\s*\(|listenFor(?:Loopback)?SignIn|openSignInPort|onReachablePort/.test(read(`server/broker/${f}`)))
      .sort();
    assert.deepEqual(
      listenerFiles,
      ["claude-egress.ts", "composio.ts", "dropbox.ts", "google-calendar.ts", "lan-https.ts", "listeners.ts", "microsoft-mail.ts", "openbudget.ts", "openrouter-sign-in.ts", "sign-in-listener.ts", "telebee.ts", "trusted-ui.ts"],
      `Unexpected broker listener module list (${listenerFiles.join(", ")}) — update SECURITY.md and this invariant test`,
    );
    assert.ok(security.includes("server/broker/trusted-ui.ts"), "Document the production browser origin and private socket");
    assert.ok(security.includes("server/broker/claude-egress.ts"), "SECURITY.md must document per-turn Claude gateway listener");
    assert.ok(security.includes("server/broker/composio.ts"), "SECURITY.md must document transient Composio OAuth callback listener");
    assert.ok(security.includes("server/broker/dropbox.ts"), "Document the Dropbox callback listener");
    assert.ok(security.includes("server/broker/google-calendar.ts"), "Document the Google Calendar callback listener");
    assert.ok(security.includes("server/broker/microsoft-mail.ts"), "Document the Microsoft mail callback listener");
    assert.ok(security.includes("server/broker/openbudget.ts"), "SECURITY.md must document transient OpenBudget OAuth callback listener");
    assert.ok(security.includes("server/broker/openrouter-sign-in.ts"), "Document the OpenRouter callback listener");
    assert.ok(security.includes("server/broker/sign-in-listener.ts"), "Document where sign-in callbacks are opened");
    assert.ok(security.includes("server/broker/telebee.ts"), "SECURITY.md must document transient Telebee OAuth callback listener");
    assert.ok(security.includes("server/broker/lan-https.ts"), "SECURITY.md must document broker LAN HTTPS proxy listener");
    assert.ok(security.includes("127.0.0.1:1455"), "SECURITY.md must document transient OpenAI ChatGPT OAuth loopback callback");
    assert.ok(security.includes("127.0.0.1") && security.includes("::1"), "SECURITY.md must document dual-stack loopback listeners");
    assert.ok(!security.includes("There is no listening socket, no socket file and no token, so no other process"), "SECURITY.md must scope the no-listener invariant to the RPC channel");
  });

  it("keeps CLI reset-data --keep-keys aligned with the shared keep-keys policy in vault-paths.ts (F282)", () => {
    const resetScript = read("scripts/reset-data.ts");
    assert.ok(resetScript.includes("clearKeepKeysState()"), "scripts/reset-data.ts must use EncryptedVaultStore.clearKeepKeysState()");
    assert.ok(KEEP_KEYS_RESET_BLOBS.includes("composio:oauth"));
    assert.ok(KEEP_KEYS_RESET_BLOBS.includes("openbudget:oauth"));
    assert.ok(KEEP_KEYS_RESET_BLOBS.includes("telegram:bot"));
    assert.ok(KEEP_KEYS_RESET_BLOBS.includes("telebee:auth"));
    assert.ok(KEEP_KEYS_RESET_BLOBS.includes("telebee:inbound-state"));
    assert.ok(KEEP_KEYS_RESET_BLOBS.includes("direct:accounts"));
    assert.ok(KEEP_KEYS_CLEAR_CREDENTIAL_PREFIXES.includes("mcp:"));
    assert.ok(KEEP_KEYS_CLEAR_CREDENTIAL_PREFIXES.includes("mcp_endpoint:"));
  });

  it("keeps README and server/README accurate about dual-stack loopback and web-permissions.ts (F300, F301)", () => {
    const readme = read("README.md");
    const serverReadme = read("server/README.md");
    assert.ok(readme.includes("127.0.0.1 and ::1"), "README.md must mention 127.0.0.1 and ::1");
    assert.ok(serverReadme.includes("127.0.0.1") && serverReadme.includes("::1"), "server/README.md must mention 127.0.0.1 and ::1");
    assert.ok(
      /broker-committed web policy.*web-permissions\.ts/i.test(serverReadme),
      "server/README.md must document web-permissions.ts accurately",
    );
    const version = JSON.parse(read("package.json")).version;
    const { published, source } = JSON.parse(read("packaging/installer-pins.json"));
    for (const script of ["install.sh", "install.ps1"]) {
      const block = readme.split(`<!-- BEGIN verified ${script} -->`)[1].split(`<!-- END verified ${script} -->`)[0];
      const hash = createHash("sha256").update(read(script)).digest("hex");
      const unix = script === "install.sh";
      assert.equal(source[script], hash, "verify the local installer against its source digest");
      const expected = published?.version === version ? published[script] : hash;
      assert.match(expected, /^[0-9a-f]{64}$/);
      assert.ok(block.includes(unix ? "tag=v" + version : "$tag = 'v" + version + "'"));
      assert.ok(block.includes(unix ? "expected_sh=" + expected : "$expectedPs1 = '" + expected + "'"), "pin the tagged download");
      assert.ok(block.includes("https://github.com/unswitch-agent/unswitch/releases/download/$tag/" + script));
      const verification = block.indexOf(unix ? '= "$expected_sh"' : "-ne $expectedPs1");
      const execution = block.indexOf(unix ? 'sh "$dir/install.sh" --version' : "& $file -Version");
      assert.ok(verification >= 0 && execution > verification, `verify ${script} before running it`);
      assert.doesNotMatch(block, /\bgh\b|GH_TOKEN|GITHUB_TOKEN/);
    }
    assert.doesNotMatch(readme, /raw\.githubusercontent\.com\/unswitch-agent\/unswitch\/main\/install\.(sh|ps1)/);
    assert.ok(
      readme.includes("--local-repo") && readme.includes("-LocalRepo"),
      "README.md must document local-repo install options for both installers",
    );
    assert.ok(
      readme.includes("/Applications/Unswitch.app") &&
        readme.includes("unswitch uninstall") &&
        readme.includes("unswitch uninstall --purge-data"),
      "README.md must document /Applications/Unswitch.app and unswitch uninstall commands",
    );
    assert.ok(
      !readme.includes("unswitch.com/install.sh") && !readme.includes("unswitch.com/install.ps1"),
      "README.md must not host install scripts under unswitch.com",
    );
  });

  it("keeps skills/unswitch-guide synchronized with settings sections, plugins, scheduled defaults, Desktop Full Control, and voice fallback notices", () => {
    const guideSkill = read("skills/unswitch-guide/SKILL.md");
    const settingsMap = read("skills/unswitch-guide/references/settings-map.md");
    const permissionsGuide = read("skills/unswitch-guide/references/permissions-and-schedules.md");
    const guidePtBr = JSON.parse(read("skills/unswitch-guide/locales/pt-BR.json")) as Record<string, unknown>;

    // 1. SettingsPage SECTIONS parity with settings-map.md
    const settingsPage = read("src/features/settings/SettingsPage.tsx");
    const sectionsBlock = settingsPage.match(/const SECTIONS[\s\S]*?=\s*\[([\s\S]*?)\];/);
    assert.ok(sectionsBlock, "Could not locate SECTIONS array in src/features/settings/SettingsPage.tsx");
    const sectionIds = [...sectionsBlock[1].matchAll(/id:\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(sectionIds.length >= 9, `Expected >= 9 settings sections, got ${sectionIds.length}`);
    const sectionDocs: Record<string, RegExp> = {
      model: /\*\*Model\*\*/,
      personality: /\*\*Personality\*\*/,
      today: /\*\*Today\*\*/,
      notifications: /\*\*Notifications\*\*/,
      notes: /\*\*Notes & To-Dos\*\*/,
      voice: /\*\*Voice\*\*/,
      appearance: /\*\*Appearance\*\*/,
      computer: /\*\*This computer\*\*/,
      browser: /\*\*Browser\*\*/,
      privacy: /\*\*Privacy and security\*\*/,
      help: /\*\*Help\*\*/,
      experimental: /\*\*Experimental\*\*/,
      advanced: /\*\*Advanced\*\*/,
    };
    for (const id of sectionIds) {
      const pattern = sectionDocs[id];
      assert.ok(pattern, `Missing settingsMap coverage matcher for SettingsPage section "${id}"`);
      assert.match(settingsMap, pattern, `skills/unswitch-guide/references/settings-map.md must document section "${id}"`);
    }

    // 2. Every PLUGIN_IDS & SERVER_PLUGINS entry documented in permissions-and-schedules.md
    assert.deepEqual(Object.keys(SERVER_PLUGINS).sort(), [...PLUGIN_IDS].sort());
    const pluginGuideMatchers: Record<PluginId, RegExp> = {
      podcast: /Podcast/i,
      standup: /Standup Comedy/i,
      music: /Music Generator/i,
      visuals: /Diagram|Visual/i,
      fastforward: /Computer Use & Fast-Forward/,
      browser: /Hosted Browser/,
      garmin: /Garmin Connect/,
      oura: /Oura Ring/,
      openbudget: /OpenBudget/,
      telegram: /Telegram/,
      "slack-channel": /Slack DM/,
      telebee: /Telebee/,
      shop: /Shop/,
      "next-clicks": /Next-click hints/,
      "hosted-apps": /\*\*Apps\*\*/,
    };
    for (const pluginId of PLUGIN_IDS) {
      assert.match(
        permissionsGuide,
        pluginGuideMatchers[pluginId],
        `permissions-and-schedules.md must document built-in plugin "${pluginId}"`,
      );
    }

    // 3. Scheduled capability defaults (BUILT_IN_CONNECTOR_IDS & BUILT_IN_SCHEDULE_IDS) documented
    const connectorMatchers: Record<BuiltInConnectorId, RegExp> = {
      web_search: /Web search/,
      web_fetch: /Website reading/,
    };
    for (const connId of BUILT_IN_CONNECTOR_IDS) {
      assert.match(permissionsGuide, connectorMatchers[connId], `Must document scheduled default for ${connId}`);
    }
    const scheduleMatchers: Record<BuiltInScheduleId, RegExp> = {
      web_request: /HTTP requests/,
      "local-files": /Shared folders|Local files/i,
      notes: /Notes/,
      documents: /Documents|Files/i,
      skills: /Skills/,
      memory: /Memory/,
      run_code: /Code|Workspace|Terminal/i,
      composio: new RegExp(en["schedules.connector.composio"]),
      garmin: /Garmin/,
      oura: /Oura/,
      openbudget: /OpenBudget/,
      telegram: /Telegram/,
      "slack-channel": /Slack DM/,
      telebee: /Telebee/,
      shop: /Shop/,
      podcast: /Podcast/i,
      standup: /Standup Comedy/i,
      music: /Music Generator/i,
      visuals: /Diagram|Visual/i,
      schedules: /Manage schedules/,
      desktop: /Computer Use/,
      browser: /Hosted Browser/,
    };
    for (const schedId of BUILT_IN_SCHEDULE_IDS) {
      assert.match(
        permissionsGuide,
        scheduleMatchers[schedId],
        `permissions-and-schedules.md must cover scheduled default "${schedId}"`,
      );
    }

    for (const key of ["connections.access.askDefault", "connections.access.write", "connections.exceptions",
      "sensitive.addRecipient", "sensitive.reset", "mcp.blocked", "connections.chatReads", "fastforward.commitGateTitle"] as const) {
      assert.ok(permissionsGuide.includes(en[key]), "Missing permission label in guide: " + key);
    }

    // 4. Desktop Full Control & ElevenLabs fallback notices documented
    assert.ok(settingsMap.includes("Full desktop control"), "settings-map.md must mention Full desktop control");
    assert.ok(settingsMap.includes("Controle total da área de trabalho"), "settings-map.md must include pt-BR Full desktop control label");
    assert.ok(permissionsGuide.includes("Full desktop control"), "permissions-and-schedules.md must mention Full desktop control revocation");
    assert.ok(guideSkill.includes("Local voice · Privacy"), "SKILL.md must document Local voice · Privacy fallback");
    assert.ok(guideSkill.includes("Local voice · Key unavailable"), "SKILL.md must document Local voice · Key unavailable fallback");
    assert.ok(guideSkill.includes("Local voice · Unverified reply"), "SKILL.md must document Local voice · Unverified reply fallback");
    assert.equal(typeof guidePtBr.about, "string");
    assert.ok(Array.isArray(guidePtBr.does) && guidePtBr.does.length > 0);
  });
});

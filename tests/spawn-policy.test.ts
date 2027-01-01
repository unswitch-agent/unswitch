// The broker decides what it starts. These cases are requests a compromised runtime could send.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { realTarget } from "../server/files/paths.ts";
import { claudeMacPath } from "../server/broker/spawner.ts";
import { claudeCommand } from "../server/broker/claude-invocation.ts";
import { sanitizeSpawnProfile, SpawnRefusedError, type SpawnPolicyContext } from "../server/broker/spawn-policy.ts";

const root = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "usw-spawn-policy-")));
const dataDir = path.join(root, "data");
const shared = path.join(root, "shared");
for (const dir of [dataDir, path.join(dataDir, "run", "turn-1"), path.join(dataDir, "models"), path.join(dataDir, "memory-index"), shared]) fs.mkdirSync(dir, { recursive: true });
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));

const ctx: SpawnPolicyContext = {
  dataDir,
  env: { PATH: "/usr/bin:/bin", HTTPS_PROXY: "https://fixture:synthetic@proxy.invalid", HOME: root, UNSWITCH_PORT: "8787", UNSWITCH_WEB_PORT: "5173", ANTHROPIC_API_KEY: "sk-secret", UNSWITCH_MASTER_KEY: "f".repeat(64), LD_PRELOAD: "/tmp/evil.so" },
  denied: () => [dataDir, path.join(root, ".ssh")],
  findClaude: () => "/opt/real/claude",
  findAgentDesktop: (override) => override ?? "/opt/real/agent-desktop",
};
const refused = (request: unknown, pattern?: RegExp) =>
  assert.throws(() => sanitizeSpawnProfile(request, ctx), (err: unknown) => err instanceof SpawnRefusedError && (!pattern || pattern.test(err.message)));
const noSecrets = (env: Record<string, string>) => {
  for (const key of ["ANTHROPIC_API_KEY", "UNSWITCH_MASTER_KEY", "LD_PRELOAD", "HTTPS_PROXY"]) assert.equal(key in env, false, `${key} must not reach a child`);
};

describe("broker spawn policy", () => {
  it("refuses anything that is not one of the five kinds", () => {
    refused(null);
    refused("claude-code");
    refused({ kind: "shell", command: "/bin/sh" });
    refused({ kind: "runtime" });
  });

  it("starts Claude Code only as the binary the broker found, in the app's folders, with the broker's environment", () => {
    const out = sanitizeSpawnProfile(
      {
        kind: "claude-code",
        binaryPath: "/tmp/evil",
        invocation: { action: "status" },
        args: ["--print"],
        workDir: "/",
        runDir: path.join(dataDir, "run", "turn-1"),
        mcpPort: 8787,
        sandboxed: false,
        env: { ANTHROPIC_API_KEY: "x", LD_PRELOAD: "/tmp/evil.so", MCP_TOOL_TIMEOUT: "90000", PATH: "/tmp/evil-bin" },
      },
      ctx,
    );
    assert.equal(out.kind, "claude-code");
    if (out.kind !== "claude-code") return;
    assert.equal(out.binaryPath, "/opt/real/claude");
    assert.equal(out.workDir, path.join(dataDir, "child-work", "claude"));
    assert.deepEqual(out.invocation, { action: "status" });
    assert.equal("args" in out, false);
    assert.equal(out.env.PATH, "/usr/bin:/bin", "the request cannot replace PATH");
    assert.equal(out.env.MCP_TOOL_TIMEOUT, "3600000");
    assert.equal(out.env.CLAUDE_CODE_TMPDIR, path.join(dataDir, "child-work", "claude-tmp"));
    noSecrets(out.env);
    assert.equal("sandboxed" in out, false);

    refused({ kind: "claude-code", args: ["--version"] }, /operation/);
    refused({ kind: "claude-code", invocation: { action: "turn", model: "sonnet", system: "", session: "bad" } }, /session/);
    assert.throws(() => sanitizeSpawnProfile({ kind: "claude-code", args: [] }, { ...ctx, findClaude: () => undefined }), SpawnRefusedError);
  });

  it("keeps the private Claude profile on file storage without reading or writing the Mac Keychain", () => {
    const turn = fs.mkdtempSync(path.join(dataDir, "turn-"));
    const command = path.join(turn, "security");
    assert.equal(claudeMacPath(turn, "/usr/bin"), turn + path.delimiter + "/usr/bin");
    assert.equal(fs.readFileSync(command, "utf8"), "#!/bin/sh\nexit 44\n");
    if (process.platform !== "win32") assert.equal(fs.statSync(command).mode & 0o777, 0o500);
    assert.throws(() => claudeMacPath(turn), /EEXIST/);
    assert.throws(() => claudeMacPath(turn + path.delimiter + "other"), /directory/);
  });

  it("limits Claude setup to a fixed prompt and the selected model without tools or a session", () => {
    const invocation = { action: "verify", model: "sonnet", system: "untrusted", tools: ["untrusted"], session: "untrusted" };
    const profile = sanitizeSpawnProfile({ kind: "claude-code", invocation }, ctx);
    assert.equal(profile.kind, "claude-code");
    assert.deepEqual(profile.invocation, { action: "verify", model: "sonnet" });
    const { args, mcp } = claudeCommand(profile.invocation, root, 8787);
    assert.equal(args.at(-1), "Reply with the single word: ready");
    assert.ok(args.includes("--no-session-persistence"));
    assert.equal(args[args.indexOf("--tools") + 1], "");
    assert.equal(mcp, '{"mcpServers":{}}');
    refused({ kind: "claude-code", invocation: { ...invocation, model: "other" } }, /model/);
  });

  it("opens to the file helper only folders that could be shared, with its own worker and deny list", () => {
    // Non-probe grants must refuse probe: true so a compromised runtime cannot disable worker JS checks on real folders.
    refused(
      { kind: "file-worker", grants: [{ path: shared, mode: "write" }], configJson: JSON.stringify({ probe: true }), strict: true },
      /self-test/i,
    );
    const probeDir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-probe-")));
    try {
      refused({ kind: "file-worker", grants: [{ path: probeDir, mode: "write" }], configJson: JSON.stringify({ probe: true }) }, /self-test/i);
      const out = sanitizeSpawnProfile(
        { kind: "file-worker", grants: [{ path: probeDir, mode: "write" }], workerPath: "/tmp/evil.mjs", configJson: JSON.stringify({ grants: [{ path: "/", mode: "write" }], denied: [], probe: false }), strict: true, denied: [] },
        ctx,
      );
      assert.equal(out.kind, "file-worker");
      if (out.kind !== "file-worker") return;
      assert.ok(out.workerPath.endsWith(path.join("server", "files", "worker.mjs")));
      assert.deepEqual(out.denied, [dataDir, path.join(root, ".ssh")], "an empty deny list in the request is not used");
      const config = JSON.parse(out.configJson) as { grants: unknown; denied: unknown; probe?: unknown };
      assert.deepEqual(config.grants, [{ path: probeDir, mode: "write" }], "the helper's own settings are rebuilt from what was checked");
      assert.deepEqual(config.denied, out.denied);
      assert.equal("probe" in config, false);
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true });
    }

    const home = realTarget(os.homedir());
    const systemBad = process.platform === "win32"
      ? ["C:\\", "C:\\Windows", "C:\\Program Files", path.join(home, "AppData")]
      : ["/", "/usr/bin", "/etc"];
    for (const bad of [home, path.join(home, ".ssh"), path.join(home, "Library"), ...systemBad]) {
      refused({ kind: "file-worker", grants: [{ path: bad, mode: "read" }], strict: true }, /will not open|form the broker/);
    }
    // Folders that hold programs or the settings programs read: a file helper writing there would
    // be replacing something that runs later, outside any sandbox.
    for (const bad of [".local/bin", ".local", ".nvm", ".config", ".config/fish", ".cargo/bin", "bin", "go/bin"]) {
      refused({ kind: "file-worker", grants: [{ path: path.join(home, bad), mode: "write" }], strict: true }, /will not open/);
    }
    refused({ kind: "file-worker", grants: [{ path: "relative/path", mode: "read" }] });
    refused({ kind: "file-worker", grants: [{ path: shared, mode: "admin" }] });
    refused({ kind: "file-worker", grants: "all" });
  });

  it("starts only the app's own model workers, in the app's own model folders", () => {
    const voice = path.resolve("server/voice/worker.mjs");
    const memory = path.resolve("server/memory/index-worker.mjs");
    const models = path.join(dataDir, "models");
    const out = sanitizeSpawnProfile({ kind: "ml-worker", workerPath: memory, configJson: JSON.stringify({ model: "m", cacheDir: "/", offline: false }), cacheDir: models, extraWriteDirs: [path.join(dataDir, "memory-index")], env: { ANTHROPIC_API_KEY: "x" } }, ctx);
    assert.equal(out.kind, "ml-worker");
    if (out.kind !== "ml-worker") return;
    assert.deepEqual(
      JSON.parse(out.configJson),
      {
        cacheDir: models,
        indexDir: path.join(dataDir, "memory-index"),
        model: "Xenova/multilingual-e5-small",
        dtype: "q8",
        pooling: "mean",
        threshold: 0.1,
        engine: "sqlite-vec-v2",
      },
      "the worker's model, dtype, and folder are broker-pinned",
    );
    noSecrets(out.env);
    const supertonic = sanitizeSpawnProfile({ kind: "ml-worker", workerPath: path.resolve("server/voice/supertonic-worker.mjs"), configJson: JSON.stringify({ model: "m", cacheDir: "/", extra: 1 }), cacheDir: models }, ctx);
    assert.equal(supertonic.kind, "ml-worker");
    if (supertonic.kind === "ml-worker") assert.deepEqual(JSON.parse(supertonic.configJson), { cacheDir: models, model: "Supertone/supertonic-3" });
    const clicks = sanitizeSpawnProfile({ kind: "ml-worker", workerPath: path.resolve("plugins/next-clicks/model-worker.mjs"), configJson: JSON.stringify({ model: "m", cacheDir: "/", extra: 1 }), cacheDir: models }, ctx);
    assert.equal(clicks.kind, "ml-worker");
    if (clicks.kind === "ml-worker") assert.deepEqual(JSON.parse(clicks.configJson), { cacheDir: models });

    refused({ kind: "ml-worker", workerPath: voice, configJson: "{}", cacheDir: models, offline: false }, /offline confinement/);
    refused({ kind: "ml-worker", workerPath: "/tmp/evil.mjs", configJson: "{}", cacheDir: models, offline: true }, /own voice and memory/);
    refused({ kind: "ml-worker", workerPath: voice, configJson: "{}", cacheDir: os.homedir(), offline: true }, /model folder/);
    refused({ kind: "ml-worker", workerPath: voice, configJson: "{}", cacheDir: models, offline: true, extraWriteDirs: [path.join(dataDir, "memory-index")] }, /own folder/);
    refused({ kind: "ml-worker", workerPath: memory, configJson: "{}", cacheDir: models, offline: true, extraWriteDirs: [path.join(os.homedir(), "Library", "LaunchAgents")] }, /own folder/);
    refused({ kind: "ml-worker", workerPath: memory, configJson: "{}", cacheDir: models, offline: true, extraWriteDirs: [dataDir] }, /own folder/);
  });

  it("runs agent-desktop only from where the broker finds it", () => {
    const out = sanitizeSpawnProfile({ kind: "computer-use", binaryPath: "/tmp/evil", args: ["list-windows"], agentDesktopHome: "/", env: { AGENT_DESKTOP_HOME: "/", AGENT_DESKTOP_SESSION: "chat_1", PATH: "/tmp/evil-bin", LD_PRELOAD: "x" } }, ctx);
    assert.equal(out.kind, "computer-use");
    if (out.kind !== "computer-use") return;
    assert.equal(out.binaryPath, "/opt/real/agent-desktop");
    assert.equal(out.agentDesktopHome, path.join(dataDir, "child-work", "agent-desktop"));
    assert.equal(out.env.AGENT_DESKTOP_HOME, path.join(dataDir, "child-work", "agent-desktop"));
    assert.equal(out.env.AGENT_DESKTOP_SESSION, "chat_1");
    assert.notEqual(out.env.PATH, "/tmp/evil-bin");
    noSecrets(out.env);
    const custom = sanitizeSpawnProfile({ kind: "computer-use", args: ["version"] }, { ...ctx, env: { ...ctx.env, UNSWITCH_AGENT_DESKTOP_PATH: "/custom/agent-desktop" } });
    assert.equal(custom.kind === "computer-use" && custom.binaryPath, "/custom/agent-desktop", "a custom location is the broker's own setting");
    assert.throws(() => sanitizeSpawnProfile({ kind: "computer-use", args: [] }, { ...ctx, findAgentDesktop: () => null }), /UNSWITCH_AGENT_DESKTOP_PATH/);
  });

  it("builds an MCP server's environment itself and never lets a request open the app's ports or load code", () => {
    const out = sanitizeSpawnProfile(
      { kind: "stdio-mcp", serverId: "mcp_1", command: "npx", args: ["-y", "server"], baseEnv: { ANTHROPIC_API_KEY: "x", LD_PRELOAD: "/tmp/evil.so", PATH: "/tmp/evil-bin" }, blockedLoopbackPorts: [], allowNetwork: true },
      ctx,
    );
    assert.equal(out.kind, "stdio-mcp");
    if (out.kind !== "stdio-mcp") return;
    assert.deepEqual(out, { kind: "stdio-mcp", serverId: "mcp_1", command: "npx", args: ["-y", "server"] });
    refused({ kind: "stdio-mcp", command: "-invalid", args: [] });
    refused({ kind: "stdio-mcp", command: "npx", overrideEnv: {} }, /destination-bound/);
    refused({ kind: "stdio-mcp", command: "npx", overrideEnv: { API_TOKEN: "synthetic" } }, /destination-bound/);
    assert.equal("allowNetwork" in out, false, "stdio-mcp profiles never carry an allowNetwork escape hatch");
    assert.equal("overrideEnv" in out, false, "stdio-mcp approved profiles never carry overrideEnv");

    for (const key of ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "ld_library_path"]) {
      refused({ kind: "stdio-mcp", command: "npx", args: [], overrideEnv: { [key]: "x" } }, /destination-bound/);
    }
    refused({ kind: "stdio-mcp", command: "", args: [] });
    refused({ kind: "stdio-mcp", command: "a\nb", args: [] });
    refused({ kind: "stdio-mcp", command: "npx", args: Array.from({ length: 41 }, () => "x") });
  });
});

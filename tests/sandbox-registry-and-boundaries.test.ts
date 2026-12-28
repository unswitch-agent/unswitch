import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { observerBinary } from "../server/desktop/mac-helper-binary.ts";
import { PRODUCTION_SECURE_HEADERS } from "../shared/security-headers.ts";
import * as sandbox from "../server/security/process-sandbox.ts";

const REPO_ROOT = process.cwd();

function canRunLiveSandbox(): boolean {
  if (process.platform === "darwin") {
    const p = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "pipe" });
    if (p.status !== 0 && process.env.CI) {
      assert.fail(`Live macOS Seatbelt must work on darwin CI (F327): ${p.stderr?.toString("utf8")}`);
    }
    return p.status === 0;
  }
  if (process.platform === "linux") {
    const p = spawnSync("bwrap", ["--ro-bind", "/", "/", "/bin/true"], { stdio: "pipe" });
    if (p.status !== 0 && process.env.CI) {
      assert.fail(`Live Linux bwrap must work on linux CI (F327): ${p.stderr?.toString("utf8")}`);
    }
    return p.status === 0;
  }
  return false;
}

/** Collects static ESM import specifiers from a TS/JS/MJS file (resolving relative paths under REPO_ROOT). */
function resolveLocalImports(entryRel: string): Set<string> {
  const visited = new Set<string>();
  const queue = [path.resolve(REPO_ROOT, entryRel)];
  const importRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g;
  while (queue.length) {
    const cur = queue.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    let src: string;
    try {
      src = readFileSync(cur, "utf8");
    } catch {
      continue;
    }
    // Strip `import type ...` lines since type-only imports are erased at runtime.
    const runtimeSrc = src.replace(/(?:^|\n)\s*import\s+type\s+[^\n]+/g, "");
    for (const m of runtimeSrc.matchAll(importRe)) {
      const spec = m[1] ?? m[2];
      if (!spec || !spec.startsWith(".")) continue;
      const base = path.resolve(path.dirname(cur), spec);
      const candidates = [base, `${base}.ts`, `${base}.mjs`, `${base}.js`, path.join(base, "index.ts"), path.join(base, "index.mjs")];
      for (const c of candidates) {
        try {
          if (statSync(c).isFile()) {
            if (!visited.has(c)) queue.push(c);
            break;
          }
        } catch {
          // try next candidate
        }
      }
    }
  }
  return new Set([...visited].map((p) => path.relative(REPO_ROOT, p).replace(/\\/g, "/")));
}

/** Extracts the `-p <profile>` argument from a macOS `sandbox-exec` wrapped spawn. */
function macProfileFromWrapped(wrapped: sandbox.WrappedSpawn): string {
  assert.equal(wrapped.engine, "macos-seatbelt");
  const idx = wrapped.args.indexOf("-p");
  assert.ok(idx >= 0 && typeof wrapped.args[idx + 1] === "string", "expected -p <profile> in macOS sandbox-exec args");
  return wrapped.args[idx + 1];
}

describe("Harness 4: Sandbox wrapper registry, rule order, guest bwrap parity, live Claude/runtime confinement, CSP & import boundaries", () => {
  it("F268: every exported wrap*Command refuses unsupported platforms and every macOS profile passes R7 Seatbelt conformance (including reviewer, observer & guest-monitor)", (t) => {
    // 1. Reflective completeness: every exported wrap*Command symbol in process-sandbox.ts must be covered!
    const exportedWrappers = Object.keys(sandbox)
      .filter((k) => /^wrap[A-Z].*Command$/.test(k) && typeof (sandbox as Record<string, unknown>)[k] === "function")
      .sort();

    const dir = mkdtempSync(join(tmpdir(), "unswitch-f268-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const work = join(dir, "work");
    const runDir = join(dir, "run");
    const reviewerBin = join(dir, "reviewer");
    const modelFile = join(dir, "model.gguf");
    const sockDir = join(dir, "llm-sock");
    mkdirSync(work, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    mkdirSync(sockDir, { recursive: true });
    writeFileSync(reviewerBin, "bin");
    writeFileSync(modelFile, "weights");

    const invocations: Record<string, () => sandbox.WrappedSpawn> = {
      wrapBrowserBuildCommand: () =>
        sandbox.wrapBrowserBuildCommand(path.resolve("server/guest/browser-image-assembler.mjs"), [], {}, {
          workDir: work,
          baseBundleDir: dir,
          mke2fsPath: "/usr/sbin/mke2fs",
          debugfsPath: "/usr/sbin/debugfs",
          lz4Path: "/usr/bin/lz4",
          dataDir: dir,
        }),
      wrapClaudeCodeCommand: () =>
        sandbox.wrapClaudeCodeCommand([], {}, {
          binaryPath: "/usr/bin/true",
          workDir: work,
          runDir,
          dataDir: dir,
          gatewayPort: 41234,
        }),
      wrapComputerUseCommand: () =>
        sandbox.wrapComputerUseCommand("/usr/bin/true", [], {}, {
          dataDir: dir,
          agentDesktopHome: join(dir, "ad"),
          tmpDir: join(dir, "ad-tmp"),
        }),
      wrapDesktopInputCommand: () =>
        sandbox.wrapDesktopInputCommand("/usr/bin/true", [], {}, { dataDir: dir }),
      wrapCalendarCommand: () => sandbox.wrapCalendarCommand("/usr/bin/true"),
      wrapDisclosureReviewerCommand: () =>
        sandbox.wrapDisclosureReviewerCommand(join(dir, "reviewer"), join(dir, "model.gguf")),
      wrapEgressWorkerCommand: () =>
        sandbox.wrapEgressWorkerCommand(path.resolve("server/egress/http-worker.mjs"), { dataDir: dir }),
      wrapGuestCommand: () =>
        sandbox.wrapGuestCommand(join(dir, "bundle"), "/usr/bin/qemu", work, true, dir),
      wrapLocalLlmCommand: () =>
        sandbox.wrapLocalLlmCommand(reviewerBin, ["--model", modelFile], {}, { weightsPath: modelFile, socketDir: sockDir, dataDir: dir }),
      wrapMlWorkerCommand: () =>
        sandbox.wrapMlWorkerCommand("{}", {}, { workerPath: join(dir, "worker.mjs"), dataDir: dir }),
      wrapObserverCommand: () =>
        sandbox.wrapObserverCommand("/usr/bin/true", [], {}, { dataDir: dir, observerFeatures: { screen: true, typing: false, clipboard: false, desktop: false } }),
      wrapRuntimeCommand: () =>
        sandbox.wrapRuntimeCommand("/usr/bin/node", ["server.js"], {}, { dataDir: dir }),
    };

    assert.deepEqual(
      Object.keys(invocations).sort(),
      exportedWrappers,
      "Every exported wrap*Command in process-sandbox.ts must appear in the F268 refusal table",
    );

    // Force an unsupported platform so every wrapper must hit withoutEngine and throw.
    const origPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
    try {
      for (const [name, invoke] of Object.entries(invocations)) {
        assert.throws(invoke, /sandbox|isolation|supported|macOS|Linux/i, `${name} must fail closed on unsupported platform`);
      }
    } finally {
      Object.defineProperty(process, "platform", origPlatform);
    }

    // 2. AGENTS.md R7 Seatbelt conformance across ALL macOS profiles — including inline disclosure-reviewer, observer, and guest monitor!
    const macProfiles: [string, string][] = [
      ["runtime", sandbox.buildRuntimeMacProfile({ dataDir: dir })],
      ["claude-code", sandbox.buildClaudeCodeMacProfile({ binaryPath: "/usr/bin/true", workDir: work, runDir, dataDir: dir, gatewayPort: 41234 })],
      ["ml-worker", sandbox.buildMlWorkerMacProfile({ workerPath: join(dir, "worker.mjs"), dataDir: dir })],
      ["egress-worker", sandbox.buildEgressWorkerMacProfile(path.resolve("server/egress/http-worker.mjs"), { dataDir: dir })],
      ["computer-use", sandbox.buildComputerUseMacProfile({ dataDir: dir, binaryPath: "/usr/bin/true" })],
      ["desktop-input", sandbox.buildDesktopInputMacProfile({ dataDir: dir, binaryPath: "/usr/bin/true" })],
      ["calendar", sandbox.buildCalendarMacProfile("/usr/bin/true", dir)],
      ["guest-controller", sandbox.buildGuestMacProfile(join(dir, "bundle"), "/usr/bin/qemu", work, false, dir)],
      ["guest-monitor", sandbox.buildGuestMacProfile(join(dir, "bundle"), "/usr/bin/qemu", work, true, dir)],
      ["browser-build", sandbox.buildBrowserBuildMacProfile({
        workDir: work,
        baseBundleDir: dir,
        mke2fsPath: "/usr/sbin/mke2fs",
        debugfsPath: "/usr/sbin/debugfs",
        lz4Path: "/usr/bin/lz4",
        dataDir: dir,
      })],
    ];
    if (process.platform === "darwin") {
      macProfiles.push(
        ["disclosure-reviewer", macProfileFromWrapped(sandbox.wrapDisclosureReviewerCommand(join(dir, "reviewer"), join(dir, "model.gguf")))],
        ["local-llm", macProfileFromWrapped(sandbox.wrapLocalLlmCommand(reviewerBin, ["--model", modelFile], {}, { weightsPath: modelFile, socketDir: sockDir, dataDir: dir }))],
        ["observer", macProfileFromWrapped(sandbox.wrapObserverCommand("/usr/bin/true", [], {}, { dataDir: dir, observerFeatures: { screen: true, typing: false, clipboard: false, desktop: false } }))],
      );
    }

    for (const [name, profile] of macProfiles) {
      assert.match(profile, /\(deny (?:default|file-write\*)\)/, `${name}: must default-deny writes`);
      assert.match(profile, /\(deny signal\)/, `${name}: must deny arbitrary process signals`);
      assert.match(profile, /\(allow signal \(target self\)/, `${name}: must allow self-signal`);
      assert.match(profile, /Keychains|keychains|\[kK\]\[eE\]\[yY\]\[cC\]\[hH\]\[aA\]\[iI\]\[nN\]|\(deny default\)/, `${name}: must block Keychain access`);
    }
  });

  it("F267: Seatbelt network rule-order allows no unexpected network rule after the last (deny network*) and Linux runtime bwrap unshares network", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-f267-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // 1. Runtime profile: after the last `(deny network*)`, ONLY explicitly bounded inbound localhost port is permitted.
    const runtimeMac = sandbox.buildRuntimeMacProfile({ dataDir: dir });
    const lastDenyIdx = runtimeMac.lastIndexOf("(deny network*)");
    assert.ok(lastDenyIdx > 0, "runtime macOS profile must contain (deny network*)");
    const tail = runtimeMac.slice(lastDenyIdx + "(deny network*)".length);
    const networkAllowsAfterDeny = [...tail.matchAll(/\(allow network[^\n]*/g)].map((m) => m[0]);
    for (const rule of networkAllowsAfterDeny) {
      assert.match(
        rule,
        /^\(allow network-(?:bind|inbound) \(local (?:ip|tcp) "localhost:8787"\)\)$/,
        `unexpected network allow after (deny network*) in runtime profile: ${rule}`,
      );
    }
    assert.equal(tail.includes("(allow network-outbound"), false, "runtime profile must never allow network-outbound after (deny network*)");

    // 2. Egress worker, ML worker & computer-use must have ZERO `(allow network` after `(deny network*)`.
    for (const [label, profile] of [
      ["egress-worker", sandbox.buildEgressWorkerMacProfile(path.resolve("server/egress/http-worker.mjs"), { dataDir: dir })],
      ["ml-worker", sandbox.buildMlWorkerMacProfile({ workerPath: join(dir, "w.mjs"), dataDir: dir })],
      ["computer-use", sandbox.buildComputerUseMacProfile({ dataDir: dir, binaryPath: "/usr/bin/true" })],
      ["calendar", sandbox.buildCalendarMacProfile("/usr/bin/true", dir)],
    ] as const) {
      const idx = profile.lastIndexOf("(deny network*)");
      const checkTail = idx >= 0 ? profile.slice(idx + "(deny network*)".length) : profile;
      assert.equal(checkTail.includes("(allow network"), false, `${label}: must not allow network after deny`);
    }
    // Guest controller, monitor & local-llm may ONLY allow unix-socket under their private work directory.
    const guestWork = join(dir, "w");
    const localSockDir = join(dir, "llm-f267-sock");
    const localDummyBin = join(dir, "llm-f267-bin");
    const localDummyWeights = join(dir, "llm-f267-weights");
    mkdirSync(localSockDir, { recursive: true });
    writeFileSync(localDummyBin, "bin");
    writeFileSync(localDummyWeights, "weights");
    const localProfileEntries: [string, string, string][] =
      process.platform === "darwin"
        ? [
            [
              "local-llm",
              (() => {
                const w = sandbox.wrapLocalLlmCommand(localDummyBin, [], {}, { weightsPath: localDummyWeights, socketDir: localSockDir, dataDir: dir });
                assert.equal(w.engine, "macos-seatbelt");
                return w.args[w.args.indexOf("-p") + 1];
              })(),
              realpathSync(localSockDir),
            ],
            [
              "computer-use-with-home",
              sandbox.buildComputerUseMacProfile({ dataDir: dir, agentDesktopHome: join(dir, "ad"), binaryPath: "/usr/bin/true" }),
              `/private/tmp/agent-desktop-${process.getuid!()}`,
            ],
          ]
        : [];
    for (const [label, profile, allowedRoot] of [
      ["guest-controller", sandbox.buildGuestMacProfile(join(dir, "b"), "/usr/bin/qemu", guestWork, false, dir), guestWork],
      ["guest-monitor", sandbox.buildGuestMacProfile(join(dir, "b"), "/usr/bin/qemu", guestWork, true, dir), guestWork],
      ...localProfileEntries,
    ] as const) {
      const idx = profile.lastIndexOf("(deny network*)");
      const checkTail = idx >= 0 ? profile.slice(idx + "(deny network*)".length) : profile;
      for (const m of checkTail.matchAll(/\(allow network[^\n]*/g)) {
        const rule = m[0];
        const escapedRoot = allowedRoot.replace(/\\/g, "\\\\");
        const okUnix =
          label === "computer-use-with-home"
            ? rule.includes("unix-socket") && (rule.includes(allowedRoot) || rule.includes(escapedRoot)) && !rule.includes(" ip ") && !rule.includes(" tcp ") && !rule.includes(" udp ")
            : (rule.includes("unix-socket") && !rule.includes(" ip ") && !rule.includes(" tcp ") && !rule.includes(" udp ")) ||
              (rule.includes("network-bind") && (rule.includes(allowedRoot) || rule.includes(escapedRoot)));
        assert.ok(okUnix, `${label}: unexpected network rule: ${rule}`);
      }
    }

    // 3. Linux runtime bwrap args must include `--unshare-all` and omit `--share-net`.
    const runtimeBwrap = sandbox.buildRuntimeBwrapArgs("/usr/bin/node", ["server.js"], {}, { dataDir: dir });
    assert.ok(runtimeBwrap.includes("--unshare-all"), "runtime bwrap must pass --unshare-all");
    assert.equal(runtimeBwrap.includes("--share-net"), false, "runtime bwrap must NOT pass --share-net");
  });

  it("gives a graphics card only to the local model program made for it", () => {
    const opts = { env: { LANG: "C" }, weightsReal: "/models/m.gguf", socketDirReal: "/tmp/usw-llm-1" };
    const binds = (args: string[], flag: string) => args.flatMap((arg, i) => (arg === flag ? [`${args[i + 1]} ${args[i + 2]}`] : []));
    const setenv = (args: string[]) => Object.fromEntries(args.flatMap((arg, i) => (arg === "--setenv" ? [[args[i + 1], args[i + 2]]] : [])));

    const ordinary = sandbox.buildLocalLlmBwrapArgs("/app/build/llama-server", ["-m", "/models/m.gguf"], opts);
    assert.deepEqual(binds(ordinary, "--dev-bind"), []);
    assert.deepEqual(ordinary.slice(ordinary.lastIndexOf("--")), ["--", "/llama-server", "-m", "/models/m.gguf"]);
    assert.equal(setenv(ordinary).LD_LIBRARY_PATH, undefined);

    for (const cardDevices of [["/dev/dxg"], ["/dev/nvidia0", "/dev/nvidia1", "/dev/nvidiactl", "/dev/nvidia-uvm"]]) {
      const card = sandbox.buildLocalLlmBwrapArgs("/app/build/cuda/llama-server", ["--list-devices"], { ...opts, cardDevices });
      assert.deepEqual(binds(card, "--dev-bind"), cardDevices.map((device) => `${device} ${device}`));
      assert.ok(binds(card, "--ro-bind").includes("/app/build/cuda /cuda"));
      assert.deepEqual(binds(card, "--bind"), ["/tmp/usw-llm-1 /tmp/usw-llm-1"], "only the socket folder can be written to");
      assert.deepEqual(card.slice(card.lastIndexOf("--")), ["--", "/cuda/llama-server", "--list-devices"]);
      assert.equal(setenv(card).LD_LIBRARY_PATH, "/cuda:/usr/lib/wsl/lib");
      assert.ok(card.includes("--unshare-all") && card.includes("--clearenv") && !card.includes("--share-net"));
    }
  });

  it("F248/F18: buildGuestBwrapArgs enforces namespaces, ro-binds, monitor-only /dev/kvm, stripped env, and matches wsl-controller parity", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-f248-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bundle = join(dir, "bundle");
    const qemu = join(dir, "qemu");
    const work = join(dir, "work");
    mkdirSync(bundle, { recursive: true });
    mkdirSync(qemu, { recursive: true });
    mkdirSync(work, { recursive: true });

    const existingPaths = new Set([
      "/usr/lib", "/lib", "/usr/bin/openssl", "/usr/bin/node",
      bundle, path.join(bundle, "gondolind"), path.join(bundle, "image"),
      qemu, "/dev/kvm",
    ]);
    const controllerArgs = sandbox.buildGuestBwrapArgs(bundle, qemu, work, false, { nodePath: "/usr/bin/node", existingPaths });
    const monitorArgs = sandbox.buildGuestBwrapArgs(bundle, qemu, work, true, { nodePath: "/usr/bin/node", existingPaths });

    for (const [label, args] of [["controller", controllerArgs], ["monitor", monitorArgs]] as const) {
      for (const flag of ["--die-with-parent", "--new-session", "--unshare-all", "--clearenv", "--proc", "--dev", "--tmpfs"]) {
        assert.ok(args.includes(flag), `${label} guest bwrap must include ${flag}`);
      }
      assert.equal(args.includes("--share-net"), false, `${label} guest bwrap must never share host network`);
      const workIdx = args.indexOf(work);
      assert.ok(workIdx > 0 && args[workIdx - 1] === "--bind", `${label}: work dir must be --bind`);
      assert.equal(args.includes(dir), false, `${label}: parent dataDir must not be bound`);
    }

    // Controller gets bundle read-only and NEVER gets qemu or /dev/kvm; monitor gets qemu, gondolind, image read-only & /dev/kvm --dev-bind.
    const ctrlBundleIdx = controllerArgs.indexOf(bundle);
    assert.ok(ctrlBundleIdx > 0 && controllerArgs[ctrlBundleIdx - 1] === "--ro-bind", "controller: bundle must be --ro-bind");
    assert.equal(
      controllerArgs.some((v, i) => v === qemu && controllerArgs[i - 1] === "--ro-bind"),
      false,
      "controller must never mount qemu",
    );
    assert.equal(controllerArgs.includes("/dev/kvm"), false, "controller must never receive /dev/kvm");

    const monQemuIdx = monitorArgs.indexOf(qemu);
    assert.ok(monQemuIdx > 0 && monitorArgs[monQemuIdx - 1] === "--ro-bind", "monitor: qemu must be --ro-bind");
    const monImageIdx = monitorArgs.indexOf(path.join(bundle, "image"));
    assert.ok(monImageIdx > 0 && monitorArgs[monImageIdx - 1] === "--ro-bind", "monitor: bundle/image must be --ro-bind");
    const kvmIdx = monitorArgs.indexOf("/dev/kvm");
    assert.ok(kvmIdx > 0 && monitorArgs[kvmIdx - 1] === "--dev-bind", "monitor receives /dev/kvm via --dev-bind");

    // Parity with packaging/windows/wsl-controller (`F18`).
    const wslController = readFileSync(join(REPO_ROOT, "packaging/windows/wsl-controller"), "utf8");
    assert.match(wslController, /\/usr\/local\/libexec\/unswitch-verify-bundle\.mjs/, "wsl-controller must invoke shared verify-bundle.mjs");
    for (const flag of ["--die-with-parent", "--new-session", "--unshare-all", "--clearenv"]) {
      assert.ok(wslController.includes(flag), `wsl-controller must include ${flag} matching buildGuestBwrapArgs`);
    }
  });

  it("F94/F327: live Claude Code sandbox confines DATA_DIR & network to gatewayPort, claude-relay.mjs round-trips, and runtime sandbox blocks Unix sockets", async (t) => {
    if (!canRunLiveSandbox()) {
      t.skip("Requires live macOS Seatbelt or Linux bubblewrap");
      return;
    }

    const dir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-f94-live-")));
    const workDir = join(dir, "claude-work");
    const runDir = join(dir, "claude-run");
    const vaultDir = join(dir, "broker-private");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    mkdirSync(vaultDir, { recursive: true });
    const canaryPath = join(vaultDir, "canary.txt");
    writeFileSync(canaryPath, "TOP-SECRET-CANARY");
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // 1. Start two loopback TCP servers (for macOS Seatbelt) and a Unix gateway socket (for Linux bwrap relay).
    const gatewayServer = net.createServer((sock) => {
      sock.on("error", () => {});
      sock.end("GATEWAY_OK");
    });
    const forbiddenServer = net.createServer((sock) => {
      sock.on("error", () => {});
      sock.end("FORBIDDEN_REACHED");
    });
    const claudeGatewaySock = join(dir, "claude-gw.sock");
    const claudeGatewayUnixServer = net.createServer((sock) => {
      sock.on("error", () => {});
      sock.end("GATEWAY_OK");
    });
    await new Promise<void>((r) => gatewayServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => forbiddenServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => claudeGatewayUnixServer.listen(claudeGatewaySock, r));
    const gatewayPort = (gatewayServer.address() as net.AddressInfo).port;
    const forbiddenPort = (forbiddenServer.address() as net.AddressInfo).port;
    t.after(async () => {
      await new Promise<void>((r) => gatewayServer.close(() => r()));
      await new Promise<void>((r) => forbiddenServer.close(() => r()));
      await new Promise<void>((r) => claudeGatewayUnixServer.close(() => r()));
    });

    // Exact rule assertions on buildClaudeCodeMacProfile for runDir & workDir.
    const claudeProfile = sandbox.buildClaudeCodeMacProfile({
      binaryPath: process.execPath,
      workDir,
      runDir,
      dataDir: dir,
      gatewayPort,
    });
    assert.ok(claudeProfile.includes(`(subpath "${workDir}")`), "Claude profile must grant workDir");
    assert.ok(claudeProfile.includes(`(subpath "${runDir}")`), "Claude profile must grant runDir");
    assert.ok(claudeProfile.includes(`"localhost:${gatewayPort}"`), "Claude profile must pin outbound network to gatewayPort");

    // 2. Run a real stand-in Node script under wrapClaudeCodeCommand.
    const probeScript = `
      const fs = require("node:fs");
      const net = require("node:net");
      let canaryBlocked = false;
      try { fs.readFileSync(${JSON.stringify(canaryPath)}, "utf8"); } catch { canaryBlocked = true; }
      const tryPort = (port) => new Promise((resolve) => {
        const s = net.connect(port, "127.0.0.1");
        let data = "";
        s.on("data", (d) => data += d.toString("utf8"));
        s.on("end", () => resolve({ ok: true, data }));
        s.on("error", (e) => resolve({ ok: false, code: e.code }));
      });
      Promise.all([tryPort(${gatewayPort}), tryPort(${forbiddenPort})]).then(([gw, fb]) => {
        console.log(JSON.stringify({ canaryBlocked, gw, fb }));
      });
    `;
    const wrappedClaude = sandbox.wrapClaudeCodeCommand(
      ["-e", probeScript],
      { PATH: "/usr/bin:/bin" },
      { binaryPath: process.execPath, workDir, runDir, dataDir: dir, gatewayPort, gatewaySocket: claudeGatewaySock },
    );
    const claudeOut = await new Promise<string>((resolve, reject) => {
      const child = sandbox.spawnWrapped(wrappedClaude, { stdio: ["ignore", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout!.on("data", (c: Buffer) => out.push(c));
      child.stderr!.on("data", (c: Buffer) => err.push(c));
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
        else reject(new Error(`Claude sandbox probe failed (${code}): ${Buffer.concat(err).toString("utf8")}`));
      });
    });
    const parsed = JSON.parse(claudeOut.trim()) as {
      canaryBlocked: boolean;
      gw: { ok: boolean; data?: string };
      fb: { ok: boolean; code?: string };
    };
    assert.equal(parsed.canaryBlocked, true, "Claude sandbox must block reading canary outside runDir/workDir");
    assert.equal(parsed.gw.ok, true, "Claude sandbox must allow connecting to gatewayPort");
    assert.equal(parsed.gw.data, "GATEWAY_OK");
    assert.equal(parsed.fb.ok, false, "Claude sandbox must refuse connecting to unrelated loopback port");

    // 3. claude-relay.mjs Unix-socket round-trip test.
    // Place the socket inside broker-private (where real broker sockets live) so the live
    // runtime sandbox blocks it on both macOS Seatbelt (EPERM) and Linux Bubblewrap (ENOENT).
    const sockPath = join(vaultDir, "gw.sock");
    const unixServer = net.createServer((s) => {
      s.on("error", () => {});
      s.end("RELAY_PONG");
    });
    await new Promise<void>((r) => unixServer.listen(sockPath, r));
    t.after(async () => {
      await new Promise<void>((r) => unixServer.close(() => r()));
    });
    // Pick an ephemeral free port for claude-relay.mjs to listen on.
    const tmpSrv = net.createServer();
    await new Promise<void>((r) => tmpSrv.listen(0, "127.0.0.1", r));
    const relayPort = (tmpSrv.address() as net.AddressInfo).port;
    await new Promise<void>((r) => tmpSrv.close(() => r()));

    const relayClientScript = `
      const net = require("node:net");
      const s = net.connect(${relayPort}, "127.0.0.1");
      let out = "";
      s.on("data", (d) => out += d.toString("utf8"));
      s.on("end", () => { process.stdout.write(out); process.exit(0); });
      s.on("error", () => process.exit(2));
    `;
    const relayRes = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [path.resolve("server/broker/claude-relay.mjs"), sockPath, String(relayPort), process.execPath, "-e", relayClientScript],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const chunks: Buffer[] = [];
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") }));
    });
    assert.equal(relayRes.code, 0);
    assert.equal(relayRes.stdout, "RELAY_PONG", "claude-relay.mjs must forward TCP traffic over Unix socket");

    // 4. Live runtime sandbox blocks Unix-socket connections (`F267`).
    const runtimeUnixProbe = `
      const net = require("node:net");
      const s = net.connect(${JSON.stringify(sockPath)});
      s.on("connect", () => { console.log("CONNECTED"); process.exit(0); });
      s.on("error", (e) => { console.log("BLOCKED:" + e.code); process.exit(0); });
    `;
    const wrappedRuntime = sandbox.wrapRuntimeCommand(
      process.execPath,
      ["-e", runtimeUnixProbe],
      { PATH: "/usr/bin:/bin" },
      { dataDir: dir },
    );
    const rtOut = await new Promise<string>((resolve, reject) => {
      const child = sandbox.spawnWrapped(wrappedRuntime, { stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      child.stdout!.on("data", (c: Buffer) => chunks.push(c));
      child.once("error", reject);
      child.once("close", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
    });
    assert.match(rtOut, /^BLOCKED:/, `runtime sandbox must block Unix socket connect, got: ${rtOut}`);
  });

  it("F72: production secureHeaders sets exact CSP directives and security headers on / and /api/*", async () => {
    const app = new Hono();
    app.use("*", secureHeaders(PRODUCTION_SECURE_HEADERS));
    app.get("/", (c) => c.html("<!doctype html><html></html>"));
    app.get("/api/health", (c) => c.json({ ok: true }));

    for (const route of ["/", "/api/health"]) {
      const res = await app.request(route);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-frame-options"), "DENY", route);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff", route);
      assert.equal(res.headers.get("x-dns-prefetch-control"), "off", route);
      assert.equal(res.headers.get("referrer-policy"), "no-referrer", route);
      assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin", route);
      assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin", route);

      const csp = res.headers.get("content-security-policy") ?? "";
      const directives = new Map(
        csp.split(";").map((part) => {
          const [name, ...vals] = part.trim().split(/\s+/);
          return [name, vals.join(" ")];
        }),
      );
      assert.equal(directives.get("default-src"), "'self'", route);
      assert.equal(directives.get("script-src"), "'self'", `${route}: script-src must be strictly 'self' (no unsafe-inline)`);
      assert.equal(directives.get("worker-src"), "'self'", `${route}: worker-src must be strictly 'self' (no blob:)`);
      assert.equal(directives.get("connect-src"), "'self'", route);
      assert.equal(directives.get("object-src"), "'none'", route);
      assert.equal(directives.get("base-uri"), "'none'", route);
      assert.equal(directives.get("form-action"), "'self'", route);
      assert.equal(directives.get("frame-ancestors"), "'none'", route);
      assert.equal(directives.get("img-src"), "'self' data: blob:", route);
      assert.equal(directives.get("media-src"), "'self' blob:", route);
    }
  });

  it("F157/F173/F273: broker never transitively imports runtime db.ts or broker/client.ts, and runtime index.ts never transitively imports egress/dispatch.ts", () => {
    const brokerEntryClosure = resolveLocalImports("server/broker/main.ts");
    assert.equal(
      brokerEntryClosure.has("server/store/db.ts"),
      false,
      "server/broker/main.ts must never transitively import runtime server/store/db.ts",
    );
    assert.equal(
      brokerEntryClosure.has("server/broker/client.ts"),
      false,
      "server/broker/main.ts must never transitively import server/broker/client.ts",
    );

    const runtimeEntryClosure = resolveLocalImports("server/index.ts");
    assert.equal(
      runtimeEntryClosure.has("server/egress/dispatch.ts"),
      false,
      "server/index.ts must never transitively import broker-only server/egress/dispatch.ts",
    );
    assert.equal(
      runtimeEntryClosure.has("server/egress/mail.ts"),
      false,
      "server/index.ts must never transitively import broker-only server/egress/mail.ts",
    );
  });

  it("F328: the observer is built from every .swift file in plugins/fastforward/native/", () => {
    const discovered = observerBinary.sources().map((p) => path.basename(p)).sort();
    const onDisk = readdirSync(join(REPO_ROOT, "plugins/fastforward/native"))
      .filter((f) => f.endsWith(".swift"))
      .sort();
    assert.deepEqual(discovered, onDisk);
    assert.ok(discovered.length >= 6);
  });
});

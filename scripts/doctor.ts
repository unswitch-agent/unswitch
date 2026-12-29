#!/usr/bin/env -S npx tsx
/**
 * Environment, security sandbox, OS keyring, and extension health check.
 *
 * Usage:
 *   npm run doctor
 */

import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../server/env.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { allPlugins } from "../server/core/plugins.ts";
import { discoverSkills } from "../server/core/skills.ts";
import { findBinary } from "../server/engine/claude-code/cli.ts";
import { guestAvailable, guestBundlePath } from "../server/guest/launch.ts";
import { verifyGuestBundle } from "../server/guest/verify-bundle.mjs";
import { probeSandbox } from "../server/files/sandbox/index.ts";
import { verifyRuntimeSandbox } from "../server/security/process-sandbox.ts";
import { DATA_DIR } from "../server/store/db.ts";
import { selectKeyringDriver } from "../server/store/keyring/index.ts";
import { brandCopy, envName } from "../shared/brand.ts";
import { supportsNode } from "../shared/node-support.mjs";

function badge(kind: "ok" | "warn" | "fail"): string {
  return kind === "ok" ? "[OK]  " : kind === "warn" ? "[WARN]" : "[FAIL]";
}

function checkNodeVersion(): { ok: boolean; label: string } {
  const { node } = JSON.parse(readFileSync(new URL("../packaging/toolchain-pins.json", import.meta.url), "utf8")) as {
    node: { minimums: Record<string, string> };
  };
  const ok = supportsNode(process.versions.node, node.minimums);
  return { ok, label: `Node.js v${process.versions.node} (supported LTS minimums: ${Object.values(node.minimums).join(", ")})` };
}

function checkKeyring(): { kind: "ok" | "fail"; detail: string } {
  if (process.platform === "linux" && process.env[envName("WIN_HOST_BRIDGE")] === "1") {
    return { kind: "ok", detail: "Windows DPAPI host bridge active (WSL 2)" };
  }
  if (process.env[envName("MASTER_KEY_STDIN")] === "1") {
    if (process.platform !== "linux") {
      return { kind: "fail", detail: `Remove ${envName("MASTER_KEY_STDIN")} and use the OS keyring.` };
    }
    return { kind: "ok", detail: `${envName("MASTER_KEY_STDIN")} private stdin pipe configured` };
  }
  const keyFile = process.env[envName("MASTER_KEY_FILE")]?.trim();
  if (keyFile) {
    if (process.platform !== "linux") {
      return { kind: "fail", detail: `Remove ${envName("MASTER_KEY_FILE")} and use the OS keyring.` };
    }
    try {
      const st = lstatSync(keyFile);
      if (!st.isFile() || (st.mode & 0o077) !== 0) {
        return { kind: "fail", detail: `${envName("MASTER_KEY_FILE")} must be a regular file with mode 0400 or 0600.` };
      }
      return { kind: "ok", detail: `${envName("MASTER_KEY_FILE")} configured (${keyFile})` };
    } catch {
      return { kind: "fail", detail: `${envName("MASTER_KEY_FILE")} is missing or unreadable.` };
    }
  }
  const credDir = process.env.CREDENTIALS_DIRECTORY?.trim();
  if (process.platform === "linux" && credDir && existsSync(join(credDir, "master-key"))) {
    return { kind: "ok", detail: "systemd CREDENTIALS_DIRECTORY/master-key configured" };
  }
  const envKey = process.env[envName("MASTER_KEY")];
  if (envKey !== undefined) {
    if (process.platform !== "linux") return { kind: "fail", detail: `Remove ${envName("MASTER_KEY")} and use the OS keyring.` };
    if (!/^[a-f0-9]{64}$/i.test(envKey.trim())) return { kind: "fail", detail: "The headless Linux vault key must contain 64 hexadecimal characters." };
    return { kind: "ok", detail: `${envName("MASTER_KEY")} environment variable configured` };
  }
  const driver = selectKeyringDriver();
  if (driver) return { kind: "ok", detail: `${driver.label} available` };
  return {
    kind: "fail",
    detail: process.platform === "linux" ? "Configure Secret Service or a headless Linux master key." : "Configure the system keyring to unlock the vault.",
  };
}

/** The check the app makes before it starts, on an empty folder so it never touches the real data. */
function checkRuntimeSandbox() {
  const dataDir = mkdtempSync(join(realpathSync(tmpdir()), "unswitch-doctor-"));
  try {
    return verifyRuntimeSandbox({ dataDir });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  registerBuiltInPlugins();
  console.log(`\n${brandCopy().name} Doctor (${process.platform} ${process.arch})\n`);

  let failures = 0;

  // 1. Node version
  const node = checkNodeVersion();
  console.log(`${badge(node.ok ? "ok" : "fail")} ${node.label}`);
  if (!node.ok) failures++;

  // 2. OS sandbox probe
  // Checked from here: the app asks its broker, and doctor runs without one.
  const sandbox = await probeSandbox(undefined, { local: true });
  if (sandbox.level === "os") {
    console.log(`${badge("ok")} OS file sandbox active (${sandbox.engine})`);
  } else {
    failures++;
    console.log(`${badge("fail")} OS file sandbox unavailable — runtime and local folder tools fail closed`);
    console.log(`       Detail: ${sandbox.detail}`);
    if (sandbox.remediation) console.log(`       Fix:    ${sandbox.remediation}`);
  }

  const runtime = checkRuntimeSandbox();
  if (runtime.verified) {
    console.log(`${badge("ok")} Process sandbox active (${runtime.engine})`);
  } else {
    failures++;
    console.log(`${badge("fail")} Process sandbox unavailable, so ${brandCopy().name} does not start`);
    console.log(`       Detail: ${runtime.detail}`);
    if (runtime.remediation) console.log(`       Fix:    ${runtime.remediation}`);
  }

  if (guestAvailable()) {
    try {
      if (process.platform === "darwin" || process.platform === "linux") {
        verifyGuestBundle(guestBundlePath());
      }
      console.log(`${badge("ok")} Gondolin host runtime and verified guest image are available`);
    } catch (err) {
      failures++;
      const detail = err instanceof Error ? err.message : String(err);
      console.log(`${badge("fail")} Gondolin guest bundle failed integrity or parity check`);
      console.log(`       Detail: ${detail}`);
    }
  } else {
    failures++;
    const fix = process.platform === "win32" ? "Install the Unswitch WSL 2 distribution." : process.platform === "darwin" ? "Reinstall the Mac app, or build QEMU and the guest in your source checkout." : "Install QEMU and run npm run build:guest.";
    console.log(`${badge("fail")} Gondolin guest unavailable. ${fix}`);
  }

  // 3. OS Keyring
  const ring = checkKeyring();
  console.log(`${badge(ring.kind)} Secret vault keyring: ${ring.detail}`);
  if (ring.kind === "fail") failures++;

  // 4. Data directory permissions
  if (existsSync(DATA_DIR)) {
    const mode = statSync(DATA_DIR).mode & 0o777;
    const tight = process.platform === "win32" || (mode & 0o077) === 0;
    console.log(`${badge(tight ? "ok" : "warn")} Data directory: ${DATA_DIR} (mode ${mode.toString(8).padStart(4, "0")})`);
  } else {
    console.log(`${badge("ok")} Data directory: ${DATA_DIR} (not created yet — clean state zero)`);
  }

  const meta = join(DATA_DIR,"broker-private","storage-v2");
  if (existsSync(meta) || existsSync(join(DATA_DIR,"state.enc")) || existsSync(join(DATA_DIR,"broker-private","storage.binding"))) {
    const header = existsSync(join(meta,"profile.json")) || existsSync(join(meta,"profile.copy"));
    if (!header || !existsSync(join(meta,"active"))) {
      console.log(badge("warn") + " Incomplete encrypted profile. Keep all files and resume setup or use recovery.");
    } else {
      console.log(badge("ok") + " Encrypted profile metadata present. Verify the backup separately with unswitch storage verify.");
    }
  } else if (existsSync(join(DATA_DIR,"state.json"))) {
    failures++;
    console.log(badge("fail") + " This profile is from Unswitch 0.1.3 or earlier. Open it once with Unswitch 0.1.22, then update again.");
  }

  // 5. Optional Claude Code CLI
  const claude = findBinary();
  console.log(`${badge("ok")} Claude Code CLI: ${claude ? `found at ${claude}` : "not installed (optional)"}`);

  // 6. Skills & plugins discovery
  const skills = discoverSkills("en");
  const builtinSkills = skills.filter((s) => s.source === "built-in").length;
  const userSkills = skills.filter((s) => s.source === "user").length;
  const plugins = allPlugins();
  console.log(`${badge("ok")} Extensions: ${builtinSkills} built-in skills, ${userSkills} custom user skills, ${plugins.length} code plugins`);

  console.log("");
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Doctor failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});

// Starts the guest inside the Windows ARM64 image, on the disposable Linux ARM64 runner. A container stands in for WSL 2.
// No npm install is needed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifySourceParity } from "../server/guest/verify-bundle.mjs";
import { runBounded, verifiedArchive } from "./ci-wsl.mjs";

const LAUNCHER = "/usr/local/libexec/unswitch-gondolin";

/** The launcher without the check that its kernel is WSL's, which no container passes. All its other checks stay. */
export function launcherForContainer(launcher) {
  const lines = launcher.split("\n");
  const kept = lines.filter(line => !line.startsWith("grep -qi microsoft-standard /proc/sys/kernel/osrelease "));
  assert.equal(kept.length, lines.length - 1, "Expected exactly one kernel check in the WSL launcher");
  return kept.join("\n");
}

/**
 * Imports the image and returns the `docker` arguments that run its launcher in the given mode, as the same unprivileged
 * user as in WSL. Docker's own limits would stop bubblewrap from making its sandbox, and WSL has none of them. The
 * container gets no network, because the guest reaches it only through the broker.
 */
export async function importImage(dir, temp, docker) {
  const image = (await docker(["import", await verifiedArchive(dir, "arm64")], 120_000)).trim();
  const launcher = join(mkdtempSync(join(temp, "wsl-image-")), "unswitch-gondolin");
  writeFileSync(launcher, launcherForContainer(await docker(["run", "--rm", image, "/usr/bin/cat", LAUNCHER], 60_000)), { mode: 0o755 });
  return mode => ["run", "--rm", "--interactive", "--network", "none", "--user", "unswitch",
    ...["seccomp", "apparmor", "systempaths"].flatMap(limit => ["--security-opt", limit + "=unconfined"]),
    "--volume", `${launcher}:${LAUNCHER}:ro`, image, LAUNCHER, mode];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.platform + "-" + process.arch, "linux-arm64");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  const docker = (args, ms) => runBounded("docker", args, ms);
  const launch = await importImage(resolve(process.argv[2]), process.env.RUNNER_TEMP, docker);
  // The image must hold the guest that this commit builds.
  await verifySourceParity(JSON.parse(await docker(launch("--status"), 60_000)));
  const smoke = fileURLToPath(new URL("smoke-guest.mjs", import.meta.url));
  const { status } = spawnSync(process.execPath, [smoke, "docker", ...launch("--run")], { stdio: "inherit" });
  process.exitCode = status ?? 1;
}

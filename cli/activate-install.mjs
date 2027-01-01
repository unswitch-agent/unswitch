// Run after the installer has published the build and refreshed the launcher.
// A running broker and its pooled file workers keep using their original release.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { appInstall, belongsToInstall, brokerPrivateDir, controlSocketPath, currentInstall, dataDir, portFilePath, samePlace } from "./paths.mjs";
import { sendControlCommand } from "./supervisor.mjs";

/** The text of `file`, or null when there is none. A runtime that stops deletes its record, also between a check and the read. */
function readIfPresent(file) {
  try { return fs.readFileSync(file, "utf8"); }
  catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function readRecord(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077) || st.size > 4096) {
    throw new Error("Cannot verify the private Unswitch runtime record.");
  }
  return readIfPresent(file)?.trim() ?? null;
}

export function runtimeRecord(data) {
  const raw = readRecord(portFilePath(data));
  if (raw === null) return null;
  const match = /^(\d+) (\d+)$/.exec(raw);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535 || Number(match[2]) < 2 || Number(match[2]) > 2147483647) {
    throw new Error("Invalid runtime record.");
  }
  return { port: Number(match[1]), pid: Number(match[2]) };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) {
    if (err.code === "ESRCH") return false;
    throw err;
  }
}

function command(program, args) {
  return execFileSync(program, args, { timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** What `ps` says about a process, or null when none with this number runs. */
function processRow(pid) {
  let line;
  try { line = command("/bin/ps", ["-ww", "-o", "uid=,pgid=,ppid=,stat=,args=", "-p", String(pid)]); }
  catch (err) {
    if (err.status === 1 && !err.stdout?.trim() && !err.stderr?.trim()) return null;
    throw new Error("Could not check whether Unswitch is running.", { cause: err });
  }
  const [, uid, group, parent, state, args] = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+(.+))?$/.exec(line) ?? [];
  // It ended, and waits only for its parent to take note of that.
  if (state?.startsWith("Z")) return null;
  if (!args) throw new Error("Could not check whether Unswitch is running.");
  return { mine: Number(uid) === process.getuid(), group: Number(group), parent: Number(parent), args };
}

/** The broker with this number. Null when it has ended, also when another program has its number now. Throws when that is unclear. */
function brokerProcess(pid) {
  const row = processRow(pid);
  if (!row?.mine || !/\bserver\/boot\.mjs\b/.test(row.args)) return null;
  let cwd;
  try {
    cwd = process.platform === "darwin"
      ? command("/usr/sbin/lsof", ["-n", "-a", "-p", String(pid), "-d", "cwd", "-Fn"])
          .split("\n").find(line => line.startsWith("n/"))?.slice(1)
      : fs.realpathSync("/proc/" + pid + "/cwd");
  } catch {
    if (!processRow(pid)) return null; // It ended in between.
  }
  if (!cwd) throw new Error("Could not verify the running Unswitch release directory.");
  const started = ["server/boot.mjs", path.join(cwd, "server/boot.mjs")].some(boot => row.args.endsWith(" --disable-sigusr1 " + boot));
  if (!started || row.group !== pid) throw new Error("Could not verify the running Unswitch process (pid " + pid + ").");
  return { cwd, parent: row.parent };
}

/** The broker that serves this data, or null when none runs. Throws when that is unclear, so that nothing goes on as if it had ended. */
export function runningBroker(data) {
  const record = runtimeRecord(data);
  const broker = record && brokerProcess(record.pid);
  return broker ? { ...record, ...broker } : null;
}

/** Whether a broker runs the code of this installation, or of the checkout that the command line runs from. */
export const startedFrom = (broker, root, checkout) => belongsToInstall(root, broker.cwd) || samePlace(broker.cwd, checkout);

// A native launcher does not use launcher.sock. Quit its verified parent so
// Launch Services cannot reuse the old instance and its cached app directory.
function macLauncher(parent, root) {
  if (process.platform !== "darwin" || parent <= 1) return null;
  const row = processRow(parent);
  const app = /^(\/.+?\/Unswitch\.app)\/Contents\/MacOS\/Unswitch(?:\s|$)/.exec(row?.args ?? "")?.[1];
  if (!app || !row.mine) return null;
  if (!samePlace(appInstall(app), root)) throw new Error("Unswitch was started by an app of another installation (" + app + "). Quit it there.");
  return app;
}

async function waitFor(description, timeout, check) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + description + ".");
}

/**
 * Stops the runtime that serves this data, for an installation or a checkout. False when none runs. Throws unless it has
 * certainly ended, because what follows, such as a start or an uninstall, must not meet the old one.
 */
export async function stopRuntime(root, checkout, data, { timeout = 15_000 } = {}) {
  const socket = controlSocketPath(data);
  const supervised = await sendControlCommand(socket, { cmd: "status" }, 800).catch(() => null);
  const gone = [];
  if (supervised?.ok) {
    await sendControlCommand(socket, { cmd: "stop" }, 10_000);
    // The answer comes before the shutdown is done.
    if (supervised.pid) gone.push(supervised.pid);
  } else {
    const broker = runningBroker(data);
    if (!broker) {
      // Nothing that it names runs any more.
      fs.rmSync(portFilePath(data), { force: true });
      return false;
    }
    if (!startedFrom(broker, root, checkout)) {
      throw new Error("Unswitch runs from another installation (" + broker.cwd + "). Stop it there.");
    }
    const app = macLauncher(broker.parent, root);
    gone.push(broker.pid, ...(app ? [broker.parent] : []));
    try { process.kill(app ? broker.parent : -broker.pid, "SIGTERM"); }
    catch (err) { if (err.code !== "ESRCH") throw err; } // It ended in between.
  }
  // A supervisor takes note of an ended runtime itself. Elsewhere one can wait for that, and counts as ended.
  const runs = supervised?.ok ? alive : pid => processRow(pid)?.mine;
  const deadline = Date.now() + timeout;
  while (gone.some(runs) || (supervised?.ok && runtimeRecord(data)?.pid === supervised.pid)) {
    if (Date.now() >= deadline) throw new Error("Unswitch is still stopping. Try again in a moment.");
    await delay(100);
  }
  // Without its launcher, nobody else takes the record away.
  if (runtimeRecord(data)?.pid === gone[0]) fs.rmSync(portFilePath(data), { force: true });
  return true;
}

// The package version alone cannot distinguish two installs from the same checkout.
export function runningReleaseProblem(data, release, version, { pid, port }) {
  try {
    const broker = brokerProcess(pid);
    if (!broker) return "Could not verify the running Unswitch process.";
    const raw = readRecord(path.join(brokerPrivateDir(data), "runtime-ready.json"));
    const ready = raw && JSON.parse(raw);
    if (broker.cwd !== release || (ready?.pid === pid && ready.version !== version)) {
      return "The running Unswitch build does not match the installed release.";
    }
    if (ready?.pid !== pid || ready.port !== port) return "Unswitch startup is unverified.";
    if (ready.filesReady !== true) return "The Unswitch file worker failed its startup check.";
    return null;
  } catch {
    return "Could not verify the running Unswitch build.";
  }
}

export async function activateInstalledRelease(root, data) {
  const old = runningBroker(data);
  // Another installation must be left alone.
  if (!old || !belongsToInstall(root, old.cwd)) return;
  const current = path.join(root, "current");
  const release = fs.realpathSync(current);
  const version = JSON.parse(fs.readFileSync(path.join(release, "package.json"), "utf8")).version;
  const socket = controlSocketPath(data);
  const status = () => sendControlCommand(socket, { cmd: "status" }, 1500).catch(() => null);
  const supervisor = await status();
  const app = supervisor?.ok ? null : macLauncher(old.parent, root);
  if (!app && (!supervisor?.ok || supervisor.pid !== old.pid || supervisor.port !== old.port)) {
    throw new Error("Could not verify the running Unswitch launcher. Restart Unswitch manually.");
  }

  console.log("==> Restarting Unswitch to load " + version);
  if (app) process.kill(old.parent, "SIGTERM");
  else if (!(await sendControlCommand(socket, { cmd: "stop" }, 5000))?.ok) throw new Error("Could not stop Unswitch.");
  await waitFor("the previous Unswitch launcher to exit", 20000, () =>
    !alive(old.pid) && (!app || !alive(old.parent)) && !fs.existsSync(portFilePath(data)));
  const marker = path.join(brokerPrivateDir(data), "runtime-ready.json");
  fs.rmSync(marker, { force: true });
  if (app) {
    execFileSync("/usr/bin/open", ["-a", app, "--args", "--background"], { timeout: 15000 });
  } else {
    // Preserve CLI supervision even on a Mac which also has a GUI installation.
    execFileSync(process.execPath, ["--disable-sigusr1", path.join(release, "cli/unswitch.mjs"), "_supervise", "--background"], {
      env: { ...process.env, UNSWITCH_HOME: root, UNSWITCH_DATA_DIR: data }, stdio: "inherit",
    });
  }
  const next = await waitFor("a new Unswitch broker", 30000, () => runtimeRecord(data));
  if (next.pid === old.pid) throw new Error("The previous Unswitch broker is still running.");
  // First startup can include storage migration. Only the broker writes this
  // record, after the launcher's authenticated check and file sandbox probe.
  // The CLI supervisor has already waited for the authenticated startup check.
  if (app) await waitFor("Unswitch startup verification", 30 * 60000, () => {
    if (!alive(next.pid)) throw new Error("The new Unswitch broker exited before becoming ready.");
    return fs.existsSync(marker);
  });
  const live = runtimeRecord(data);
  if (live?.pid !== next.pid || live.port !== next.port || fs.realpathSync(current) !== release) {
    throw new Error("The active installation changed during startup.");
  }
  const problem = runningReleaseProblem(data, release, version, next);
  if (problem) throw new Error(problem);
  console.log("Verified Unswitch " + version + " and its file worker on the new build (pid " + next.pid + ").");
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await activateInstalledRelease(fs.realpathSync(currentInstall()), dataDir());
  } catch (error) {
    console.error("Installed the new files, but could not verify activation.", error.message);
    process.exitCode = 1;
  }
}

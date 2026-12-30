// Cross-platform supervisor for Unswitch's local Vault Broker and sandboxed runtime.
// Matches `packaging/mac/Launcher.swift`: hands a 32-byte per-launch HMAC secret over stdin,
// verifies mutual identity on `POST /internal/launcher-pair`, opens paired `#k=` URL on startup,
// opens plain `http://localhost:<port>/` on subsequent icon clicks, and manages clean shutdown.
import { spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { openBrowserWindow, readBrowserPreference, sweepPairingHandoffFiles } from "./browser.mjs";
import { binDir, brokerPrivateDir, controlSocketPath, dataDir as defaultDataDir, launcherPrefsPath, logFilePath as defaultLogFilePath, portFilePath, resolveAppRoot, resolvePinnedNode } from "./paths.mjs";

const MAX_LOG_BYTES = 5_000_000;
/** Enough for the locations of every file that `unswitch send` may hand over. */
const MAX_CONTROL_CHARS = 256 * 1024;

export function hmacSha256Hex(secret, message) {
  return createHmac("sha256", Buffer.from(secret, "utf8")).update(message, "utf8").digest("hex");
}

function sameHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a.toLowerCase(), "utf8");
  const bb = Buffer.from(b.toLowerCase(), "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Verifies the runtime listener's HMAC reply proof before trusting `127.0.0.1:<port>`. */
export function verifyLauncherReplyProof({ secret, nonce, mint, replyProof, token }) {
  if (!secret || !nonce || !replyProof) return null;
  if (!mint) {
    const expected = hmacSha256Hex(secret, `ok:${nonce}`);
    return sameHex(replyProof, expected) ? "" : null;
  }
  if (typeof token !== "string" || !token) return null;
  const expected = hmacSha256Hex(secret, `reply:${nonce}:${token}`);
  return sameHex(replyProof, expected) ? token : null;
}

function canBindHost(host, port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", (err) => {
      const code = err?.code;
      if (host === "::1" && (code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL" || code === "EPROTONOSUPPORT")) {
        resolve(true);
        return;
      }
      resolve(false);
    });
    srv.listen({ host, port, ipv6Only: host === "::1" }, () => {
      srv.close(() => resolve(true));
    });
  });
}

/** True when both IPv4 (`127.0.0.1`) and IPv6 (`::1`) loopback can be bound on `port`. */
export async function isPortFree(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return false;
  if (!(await canBindHost("127.0.0.1", port))) return false;
  return canBindHost("::1", port);
}

export async function findFreePort(startPort = 8787, span = 10, waitPrimaryMs = 0) {
  if (waitPrimaryMs > 0) {
    const deadline = Date.now() + waitPrimaryMs;
    while (Date.now() < deadline) {
      if (await isPortFree(startPort)) return startPort;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  const end = Math.min(startPort + span, 65536);
  for (let port = startPort; port < end; port++) {
    if (await isPortFree(port)) return port;
  }
  return null;
}

function ensurePrivateDir(dir) {
  const parent = path.dirname(dir);
  if (parent && parent !== dir) fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { mode: 0o700 });
  } else {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error(`Unsafe private directory: ${dir}`);
    }
    if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  }
}

function writePrivateFile(filePath, content) {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, filePath);
}

const newNonce = () => Date.now().toString(16).padStart(12, "0") + randomBytes(24).toString("hex");

/** Asks the runtime on this computer. The answer means nothing until its proof is checked. */
function postLauncher(port, route, message, timeoutMs) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(message);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: `/internal/${route}`,
        method: "POST",
        agent: false,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total <= 65_536) chunks.push(chunk);
        });
        res.on("error", () => resolve(null));
        res.on("end", () => {
          if (res.statusCode !== 200) return resolve(null);
          try {
            const obj = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            resolve(obj?.ok === true && typeof obj.proof === "string" ? obj : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
    req.end(payload);
  });
}

async function postLauncherPair(port, secret, mint, timeoutMs = 2_000) {
  const nonce = newNonce();
  const proof = hmacSha256Hex(secret, `${mint ? "pair" : "check"}:${nonce}`);
  const obj = await postLauncher(port, "launcher-pair", { nonce, proof, mint: Boolean(mint) }, timeoutMs);
  const verified = obj && verifyLauncherReplyProof({
    secret,
    nonce,
    mint: Boolean(mint),
    replyProof: obj.proof,
    token: typeof obj.token === "string" ? obj.token : undefined,
  });
  return typeof verified === "string" ? { verified, hasSessions: Boolean(obj.hasSessions) } : null;
}

/** Hands over files (`files`, which answers with a one-time ID) or asks for the names of the skills (`skills`). */
export async function callLauncherMessage(port, secret, kind, body, timeoutMs) {
  const nonce = newNonce();
  const obj = await postLauncher(port, `launcher-${kind}`, { nonce, proof: hmacSha256Hex(secret, `${kind}:${nonce}:${body}`), body }, timeoutMs);
  if (typeof obj?.answer !== "string") return null;
  return sameHex(obj.proof, hmacSha256Hex(secret, `${kind}-ok:${nonce}:${obj.answer}`)) ? obj.answer : null;
}

/** Calls `POST http://127.0.0.1:<port>/internal/launcher-pair` and verifies reply HMAC. */
export async function callLauncherPair(port, secret, mint, timeoutMs = 2_000) {
  const res = await postLauncherPair(port, secret, mint, timeoutMs);
  return res ? res.verified : null;
}

/** Checks launcher readiness (`mint: false`) and returns whether paired sessions already exist. */
export async function callLauncherCheck(port, secret, timeoutMs = 2_000) {
  const res = await postLauncherPair(port, secret, false, timeoutMs);
  return res ? { ok: true, hasSessions: res.hasSessions } : null;
}

/** Sends one control message over the owner-only launcher Unix socket. */
export function sendControlCommand(socketPath, commandObj, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(socketPath)) {
      return reject(new Error("Unswitch is not running."));
    }
    const client = net.createConnection({ path: socketPath });
    let timer = setTimeout(() => {
      client.destroy();
      reject(new Error("Timed out talking to the Unswitch launcher."));
    }, timeoutMs);
    timer.unref();
    // Keeps a letter whole when it is split between two parts.
    client.setEncoding("utf8");
    let buf = "";
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        client.end();
      } catch {
        // Ignore already-closed client socket errors during teardown.
      }
      fn(val);
    };
    client.once("error", (err) => done(reject, err));
    client.once("connect", () => {
      client.write(JSON.stringify(commandObj) + "\n");
    });
    client.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        const line = buf.slice(0, nl);
        try {
          done(resolve, JSON.parse(line));
        } catch (err) {
          done(reject, err);
        }
      }
    });
  });
}

function createRotatingLogger(logFile) {
  ensurePrivateDir(path.dirname(logFile));
  const open = () => {
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0);
    const handle = fs.openSync(logFile, flags, 0o600);
    const stat = fs.fstatSync(handle);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
      fs.closeSync(handle);
      throw new Error("Unsafe runtime log.");
    }
    if (process.platform !== "win32") fs.fchmodSync(handle, 0o600);
    return handle;
  };
  let fd = open();
  let size = fs.fstatSync(fd).size;
  let closed = false;
  const writeBuf = (buf) => {
    if (closed) return;
    if (size > 0 && size + buf.length > MAX_LOG_BYTES) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close before log rotation.
      }
      try {
        fs.renameSync(logFile, `${logFile}.1`);
      } catch {
        // Ignore rotation failure if previous log file is locked or missing.
      }
      fd = open();
      size = 0;
    }
    try {
      fs.writeSync(fd, buf);
      size += buf.length;
    } catch {
      // Drop log chunk if disk is full or fd closed concurrently.
    }
  };
  return {
    note(text) {
      writeBuf(Buffer.from(`[launcher] ${text}\n`, "utf8"));
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore double-close errors on logger shutdown.
      }
    },
  };
}

async function stopGroup(pid, platform = process.platform) {
  if (!pid || pid <= 1) return;
  const killTarget = (sig) => {
    if (platform !== "win32") {
      try {
        process.kill(-pid, sig);
        return true;
      } catch {
        // Fallback to single PID if process is not a group leader.
      }
    }
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  };
  const alive = () => {
    try {
      process.kill(platform !== "win32" ? -pid : pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  if (!killTarget("SIGTERM")) return;
  for (let i = 0; i < 60; i++) {
    if (!alive()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  killTarget("SIGKILL");
}

function cleanupLeftoverPortFile(dataRoot, log) {
  const pFile = portFilePath(dataRoot);
  if (!fs.existsSync(pFile)) return;
  try {
    const raw = fs.readFileSync(pFile, "utf8").trim();
    const [, pidStr] = raw.split(/\s+/);
    const oldPid = Number(pidStr);
    if (Number.isInteger(oldPid) && oldPid > 1) {
      try {
        process.kill(oldPid, 0);
        // Check cmdline on Linux/macOS? Leave clean removal to explicit `stop` if active.
        log.note(`removing stale runtime-port record (pid ${oldPid})`);
      } catch {
        // Already exited.
      }
    }
  } catch {
    // Ignore malformed file.
  }
  try {
    fs.rmSync(pFile, { force: true });
  } catch {
    // Best-effort removal of stale runtime-port file.
  }
}

/**
 * Starts the Unswitch Vault Broker + sandboxed runtime and supervises its lifecycle until stopped.
 */
export async function runSupervisor(opts = {}) {
  const dataRoot = path.resolve(opts.dataDir ?? defaultDataDir());
  const privDir = brokerPrivateDir(dataRoot);
  const pairDir = path.join(privDir, "pair");
  const pFile = portFilePath(dataRoot);
  const sockFile = opts.socketPath ?? controlSocketPath(dataRoot);
  const logPath = opts.logFile ?? defaultLogFilePath();
  const appRoot = opts.appRoot ?? resolveAppRoot();
  const nodeBin = opts.nodePath ?? resolvePinnedNode();
  const bootScript = opts.bootScript ?? path.join(appRoot, "server", "boot.mjs");
  const startPort = opts.port ?? (Number(process.env.UNSWITCH_PORT) || 8787);
  const background = opts.background === true;
  const prefsPath = opts.prefsPath ?? launcherPrefsPath();
  const browserMode = opts.browserMode ?? readBrowserPreference(prefsPath);
  const openBrowser = opts.openBrowser ?? ((url, mode) => openBrowserWindow(url, { mode: mode ?? browserMode }));
  // The first launch can include recovery confirmation and an offline migration.
  const readinessTimeoutMs = opts.readinessTimeoutMs ?? 30 * 60_000;

  ensurePrivateDir(dataRoot);
  ensurePrivateDir(privDir);

  const isNamedPipe = sockFile.startsWith("\\\\.\\pipe\\");
  if (isNamedPipe || fs.existsSync(sockFile)) {
    const running = await sendControlCommand(sockFile, { cmd: "status" }, 800).catch(() => null);
    if (running?.ok) {
      throw new Error(`Unswitch is already running on port ${running.port}.`);
    }
    if (!isNamedPipe) {
      try {
        fs.rmSync(sockFile, { force: true });
      } catch {
        // Best-effort cleanup of stale Unix socket.
      }
    }
  }

  const logger = createRotatingLogger(logPath);
  cleanupLeftoverPortFile(dataRoot, logger);

  const portWaitMs = opts.portWaitMs ?? (process.env.NODE_ENV === "test" ? 0 : 2_500);
  const port = await findFreePort(startPort, 10, portWaitMs);
  if (!port) {
    logger.note(`no free port in range ${startPort}..${startPort + 9}`);
    logger.close();
    throw new Error(`No free loopback port available starting at ${startPort}.`);
  }

  const secret = randomBytes(32).toString("hex");
  const stdinMasterKeyHex = opts.stdinMasterKeyHex?.trim() || "";

  let state = "starting";
  let child = null;
  let stopping = false;
  let startProblem = "";
  let controlServer = null;
  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  // The menus of the file managers start this command. Without an installed one, no menu is written.
  const command = path.join(binDir(), "unswitch");
  const childEnv = {
    ...process.env,
    ...(process.platform === "linux" && fs.existsSync(command) ? { UNSWITCH_CLI_PATH: command } : {}),
    NODE_ENV: opts.nodeEnv ?? "production",
    UNSWITCH_PORT: String(port),
    UNSWITCH_DATA_DIR: dataRoot,
    UNSWITCH_LAUNCHER_SECRET_STDIN: "1",
    ...(stdinMasterKeyHex ? { UNSWITCH_MASTER_KEY_STDIN: "1" } : {}),
    ...opts.extraEnv,
  };

  logger.note(`starting runtime on port ${port}`);
  const spawnFn = opts.spawnRuntime ?? spawn;
  const spawnArgs = ["--disable-sigusr1", bootScript, ...(opts.runtimeArgs ?? [])];
  child = spawnFn(nodeBin, spawnArgs, {
    cwd: appRoot,
    env: childEnv,
    detached: process.platform !== "win32",
    // Diagnostics can contain private data. Only launcher status belongs on disk.
    stdio: ["pipe", "ignore", "ignore"],
  });

  if (!child.pid) {
    logger.note("failed to spawn runtime process");
    logger.close();
    throw new Error("Could not start the Unswitch runtime.");
  }

  const childClosed = new Promise((resolve) => {
    if (typeof child.once !== "function") return resolve();
    child.once("close", resolve);
    child.once("error", resolve);
  });

  // Hand over per-launch secret (and optional WSL master key) strictly over stdin, then close stdin.
  child.stdin?.on?.("error", () => {});
  child.stdin?.write?.(`${secret}\n${stdinMasterKeyHex ? `${stdinMasterKeyHex}\n` : ""}`);
  child.stdin?.end?.();

  const shutdown = async (reason = "shutdown") => {
    if (stopping) return donePromise;
    stopping = true;
    state = "stopped";
    logger.note(`stopping runtime (${reason})`);
    try {
      controlServer?.close();
    } catch {
      // Ignore control server close errors during shutdown.
    }
    if (!isNamedPipe) {
      try {
        fs.rmSync(sockFile, { force: true });
      } catch {
        // Best-effort cleanup of control socket on shutdown.
      }
    }
    if (child?.pid) {
      await stopGroup(child.pid);
      let closeTimer;
      await Promise.race([
        childClosed,
        new Promise((resolve) => {
          closeTimer = setTimeout(resolve, 2_000);
          closeTimer.unref?.();
        }),
      ]);
      clearTimeout(closeTimer);
    }
    try {
      sweepPairingHandoffFiles(path.join(brokerPrivateDir(dataRoot), "pair"), 0);
    } catch {
      // Best-effort cleanup of pairing handoff HTML files on shutdown.
    }
    try {
      // A runtime that was started meanwhile keeps its own record.
      if (fs.readFileSync(pFile, "utf8").trim() === `${port} ${child.pid}`) fs.rmSync(pFile, { force: true });
    } catch {
      // Best-effort cleanup of runtime-port record on shutdown.
    }
    logger.close();
    resolveDone?.({ reason, port });
  };

  child.once("exit", (code, sig) => {
    if (!stopping) {
      if (state === "starting" && code === 77) {
        startProblem = "The process sandbox did not pass its check. Run unswitch doctor to see why.";
        logger.note(startProblem);
      } else if (state === "starting" && code === 78) {
        startProblem = "Storage locked. Unlock the key store or use unswitch storage recover.";
        logger.note(startProblem);
      } else if (state === "starting" && code === 79) {
        startProblem = "This profile is from Unswitch 0.1.3 or earlier. Open it once with Unswitch 0.1.22, then update again.";
        logger.note(startProblem);
      } else {
        logger.note(`runtime exited unexpectedly (${sig || `code ${code}`})`);
      }
      void shutdown("runtime-exit");
    }
  });

  const handleSig = (sig) => {
    void shutdown(sig);
  };
  if (opts.installSignalHandlers !== false) {
    process.on("SIGTERM", handleSig);
    process.on("SIGINT", handleSig);
  }

  // Control socket inside `broker-private/` (0700) with socket permissions restricted to 0600.
  controlServer = net.createServer((conn) => {
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("error", () => {});
    conn.on("data", async (chunk) => {
      buf += chunk;
      if (buf.length > MAX_CONTROL_CHARS) return conn.destroy();
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const rawLine = buf.slice(0, nl);
      let msg;
      try {
        msg = JSON.parse(rawLine);
      } catch {
        conn.end(JSON.stringify({ ok: false, error: "Invalid request." }) + "\n");
        return;
      }
      if (msg?.cmd === "status") {
        conn.end(JSON.stringify({ ok: true, state, port, pid: child?.pid ?? 0 }) + "\n");
        return;
      }
      if (msg?.cmd === "open") {
        if (state !== "running") {
          conn.end(JSON.stringify({ ok: false, error: "Unswitch is still starting." }) + "\n");
          return;
        }
        const url = `http://localhost:${port}/`;
        const requestedMode = msg.browserMode === "default" || msg.browserMode === "app" ? msg.browserMode : readBrowserPreference(prefsPath);
        const launched = openBrowser(url, requestedMode);
        conn.end(JSON.stringify({ ok: true, url, launched }) + "\n");
        return;
      }
      if (msg?.cmd === "send" || msg?.cmd === "skills") {
        if (isNamedPipe || state !== "running") {
          conn.end(JSON.stringify({ ok: false, error: "Unswitch is not ready yet." }) + "\n");
          return;
        }
        if (msg.cmd === "skills") {
          const names = await callLauncherMessage(port, secret, "skills", "", 2_000);
          conn.end(JSON.stringify(names ? { ok: true, skills: JSON.parse(names) } : { ok: false, error: "Could not read the skills." }) + "\n");
          return;
        }
        // Looking at files on a slow drive takes a while.
        const id = typeof msg.body === "string" ? await callLauncherMessage(port, secret, "files", msg.body, 30_000) : null;
        const check = id && await callLauncherCheck(port, secret);
        // A browser that was never paired gets its key together with the files.
        const token = check && !check.hasSessions ? await callLauncherPair(port, secret, true) : "";
        let opened = false;
        if (check && token !== null) {
          try {
            openBrowser(`http://localhost:${port}/#${token ? `k=${token}&` : ""}f=${id}`, readBrowserPreference(prefsPath));
            opened = true;
          } catch {
            logger.note("could not open a window for files from the file manager");
          }
        }
        conn.end(JSON.stringify(opened ? { ok: true } : { ok: false, error: "These files could not be handed over." }) + "\n");
        return;
      }
      if (msg?.cmd === "pair") {
        if (isNamedPipe) {
          conn.end(
            JSON.stringify({ ok: false, error: "Pairing over Windows named pipe requires the authenticated host launcher." }) + "\n",
          );
          return;
        }
        if (state !== "running") {
          conn.end(JSON.stringify({ ok: false, error: "Unswitch is not ready yet." }) + "\n");
          return;
        }
        const token = await callLauncherPair(port, secret, true);
        if (!token) {
          conn.end(JSON.stringify({ ok: false, error: "Could not mint pairing link." }) + "\n");
          return;
        }
        const url = `http://localhost:${port}/#k=${token}`;
        const requestedMode = msg.browserMode === "default" || msg.browserMode === "app" ? msg.browserMode : readBrowserPreference(prefsPath);
        if (msg.openBrowser !== false) {
          try {
            openBrowser(url, requestedMode);
          } catch {
            conn.end(JSON.stringify({ ok: false, error: "No secure browser handoff available. Use unswitch pair --print." }) + "\n");
            return;
          }
        }
        conn.end(JSON.stringify({ ok: true, url }) + "\n");
        return;
      }
      if (msg?.cmd === "stop") {
        conn.end(JSON.stringify({ ok: true }) + "\n", () => {
          void shutdown("control-stop");
        });
        return;
      }
      conn.end(JSON.stringify({ ok: false, error: "Unknown command." }) + "\n");
    });
  });

  try {
    writePrivateFile(pFile, `${port} ${child.pid}\n`);
    await new Promise((resolve, reject) => {
      controlServer.once("error", reject);
      controlServer.listen(sockFile, () => {
        try {
          if (process.platform !== "win32") fs.chmodSync(sockFile, 0o600);
        } catch {
          // Socket permissions already inherit 0700 parent directory on platforms where fchmod fails.
        }
        resolve();
      });
    });
  } catch (err) {
    // Nothing could stop the runtime later without these, so it must not stay behind.
    await shutdown("control-listen-failed");
    throw err;
  }

  // Poll `/internal/launcher-pair` (`mint: false`) with HMAC challenge until verified ready.
  sweepPairingHandoffFiles(pairDir, 0);

  const deadline = Date.now() + readinessTimeoutMs;
  let verifiedReady = false;
  let hasSessions = false;
  while (!stopping && Date.now() < deadline) {
    const check = await callLauncherCheck(port, secret);
    if (check !== null) {
      verifiedReady = true;
      hasSessions = check.hasSessions;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  if (!verifiedReady && !stopping) {
    logger.note(`runtime did not respond within ${Math.round(readinessTimeoutMs / 1000)}s`);
    await shutdown("startup-timeout");
    throw new Error("Unswitch did not become ready in time. Check the runtime log for details.");
  }
  if (!verifiedReady && (await donePromise).reason === "runtime-exit") {
    throw new Error(startProblem || "Unswitch stopped while it was starting. Check the runtime log for details.");
  }

  if (verifiedReady && !stopping) {
    state = "running";
    logger.note("runtime verified up");
    if (!background) {
      if (hasSessions) {
        openBrowser(`http://localhost:${port}/`, browserMode);
      } else {
        const token = await callLauncherPair(port, secret, true);
        if (token) {
          const url = `http://localhost:${port}/#k=${token}`;
          try {
            openBrowser(url, browserMode);
          } catch {
            logger.note("No secure browser handoff available. Use unswitch pair --print.");
          }
        } else {
          logger.note("could not mint initial pairing token");
        }
      }
    }
  }

  return {
    port,
    pid: child.pid,
    socketPath: sockFile,
    stop: () => shutdown("api-stop"),
    waitForExit: () => donePromise,
  };
}

// Trusted host adapter. Gondolin owns VM lifecycle, network parsing, TLS and VFS.
// The run controller owns decisions and performs approved external operations.
import fs from "node:fs";
import path from "node:path";
import { Socket } from "node:net";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PassThrough, Writable } from "node:stream";
import { attachJsonLineReader, encodeJsonLine } from "./framing.mjs";

const distribution = path.dirname(fileURLToPath(import.meta.url));
const scratch = process.env.TMPDIR;
const qemuPath = process.env.UNSWITCH_QEMU;
if (!scratch || !qemuPath || !path.isAbsolute(scratch) || !path.isAbsolute(qemuPath)) throw new Error("Missing broker launch settings.");
process.chdir(scratch);
process.umask(0o077);
process.env.HOME = scratch;
process.env.XDG_CACHE_HOME = scratch;
process.env.TMPDIR = scratch;
const pending = new Map();
let sequence = 0, active = false, busy = false, stopping = false, pi, vm;
const abort = new AbortController();
let ended;
const lifetime = new Promise(resolve => { ended = resolve; });
function denyOutstanding(errno) {
  for (const resolve of pending.values()) resolve({ errno });
  pending.clear();
}
function stop() {
  if (stopping) return;
  stopping = true;
  active = false;
  abort.abort();
  denyOutstanding(5);
  ended();
}
const deadline = setTimeout(stop, 60 * 60_000);
process.stdin.on("data", stop);
process.stdin.on("end", stop).on("error", stop);
process.stdout.on("error", stop);
process.on("SIGTERM", stop);
const send = (prefix, frame) => { if (!stopping) process.stdout.write(prefix + encodeJsonLine(frame)); };
const denied = (code = "EACCES") => Object.assign(new Error("Shared filesystem operation denied."), { code });
async function call(effect, payload) {
  if (!active || stopping || pending.size >= 64) throw denied();
  const id = ++sequence;
  const result = new Promise(resolve => pending.set(id, resolve));
  send("C", { op: "effect", id, effect, payload });
  const reply = await result;
  if (reply.errno) throw denied(({ 2: "ENOENT", 5: "EIO", 13: "EACCES", 17: "EEXIST", 21: "EISDIR", 22: "EINVAL", 27: "EFBIG", 28: "ENOSPC", 75: "EOVERFLOW", 95: "ENOTSUP", 116: "ESTALE" })[reply.errno]);
  return reply.value;
}
const file = (method, name, extra) => call("file", { method, name, ...extra });
const files = {
  stat: name => name === "/" ? { kind: "dir", size: 0, mode: 0o555 } : file("stat", name),
  readDir: name => file("readDir", name),
  readFile: async (name, range) => Buffer.from(await file("readFile", name, range), "base64"),
  writeFile: (name, data) => file("writeFile", name, { data: Buffer.from(data).toString("base64") }),
  rename: (name, dest) => file("rename", name, { dest }),
  mkdir: name => file("mkdir", name), unlink: name => file("unlink", name), rmdir: name => file("rmdir", name),
};
async function before({ op, path: name, oldPath, newPath, flags }) {
  for (const p of [name, oldPath, newPath]) {
    if (!p) continue;
    if ((p === "/etc/gondolin" || p.startsWith("/etc/gondolin/")) &&
        !["open", "stat", "lstat", "read", "readdir", "release", "statfs"].includes(op)) throw denied();
    if (!p.startsWith("/shared/")) continue;
    if (["chmod", "link", "symlink", "chown", "mknod"].includes(op)) throw denied("ENOTSUP");
    const mutation = ["write", "truncate"].includes(op) || (op === "open" && (typeof flags === "number" ? !!(flags & 512) : String(flags ?? "").startsWith("w")));
    const writable = mutation || ["mkdir", "unlink", "rmdir", "rename"].includes(op) ||
      (op === "open" && (typeof flags === "number" ? !!(flags & (3 | 64 | 512)) : /[wa+]/.test(flags || "")));
    await file("check", p.slice(7), { writable, mutation });
  }
}

async function onRequest(request) {
  try {
    if (!active || stopping) return new Response("No active code invocation.", { status: 403 });
    const bytes = Buffer.from(await request.arrayBuffer());
    if (bytes.length > 256 * 1024) return new Response(null, { status: 413 });
    const headers = Object.fromEntries([...request.headers].filter(([name]) =>
      !["host", "connection", "content-length", "transfer-encoding", "accept-encoding", "user-agent", "proxy-connection"].includes(name)));
    const body = bytes.toString("utf8");
    const reply = await call("http", { method: request.method, url: request.url, headers,
      ...(!bytes.length ? {} : bytes.equals(Buffer.from(body)) ? { body } : { bodyBase64: bytes.toString("base64") }) });
    const payload = request.method === "HEAD" || [204, 205, 304].includes(reply.status) ? null :
      reply.encoding === "base64" ? Buffer.from(reply.body, "base64") : reply.body;
    return new Response(payload, { status: reply.status, headers: { "content-type": reply.contentType } });
  } catch { return new Response("Request denied.", { status: 403 }); }
}
async function verify(base, names, hashes) {
  for (const name of names) {
    if (!name.split("/").every(part => part && part !== "." && part !== ".." && !part.includes("\\")) || !fs.lstatSync(path.join(base, name)).isFile()) throw new Error("Invalid distribution.");
    const digest = createHash("sha256");
    for await (const part of fs.createReadStream(path.join(base, name))) digest.update(part);
    if (digest.digest("hex") !== hashes[name]) throw new Error("Guest distribution integrity check failed.");
  }
}
try {
  const release = JSON.parse(fs.readFileSync(path.join(distribution, "release.json"), "utf8"));
  await verify(distribution, ["package.json", "sdk.mjs", "gondolind", "controller.mjs", "framing.mjs", ...Object.keys(release.sums).filter(n => n.startsWith("vendored-node-vfs/"))], release.sums);
  const image = path.join(distribution, "image");
  await verify(image, ["manifest.json"], { "manifest.json": release.sums["image/manifest.json"] });
  const manifest = JSON.parse(fs.readFileSync(path.join(image, "manifest.json"), "utf8"));
  const hashes = Object.fromEntries(Object.entries(manifest.assets).map(([key, name]) => [name, manifest.checksums[key]]));
  await verify(image, Object.keys(hashes), hashes);
  if (stopping) throw new Error("Stopped.");
  process.env.GONDOLIN_GUEST_DIR = image;
  process.env.GONDOLIN_VIRTIOFS = "0"; // The same revocable sandboxfs transport on all hosts.
  const { VM, createObjectMount } = await import("./sdk.mjs");
  const created = await Promise.race([
    VM.create({
      startTimeoutMs: 150_000, native: { image, remote: true, connect: () => {
        const stream = new Socket({ fd: 3, readable: true, writable: true });
        const exited = new Promise(resolve => stream.once("close", () => resolve({ code: null })));
        stream.on("error", () => stream.destroy());
        return { write: data => stream.write(data), onStdout: listener => stream.on("data", listener),
          close: () => stream.end(), kill: () => stream.destroy(), exited };
      } },
      sandbox: { vmm: "qemu", qemuPath }, cpus: 1, memory: "1G", rootfs: { mode: "readonly" },
      tmpfs: { "/tmp": { size: "32m" }, "/work": { size: "128m" }, "/agent": { size: "8m" }, "/root": { size: "4m", mode: "0700" } },
      dns: { mode: "synthetic" }, allowWebSockets: false, maxHttpBodyBytes: 256 * 1024, maxHttpResponseBodyBytes: 2 * 1024 * 1024,
      httpHooks: { onRequest, isRequestAllowed: () => false, isIpAllowed: () => false },
      vfs: { mounts: { "/shared": createObjectMount(files, { commit: "close", cacheTtlMs: 0, maxCacheBytes: 0, maxFileBytes: 2 * 1024 * 1024, revalidateOnOpen: true }) }, hooks: { before } },
    }),
    lifetime.then(() => null),
  ]);
  if (!created || stopping) {
    await created?.close().catch(() => {});
    throw new Error("Stopped.");
  }
  vm = created;
  const cmd = ["/usr/bin/python3", "-IS", "/opt/unswitch/worker.py"];
  await Promise.race([vm.start(), lifetime]);
  if (stopping) throw new Error("Stopped.");
  let codeOpened = false;
  let stdio;
  async function execute(script) {
    active = true; busy = true;
    const stdout = [], stderr = [];
    let total = 0;
    const capture = chunks => new Writable({ write(part, _, done) {
      total += part.length;
      if (total > 1024 * 1024) stop(); else chunks.push(Buffer.from(part));
      done();
    } });
    let completed;
    try {
      const result = await vm.exec([...cmd, "code", script], { signal: abort.signal, stdout: capture(stdout), stderr: capture(stderr) });
      completed = { op: "exit", code: result.exitCode, signal: result.signal ? String(result.signal) : null, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
    } finally {
      active = false;
      // A background child or a deferred FUSE release can outlive this command.
      // Unblock the daemon even when the command's host review was cancelled, and reap orphan uid=1000 processes.
      denyOutstanding(13);
      if (!stopping) {
        await vm.exec(
          ["/usr/bin/python3", "-IS", "-c", "import os,signal\ntry:\n os.setresuid(1000,1000,1000)\n os.kill(-1,signal.SIGKILL)\nexcept Exception:\n pass"],
          { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2_000)]), stdout: "ignore", stderr: "ignore" },
        ).catch(() => {});
      }
    }
    busy = false;
    if (completed && !stopping) send("C", completed);
  }
  process.stdin.off("data", stop);
  attachJsonLineReader(process.stdin, line => {
    try {
      if (stdio) {
        // This VM has one role for its lifetime. MCP traffic is opaque to the controller.
        stdio.write(line + "\n");
      } else if (line[0] === "M" && !pi && !codeOpened) {
        const argv = JSON.parse(line.slice(1));
        if (!Array.isArray(argv) || argv.length < 1 || argv.length > 41 ||
            !argv.every(a => typeof a === "string" && !a.includes("\0"))) return stop();
        // active remains false. This guest has neither HTTP dispatch nor shared file authority.
        const stdout = new PassThrough();
        attachJsonLineReader(stdout, message => {
          try { process.stdout.write(encodeJsonLine(JSON.parse(message))); }
          catch { stop(); }
        }, { maxFrameBytes: 8 * 1024 * 1024, onOverflow: stop });
        stdio = vm.exec([...cmd, "stdio", ...argv], { stdin: true, stdout, stderr: "ignore", signal: abort.signal });
        Promise.resolve(stdio).then(stop, stop);
      } else if (line === "P+" && !pi && !codeOpened) {
        const stdout = new PassThrough();
        attachJsonLineReader(stdout, data => {
          try {
            send("P", JSON.parse(data));
          } catch {
            stop();
          }
        }, { onOverflow: stop });
        pi = vm.exec([...cmd, "pi"], { stdin: true, stdout, stderr: "ignore", signal: abort.signal });
        Promise.resolve(pi).then(stop, stop);
      } else if (line[0] === "P" && pi) pi.write(line.slice(1) + "\n");
      else if (line === "C+" && !codeOpened && !pi) { codeOpened = true; send("C", { op: "ready" }); }
      else if (line[0] === "C" && codeOpened) {
        const frame = JSON.parse(line.slice(1));
        if (frame.op === "exec" && !busy && typeof frame.script === "string" && Buffer.byteLength(frame.script) <= 128 * 1024) {
          void execute(frame.script).catch(stop);
        } else if (frame.op === "reply" && Number.isSafeInteger(frame.id) && frame.id > 0 && frame.id <= sequence) {
          const resolve = pending.get(frame.id);
          pending.delete(frame.id);
          resolve?.(frame);
        } else stop();
      } else stop();
    } catch { stop(); }
  }, { maxFrameBytes: 8 * 1024 * 1024, onOverflow: stop });
  process.stdout.write("UNSWITCH-GUEST/1\n");
  await lifetime;
} catch (error) {
  const detail = String(error?.message ?? "unknown startup error").replace(/[\p{C}\n]/gu, " ").slice(0, 400);
  process.stderr.write("Gondolin could not verify or start the run: " + detail + "\n");
  process.exitCode = 1;
} finally {
  stop();
  clearTimeout(deadline);
  await vm?.close().catch(() => {});
  process.stdin.destroy();

}

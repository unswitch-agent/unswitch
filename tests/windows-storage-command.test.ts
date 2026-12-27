import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { signWinHostReply, verifyWinHostRequest, WIN_HOST_PREFIX } from "../server/broker/win-host-bridge.ts";
import { unlockProfile } from "../server/store/profile.ts";
import { BINDING, CHATS_FORMAT, PROFILE, STATE } from "../server/store/profile-files.ts";

test("Windows maintenance can only launch offline storage commands", () => {
  const src = readFileSync("packaging/windows/launcher/StorageCommand.cs", "utf8");
  assert.match(src, /paths < 0 \|\| args\.Length != paths \+ 2/);
  assert.match(src, /server\/storage-command\.ts/);
  assert.match(src, /storageOnly = true/);
  assert.match(src, /UseShellExecute = false/);
  assert.doesNotMatch(src, /cmd\.exe|powershell\.exe|\/bin\/sh|NoteLog|--purge-data/);
  const bridge = readFileSync("packaging/windows/launcher/WinHostBridge.cs", "utf8");
  assert.match(bridge, /storageOnly && op != "storage_slot" && op != "storage_recovery"/);
});

// WSL runs the Linux entry point, so exercise the actual inherited pipe on Unix.
test("Windows offline maintenance authenticates the bridge, keeps secrets off the console and adds fresh slots",
  { skip: process.platform === "win32" }, async (t) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-wsl-storage-")));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const dir = join(base, "live");
    const backup = join(base, "backup copy");
    const restored = join(base, "restored");
    mkdirSync(dir);
    const slots = new Map<string, Buffer>();
    const getSlot = (slot: string, create: boolean) => {
      if (create) {
        assert.equal(slots.has(slot), false, "never replace an existing Windows key");
        slots.set(slot, randomBytes(32));
      }
      const key = slots.get(slot);
      assert.ok(key);
      return key;
    };
    let recovery = randomBytes(32);
    const original = await unlockProfile(dir, {
      keys: {
        earlier: () => false,
        open: async (slot, create) => ({
          key: getSlot(slot, create), status: { backend: "windows-dpapi", detail: "Fixture" },
        }),
      },
      recoveryFile: recovery,
      prompt: async () => { throw new Error("Unexpected prompt."); },
    });
    original.close();
    const run = async (...args: string[]) => {
      const secret = randomBytes(32).toString("hex");
      const command = spawn(process.execPath, ["--import", "tsx/esm", "server/storage-command.ts", ...args], {
        stdio: ["pipe", "pipe", "pipe"], timeout: 30000,
        env: { PATH: "/usr/bin:/bin", HOME: base, UNSWITCH_DATA_DIR: dir,
          TSX_DISABLE_CACHE: "1", UNSWITCH_WIN_HOST_BRIDGE: "1", UNSWITCH_LAUNCHER_SECRET_STDIN: "1" },
      });
      const closed = once(command, "close");
      command.stdin.write(secret + "\n");
      let logs = "";
      command.stderr.on("data", chunk => { logs += String(chunk); });
      const lines = createInterface({ input: command.stdout });
      for await (const line of lines) {
        if (!line.startsWith(WIN_HOST_PREFIX)) { logs += line; continue; }
        const frame = JSON.parse(line.slice(WIN_HOST_PREFIX.length));
        assert.ok(verifyWinHostRequest(secret, frame));
        const request = JSON.parse(frame.body);
        let body;
        if (frame.op === "storage_slot") {
          body = JSON.stringify({ key: getSlot(request.slot, request.create).toString("hex") });
        } else {
          assert.equal(frame.op, "storage_recovery");
          if (request.offer) recovery = Buffer.from(request.offer, "hex");
          body = JSON.stringify({ code: recovery.toString("hex") });
        }
        const mac = signWinHostReply(secret, frame.id, true, body);
        command.stdin.write(JSON.stringify({ type: "reply", id: frame.id, ok: true, body, mac }) + "\n");
      }
      const [code] = await closed;
      for (const value of [Buffer.from(secret,"hex"), recovery, ...slots.values()]) {
        assert.ok(!logs.includes(value.toString("hex")));
      }
      assert.equal(code, 0, logs);
    };
    await run("backup", backup);
    await run("verify", backup);
    await run("restore", backup, restored);
    await run("recover");
    assert.equal(slots.size, 3);
    const previous = recovery;
    await run("renew", join(base, "renewed"));
    assert.ok(!previous.equals(recovery));
    assert.equal(slots.size, 3);
  });

test("terminal purge requires the store ID, refuses Obsidian and legacy writer overlap and leaves separate data alone",
  { skip: process.platform === "win32" || !existsSync("/usr/bin/python3") }, async (t) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-purge-")));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const dir = join(base, "profile");
    mkdirSync(dir);
    const device = randomBytes(32);
    const start = async () => (await unlockProfile(dir, {
      keys: {
        earlier: () => false,
        open: async () => ({ key: Buffer.from(device), status: { backend: "env", detail: "Fixture" } }),
      },
      recoveryFile: randomBytes(32),
      prompt: async () => { throw new Error("Unexpected prompt."); },
    })).close();
    await start();
    const id = readFileSync(join(dir, BINDING), "utf8");
    const unrelated = join(dir, "keep.txt");
    writeFileSync(unrelated, "unchanged");
    const purge = (confirmation = id) => {
      const proc = spawnSync("/usr/bin/python3", ["-IS", "-c", String.raw`
import os, pty, sys
pid, fd = pty.fork()
if not pid:
    os.execv(sys.argv[2], sys.argv[2:])
out = b""
sent = False
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
    if b"to confirm" in out and not sent:
        os.write(fd, sys.argv[1].encode() + b"\n")
        sent = True
sys.exit(os.waitpid(pid, 0)[1] >> 8)
`, confirmation, process.execPath, "--import", "tsx/esm", "server/storage-command.ts", "purge"], {
        timeout: 20_000, encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", HOME: base, UNSWITCH_DATA_DIR: dir, TSX_DISABLE_CACHE: "1" },
      });
      assert.equal(proc.stderr, "");
      return proc.status;
    };
    assert.equal(purge("wrong"), 78);
    const stray = join(dir, "state.json", "legacy.md");
    writeFileSync(stray, "must stay");
    assert.equal(purge(), 78);
    assert.equal(readFileSync(stray, "utf8"), "must stay");
    rmSync(stray);
    mkdirSync(join(base, ".obsidian"));
    assert.equal(purge(), 78);
    assert.ok(existsSync(join(dir, STATE)));
    rmSync(join(base, ".obsidian"), { recursive: true });
    // What a stop while the state was being saved leaves.
    const unfinished = STATE + ".tmp-4321-0123456789ab";
    writeFileSync(join(dir, unfinished), "sealed");
    assert.equal(purge(), 0);
    for (const name of [PROFILE, STATE, unfinished, BINDING, CHATS_FORMAT]) assert.ok(!existsSync(join(dir, name)), name);
    assert.equal(readFileSync(unrelated, "utf8"), "unchanged");
    // The caches of the purged profile stay behind, and they must not stand in the way of a new one.
    mkdirSync(join(dir, "memory-index"));
    writeFileSync(join(dir, "memory-index", "mail-" + "0".repeat(64) + ".enc"), "unreadable");
    await start();
    assert.notEqual(readFileSync(join(dir, BINDING), "utf8"), id);
  });

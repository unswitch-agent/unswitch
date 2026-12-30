// The real Windows launcher: folders it lists and checks for sharing, files picked in File Explorer and the menu there, and
// its question in front of the Unswitch window.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";
import { WinHostBridge } from "../server/broker/win-host-bridge.ts";
import { compileBridgeHarness, compileCaptureFixture, windowsCompiler } from "./helpers/windows-launcher.ts";

const run = promisify(execFile);
const system = process.env.SystemRoot ?? "C:\\Windows";

test("the Windows launcher lists and checks folders, hands over picked files, and asks in front of Unswitch", { timeout: 180_000 }, async (t) => {
  if (!windowsCompiler()) return t.skip("Needs Windows with the .NET Framework compiler");
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "usw-folders-"));
  // The temporary folder is inside AppData, which is never shared.
  const home = fs.mkdtempSync(path.join(os.homedir(), "usw-share-"));
  const [harness, fixtureExe] = await Promise.all([compileBridgeHarness(bin), compileCaptureFixture(bin)]);
  const secret = "ef".repeat(32);
  const picked = { file: path.join(home, "Reunião & notas.txt"), folder: path.join(home, "picked"), link: path.join(home, "picked-link"), app: path.join(bin, "own.txt") };
  const launcher = spawn(harness, [secret, path.join(bin, "Unswitch"), ...Object.values(picked), path.join(home, "gone.txt")], { stdio: ["pipe", "pipe", "inherit"] });
  const bridge = new WinHostBridge({ secret, input: launcher.stdout, output: launcher.stdin });
  t.after(async () => {
    bridge.close();
    const closed = launcher.exitCode === null ? once(launcher, "close") : undefined;
    launcher.stdin.end();
    const timer = setTimeout(() => launcher.kill(), 4_000);
    await closed;
    clearTimeout(timer);
    for (const dir of [bin, home]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  assert.equal(await bridge.ping(60_000), true);

  await t.test("lists folder names as File Explorer shows them", async () => {
    for (const name of ["Notas de reunião", "alpha", ".git-data", "Hidden"]) fs.mkdirSync(path.join(home, name));
    fs.writeFileSync(path.join(home, "file.txt"), "x");
    execFileSync(path.join(system, "System32", "attrib.exe"), ["+h", path.join(home, "Hidden")]);
    const listing = await bridge.listFolders(home.toUpperCase());
    assert.equal(listing.path, fs.realpathSync.native(home));
    assert.deepEqual(listing.folders, ["alpha", "Notas de reunião"]);
    assert.deepEqual([listing.unreadable, listing.protected], [false, false]);
    const start = await bridge.listFolders("");
    assert.equal(start.path, start.home);
    assert.equal(start.protected, true);
    assert.ok(start.places.some((place) => place.name === "Home" && place.path === start.home));
    assert.ok(start.places.some((place) => place.name === "C:" && place.path === "C:\\"), JSON.stringify(start.places));
    await assert.rejects(bridge.listFolders(path.join(home, "missing")), /could not be found/);
  });

  await t.test("identifies a folder by where it really is, and refuses Windows' own places", async () => {
    const shared = path.join(home, "alpha");
    const found = await bridge.openFolder(shared.toUpperCase(), false);
    assert.equal(found.path, fs.realpathSync.native(shared));
    assert.match(found.volume, /^[0-9a-f]{8}$/);
    assert.equal(found.id, String(fs.statSync(shared, { bigint: true }).ino));
    const link = path.join(home, "link");
    fs.symlinkSync(shared, link, "junction");
    assert.deepEqual(await bridge.openFolder(link, false), found);
    fs.symlinkSync(system, path.join(home, "sneaky"), "junction");
    for (const place of [system, path.join(home, "sneaky"), path.join(system, "System32"), "C:\\", os.homedir(), path.dirname(os.homedir()), bin, process.env.ProgramData!]) {
      await assert.rejects(bridge.openFolder(place, false), /cannot be shared/, place);
    }
    await assert.rejects(bridge.openFolder(path.join(home, "file.txt"), false), /not a file/);
    for (const place of ["\\\\localhost\\C$\\Users", "\\\\?\\C:\\Users", "C:relative", "C:\\Users:stream", "/windows/c/Users"]) {
      await assert.rejects(bridge.openFolder(place, false), /on a drive of this computer/, place);
    }
    fs.mkdirSync(path.join(home, "a,uid=0"));
    await assert.rejects(bridge.openFolder(path.join(home, "a,uid=0"), false), /comma or semicolon/);
  });

  await t.test("looks at files only when someone picked them in File Explorer", async () => {
    const text = "Olá, ação. ".repeat(500), other = path.join(home, "other.txt");
    for (const file of [picked.file, picked.app, other]) fs.writeFileSync(file, text);
    fs.mkdirSync(picked.folder);
    fs.symlinkSync(system, picked.link, "junction");
    const seen = await bridge.seeHandedFile(picked.file.toUpperCase());
    assert.deepEqual({ ...seen, id: "" }, { path: fs.realpathSync.native(picked.file), folder: false, file: true, bytes: Buffer.byteLength(text), id: "", closed: false });
    const parts = [await bridge.readHandedFile(seen.path, seen.id, 0, 1000), await bridge.readHandedFile(seen.path, seen.id, 1000, 1_000_000)];
    assert.equal(Buffer.concat(parts).toString("utf8"), text);
    assert.equal((await bridge.readHandedFile(seen.path, seen.id, seen.bytes, 1000)).length, 0);
    const folder = await bridge.seeHandedFile(picked.folder);
    assert.deepEqual([folder.folder, folder.file, folder.closed], [true, false, false]);
    assert.equal((await bridge.seeHandedFile(picked.link)).closed, true, "a link into Windows' own folder");
    assert.equal((await bridge.seeHandedFile(picked.app)).closed, true, "app data");
    await assert.rejects(bridge.seeHandedFile(path.join(home, "gone.txt")), /could not be found/);
    for (const place of [other, path.join(system, "win.ini"), home]) {
      await assert.rejects(bridge.seeHandedFile(place), /not picked in File Explorer/, place);
      await assert.rejects(bridge.readHandedFile(place, seen.id, 0, 10), /not picked in File Explorer/, place);
    }
    fs.writeFileSync(picked.file, "Something else");
    await assert.rejects(bridge.readHandedFile(seen.path, seen.id, 0, 10), /changed while it was being read/);
  });

  await t.test("writes the menu for File Explorer and puts the files of one press together", async () => {
    await run(harness, ["--check-file-menu"], { timeout: 30_000 });
  });

  await t.test("asks above the Unswitch window, which owns the question", async () => {
    // The launcher recognizes Unswitch by a browser's program name and the window title.
    const browserExe = path.join(bin, "msedge.exe");
    fs.copyFileSync(fixtureExe, browserExe);
    const browser = spawn(browserExe, [], { stdio: ["pipe", "pipe", "inherit"] });
    const lines: AsyncIterator<string> = createInterface({ input: browser.stdout })[Symbol.asyncIterator]();
    try {
      const handle = String((await lines.next()).value);
      for (const command of ["unswitch", "front", "activate"]) {
        browser.stdin.write(`${command}\n`);
        assert.equal((await lines.next()).value, `ok ${command}`);
      }
      const ask = async (title: string, answer: string) => {
        const confirmed = bridge.confirm("Allow Unswitch to read files in this folder?", title, 20_000);
        const { stdout } = await run(harness, ["--answer", handle, title, answer], { timeout: 30_000 });
        t.diagnostic(stdout.trim());
        assert.match(stdout, /^owned=True above=True /);
        return confirmed;
      };
      assert.equal(await ask("Unswitch question 1", "allow"), true);
      assert.equal(await ask("Unswitch question 2", "close"), false);
      const started = Date.now();
      const unanswered = ask("Unswitch question 3", "wait").then((confirmed) => ({ confirmed, waited: Date.now() - started }));
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      browser.stdin.end();
      const { confirmed, waited } = await unanswered;
      assert.equal(confirmed, false);
      assert.ok(waited < 15_000, "Closing Unswitch must also end its question");
    } finally {
      if (browser.exitCode === null) browser.kill();
    }
  });
});

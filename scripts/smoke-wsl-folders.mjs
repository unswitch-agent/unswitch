// Shares a real Windows folder with the disposable CI distribution, through the real launcher code.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WinHostBridge } from "../server/broker/win-host-bridge.ts";
import { attachedFolders, fromWindowsPath } from "../shared/windows-paths.ts";
import { compileBridgeHarness } from "../tests/helpers/windows-launcher.ts";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const wsl = join(process.env.SystemRoot, "System32", "wsl.exe");
const inside = (script, ...args) => execFileSync(wsl, ["-d", "Unswitch", "-u", "unswitch", "--exec", "/bin/sh", "-ec", script, "_", ...args], {
  encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "inherit"],
});
const attached = () => attachedFolders(inside("cat /proc/self/mountinfo"));

const temp = mkdtempSync(join(process.env.RUNNER_TEMP, "folders-"));
const harness = await compileBridgeHarness(temp);
// Every character that a shell, a mount option or the mount table could misread, except those the launcher refuses.
const shared = join(temp, "Reunião 'final' $HOME #1 & more", "Inner");
mkdirSync(shared, { recursive: true });
writeFileSync(join(shared, "from-windows.txt"), "hello from Windows");

const secret = "ab".repeat(32);
const launcher = spawn(harness, [secret, join(temp, "Unswitch")], { stdio: ["pipe", "pipe", "inherit"] });
const bridge = new WinHostBridge({ secret, input: launcher.stdout, output: launcher.stdin });
try {
  assert.equal(await bridge.ping(60_000), true);
  assert.deepEqual(attached(), []);
  const checked = await bridge.openFolder(shared, false);
  assert.deepEqual(attached(), [], "Checking a folder must not attach it");
  assert.deepEqual(await bridge.openFolder(shared, true), checked);
  const folder = fromWindowsPath(checked.path);
  assert.deepEqual(attached(), [folder]);

  // The app's own user reads and saves as in a Linux folder, and Windows sees the result.
  assert.equal(inside('cat "$1/from-windows.txt"', folder), "hello from Windows");
  inside(`umask 077
    printf 'hello from Linux' > "$1/.draft"
    chmod 0644 "$1/.draft"
    test "$(stat -c %a "$1/.draft")" = 644
    test "$(stat -c %U "$1/.draft")" = unswitch
    mv "$1/.draft" "$1/from-linux.txt"
    test ! -x "$1/from-windows.txt"`, folder);
  assert.equal(readFileSync(join(shared, "from-linux.txt"), "utf8"), "hello from Linux");
  // The neighbors of a shared folder stay out of reach.
  assert.equal(inside('ls -A "$(dirname "$1")"', folder).trim(), "Inner");

  // File workers see the folder through bubblewrap, read-only when it is shared for reading.
  const confined = 'bwrap --unshare-all --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --ro-bind "$1" "$1" /bin/sh -c "$2" _ "$1"';
  assert.equal(inside(confined, folder, 'cat "$1/from-linux.txt"; ! touch "$1/blocked" 2>/dev/null'), "hello from Linux");

  // Code runs in a guest whose controller refuses mounted drives. A shared folder must not stop it.
  inside("/usr/local/libexec/unswitch-gondolin --status > /dev/null");

  await bridge.detachFolders([checked.path]);
  assert.deepEqual(attached(), []);
  assert.throws(() => inside('cat "$1/from-windows.txt" 2>/dev/null', folder));
  console.log("WSL read, changed and let go of a shared Windows folder.");
} finally {
  bridge.close();
  launcher.kill();
}

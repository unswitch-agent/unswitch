import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const installer = readFileSync(new URL("../install.ps1", import.meta.url), "utf8");
const probe = installer.match(/\$readyProbe = @'\r?\n([\s\S]+?)\r?\n'@/)[1];

test("the Windows installer accepts only a fresh ready file from the newly installed WSL broker", () => {
  // Run the actual inline node -e program against synthetic WSL files and /proc.
  const root = "/opt/unswitch/app/releases/1.0.0.new";
  const marker = "/home/unswitch/.local/share/unswitch/broker-private/runtime-ready.json";
  const ready = { pid: 42, port: 8787, version: "1.0.0", filesReady: true };
  const boot = "/usr/bin/node\0--disable-sigusr1\0server/boot.mjs\0";
  function run(snapshot, { stamp = 2n, record = ready, cwd = root, command = boot, mode = 0o600n, legacy = false } = {}) {
    const files = {
      [root + "/package.json"]: JSON.stringify({ version: ready.version }),
      [marker]: JSON.stringify(record),
      "/proc/42/cmdline": command,
    };
    const fs = {
      realpathSync: path => ({ "/opt/unswitch/app/current": root, "/proc/42/cwd": cwd })[path],
      existsSync: path => !legacy && path === root + "/cli/activate-install.mjs",
      readFileSync: path => files[path],
      lstatSync(path) {
        assert.equal(path, marker);
        return stamp && { isFile: () => true, uid: 1000n, mode, size: 100n, ino: 5n, ctimeNs: stamp };
      },
    };
    let result = 0;
    try {
      runInNewContext(probe, {
        require: name => name === "node:fs" && fs,
        process: { argv: ["node", snapshot], getuid: () => 1000, exit(code) { throw code; } },
        console: { log(value) { result = value; } },
      });
    } catch (error) {
      if (typeof error !== "number") throw error;
      return error;
    }
    return result;
  }
  const snapshot = run(undefined, { stamp: 1n });
  assert.equal(JSON.parse(snapshot).root, root);
  assert.equal(run(snapshot, { stamp: 1n }), 2, "unchanged marker still pending");
  assert.equal(run(snapshot, { stamp: null }), 2, "no marker yet");
  assert.equal(run(snapshot, { cwd: root + ".old" }), 1, "same version but another release directory");
  assert.equal(run(snapshot, { command: "/usr/bin/node\0unrelated.mjs\0" }), 1);
  assert.equal(run(snapshot, { record: { ...ready, version: "0.9.0" } }), 1);
  assert.equal(run(snapshot, { record: { ...ready, filesReady: false } }), 1);
  assert.equal(run(snapshot, { mode: 0o644n }), 1);
  assert.equal(run(undefined, { legacy: true }), 3);
  assert.equal(run(snapshot), 0);
});

const ps = process.platform === "win32" ? "powershell.exe" : "pwsh";
const hasPowerShell = process.platform === "win32" || spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]).status === 0;

test("install.ps1 restarts only a matching active tray and fails when its worker cannot be verified", { skip: !hasPowerShell }, () => {
  const format = installer.slice(installer.indexOf("function Format-WslArgs("), installer.indexOf("function Invoke-WslScript("));
  const capture = installer.slice(installer.indexOf("function Invoke-WslCapture("), installer.indexOf("function Restart-InstalledLauncher("));
  const restart = installer.slice(installer.indexOf("function Restart-InstalledLauncher("), installer.indexOf("function Ensure-WslConfHardened"));
  const start = installer.indexOf("    $launcherPath = Join-Path");
  const stop = installer.slice(start, installer.indexOf("    if ($needWslImport) {", start));
  const activate = installer.match(/^ +if \(\$trays.Count -gt 0\) \{ Restart-InstalledLauncher \$launcherPath \}/m)[0];
  assert.ok(installer.indexOf(activate) < installer.indexOf("Unswitch installed cleanly!"));
  execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
${format}
${capture}
# Verify the real .NET argument handling before mocking wsl.exe.
$wslExe = $env:TEST_NODE
$program = @'
${probe}
'@
$snapshot = '{"root":"/folder with spaces","version":"1.2.3","stamp":"1/2"}'
$echo = Invoke-WslCapture @('-e', 'console.log(process.argv[1] + process.argv[2])', $program, $snapshot)
if ($echo.ExitCode -ne 0 -or $echo.Stdout.Trim() -cne ($program + $snapshot)) { throw 'WSL arguments changed' }
$binDir = $PWD.Path
$needWslImport = $false
$tray = [pscustomobject]@{ Id = 12; Path = 'elsewhere' }
Add-Member -InputObject $tray -MemberType ScriptMethod -Name WaitForExit -Value { return $true }
$stops = $starts = $check = 0
function Get-Process { return $tray }
function Get-CimInstance { return @{ CommandLine = $commandLine } }
function Stop-Process { $script:stops++ }
function Start-Process([string] $FilePath, [string] $ArgumentList) {
    if ($FilePath -ne $tray.Path -or $ArgumentList -ne '--background') { throw 'wrong launcher' }
    $script:starts++
    return @{ HasExited = $false }
}
function Invoke-WslScript {}
function Invoke-WslCapture([string[]] $WslArgs) {
    if ($WslArgs[-1] -eq 'snapshot') { return @{ ExitCode = $check } }
    if ($WslArgs[-2] -ne '-e') { throw 'wrong probe arguments' }
    return @{ ExitCode = 0; Stdout = 'snapshot' }
}
${restart}
function Invoke-Upgrade {
${stop}
${activate}
}
Invoke-Upgrade
if ($starts -or $stops) { throw 'unrelated process was disturbed' }
$tray.Path = Join-Path $binDir 'Unswitch.exe'
$commandLine = 'Unswitch.exe --storage'
try { Invoke-Upgrade; throw 'expected refusal' } catch { if ($_ -notmatch 'storage maintenance') { throw } }
if ($starts -or $stops) { throw 'storage command was disturbed' }
$commandLine = 'Unswitch.exe --background'
Invoke-Upgrade
if ($starts -ne 1 -or $stops -ne 1) { throw 'expected one restart' }
$check = 1
try { Invoke-Upgrade; throw 'expected failed verification' } catch { if ($_ -notmatch 'could not be verified') { throw } }
exit 0
`], { env: { ...process.env, TEST_NODE: process.execPath }, timeout: 15000 });
});

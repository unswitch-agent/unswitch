import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("install.ps1 installs the ARM64 files on an ARM PC even if .NET reports X64", { skip: !hasPowerShell }, () => {
  const arch = installer.slice(installer.indexOf("function Get-WindowsArch("), installer.indexOf("$arch = Get-WindowsArch"));
  assert.match(installer, /^\$arch = Get-WindowsArch \(\[Environment\]::GetEnvironmentVariable\('PROCESSOR_ARCHITECTURE', 'Machine'\)\) /m);
  const out = execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
${arch}
$Arm64 = [System.Runtime.InteropServices.Architecture]::Arm64
$X64 = [System.Runtime.InteropServices.Architecture]::X64
@((Get-WindowsArch 'ARM64' $X64), (Get-WindowsArch 'ARM64' $Arm64), (Get-WindowsArch $null $Arm64), (Get-WindowsArch 'AMD64' $X64), (Get-WindowsArch $null $X64)) -join ','
`], { encoding: "utf8", timeout: 15000 });
  assert.equal(out.trim(), "arm64,arm64,arm64,x64,x64");
});

test("install.ps1 removes its own failed import, also when nothing in it can start, and never a profile", { skip: !hasPowerShell }, () => {
  const remove = installer.slice(installer.indexOf("function Remove-FailedWslImport"), installer.indexOf("# After a restart, Windows starts this copy"));
  const rollback = installer.match(/^    \} catch \{\r?\n        # Only roll back a verified import[\s\S]+?^    \}/m)[0];
  function run({ created = true, rootfs = "", repo = "", keys = false, probe = 1, unregister = 0 } = {}) {
    return execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
$createdNewWslDistro = $${created}; $WslRootfs = '${rootfs}'; $LocalRepo = '${repo}'
function Test-ExistingWindowsKeys { return $${keys} }
# The real one may wrap its text at the width of the console.
function Write-Warning([string] $Message) { [Console]::WriteLine($Message) }
function Invoke-WslCapture([string[]] $WslArgs) {
    [Console]::WriteLine('wsl ' + ($WslArgs -join ' '))
    if ($WslArgs[0] -eq '--unregister') { return @{ ExitCode = ${unregister} } }
    return @{ ExitCode = ${probe} }
}
${remove}
try {
    try {
        throw 'setup failed'
${rollback}
} catch { [Console]::WriteLine("error: $_") }
`], { encoding: "utf8", timeout: 15000 }).split(/\r?\n/).filter(Boolean);
  }
  const probe = "wsl -d Unswitch -u root --exec /usr/bin/test -e /home/unswitch/.local/share/unswitch";
  const removed = run();
  assert.deepEqual([removed[0], removed[1], removed.at(-1)], [probe, "wsl --unregister Unswitch", "error: setup failed"]);
  assert.match(removed.join("\n"), /Removed the unfinished/);
  const stuck = run({ unregister: 1 });
  assert.match(stuck.join("\n"), /Before you try again, run: wsl --unregister Unswitch/);
  assert.equal(stuck.at(-1), "error: setup failed");
  assert.deepEqual(run({ probe: 0 }), [probe, "error: setup failed"], "a profile is never removed");
  for (const kept of [{ keys: true }, { created: false }, { rootfs: "C:\\own.tar.gz" }, { repo: "C:\\repo" }])
    assert.deepEqual(run(kept), ["error: setup failed"], JSON.stringify(kept));
});

test("install.ps1 offers to install WSL 2, and continues after the restart", { skip: !hasPowerShell }, t => {
  const setup = installer.slice(installer.indexOf("$resumed = "), installer.indexOf("$assetStage = ''"));
  const first = installer.indexOf("    if (-not (Initialize-Wsl)) { return }");
  assert.ok(first > 0 && first < installer.indexOf("& $wslExe -l -q"), "nothing uses WSL before it is ready");
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "wsl-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const resume = join(dir, "continue-setup.ps1");
  // `ready` lists what each check of WSL finds, `answers` what the person types. Without answers, the real prompt runs and nobody is there.
  function run({ ready, answers, install = "@{ ExitCode = 0 }", repo = "", file = "setup.ps1", folder = dir } = {}) {
    rmSync(resume, { force: true });
    const script = join(dir, file);
    writeFileSync(script, `
param([string] $Version = '')
$ErrorActionPreference = 'Stop'
${process.platform === "win32" ? "" : "$env:SystemRoot = '/w'"}
$LocalRepo = '${repo}'; $WslRootfs = ''; $explicitReleaseBase = $false; $FromSource = $false; $NoDesktopShortcut = $false
$continueFile = '${join(folder, "continue-setup.ps1")}'
$script:ready = @(${ready.map(value => "$" + value).join(", ")})
$script:answers = @(${(answers ?? []).map(value => "$" + value).join(", ")})
$script:checked = $script:asked = 0
function Say([string] $Text) { [Console]::WriteLine($Text) }
function Invoke-FakeWsl { if ("$args" -ne '--status') { throw 'wrong WSL command' }; $global:LASTEXITCODE = 0 }
$wslExe = 'Invoke-FakeWsl'
function Get-Service { if ($script:ready[$script:checked++]) { return 'vmcompute' } }
function Write-Host([string] $Text) { Say $Text }
function Start-Process($FilePath, $ArgumentList, $Verb, [switch] $Wait, [switch] $PassThru) {
    Say "start $FilePath $ArgumentList as $Verb"
    return ${install}
}
function Restart-Computer { Say 'restart' }
function Test-Path { return $true }
function Set-ItemProperty($LiteralPath, $Name, $Value) { Say "set $LiteralPath $Name $Value" }
${setup}
${answers ? "function Read-YesNo([string] $Question) { Say \"ask $Question\"; return $script:answers[$script:asked++] }" : ""}
try { Say "ready: $(Initialize-Wsl)" } catch { Say "error: $_" }
`);
    const out = execFileSync(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Version", "v9.9.9"],
      { encoding: "utf8", timeout: 15000, input: "" });
    return out.split(/\r?\n/).filter(Boolean);
  }
  const started = "start Invoke-FakeWsl --install --no-distribution as RunAs";
  assert.deepEqual(run({ ready: [true] }), ["ready: True"], "a PC with WSL sees nothing new");

  for (const refused of [run({ ready: [false] }), run({ ready: [false], answers: [false] })]) {
    assert.ok(!refused.includes(started), "nothing is installed without a yes");
    assert.match(refused.at(-1), /^error: Unswitch needs WSL 2\. To install it yourself/);
  }
  assert.ok(run({ ready: [false, true], answers: [true] }).includes(started));
  assert.equal(run({ ready: [false, true], answers: [true] }).at(-1), "ready: True", "no restart if none is needed");

  const restarted = run({ ready: [false, false], answers: [true, true] });
  assert.deepEqual(restarted.slice(-2), ["restart", "ready: False"]);
  const entry = restarted.find(line => line.startsWith("set "));
  assert.match(entry, /^set HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce UnswitchSetup ".+powershell\.exe" /);
  assert.ok(entry.endsWith(` -NoProfile -ExecutionPolicy Bypass -NoExit -File "${resume}" -Version v9.9.9`), entry);
  assert.match(restarted.join("\n"), /continues when you sign in again/);
  assert.equal(readFileSync(resume, "utf8"), readFileSync(join(dir, "setup.ps1"), "utf8"), "the same installer continues");

  const later = run({ ready: [false, false], answers: [true, false] });
  assert.ok(!later.includes("restart") && later.some(line => line.startsWith("set ")) && existsSync(resume));
  for (const manual of [{ repo: "C:\\repo" }, { folder: join(dir, "x".repeat(260)) }]) {
    const out = run({ ready: [false, false], answers: [true, false], ...manual });
    assert.match(out.join("\n"), /run the install command again/);
    assert.ok(!out.some(line => line.startsWith("set ")) && !existsSync(resume));
  }

  assert.match(run({ ready: [false], answers: [true], install: "$(throw 'canceled by the user')" }).at(-1), /did not get administrator permission/);
  assert.match(run({ ready: [false], answers: [true], install: "@{ ExitCode = 5 }" }).at(-1), /could not be installed \(exit 5\)/);
  const again = run({ ready: [false], answers: [], file: "continue-setup.ps1" });
  assert.equal(again.length, 1, "a second attempt never asks again by itself");
  assert.match(again[0], /^error: WSL 2 is still not ready/);
});

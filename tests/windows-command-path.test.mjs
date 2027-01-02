// `unswitch` as people type it on Windows, in PowerShell and in Command Prompt.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const windows = process.platform === "win32";
const ps = windows ? "powershell.exe" : "pwsh";
const hasPowerShell = windows || spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]).status === 0;
const setup = fs.readFileSync(new URL("../packaging/windows/install-icon.ps1", import.meta.url), "utf8");
const shim = setup.match(/-Value '(@[^']+)' -Encoding ASCII/)[1];

test("setup puts only the command's own folder on the path, and replaces the one of older versions", { skip: !hasPowerShell }, () => {
  const add = setup.slice(setup.indexOf("function Add-CommandFolder("), setup.indexOf("$userPath ="));
  const run = (value) => execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", `
$binDir = 'C:\\U\\bin'; $cliDir = 'C:\\U\\cli'
${add}
[Console]::Write((Add-CommandFolder '${value}'))`], { encoding: "utf8" });
  assert.equal(run(""), "C:\\U\\cli");
  assert.equal(run("C:\\a;c:\\u\\BIN\\;C:\\b"), "C:\\a;C:\\b;C:\\U\\cli");
  assert.equal(run("C:\\U\\cli;C:\\b;"), "C:\\U\\cli;C:\\b;", "nothing to change");
  assert.equal(run("C:\\U\\cli;C:\\U\\bin;C:\\b"), "C:\\b;C:\\U\\cli");
});

test("PowerShell and Command Prompt both run the command, next to an app of the same name", { skip: !windows }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch command "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [bin, cli] = ["bin", "cli"].map(name => path.join(root, name));
  for (const dir of [bin, cli]) fs.mkdirSync(dir);
  const system = path.join(process.env.SystemRoot, "System32");
  // Any other program will do in place of the app: it does not print what the command prints.
  fs.copyFileSync(path.join(system, "whoami.exe"), path.join(bin, "Unswitch.exe"));
  fs.copyFileSync("packaging/windows/unswitch.cmd", path.join(bin, "unswitch.cmd"));
  fs.writeFileSync(path.join(bin, "unswitch.ps1"), "Write-Output \"command $($args -join ',')\"\nexit 7\n");
  fs.writeFileSync(path.join(cli, "unswitch.cmd"), shim + "\r\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(path|psexecutionpolicypreference)$/i.test(name)));
  env.Path = [system, path.join(system, "WindowsPowerShell", "v1.0"), cli].join(";");
  const typed = 'unswitch update --version "v1 2"';
  for (const [shell, args] of [
    ["cmd.exe", ["/d", "/s", "/c", `"${typed}"`]],
    ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Restricted", "-Command", `${typed}; exit $LASTEXITCODE`]],
  ]) {
    const ran = spawnSync(shell, args, { env, encoding: "utf8", windowsVerbatimArguments: shell === "cmd.exe", timeout: 30_000 });
    assert.equal(ran.stdout.trim(), "command update,--version,v1 2", `${shell}: ${ran.stderr}`);
    assert.equal(ran.status, 7, shell);
  }
});

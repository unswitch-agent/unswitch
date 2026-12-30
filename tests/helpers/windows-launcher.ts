// Compiles the real Windows launcher sources into small test programs with the built-in .NET Framework compiler.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { readWindowsLauncherSources } from "../../scripts/win-bridge-contract-check.ts";

const run = promisify(execFile);

export function windowsCompiler(): string | undefined {
  if (process.platform !== "win32") return undefined;
  const root = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return ["Framework64", "Framework"]
    .map((dir) => path.join(root, "Microsoft.NET", dir, "v4.0.30319", "csc.exe"))
    .find((file) => fs.existsSync(file));
}

async function compile(args: string[]): Promise<void> {
  const compiler = windowsCompiler();
  if (!compiler) throw new Error(".NET Framework 4 csc.exe not available");
  try {
    await run(compiler, ["/nologo", ...args], { timeout: 120_000, windowsHide: true });
  } catch (err) {
    const output = err as { stdout?: string; stderr?: string };
    throw new Error(`csc.exe failed:\n${output.stdout ?? ""}\n${output.stderr ?? ""}`, { cause: err });
  }
}

/** The launcher's own bridge code, driven over stdin and stdout. */
export async function compileBridgeHarness(outDir: string): Promise<string> {
  const exe = path.join(outDir, "BridgeHarness.exe");
  const wpf = path.join(path.dirname(windowsCompiler() ?? ""), "WPF");
  const automation = ["UIAutomationClient.dll", "UIAutomationTypes.dll", "WindowsBase.dll"].map((name) => path.join(wpf, name));
  await compile([
    "/target:exe",
    "/main:BridgeHarness",
    `/out:${exe}`,
    ...["System", "System.Drawing", "System.Security", "System.Windows.Forms", "System.Web.Extensions"].map((name) => `/r:${name}.dll`),
    ...(automation.slice(0, 2).every((file) => fs.existsSync(file))
      ? [...automation.filter((file) => fs.existsSync(file)).map((file) => `/r:${file}`), "/define:HAS_UIA"]
      : []),
    ...readWindowsLauncherSources(process.cwd())!.files,
    path.resolve("tests/WindowsRecoveryChecks.cs"),
    path.resolve("tests/WindowsConfirmChecks.cs"),
    path.resolve("tests/WindowsFileMenuChecks.cs"),
    path.resolve("tests/WindowsBridgeHarness.cs"),
  ]);
  return exe;
}

/** A window with known colors, text and password fields, for checking what a capture shows. */
export async function compileCaptureFixture(outDir: string): Promise<string> {
  const exe = path.join(outDir, "CaptureFixture.exe");
  await compile(["/target:exe", `/out:${exe}`, "/r:System.Drawing.dll", "/r:System.Windows.Forms.dll", path.resolve("tests/WindowsCaptureFixture.cs")]);
  return exe;
}

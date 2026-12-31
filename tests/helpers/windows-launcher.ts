// A simulated Windows launcher for every system, and the real one, compiled into small test programs with the built-in
// .NET Framework compiler.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { readWindowsLauncherSources } from "../../scripts/win-bridge-contract-check.ts";
import { signWinHostReply, WIN_HOST_PREFIX, WinHostBridge, type WinHostRequestFrame } from "../../server/broker/win-host-bridge.ts";

const run = promisify(execFile);

export type LauncherCall = { op: string; args: Record<string, unknown> };

/** A bridge to a simulated launcher that records each signed request and signs its answer. */
export function connectLauncher(calls: LauncherCall[], answer: (op: string, args: Record<string, unknown>) => Promise<object>): WinHostBridge {
  const secret = "win-live-fixture-secret-0123456789";
  const [input, output] = [new PassThrough(), new PassThrough()];
  let pending = "";
  output.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines.filter((item) => item.startsWith(WIN_HOST_PREFIX))) {
      const frame = JSON.parse(line.slice(WIN_HOST_PREFIX.length)) as WinHostRequestFrame;
      const args = JSON.parse(frame.body) as Record<string, unknown>;
      const reply = (ok: boolean, result: object) => {
        const body = JSON.stringify(result);
        input.write(JSON.stringify({ type: "reply", id: frame.id, ok, body, mac: signWinHostReply(secret, frame.id, ok, body) }) + "\n");
      };
      calls.push({ op: frame.op, args });
      void answer(frame.op, args).then((result) => reply(true, result), (err: unknown) => reply(false, { error: String(err) }));
    }
  });
  return new WinHostBridge({ secret, input, output });
}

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

/** Stands in for the program of Tailscale's Windows app. */
export async function compileTailscaleFixture(outDir: string): Promise<string> {
  const exe = path.join(outDir, "tailscale.exe");
  await compile(["/target:exe", `/out:${exe}`, path.resolve("tests/WindowsTailscaleFixture.cs")]);
  return exe;
}

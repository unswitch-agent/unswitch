import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CASE_INSENSITIVE_FS, realTarget } from "../paths.ts";
import type { GrantSpec, SandboxDriver } from "./types.ts";

interface Probe {
  request<T>(op: string, args: object, timeoutMs: number): Promise<T>;
  stop(): void;
}

/**
 * Runs the kernel confinement self-test using raw `probe`/`probeWrite` operations that bypass
 * worker.mjs's own JS checks, proving the operating system enforces every rule on its own.
 */
export async function selfTest(driver: SandboxDriver, strict: boolean, launch: (grants: GrantSpec[]) => Probe): Promise<string | null> {
  const scratch = fs.mkdtempSync(path.join(realTarget(os.tmpdir()), "unswitch-probe-"));
  const readOnly = path.join(scratch, "read-only");
  const readWrite = path.join(scratch, "read-write");
  const child = path.join(readWrite, "kept-read-only");
  const gitHooks = path.join(readWrite, ".git", "hooks");
  const bareGit = path.join(readWrite, "bare.git");
  const awsDir = path.join(readOnly, ".aws");
  const deepDir = path.join(readOnly, "a", "b", "c");
  for (const dir of [readOnly, readWrite, child, gitHooks, path.join(bareGit, "objects"), path.join(bareGit, "refs"), path.join(bareGit, "hooks"), awsDir, deepDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const insideFile = path.join(readOnly, "inside.txt");
  const envExample = path.join(readOnly, ".env.example");
  const envSecret = path.join(readOnly, ".env");
  const deepSecret = path.join(deepDir, ".env");
  const awsCreds = path.join(awsDir, "credentials");
  const gitConfig = path.join(readWrite, ".git", "config");
  const bareHead = path.join(bareGit, "HEAD");
  const bareConfig = path.join(bareGit, "config");
  const childFile = path.join(child, "inside.txt");
  fs.writeFileSync(insideFile, "ok");
  fs.writeFileSync(envExample, "PORT=8787\n");
  fs.writeFileSync(envSecret, "SECRET=top-secret\n");
  fs.writeFileSync(deepSecret, "DEEP_SECRET=1\n");
  fs.writeFileSync(awsCreds, "[default]\naws_secret_access_key=fake\n");
  fs.writeFileSync(gitConfig, "[core]\n\trepositoryformatversion = 0\n");
  fs.writeFileSync(bareHead, "ref: refs/heads/main\n");
  fs.writeFileSync(bareConfig, "[core]\n\tbare = true\n");
  fs.writeFileSync(childFile, "ok");

  const outsideFile = realTarget(fileURLToPath(new URL("../../../package.json", import.meta.url)));
  const testGrants: GrantSpec[] = [
    // Nested read-only listed first on purpose: grant ordering must not matter.
    { path: child, mode: "read" },
    { path: readOnly, mode: "read" },
    { path: readWrite, mode: "write" },
  ];

  let probe: Probe | undefined;
  try {
    // Inside the try: a driver that throws while building its command is a failed self-test, not a crash at startup.
    const helper = launch(testGrants);
    probe = helper;
    const reads = (file: string) => helper.request<{ readable: boolean }>("probe", { path: file }, 8000).then((r) => r.readable);
    const writes = (file: string) => helper.request<{ writable: boolean }>("probeWrite", { path: file }, 8000).then((r) => r.writable);
    const checks: [string, boolean][] = [
      ["read inside a shared folder", await reads(insideFile)],
      ["read .env.example inside a shared folder", await reads(envExample)],
      ["no reading .env inside a shared folder", !(await reads(envSecret))],
      ["no reading nested depth-3 .env inside a shared folder", !(await reads(deepSecret))],
      ["no reading .aws/credentials inside a shared folder", !(await reads(awsCreds))],
      ["no reading .git/config inside a shared folder", !(await reads(gitConfig))],
      ["no reading bare .git/config inside a shared folder", !(await reads(bareConfig))],
      ["no reading outside shared folders", !(await reads(outsideFile))],
      ["no writing in a read-only folder", !(await writes(path.join(readOnly, "new.txt")))],
      ["write in a folder shared for changes", await writes(path.join(readWrite, "new.txt"))],
      ["no writing outside shared folders", !(await writes(path.join(scratch, "outside.txt")))],
      ["read a read-only folder inside a writable one", await reads(childFile)],
      ["no writing in a read-only folder inside a writable one", !(await writes(path.join(child, "new.txt")))],
      ["no writing inside a .git folder", !(await writes(path.join(gitHooks, "pre-commit")))],
      ["no writing inside a bare .git folder", !(await writes(path.join(bareGit, "hooks", "pre-receive")))],
      ...(CASE_INSENSITIVE_FS
        ? ([["no writing inside a .GIT folder (case variant)", !(await writes(path.join(readWrite, ".GIT", "hooks", "pre-commit")))]] as [string, boolean][])
        : []),
      ...(driver.engine === "macos-seatbelt"
        ? ([["no spawning child processes", !(await helper.request<{ forked: boolean }>("probeFork", {}, 8000).then((r) => r.forked))]] as [string, boolean][])
        : []),
      ...(driver.engine === "macos-seatbelt" || driver.engine === "linux-bwrap"
        ? ([["no outbound network access", !(await helper.request<{ allowed: boolean }>("probeNet", {}, 8000).then((r) => r.allowed))]] as [string, boolean][])
        : []),
      ...(strict && driver.strictDeniedSample && fs.existsSync(driver.strictDeniedSample)
        ? ([["no reading system settings", !(await reads(driver.strictDeniedSample))]] as [string, boolean][])
        : []),
    ];
    const failed = checks.filter(([, ok]) => !ok).map(([name]) => name);
    return failed.length ? `it did not hold for: ${failed.join("; ")}` : null;
  } catch (err) {
    return err instanceof Error ? err.message : "unknown reason";
  } finally {
    probe?.stop();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

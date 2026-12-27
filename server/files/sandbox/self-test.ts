import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realTarget } from "../paths.ts";
import { CASE_INSENSITIVE_FS } from "../rules.mjs";
import type { GrantSpec, SandboxDriver } from "./types.ts";
import { accessVerdict, networkNamespaceVerdict, type ProbeVerdict } from "../../security/sandbox-evidence.ts";

interface ProbeResult {
  readable?: boolean;
  writable?: boolean;
  forked?: boolean;
  allowed?: boolean;
  code?: string;
  namespace?: string;
}

interface Probe {
  request(op: string, args: { path?: string }, timeoutMs: number): Promise<ProbeResult>;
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

  const outsideFile = path.join(scratch, "outside.txt");
  fs.writeFileSync(outsideFile, "outside");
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
    const { engine } = driver;
    const failed: string[] = [];
    function check(label: string, verdict: ProbeVerdict, expected: "allowed" | "denied") {
      if (verdict !== expected) failed.push(label + " (" + verdict + ")");
    }
    const read = async (file: string, label: string, denied?: "hidden" | "sentinel") => {
      const r = await helper.request("probe", { path: file }, 8000);
      check(label, accessVerdict(engine, r.readable, r.code, denied), denied ? "denied" : "allowed");
    };
    const write = async (file: string, label: string, denied?: "hidden" | "read-only") => {
      const r = await helper.request("probeWrite", { path: file }, 8000);
      check(label, accessVerdict(engine, r.writable, r.code, denied), denied ? "denied" : "allowed");
    };
    await read(insideFile, "read inside a shared folder");
    await read(envExample, "read .env.example inside a shared folder");
    await read(envSecret, "no reading .env inside a shared folder", "sentinel");
    await read(deepSecret, "no reading nested depth-3 .env inside a shared folder", "sentinel");
    await read(awsCreds, "no reading .aws/credentials inside a shared folder", "hidden");
    await read(gitConfig, "no reading .git/config inside a shared folder", "hidden");
    await read(bareConfig, "no reading bare .git/config inside a shared folder", "hidden");
    await read(outsideFile, "no reading outside shared folders", "hidden");
    await write(path.join(readOnly, "new.txt"), "no writing in a read-only folder", "read-only");
    await write(path.join(readWrite, "new.txt"), "write in a folder shared for changes");
    await write(outsideFile, "no writing outside shared folders", "read-only");
    await read(childFile, "read a read-only folder inside a writable one");
    await write(path.join(child, "new.txt"), "no writing in a read-only folder inside a writable one", "read-only");
    await write(path.join(gitHooks, "pre-commit"), "no writing inside a .git folder", "hidden");
    await write(path.join(bareGit, "hooks", "pre-receive"), "no writing inside a bare .git folder", "hidden");
    if (CASE_INSENSITIVE_FS) {
      await write(path.join(readWrite, ".GIT", "hooks", "pre-commit"), "no writing inside a .GIT folder (case variant)", "hidden");
    }
    const fork = await helper.request("probeFork", {}, 8000);
    check("no executing another program", accessVerdict(engine, fork.forked, fork.code, "seccomp"), "denied");
    if (engine === "linux-bwrap") {
      const chmod = await helper.request("probeChmod", { path: path.join(readWrite, "new.txt") }, 8000);
      check("no changing file modes", accessVerdict(engine, chmod.allowed, chmod.code, "seccomp"), "denied");
    }
    const net = await helper.request("probeNet", {}, 8000);
    const network = engine === "linux-bwrap"
      ? networkNamespaceVerdict(fs.readlinkSync("/proc/self/ns/net"), net.namespace)
      : accessVerdict(engine, net.allowed, net.code);
    check("no outbound network access", network, "denied");
    if (strict && driver.strictDeniedSample) {
      await read(driver.strictDeniedSample, "no reading system settings", "hidden");
      // ENOENT in the namespace only proves masking if the corresponding host file is readable.
      fs.accessSync(driver.strictDeniedSample, fs.constants.R_OK);
    }
    return failed.length ? `it did not hold for: ${failed.join("; ")}` : null;
  } catch (err) {
    return err instanceof Error ? err.message : "unknown reason";
  } finally {
    probe?.stop();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

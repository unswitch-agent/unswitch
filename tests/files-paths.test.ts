import { fileTarget, withReviewedFile } from "../server/files/target.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { after, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-files-paths-data-"));
process.env.UNSWITCH_DATA_DIR = tempDataDir;

after(() => {
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

const { unshareable } = await import("../server/files/grants.ts");
const { attachJsonLineReader, encodeJsonLine } = await import("../server/workers/framing.mjs");
const {
  alwaysDenied,
  APP_ROOT,
  bestGrant,
  hasUnsafePathChars,
  inGitFolder,
  inside,
  insideFolded,
  isAlwaysDenied,
  isSecretFile,
  realTarget,
} = await import("../server/files/paths.ts");
const { isAutoRunOrScript } = await import("../server/files/rules.mjs");
const { FILE_TOOLS, reviewedFile } = await import("../server/files/tools.ts");
const { DATA_DIR, defaultDataDir, user } = await import("../server/store/db.ts");

const WORKER = fileURLToPath(new URL("../server/files/worker.mjs", import.meta.url));

const workerEnv = process.platform === "linux"
  ? { ...process.env, LD_PRELOAD: path.join(path.dirname(WORKER), "build/file-filter.node") } : process.env;

function runWorkerOp(
  grants: { path: string; mode: string }[],
  op: string,
  args: object,
  denied: string[] = alwaysDenied(),
  notesRoots: string[] = [],
  preload?: string,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  return new Promise((resolve, reject) => {
    const config = JSON.stringify({ grants, denied, notesRoots });
    const child = spawn(process.execPath, [...(preload ? ["--import", preload] : []), WORKER, config], { env: workerEnv, stdio: ["pipe", "pipe", "pipe"] });
    const rl = readline.createInterface({ input: child.stdout });
    let sent = false;
    rl.on("line", (line) => {
      const msg = JSON.parse(line) as { ready?: boolean; id?: number; ok?: boolean; result?: unknown; error?: string };
      if (msg.ready && !sent) {
        sent = true;
        child.stdin.write(`${JSON.stringify({ id: 1, op, args })}\n`);
        return;
      }
      if (msg.id === 1) {
        child.kill("SIGKILL");
        resolve({ ok: Boolean(msg.ok), result: msg.result, error: msg.error });
      }
    });
    child.on("error", reject);
  });
}

describe("file sandbox path rules", () => {
  it("checks directory containment without prefix confusion and respects case sensitivity", () => {
    assert.equal(inside("/tmp/work", "/tmp/work", false), true);
    assert.equal(inside("/tmp/work", "/tmp/work/notes.md", false), true);
    assert.equal(inside("/tmp/work", "/tmp/workspace/notes.md", false), false);
    assert.equal(inside("/", "/tmp/work", false), true);
    // Case-insensitive volumes (macOS APFS / Windows NTFS) must treat case variants as equal.
    assert.equal(inside("/Users/me/Library/LaunchAgents", "/Users/me/Library/LAUNCHAGENTS/evil.plist", true), true);
    assert.equal(inside("/Users/me/Library/LaunchAgents", "/Users/me/Library/LAUNCHAGENTS/evil.plist", false), false);
  });

  it("detects .git folders including uppercase/mixed-case bypass attempts on case-insensitive OSes", () => {
    assert.equal(inGitFolder("/Users/dev/proj/.git/config", true), true);
    assert.equal(inGitFolder("/Users/dev/proj/.GIT/hooks/pre-commit", true), true);
    assert.equal(inGitFolder("/Users/dev/proj/.Git/config", true), true);
    assert.equal(inGitFolder("/Users/dev/proj/.gitignore", true), false);
    assert.equal(inGitFolder("/Users/dev/proj/src/index.ts", true), false);
  });

  it("blocks system subdirectories and ~/Library while permitting ~/Library/CloudStorage", () => {
    const home = realTarget(os.homedir());
    assert.ok(unshareable(home), "home root must be unshareable");
    assert.ok(unshareable("/private/etc/ssh"), "subdirectory of /private/etc must be unshareable");
    assert.ok(unshareable("/Library/Preferences"), "subdirectory of /Library must be unshareable");
    assert.ok(unshareable(path.join(home, "Library")), "~/Library must be unshareable");
    assert.ok(unshareable(path.join(home, "Library", "Keychains")), "~/Library/Keychains must be unshareable");
    assert.equal(unshareable(path.join(home, "Library", "CloudStorage", "GoogleDrive")), null);
  });

  it("blocks secret env, private keys, nested credential dirs, terraform state, and .git/config while keeping templates readable", () => {
    assert.equal(isSecretFile("/proj/.env"), true);
    assert.equal(isSecretFile("/proj/.ENV"), true);
    assert.equal(isSecretFile("/proj/.env.local"), true);
    assert.equal(isSecretFile("/proj/.env.production"), true);
    assert.equal(isSecretFile("/proj/server.key"), true);
    assert.equal(isSecretFile("/proj/cert.PEM"), true);
    assert.equal(isSecretFile("/proj/id_rsa"), true);
    assert.equal(isSecretFile("/proj/id_ed25519"), true);
    assert.equal(isSecretFile("/proj/.npmrc"), true);
    assert.equal(isSecretFile("/proj/credentials.json"), true);
    assert.equal(isSecretFile("/proj/terraform.tfstate"), true);
    assert.equal(isSecretFile("/proj/terraform.tfstate.backup"), true);
    assert.equal(isSecretFile("/proj/prod.tfvars"), true);
    assert.equal(isSecretFile("/proj/.git/config"), true);
    assert.equal(isSecretFile("/proj/.aws/credentials"), true);
    assert.equal(isSecretFile("/proj/.ssh/config"), true);
    assert.equal(isSecretFile("/proj/kubeconfig"), true);
    assert.equal(isSecretFile("/proj/auth.json"), true);
    assert.equal(isSecretFile("/proj/token.json"), true);
    assert.equal(isSecretFile("/proj/corp.ovpn"), true);
    assert.equal(isSecretFile("/proj/backup.age"), true);
    assert.equal(isSecretFile("/proj/AuthKey.p8"), true);

    assert.equal(isSecretFile("/proj/.env.example"), false);
    assert.equal(isSecretFile("/proj/.env.sample"), false);
    assert.equal(isSecretFile("/proj/.env.template"), false);
    assert.equal(isSecretFile("/proj/id_ed25519.pub"), false);
    assert.equal(isSecretFile("/proj/notes.md"), false);
  });

  it("flags auto-executing configs, Obsidian plugins, MCP configs, and scripts for mandatory review, and rejects bidi/control path chars", () => {
    assert.equal(isAutoRunOrScript("/proj/.envrc"), true);
    assert.equal(isAutoRunOrScript("/proj/.husky/pre-commit"), true);
    assert.equal(isAutoRunOrScript("/proj/.vscode/tasks.json"), true);
    assert.equal(isAutoRunOrScript("/proj/.claude/settings.json"), true);
    assert.equal(isAutoRunOrScript("/proj/.github/workflows/ci.yml"), true);
    assert.equal(isAutoRunOrScript("/proj/.obsidian/plugins/myplugin/main.js"), true);
    assert.equal(isAutoRunOrScript("/proj/.devcontainer/devcontainer.json"), true);
    assert.equal(isAutoRunOrScript("/proj/.gitattributes"), true);
    assert.equal(isAutoRunOrScript("/proj/.mcp.json"), true);
    assert.equal(isAutoRunOrScript("/proj/CLAUDE.md"), true);
    assert.equal(isAutoRunOrScript("/proj/AGENTS.md"), true);
    assert.equal(isAutoRunOrScript("/proj/package.json"), true);
    assert.equal(isAutoRunOrScript("/proj/deploy.sh"), true);
    assert.equal(isAutoRunOrScript("/proj/run.ps1"), true);
    assert.equal(isAutoRunOrScript("/proj/helper.py"), true);
    assert.equal(isAutoRunOrScript("/proj/README.md"), false);
    assert.equal(isAutoRunOrScript("/proj/notes.txt"), false);

    // Unicode NFD/NFC normalization and bidi/zero-width override detection
    assert.equal(inside("/tmp/caf\u00e9", "/tmp/cafe\u0301/file.md", true), true);
    assert.equal(hasUnsafePathChars("/proj/safe.md"), false);
    assert.equal(hasUnsafePathChars("/proj/evil\u202emd.sh"), true);
    assert.equal(hasUnsafePathChars("/proj/zero\u200bwidth.md"), true);
  });

  it("picks the most specific matching folder grant", () => {
    const grants = [
      { id: "parent", path: "/Users/dev/Docs", mode: "write" },
      { id: "child", path: "/Users/dev/Docs/Locked", mode: "read" },
    ];
    assert.equal(bestGrant(grants, "/Users/dev/Docs/readme.md")?.id, "parent");
    assert.equal(bestGrant(grants, "/Users/dev/Docs/Locked/secret.md")?.id, "child");
    assert.equal(bestGrant(grants, "/Users/dev/Other/file.md"), undefined);
  });

  it("permanently denies sensitive home directories, agent configs, app root, and data dir", () => {
    const denied = alwaysDenied();
    for (const rel of [".ssh", ".aws", ".claude", ".gemini", ".codex", ".cursor"]) {
      const target = realTarget(path.join(os.homedir(), rel));
      assert.ok(denied.some((p) => inside(p, target)), `~/${rel} must be always denied`);
    }
    assert.ok(denied.includes(realTarget(DATA_DIR)), "DATA_DIR must be always denied");
    assert.ok(denied.includes(realTarget(APP_ROOT)), "APP_ROOT must be always denied");

    // Default data directory resolves to the OS user app-data folder, never inside the repo (and separate from installHome on Windows).
    assert.equal(defaultDataDir("darwin", {}, "/Users/alex"), path.posix.join("/Users/alex", "Library", "Application Support", "Unswitch"));
    assert.equal(defaultDataDir("win32", { LOCALAPPDATA: "C:\\Users\\alex\\AppData\\Local" }, "C:\\Users\\alex"), path.win32.join("C:\\Users\\alex\\AppData\\Local", "Unswitch", "data"));
    assert.equal(defaultDataDir("linux", {}, "/home/alex"), path.posix.join("/home/alex", ".local", "share", "unswitch"));
    assert.equal(defaultDataDir("linux", { XDG_DATA_HOME: "/home/alex/.data-home" }, "/home/alex"), path.posix.join("/home/alex/.data-home", "unswitch"));
  });

  it("worker.mjs refuses reading .env, refuses writing .GIT/hooks, and allows .env.example", async () => {
    const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-worker-test-")));
    try {
      fs.mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".env"), "API_KEY=super-secret");
      fs.writeFileSync(path.join(dir, ".env.example"), "API_KEY=");
      const grants = [{ path: dir, mode: "write" }];

      const secretRead = await runWorkerOp(grants, "read", { path: path.join(dir, ".env") });
      assert.equal(secretRead.ok, false);
      assert.match(secretRead.error ?? "", /never opened/i);

      const templateRead = await runWorkerOp(grants, "read", { path: path.join(dir, ".env.example") });
      assert.equal(templateRead.ok, true);

      const gitWrite = await runWorkerOp(grants, "write", { path: path.join(dir, ".GIT", "hooks", "pre-commit"), content: "#!/bin/sh\necho pwn" });
      if (process.platform === "darwin" || process.platform === "win32") {
        assert.equal(gitWrite.ok, false);
        assert.match(gitWrite.error ?? "", /\.git/i);
      }

      const lowerGitWrite = await runWorkerOp(grants, "write", { path: path.join(dir, ".git", "hooks", "pre-commit"), content: "#!/bin/sh\necho pwn" });
      assert.equal(lowerGitWrite.ok, false);
      assert.match(lowerGitWrite.error ?? "", /\.git/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses executable and auto-run files for a folder that allows changes", () => {
    const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-write-review-")));
    const uid = "test-review-user";
    try {
      const execFile = path.join(dir, "run_tool");
      fs.writeFileSync(execFile, "#!/bin/sh\necho hi\n", { mode: 0o755 });
      const state = user(uid);
      state.folders = [{ id: "fld_1", path: dir, name: "tmp", mode: "write", writePolicy: "never" as const, addedAt: Date.now() }];

      const writeTool = FILE_TOOLS.find((t) => t.name === "files_write")!;
      const ctx = { userId: uid, chatId: "c1", chatTitle: "t", projectId: null, memoryAllowed: false };

      // Ordinary text files follow the folder permission.
      const normal = writeTool.review!({ path: path.join(dir, "notes.md"), content: "hello" }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(path.join(dir, "notes.md"))) });
      assert.equal(normal.outcome, "allow");

      // A folder consent cannot authorize scripts or executables.
      const script = writeTool.review!({ path: path.join(dir, "deploy.sh"), content: "fixture" }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(path.join(dir, "deploy.sh"))) });
      assert.equal(script.outcome, "refuse");

      // Execute bits also protect existing files.
      const existingExec = writeTool.review!({ path: execFile, content: "echo replaced" }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(execFile)) });
      assert.equal(existingExec.outcome, "refuse");

      // Secret file write is refused outright.
      const secret = writeTool.review!({ path: path.join(dir, ".env"), content: "SECRET=1" }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(path.join(dir, ".env"))) });
      assert.equal(secret.outcome, "refuse");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("files_edit applies targeted edits atomically and enforces all security guardrails", async () => {
    const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-edit-test-")));
    const uid = "test-edit-user";
    try {
      const todoPath = path.join(dir, "Todo.md");
      const original = "- [ ] Today:\r\n    - [x] existing done task\r\n    - [ ] existing open task\r\n\r\n## Archive\r\n" + "line\r\n".repeat(200);
      fs.writeFileSync(todoPath, original);
      fs.writeFileSync(path.join(dir, ".env"), "KEY=secret\n");
      fs.mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
      const execScript = path.join(dir, "deploy.sh");
      fs.writeFileSync(execScript, "#!/bin/sh\necho old\n", { mode: 0o755 });

      const grants = [{ path: dir, mode: "write" }];

      // 1. Targeted edit preserves CRLF and the rest of the file untouched.
      const edited = await runWorkerOp(grants, "edit", {
        path: todoPath,
        edits: [
          {
            old_text: "- [ ] Today:\n    - [x] existing done task",
            new_text: "- [ ] Today:\n    - [ ] new USPS task\n    - [x] existing done task",
          },
        ],
      });
      assert.equal(edited.ok, true);
      const updated = fs.readFileSync(todoPath, "utf8");
      assert.ok(updated.includes("- [ ] Today:\r\n    - [ ] new USPS task\r\n    - [x] existing done task"));
      assert.ok(updated.endsWith("line\r\n"));

      // 2. Ambiguous match fails atomically without modifying the file.
      const beforeFail = updated;
      const ambiguous = await runWorkerOp(grants, "edit", {
        path: todoPath,
        edits: [{ old_text: "line", new_text: "changed" }],
      });
      assert.equal(ambiguous.ok, false);
      assert.match(ambiguous.error ?? "", /more than one/i);
      assert.equal(fs.readFileSync(todoPath, "utf8"), beforeFail);

      // 3. Missing match fails atomically without modifying the file.
      const missing = await runWorkerOp(grants, "edit", {
        path: todoPath,
        edits: [{ old_text: "does-not-exist-anywhere", new_text: "x" }],
      });
      assert.equal(missing.ok, false);
      assert.match(missing.error ?? "", /did not match/i);
      assert.equal(fs.readFileSync(todoPath, "utf8"), beforeFail);

      // 4. Security boundaries: read-only grant, .env, .git / .GIT, and symlinks all refused.
      const roRes = await runWorkerOp([{ path: dir, mode: "read" }], "edit", {
        path: todoPath,
        edits: [{ old_text: "new USPS task", new_text: "nope" }],
      });
      assert.equal(roRes.ok, false);

      const envRes = await runWorkerOp(grants, "edit", {
        path: path.join(dir, ".env"),
        edits: [{ old_text: "KEY=secret", new_text: "KEY=hacked" }],
      });
      assert.equal(envRes.ok, false);
      assert.match(envRes.error ?? "", /never opened/i);

      const gitRes = await runWorkerOp(grants, "edit", {
        path: path.join(dir, process.platform === "darwin" ? ".GIT" : ".git", "hooks", "pre-commit"),
        edits: [{ old_text: "#!/bin/sh", new_text: "#!/bin/sh\necho pwn" }],
      });
      assert.equal(gitRes.ok, false);
      assert.match(gitRes.error ?? "", /\.git/i);

      const outsideDir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-outside-")));
      const outsideFile = path.join(outsideDir, "secret.txt");
      fs.writeFileSync(outsideFile, "do not touch\n");
      const escapeLink = path.join(dir, "escape-link.md");
      fs.symlinkSync(outsideFile, escapeLink);
      try {
        const escapeRes = await runWorkerOp(grants, "edit", {
          path: escapeLink,
          edits: [{ old_text: "do not touch", new_text: "pwned" }],
        });
        assert.equal(escapeRes.ok, false);
        assert.match(escapeRes.error ?? "", /outside/i);
        assert.equal(fs.readFileSync(outsideFile, "utf8"), "do not touch\n");
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }

      // 5. Tool review gate: shows clean diff preview, refuses symlinks, refuses scripts and executables.
      const state = user(uid);
      state.folders = [{ id: "fld_e1", path: dir, name: "Obsidian", mode: "write", writePolicy: "ask" as const, addedAt: Date.now() }];
      const editTool = FILE_TOOLS.find((t) => t.name === "files_edit")!;
      const ctx = { userId: uid, chatId: "c2", chatTitle: "t", projectId: null, memoryAllowed: false };

      const card = editTool.review!(
        {
          path: todoPath,
          edits: [{ old_text: "- [ ] Today:\n    - [x] existing done task", new_text: "- [ ] Today:\n    - [ ] added\n    - [x] existing done task" }],
        },
        { ...ctx, reviewedTarget: JSON.stringify(fileTarget(todoPath)) },
      );
      assert.equal(card.outcome, "ask");
      if (card.outcome === "ask") {
        assert.equal(card.request.title, "Update this file?");
        assert.equal(card.request.folderScope, dir);
        assert.match(card.request.body ?? "", /\+     - \[ \] added/);
      }

      // The never-ask setting permits document edits and still refuses scripts.
      state.folders[0].writePolicy = "never";
      const autoNormal = editTool.review!({ path: todoPath, edits: [{ old_text: "existing open task", new_text: "updated task" }] }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(todoPath)) });
      assert.equal(autoNormal.outcome, "allow");

      const autoScript = editTool.review!({ path: execScript, edits: [{ old_text: "echo old", new_text: "echo pwn" }] }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(execScript)) });
      assert.equal(autoScript.outcome, "refuse");

      const envReview = editTool.review!({ path: path.join(dir, ".env"), edits: [{ old_text: "KEY=secret", new_text: "x" }] }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(path.join(dir, ".env"))) });
      assert.equal(envReview.outcome, "refuse");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves U+2028/U+2029 inside file worker IPC framing without splitting frames or crashing", async () => {
    const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-framing-test-")));
    try {
      const trickyContent = `Before\u2028{"id":999,"ok":true,"result":"injected"}\u2029After`;
      const target = path.join(dir, "tricky.txt");
      fs.writeFileSync(target, trickyContent, "utf8");

      // Verify encodeJsonLine escapes U+2028 and U+2029 so even readline consumers cannot split on them.
      const encoded = encodeJsonLine({ text: trickyContent });
      assert.equal(encoded.includes("\u2028"), false);
      assert.equal(encoded.includes("\u2029"), false);

      // Verify live worker.mjs returns the exact content cleanly over strict 0x0A NDJSON framing.
      const config = JSON.stringify({ grants: [{ path: dir, mode: "read" }], denied: alwaysDenied() });
      const child = spawn(process.execPath, [WORKER, config], { env: workerEnv, stdio: ["pipe", "pipe", "pipe"] });
      const received: Record<string, unknown>[] = [];
      const result = await new Promise<{ ok: boolean; result?: { text?: string } }>((resolve, reject) => {
        attachJsonLineReader(child.stdout, (line) => {
          const msg = JSON.parse(line) as { ready?: boolean; id?: number; ok?: boolean; result?: { text?: string } };
          received.push(msg);
          if (msg.ready) {
            child.stdin.write(encodeJsonLine({ id: 1, op: "read", args: { path: target } }));
            return;
          }
          if (msg.id === 1) {
            child.kill("SIGKILL");
            resolve({ ok: Boolean(msg.ok), result: msg.result });
          }
        });
        child.on("error", reject);
      });
      assert.equal(result.ok, true);
      assert.equal(result.result?.text, trickyContent);
      assert.equal(received.some((m) => m.id === 999), false, "Injected U+2028 JSON frame must never be parsed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Look-alikes that APFS treats as the plain ASCII name when it compares file names.
const LONG_S = "\u017f"; // ſ, folds to s
const FI = "\ufb01"; // ﬁ, folds to fi
const ST = "\ufb06"; // ﬆ, folds to st

describe("look-alike names, backslashes and the wider name lists", () => {
  it("folds Unicode look-alikes in every check that denies or forces review, and keeps containment strict", () => {
    // Forced review.
    assert.equal(isAutoRunOrScript(`/proj/deploy.${LONG_S}h`), true);
    assert.equal(isAutoRunOrScript(`/proj/Make${FI}le`), true);
    assert.equal(isAutoRunOrScript(`/proj/.v${LONG_S}code/ta${LONG_S}ks.json`), true);
    assert.equal(isAutoRunOrScript(`/proj/AGENT${LONG_S}.md`), true);
    assert.equal(isAutoRunOrScript(`/proj/ju${ST}file`), true);
    // Secret files and folders.
    assert.equal(isSecretFile(`/proj/.${LONG_S}${LONG_S}h/x`), true);
    assert.equal(isSecretFile(`/proj/id_r${LONG_S}a`), true);
    assert.equal(isSecretFile(`/proj/.aw${LONG_S}/con${FI}g`), true);
    assert.equal(isSecretFile("/proj/secrets.j\uff53on"), true, "fullwidth letters fold too: over-matching is the safe direction");
    // .git, including when the caller relies on the default.
    assert.equal(inGitFolder("/proj/.\uff47it/hooks/pre-commit"), true);
    assert.equal(inGitFolder("/proj/.GIT/hooks/pre-commit"), true);
    assert.equal(inGitFolder("/proj/.GIT/hooks/pre-commit", false), false, "an explicit exact-case comparison is still available");
    // Always-denied places.
    const home = realTarget(os.homedir());
    assert.equal(isAlwaysDenied(path.join(home, `.${LONG_S}${LONG_S}h`, "authorized_keys")), true);
    assert.equal(isAlwaysDenied(path.join(home, ".config", `${FI}sh`, "config.fish")), true);
    assert.equal(isAlwaysDenied(path.join(home, "Documents", "notes.md")), false);
    assert.equal(insideFolded("/a/ssh", `/a/${LONG_S}${LONG_S}h/x`), true);
    assert.equal(insideFolded("/a/ssh", "/a/sshx/x"), false);

    // Containment keeps the strict comparison: a look-alike folder is not inside the shared one.
    assert.equal(inside("/share/sub", `/share/${LONG_S}ub/x.txt`, true), false);
    assert.equal(inside("/share/first", `/share/${FI}rst/x.txt`, true), false);
    const grants = [
      { id: "outer", path: "/share", mode: "write" },
      { id: "inner", path: "/share/sub", mode: "read" },
    ];
    assert.equal(bestGrant(grants, `/share/${LONG_S}ub/x.txt`, true)?.id, "outer");
    // Ordinary names are untouched.
    assert.equal(isAutoRunOrScript("/proj/Stra\u00dfe.md"), false);
    assert.equal(isSecretFile("/proj/Stra\u00dfe.md"), false);
  });

  it("treats a backslash as a separator on Windows only", { skip: process.platform === "win32" }, async () => {
    assert.equal(inside("/share/sub", "/share/sub\\x.txt", false), false);
    assert.equal(inside("/share/sub", "/share/sub\\x.txt", true), false);
    assert.equal(bestGrant([{ id: "sub", path: "/share/sub" }], "/share/sub\\x.txt"), undefined);

    // Through the worker: a grant on <dir>/sub must not reach the file "sub\x.txt" in <dir>.
    const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-backslash-")));
    try {
      const sub = path.join(dir, "sub");
      fs.mkdirSync(sub);
      const sibling = path.join(dir, "sub\\x.txt");
      fs.writeFileSync(sibling, "outside the shared folder\n");
      const grants = [{ path: sub, mode: "write" }];
      const read = await runWorkerOp(grants, "read", { path: sibling });
      assert.equal(read.ok, false);
      assert.match(read.error ?? "", /outside/i);
      const write = await runWorkerOp(grants, "write", { path: sibling, content: "pwned" });
      assert.equal(write.ok, false);
      assert.match(write.error ?? "", /outside/i);
      assert.equal(fs.readFileSync(sibling, "utf8"), "outside the shared folder\n");
      const inside1 = await runWorkerOp(grants, "write", { path: path.join(sub, "ok.txt"), content: "fine" });
      assert.equal(inside1.ok, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("forces review for the wider list of names that lead to code or instructions running later", () => {
    for (const name of [
      ".direnv/bin/hook",
      ".gemini/settings.json",
      ".codex/config.toml",
      "site.code-workspace",
      ".cargo/config.toml",
      ".cargo/config",
      "App.xcodeproj/project.pbxproj",
      "Resize.workflow/Contents/document.wflow",
      "Tool.app/Contents/Info.txt",
      ".cursorrules",
      ".windsurfrules",
      ".clinerules",
      ".clinerules/01-style.md",
      "GEMINI.md",
      "QWEN.md",
      "qwen.local.md",
      "CRUSH.md",
      "Crush.local.md",
      "WARP.md",
      "OpenCode.md",
      "opencode.local.md",
      "IFLOW.md",
      "CODEBUDDY.md",
      "replit.md",
      ".github/copilot-instructions.md",
      "Jenkinsfile",
      "flake.nix",
      "site-packages/evil.pth",
      "a.vbe",
      "a.jse",
      "a.wsf",
      "a.wsh",
      "a.scr",
      "a.url",
      "a.lnk",
      "a.reg",
      "a.hta",
      "a.psd1",
    ]) {
      assert.equal(isAutoRunOrScript(`/proj/${name}`), true, `${name} must force review`);
    }
    for (const name of ["notes/cargo/config.toml", "config.toml", "happy.md", "workflow/notes.md", "my.apps/readme.md",
      "quarterly.md", "warped.md", "crushed-it.md", "replit-notes.md", "my-qwen.md"]) {
      assert.equal(isAutoRunOrScript(`/proj/${name}`), false, `${name} is an ordinary name`);
    }
  });

  it("treats the wider list of secret names as secret and keeps the template exceptions readable", () => {
    for (const name of [
      ".envrc",
      "prod.env",
      "Prod.ENV",
      "app.env.local",
      "app.env.example",
      "service-account-prod.json",
      "service_account_key.json",
      "gcp-credentials-2024.json",
      "aws_credentials.json",
      "client_secret_1234.apps.googleusercontent.com.json",
      "id_ed25519_sk",
      "id_ecdsa_sk",
      "id_ed25519_sk.old",
      "kubeconfig",
      "kubeconfig-prod.yaml",
      "prod.tfvars.json",
      ".vault-token",
      "host.keytab",
      ".cargo/credentials.toml",
      "credentials.toml",
      ".yarnrc.yml",
      ".YARNRC.YML",
      ".git/config.worktree",
      ".git/worktrees/feature/config.worktree",
      "mirror.git/worktrees/feature/config.worktree",
      "myapp-firebase-adminsdk-ab1cd-0123456789.json",
      "MyApp-Firebase-AdminSDK-ab1cd.json",
      "myapp_firebase_adminsdk.json",
    ]) {
      assert.equal(isSecretFile(`/proj/${name}`), true, `${name} must be a secret file`);
    }
    for (const name of [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.defaults", "id_ed25519_sk.pub", "id_rsa.pub", "environment.md", "tsconfig.json", "client.json", "my.envelope",
      "firebase.json", "yarn.lock", ".cargo/config.toml", "worktree.md", "firebase-adminsdk.md"]) {
      assert.equal(isSecretFile(`/proj/${name}`), false, `${name} must stay readable`);
    }
  });

  it("files_write refuses look-alike protected names even when the folder no longer asks", () => {
    const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-lookalike-review-")));
    const uid = "test-lookalike-user";
    try {
      const state = user(uid);
      state.folders = [{ id: "fld_l1", path: dir, name: "tmp", mode: "write", writePolicy: "never" as const, addedAt: Date.now() }];
      const writeTool = FILE_TOOLS.find((t) => t.name === "files_write")!;
      const ctx = { userId: uid, chatId: "c3", chatTitle: "t", projectId: null, memoryAllowed: false };
      assert.equal(writeTool.review!({ path: path.join(dir, "plain.md"), content: "x" }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(path.join(dir, "plain.md"))) }).outcome, "allow");
      for (const name of [`deploy.${LONG_S}h`, `Make${FI}le`, `.v${LONG_S}code/ta${LONG_S}ks.json`, `AGENT${LONG_S}.md`]) {
        const review = writeTool.review!({ path: path.join(dir, name), content: "x" }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(path.join(dir, name))) });
        assert.equal(review.outcome, "refuse", name);
      }
      for (const name of [`.${LONG_S}${LONG_S}h/x`, `id_r${LONG_S}a`, "prod.env", ".envrc"]) {
        assert.equal(writeTool.review!({ path: path.join(dir, name), content: "x" }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(path.join(dir, name))) }).outcome, "refuse", `${name} must be refused`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("worker.mjs refuses look-alike secret, .git-like and always-denied names for new files, and the new secret names", async () => {
    const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-worker-lookalike-")));
    try {
      const grants = [{ path: dir, mode: "write" }];
      const denied = [...alwaysDenied(), path.join(dir, "closed")];
      for (const name of [`.${LONG_S}${LONG_S}h/x`, `id_r${LONG_S}a`, "prod.env", "app.env.local", ".envrc", "kubeconfig-prod", "host.keytab", "client_secret_1.json", "id_ed25519_sk"]) {
        const res = await runWorkerOp(grants, "write", { path: path.join(dir, name), content: "x" }, denied);
        assert.equal(res.ok, false, `${name} must be refused`);
        assert.match(res.error ?? "", /never opened/i);
        assert.equal(fs.existsSync(path.join(dir, name)), false);
      }
      // "closed" does not exist yet, so nothing on disk canonicalises the look-alike spelling.
      const closed = await runWorkerOp(grants, "write", { path: path.join(dir, `clo${LONG_S}ed`, "x.txt"), content: "x" }, denied);
      assert.equal(closed.ok, false);
      assert.match(closed.error ?? "", /never available/i);
      const git = await runWorkerOp(grants, "write", { path: path.join(dir, ".\uff47it", "hooks", "pre-commit"), content: "x" }, denied);
      assert.equal(git.ok, false);
      assert.match(git.error ?? "", /\.git/i);
      // Templates stay readable, but hidden files are never written.
      const template = await runWorkerOp(grants, "write", { path: path.join(dir, ".env.example"), content: "PORT=\n" }, denied);
      assert.equal(template.ok, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("moving and deleting folders through worker.mjs", () => {
  it("refuses a folder that is, holds or would replace something protected, and leaves it untouched", async () => {
    const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-worker-folders-")));
    try {
      const put = (rel: string, text = "x") => {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), text);
      };
      put("parent/ro/kept.md", "read only\n");
      put("proj/.git/HEAD", "ref: refs/heads/main\n");
      put("proj/readme.md");
      put("keys/sub/prod.env", "SECRET=1\n");
      put("links/a.md");
      fs.symlinkSync(path.join(dir, "links", "a.md"), path.join(dir, "links", "alias.md"));
      put("holds/closed/data.txt");
      put("plain/a.md", "hello\n");
      put("other/c.md");
      put("other/plain.txt", "not a note\n");

      const grants = [
        { path: dir, mode: "write" },
        { path: path.join(dir, "parent", "ro"), mode: "read" },
        // Shared earlier, no longer on disk: nothing may be moved into its place or above it.
        { path: path.join(dir, "future", "ro"), mode: "read" },
      ];
      const denied = [...alwaysDenied(), path.join(dir, "holds", "closed")];
      const run = (op: string, args: object) => runWorkerOp(grants, op, args, denied);

      const cases: [string, RegExp][] = [
        ["parent", /shared folder|empty folders/i],
        ["proj", /\.git|empty folders/i],
        ["keys", /empty folders/i],
        ["links", /empty folders/i],
        ["holds", /never available|empty folders/i],
      ];
      for (const [name, why] of cases) {
        const moved = await run("rename", { from: path.join(dir, name), to: path.join(dir, `${name}-moved`) });
        assert.equal(moved.ok, false, `moving ${name} must be refused`);
        assert.match(moved.error ?? "", /empty folders/i);
        const removed = await run("remove", { path: path.join(dir, name) });
        assert.equal(removed.ok, false, `deleting ${name} must be refused`);
        assert.match(removed.error ?? "", why);
        assert.equal(fs.existsSync(path.join(dir, name)), true);
        assert.equal(fs.existsSync(path.join(dir, `${name}-moved`)), false);
      }
      assert.equal(fs.readFileSync(path.join(dir, "parent", "ro", "kept.md"), "utf8"), "read only\n");
      assert.equal(fs.readFileSync(path.join(dir, "keys", "sub", "prod.env"), "utf8"), "SECRET=1\n");

      // The shared root itself, and the read-only folder inside it.
      assert.equal((await run("rename", { from: dir, to: `${dir}-moved` })).ok, false);
      assert.equal((await run("remove", { path: dir })).ok, false);
      assert.equal((await run("remove", { path: path.join(dir, "parent", "ro") })).ok, false);
      assert.equal((await run("rename", { from: path.join(dir, "parent", "ro"), to: path.join(dir, "ro-moved") })).ok, false);

      // Where a folder lands is checked too.
      const ontoGrant = await run("rename", { from: path.join(dir, "other"), to: path.join(dir, "future") });
      assert.equal(ontoGrant.ok, false);
      assert.match(ontoGrant.error ?? "", /shared folder|empty folders/i);
      const ontoKeys = await run("rename", { from: path.join(dir, "other"), to: path.join(dir, ".aws") });
      assert.equal(ontoKeys.ok, false);
      assert.match(ontoKeys.error ?? "", /keys and sign-ins/i);
      const ontoGit = await run("rename", { from: path.join(dir, "other"), to: path.join(dir, ".git") });
      assert.equal(ontoGit.ok, false);
      assert.equal(fs.existsSync(path.join(dir, "other", "c.md")), true);

      // Ordinary folders, including one with a dot in its name, still work.
      const made = await run("mkdir", { path: path.join(dir, "new folder", "v1.2") });
      assert.equal(made.ok, true);
      assert.equal(fs.statSync(path.join(dir, "new folder", "v1.2")).isDirectory(), true);
      assert.equal((await run("remove", { path: path.join(dir, "plain", "a.md") })).ok, true);
      const moved = await run("rename", { from: path.join(dir, "plain"), to: path.join(dir, "new folder", "plain 2.0"), requireMarkdown: true });
      assert.equal(moved.ok, true, moved.error ?? "");
      assert.equal(fs.statSync(path.join(dir, "new folder", "plain 2.0")).isDirectory(), true);
      const note = await run("rename", { from: path.join(dir, "other", "c.md"), to: path.join(dir, "other", "d.md"), requireMarkdown: true });
      assert.equal(note.ok, true, note.error ?? "");
      const notMarkdown = await run("rename", { from: path.join(dir, "other", "plain.txt"), to: path.join(dir, "other", "plain.md"), requireMarkdown: true });
      assert.equal(notMarkdown.ok, false);
      assert.match(notMarkdown.error ?? "", /markdown/i);
      assert.equal(fs.existsSync(path.join(dir, "other", "plain.txt")), true);
      for (const item of ["plain 2.0", "v1.2"]) assert.equal((await run("remove", { path: path.join(dir, "new folder", item) })).ok, true);
      const removed = await run("remove", { path: path.join(dir, "new folder") });
      assert.equal(removed.ok, true, removed.error ?? "");
      assert.equal(fs.existsSync(path.join(dir, "new folder")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never waits on a FIFO put where a file is expected", { skip: process.platform === "win32" }, async () => {
    const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-worker-fifo-")));
    try {
      const fifo = path.join(dir, "pipe.md");
      const made = spawnSync("mkfifo", [fifo]);
      assert.equal(made.status, 0, "mkfifo must be available");
      const grants = [{ path: dir, mode: "write" }];
      const started = Date.now();
      const write = await runWorkerOp(grants, "write", { path: fifo, content: "x" });
      assert.equal(write.ok, false);
      assert.match(write.error ?? "", /not an ordinary file/i);
      const edit = await runWorkerOp(grants, "edit", { path: fifo, edits: [{ old_text: "a", new_text: "b" }] });
      assert.equal(edit.ok, false);
      assert.match(edit.error ?? "", /not an ordinary file/i);
      assert.ok(Date.now() - started < 5000, "neither operation may block on the FIFO");
      assert.equal(fs.lstatSync(fifo).isFIFO(), true);
      // The write opens themselves carry O_NONBLOCK, O_NOFOLLOW, and O_CREAT|O_EXCL (atomic temp-file writes).
      const source = fs.readFileSync(WORKER, "utf8");
      const writeOpens = source.split("\n").filter((line) => line.includes("fs.openSync(") && line.includes("O_WRONLY"));
      assert.ok(writeOpens.length > 0, "expected the shared atomic publication helper");
      for (const line of writeOpens) assert.ok(line.includes("O_NONBLOCK") && line.includes("O_NOFOLLOW") && line.includes("O_EXCL"), line.trim());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a bare Git repository cannot be written into or assembled without a card", () => {
  it("treats Git's storage as a Git folder whatever it is called, and flags its loose files", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { inGitFolder } = await import("../server/files/paths.ts");
    const { isAutoRunOrScript, looksLikeGitStorage } = await import("../server/files/rules.mjs");
    const root = mkdtempSync(join(tmpdir(), "usw-bare-"));
    try {
      // By name: the usual `<project>.git` folder.
      assert.equal(inGitFolder("/share/proj.git/hooks/post-update"), true);
      assert.equal(inGitFolder("/share/proj.git/config"), true);
      assert.equal(inGitFolder("/share/notes.git"), false, "a file that merely ends in .git is not inside one");

      // By what is in it: a folder with HEAD, objects and refs, under any name.
      const bare = join(root, "innocent-name");
      mkdirSync(join(bare, "objects"), { recursive: true });
      mkdirSync(join(bare, "refs"), { recursive: true });
      assert.equal(looksLikeGitStorage(bare), false, "not yet: no HEAD");
      assert.equal(inGitFolder(join(bare, "config")), false);
      writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
      assert.equal(looksLikeGitStorage(bare), true);
      assert.equal(inGitFolder(join(bare, "config")), true, "its config is where core.fsmonitor would go");
      assert.equal(inGitFolder(join(bare, "hooks", "pre-commit")), true);
      assert.equal(inGitFolder(join(root, "beside.txt")), false);

      // The pieces that would build one from nothing each need a card, even where the folder no longer asks.
      for (const name of ["HEAD", "config", "packed-refs", "hooks/pre-commit", "hooks/post-update", "hooks/fsmonitor-watchman", "hooks/pre-push.sample"]) {
        assert.equal(isAutoRunOrScript(`/share/anything/${name}`), true, `${name} must force a card`);
      }
      assert.equal(isAutoRunOrScript("/share/src/hooks/useThing.txt"), false, "an ordinary file in a folder called hooks is ordinary");
      for (const name of ["CLAUDE.local.md", "claude.local.md", "AGENTS.override.md", "opencode.json", ".aider.conf.yml", "docker-compose.override.yml", "compose.prod.yaml", ".continue/config.json", "lefthook.yml", "pom.xml"]) {
        assert.equal(isAutoRunOrScript(`/share/proj/${name}`), true, `${name} must force a card`);
      }
      for (const name of ["compose-notes.md", "claude-notes.txt", "configuration.txt", "headline.md"]) {
        assert.equal(isAutoRunOrScript(`/share/proj/${name}`), false, `${name} is an ordinary name`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("the worker verifies the reviewed identity before publishing a write or edit", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-reviewed-file-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "note.txt");
  const grants = [{ path: dir, mode: "write" }];
  const inspect = async () => {
    const reply = await runWorkerOp(grants, "inspect", { path: file });
    assert.ok(reply.ok, reply.error ?? "worker refused inspection");
    return JSON.stringify(reply.result);
  };
  const missing = await inspect();
  fs.writeFileSync(file, "original", { mode: 0o644 });
  const existing = await inspect();
  fs.renameSync(file, path.join(dir, "previous"));
  fs.writeFileSync(file, "original");
  fs.chmodSync(file, 0o755);
  const executeBits = fs.statSync(file).mode & 0o111;
  for (const [op, args] of [
    ["write", { content: "new", expected: missing }],
    ["edit", { edits: [{ old_text: "original", new_text: "edited" }], expected: existing }],
  ] as const) {
    const reply = await runWorkerOp(grants, op, { path: file, ...args });
    assert.equal(reply.ok, false);
    assert.match(reply.error!, /changed/i);
    assert.equal(fs.readFileSync(file, "utf8"), "original");
  }
  const replaced = await runWorkerOp(grants, "write", { path: file, content: "reviewed", expected: await inspect() });
  assert.equal(replaced.ok, executeBits === 0);
  assert.equal(fs.statSync(file).mode & 0o111, executeBits);
});

it("isolates file operations from a replaced sibling share while keeping nested and multi-folder checks", { skip: process.platform === "win32" }, async t => {
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const { fileRequest, probeSandbox, resetFileHelper } = await import("../server/files/sandbox/index.ts");
  const { usableGrants } = await import("../server/files/grants.ts");
  const broker = startTestBroker();
  const base = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-shares-")));
  t.after(() => { resetFileHelper(); broker.close(); fs.rmSync(base, { recursive: true, force: true }); });
  const status = await probeSandbox();
  assert.equal(status.level, "os", status.detail);

  const userId = "share-isolation";
  const state = user(userId);
  const drive = path.join(base, "My Drive"), other = path.join(base, "My Drive Backup");
  const locked = path.join(drive, "Read only"), nested = path.join(drive, "Archive");
  for (const dir of [drive, other, locked, nested]) {
    fs.mkdirSync(dir);
    const mode = dir === locked ? "read" : "write";
    await broker.client.call("permissions.folder", { path: dir, mode });
    const name = path.basename(dir);
    state.folders.push({ id: name, name, path: dir, mode, writePolicy: "ask", addedAt: 1,
      ...(dir === nested ? { scheduledPolicy: "off" as const } : {}) });
  }
  fs.renameSync(other, path.join(base, "Old"));
  fs.mkdirSync(other);
  const request = <T>(op: string, args: object, scheduled = false) =>
    fileRequest<T>(usableGrants(state, "read", { scheduled }), op, args, undefined, undefined, { scheduled, userId });
  const file = path.join(drive, "Invoices", "report.txt");
  const expected = JSON.stringify(await request("inspect", { path: file }));
  await request("write", { path: file, content: "fixture", expected });
  assert.equal((await request<{ text: string }>("read", { path: file })).text, "fixture");
  const result = await request<{ hits: { path: string }[] }>("search", { root: drive, query: "report" });
  assert.deepEqual(result.hits.map(hit => hit.path), [file]);

  await assert.rejects(request("write", { path: path.join(locked, "report.txt"), content: "x" }), /reading only/i);
  await assert.rejects(request("list", { path: nested }, true), /never available/i);
  await assert.rejects(request("remove", { path: nested }), /shared root/i);
  await assert.rejects(request("list", { path: other }), /replaced/i);
  await assert.rejects(request("search", { query: "report" }), /replaced/i);
  const dest = path.join(other, "report.txt");
  await assert.rejects(request("rename", { from: file, to: dest }), /replaced/i);
  await assert.rejects(request("workspaceCommit", { op: "rename", path: file, dest }), /replaced/i);
  assert.equal(fs.readFileSync(file, "utf8"), "fixture");
  assert.equal(fs.existsSync(dest), false);
});

it("changes only the letter case of a file or folder name, and still never replaces another entry", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-case-rename-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vault = path.join(dir, "vault");
  fs.mkdirSync(path.join(vault, "Projects"), { recursive: true });
  fs.mkdirSync(path.join(dir, "empty"));
  for (const [name, text] of [["readme.txt", "words"], ["other.txt", "other"], ["vault/plan.md", "# Plan\n"], ["vault/Projects/idea.md", "# Idea\n"]] as const) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  const rename = (from: string, to: string) => runWorkerOp([{ path: dir, mode: "write" }], "rename", { from: path.join(dir, from), to: path.join(dir, to) }, [], [vault]);
  const listed = (folder = ".") => fs.readdirSync(path.join(dir, folder)).sort();

  for (const [from, to] of [["readme.txt", "README.txt"], ["empty", "Empty"], ["vault/plan.md", "vault/Plan.md"], ["vault/Projects/idea.md", "vault/projects/Idea.md"]] as const) {
    // On a disk that tells the two apart, the last one names a folder that is not there yet.
    if (to.startsWith("vault/projects") && !fs.existsSync(path.join(vault, "projects"))) continue;
    const result = await rename(from, to);
    assert.equal(result.ok, true, `${from}: ${result.error}`);
    assert.equal(path.basename((result.result as { path: string }).path), path.basename(to));
  }
  assert.deepEqual(listed(), ["Empty", "README.txt", "other.txt", "vault"]);
  assert.ok(listed("vault").includes("Plan.md") && listed("vault").includes("Projects"));
  assert.equal(fs.readFileSync(path.join(dir, "README.txt"), "utf8"), "words");
  assert.equal(fs.readFileSync(path.join(vault, "Plan.md"), "utf8"), "# Plan\n");
  if (fs.existsSync(path.join(vault, "projects"))) assert.deepEqual(listed("vault/Projects"), ["Idea.md"]);

  // The same name again changes nothing. Another entry keeps its place, in any letter case, also when it is the same file by a second name.
  assert.equal((await rename("README.txt", "README.txt")).ok, true);
  fs.linkSync(path.join(dir, "README.txt"), path.join(dir, "second.txt"));
  const insensitive = fs.existsSync(path.join(dir, "OTHER.txt"));
  for (const to of ["other.txt", "second.txt", "vault", ...(insensitive ? ["OTHER.txt", "Second.txt"] : [])]) {
    const refused = await rename("README.txt", to);
    assert.equal(refused.ok, false, to);
  }
  // A folder with something in it stays as it is, as with any other new name.
  assert.match((await rename("vault/Projects", "vault/PROJECTS")).error ?? "", /empty folders/i);
  assert.deepEqual(listed(), ["Empty", "README.txt", "other.txt", "second.txt", "vault"]);
  assert.equal(fs.readFileSync(path.join(dir, "other.txt"), "utf8"), "other");
});

it("finds files by a single character, and nothing for a blank search", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-short-search-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of [["Plan 7.txt", "words"], ["list.md", "7 eggs"], ["other.txt", "nothing here"], ["photo.png", "7"], ["a tax report.txt", "words"]] as const) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  const search = async (query: string) => {
    const { ok, result, error } = await runWorkerOp([{ path: dir, mode: "read" }], "search", { root: dir, query }, []);
    assert.equal(ok, true, error);
    const { hits, complete } = result as { hits: { path: string; match: string }[]; complete: boolean };
    return { hits: hits.map(hit => `${path.basename(hit.path)}: ${hit.match}`).sort(), complete };
  };
  assert.deepEqual(await search("7"), { hits: ["Plan 7.txt: name", "list.md: content"], complete: true });
  assert.deepEqual(await search("7 n"), { hits: ["Plan 7.txt: name"], complete: true });
  for (const blank of ["", "  \n"]) assert.deepEqual(await search(blank), { hits: [], complete: true });
  // With a longer word, a single letter beside it still counts for nothing.
  assert.deepEqual(await search("z report"), { hits: ["a tax report.txt: name"], complete: true });
});

it("binds a chat approval to the document inspected by the sandboxed file worker", async (t) => {
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const broker = startTestBroker();
  t.after(() => broker.close());
  const { probeSandbox, resetFileHelper } = await import("../server/files/sandbox/index.ts");
  const status = await probeSandbox();
  if (status.level !== "os") return t.skip(status.detail);
  const { RunSession } = await import("../server/engine/session.ts");
  const uid = "test-file-approval-user";
  const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-chat-file-")));
  t.after(() => { resetFileHelper(); fs.rmSync(dir, { recursive: true, force: true }); });
  const nested = path.join(dir, "Nested");
  fs.mkdirSync(nested);
  const file = path.join(nested, "notes.txt");
  fs.writeFileSync(file, "initial", { mode: 0o644 });
  await broker.client.call("permissions.folder", { path: dir, mode: "write" });
  user(uid).folders = [{ id: "folder", path: dir, name: "Shared", mode: "write", writePolicy: "ask" as const, addedAt: 1 }];
  const session = new RunSession(uid, {
    id: "file-approval", title: "Edit helper", projectId: null, createdAt: 1, updatedAt: 1, model: null,
    pinned: false, memoryPaused: false, running: false, waiting: null, preview: "",
  }, { provider: "test", id: "fixture", name: "Fixture" }, FILE_TOOLS);
  t.after(() => session.stop());
  assert.match((await session.callTool("read", "files_read", { path: file })).text, /initial/);
  async function approveWrite(callId: string, beforeDecision?: () => void, scope = dir, remember = false) {
    const signal = AbortSignal.timeout(10_000);
    const result = session.callTool(callId, "files_write", { path: file, content: "reviewed" }, signal);
    while (!signal.aborted) {
      const card = session.current.parts?.find(part => part.type === "approval" && part.status === "pending");
      if (card?.type === "approval") {
        assert.ok(card.canAlways);
        assert.equal(card.folderScope, scope);
        beforeDecision?.();
        assert.ok(session.decide({ partId: card.id, decision: "approve", always: remember, via: "click" }));
        return result;
      }
      await delay(10);
    }
    assert.fail("Expected a review for the document");
  }
  const stale = await approveWrite("stale", () => fs.writeFileSync(file, "changed while awaiting review"));
  assert.equal(stale.isError, true);
  assert.match(stale.text, /target changed/i);
  assert.equal(fs.readFileSync(file, "utf8"), "changed while awaiting review");
  const approved = await approveWrite("fresh");
  assert.equal(approved.isError, false, approved.text);
  assert.equal(fs.readFileSync(file, "utf8"), "reviewed");
  const { addVerifiedFolder, removeFolder, patchFolder } = await import("../server/files/grants.ts");
  await broker.client.call("permissions.folder", { path: nested, mode: "write" });
  const enroll = () => addVerifiedFolder(uid, nested, "write").find(g => g.path === nested)!;
  for (const change of ["remove", "replace", "restore"] as const) {
    const grant = enroll();
    const result = await approveWrite(change, () => {
      if (change === "restore") {
        patchFolder(uid, grant.id, { mode: "read" });
        patchFolder(uid, grant.id, { mode: "write" });
      } else {
        removeFolder(uid, grant.id);
        if (change === "replace") enroll();
      }
    }, nested, true);
    assert.ok(result.isError, change);
    assert.ok(user(uid).folders.every(g => g.writePolicy === "ask"), change);
    const current = user(uid).folders.find(g => g.path === nested);
    if (current) removeFolder(uid, current.id);
  }
  const stable = enroll();
  assert.equal((await approveWrite("remember", undefined, nested, true)).isError, false);
  assert.equal(stable.writePolicy, "never");
  assert.equal(user(uid).folders.find(g => g.path === dir)?.writePolicy, "ask");

  const { RunMount } = await import("../server/files/run-mount.ts");
  const mount = new RunMount(session);
  const name = "/folder/guest.txt", dest = "/" + stable.id + "/moved.txt";
  const sourceFile = path.join(dir, "guest.txt"), destFile = path.join(nested, "moved.txt");
  fs.writeFileSync(sourceFile, "guest review");
  for (const bound of ["folder", stable.id, null]) {
    const frame = { method: "rename", name, dest };
    const signal = AbortSignal.timeout(6_000);
    const result = mount.reply(frame, signal);
    let card;
    while (!signal.aborted && !card) {
      card = session.current.parts?.find(part => part.type === "approval" && part.status === "pending");
      if (!card) await delay(5);
    }
    assert.ok(card?.type === "approval");
    if (bound) {
      patchFolder(uid, bound, { mode: "read" });
      patchFolder(uid, bound, { mode: "write" });
    }
    session.decide({ partId: card.id, decision: "approve", via: "click" });
    const reply = await result;
    if (bound) {
      assert.ok("errno" in reply);
      assert.equal(fs.existsSync(destFile), false);
      assert.equal(fs.readFileSync(sourceFile, "utf8"), "guest review");
    } else {
      assert.ok(!("errno" in reply));
      assert.equal(fs.readFileSync(destFile, "utf8"), "guest review");
    }
  }
});

it("reviews targeted edits against the final document, including content outside the edited range", async t => {
  const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-edit-review-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const uid = "edit-review", grant = { id: "edit", path: dir, name: "Shared", mode: "write", writePolicy: "never", addedAt: 1 } as const;
  user(uid).folders = [grant];
  const file = path.join(dir, "guide.md");
  fs.writeFileSync(file, "[map](https://example.test/map.png)");
  const edits = [{ old_text: "[map]", new_text: "![map]" }];
  const inspect = await runWorkerOp([grant], "inspect", { path: file, edits });
  assert.equal(inspect.ok, true, inspect.error ?? "Expected a reviewed edit");
  const reviewedTarget = JSON.stringify(inspect.result);
  const tool = FILE_TOOLS.find(spec => spec.name === "files_edit")!;
  const review = tool.review!({ path: file, edits }, { userId: uid, chatId: uid, chatTitle: uid, projectId: null, memoryAllowed: false, reviewedTarget });
  assert.equal(review.outcome, "ask");
  if (review.outcome === "ask") {
    assert.match(review.request.body ?? "", /https:\/\/example.test\/map.png/);
    assert.equal(review.request.noAlways, true);
  }
  const stale = await runWorkerOp([grant], "edit", { path: file, edits: [{ old_text: "[map]", new_text: "[image]" }], expected: reviewedTarget });
  assert.equal(stale.ok, false);
  assert.equal(fs.readFileSync(file, "utf8"), "[map](https://example.test/map.png)");
  assert.equal((await runWorkerOp([grant], "edit", { path: file, edits, expected: reviewedTarget })).ok, true);
});

it("preserves both writers when another file appears during reviewed replacement", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-conflict-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "shared.txt");
  fs.writeFileSync(file, "reviewed bytes");
  let heldPath = "";
  assert.throws(() => withReviewedFile(file, fileTarget(file).identity, held => {
    heldPath = held;
    fs.writeFileSync(file, "another writer", { flag: "wx" });
    fs.linkSync(held, file);
  }), /preserved at/);
  assert.equal(fs.readFileSync(heldPath, "utf8"), "reviewed bytes");
  assert.equal(fs.readFileSync(file, "utf8"), "another writer");
});

it("recovers an interrupted save by an authorized move on normal and exclusive-copy volumes", async t => {
  const target = new URL("../server/files/target.mjs", import.meta.url).href;
  const noLinks = "data:text/javascript," + encodeURIComponent(`
    import fs from "node:fs";
    fs.linkSync = () => { throw Object.assign(new Error("Links unsupported"), { code: "ENOTSUP" }); };
    if (process.platform === "linux") {
      fs.copyFileSync = fs.fchmodSync = () => { throw new Error("File worker cannot change permissions"); };
    }
  `);
  for (const preload of [undefined, noLinks]) {
    const dir = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-recover-document-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "Quarterly report.txt");
    const original = "approved document".repeat(10_000);
    fs.writeFileSync(file, original, { mode: 0o600 });
    const args = preload ? ["--import", preload] : [];
    const run = (op: string, input: object, mode = "write") =>
      runWorkerOp([{ path: dir, mode }], op, input, undefined, [], preload);

    // Die after moving the original and before publication. No finally handler runs.
    const killed = spawnSync(process.execPath, [...args, "--input-type=module", "-e", `
      import { withReviewedFile, fileTarget } from ${JSON.stringify(target)};
      const file = process.argv[1];
      withReviewedFile(file, fileTarget(file).identity, () => process.exit(73));
    `, file]);
    assert.equal(killed.status, 73, killed.stderr.toString());
    const folders = fs.readdirSync(dir);
    assert.equal(folders.length, 1);
    const backup = path.join(dir, folders[0], path.basename(file));
    assert.equal(fs.readFileSync(backup, "utf8"), original);
    const prefix = folders[0].slice(0, -6);
    const unverified = path.join(dir, prefix + "000001");
    fs.mkdirSync(unverified);
    fs.writeFileSync(path.join(unverified, path.basename(file)), "unverified copy");
    const unrelated = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-recovery-unrelated-"));
    t.after(() => fs.rmSync(unrelated, { recursive: true, force: true }));
    const control = path.join(unrelated, path.basename(file));
    fs.writeFileSync(control, "unrelated contents");
    if (process.platform !== "win32") {
      fs.symlinkSync(unrelated, path.join(dir, prefix + "000002"));
      const plainDirectory = path.join(dir, prefix + "000003");
      fs.mkdirSync(plainDirectory);
      fs.symlinkSync(control, path.join(plainDirectory, path.basename(file)));
    }
    const read = await run("read", { path: file }, "read");
    assert.equal(read.ok, false);
    assert.ok(read.error?.includes(backup), read.error ?? "Missing recovery location");
    assert.doesNotMatch(read.error!, /000002|000003|unrelated contents|unverified copy/);
    assert.equal(fs.existsSync(file), false, "a read leaves the original name untouched");
    assert.equal((await run("read", { path: backup }, "read")).ok, true);

    const source = fileTarget(backup);
    const move = { op: "rename", path: backup, dest: file, stamp: source.identity, destStamp: "" };
    assert.equal((await run("workspaceCommit", move, "read")).ok, false);
    fs.writeFileSync(file, "a later writer");
    assert.equal((await run("workspaceCommit", move)).ok, false);
    assert.equal(fs.readFileSync(file, "utf8"), "a later writer");
    fs.unlinkSync(file);
    const restored = await run("workspaceCommit", move);
    assert.equal(restored.ok, true, restored.error ?? "Expected to restore the reviewed file");
    assert.equal(fs.readFileSync(file, "utf8"), original);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const updated = await run("write", { path: file, expected: JSON.stringify(fileTarget(file)), content: "new document" });
    assert.equal(updated.ok, true, updated.error ?? "Expected to save the document again");
    assert.equal(fs.readFileSync(file, "utf8"), "new document");
    assert.equal(fs.readFileSync(control, "utf8"), "unrelated contents");
    assert.equal(fs.readFileSync(path.join(unverified, path.basename(file)), "utf8"), "unverified copy");
  }
});

it("restores a failed save on a volume without hard links", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-failed-save-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("No hard links"), { code: "ENOTSUP" }); });
  const file = path.join(dir, "first.txt");
  fs.writeFileSync(file, "prior contents");
  assert.throws(() => withReviewedFile(file, fileTarget(file).identity, () => { throw new Error("Publication failed"); }), /Publication failed/);
  assert.equal(fs.readFileSync(file, "utf8"), "prior contents");
  assert.deepEqual(fs.readdirSync(dir), ["first.txt"]);
});

it("applies one file policy to new and existing documents across all three folder choices", async t => {
  const root = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-file-consent-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { decideHostWrite } = await import("../server/files/rules.mjs");
  const uid = "file-consent-matrix", state = user(uid);
  const ctx = { userId: uid, chatId: "matrix", chatTitle: "Files", projectId: null, memoryAllowed: false };
  const write = FILE_TOOLS.find(t => t.name === "files_write")!;
  const edit = FILE_TOOLS.find(t => t.name === "files_edit")!;
  const { blockedHostNames: banned } = await import("./fixtures/host-write-cases.ts");
  const names = ["document.txt", ...banned];
  for (const name of names) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), "original");
  }
  for (const [mode, writePolicy, normal] of [["read", "ask", "refuse"], ["write", "ask", "ask"], ["write", "never", "allow"]] as const) {
    const grant = { id: "folder", path: root, name: "Documents", mode, writePolicy, addedAt: 1 };
    state.folders = [grant];
    for (const name of names) {
      const target = path.join(root, name), expected = name === "document.txt" ? normal : "refuse";
      assert.equal(write.review!({ path: target, content: "updated" }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(target)) }).outcome, expected, name);
      assert.equal(edit.review!({ path: target, edits: [{ old_text: "original", new_text: "updated" }] }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(target)) }).outcome, expected, name);
      for (const operation of ["write", "delete", "rename"] as const) assert.equal(decideHostWrite({ path: target, grant, operation }).outcome, expected, name);
    }
  }
  for (const name of banned) {
    const reply = await runWorkerOp([{ path: root, mode: "write" }], "write", { path: path.join(root, name), content: "updated" });
    assert.equal(reply.ok, false, name);
    assert.equal(fs.readFileSync(path.join(root, name), "utf8"), "original");
  }
});

it("the worker enforces note content, types and permissions through ordinary file and virtual file operations", async t => {
  const root = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-vault-policy-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (op: string, args: object) => runWorkerOp([{ path: root, mode: "write" }], op, args, [], [root]);
  for (const [name, content] of [["recipe.md", "<% fixture %>"], ["board.canvas", "```dataviewjs"], ["media.mp3", "audio"], ["notes.txt", "\0data"]]) {
    const file = path.join(root, name);
    assert.equal((await run("write", { path: file, content })).ok, false, name);
    assert.equal((await run("workspaceCommit", { op: "write", path: file, stamp: "", base64: Buffer.from(content).toString("base64") })).ok, false, name);
    assert.equal(fs.existsSync(file), false, name);
  }
  const file = path.join(root, "note.md");
  assert.ok((await run("workspaceCommit", { op: "write", path: file, stamp: "", base64: Buffer.from("a note").toString("base64") })).ok);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o644);
    fs.chmodSync(file, 0o755);
    assert.equal((await run("write", { path: file, content: "new" })).ok, false);
    const dest = path.join(root, "moved.md");
    assert.equal((await run("rename", { from: file, to: dest })).ok, false);
    const inspected = (await run("workspaceStat", { path: file })).result as { stamp: string };
    assert.equal((await run("workspaceCommit", { op: "rename", path: file, stamp: inspected.stamp, dest, destStamp: "" })).ok, false);
    assert.equal(fs.existsSync(dest), false);
    assert.equal(fs.readFileSync(file, "utf8"), "a note");
    const vault = path.join(root, "Nested vault");
    fs.mkdirSync(vault);
    const imported = path.join(vault, "imported.md");
    const moveIntoVault = () => runWorkerOp([{ path: root, mode: "write" }], "rename", { from: file, to: imported }, [], [root, vault]);
    fs.chmodSync(file, 0o600);
    assert.equal((await moveIntoVault()).ok, false);
    assert.equal(fs.existsSync(imported), false);
    fs.chmodSync(file, 0o644);
    assert.equal((await moveIntoVault()).ok, true);
    assert.equal(fs.statSync(imported).mode & 0o777, 0o644);
  }
  assert.ok((await run("write", { path: path.join(root, "ideas.canvas"), content: "{}" })).ok);
  const document = path.join(root, "fixture.docx");
  const expected = JSON.stringify({ ...fileTarget(document), artifact: { format: "docx", bytes: 4, sha256: createHash("sha256").update("text").digest("hex") } });
  assert.equal((await run("saveArtifact", { path: document, base64: Buffer.from("text").toString("base64"), expected })).ok, false);
});

it("reviewedFile tolerates OS case/NFC normalization and surfaces inspectError on files_write/files_edit without opaque gate errors", async (t) => {
  const root = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-reviewed-file-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const uid = "reviewed-file-norm-user";
  const st = user(uid);
  st.folders = [{ id: "fld_obs", path: root, name: "Vault", mode: "write", writePolicy: "ask", addedAt: 1 }];
  fs.mkdirSync(path.join(root, ".obsidian"), { recursive: true });

  const nfcFile = path.join(root, "Caf\u00e9 Todo.md");
  const nfdFile = path.join(root, "Cafe\u0301 Todo.md");
  fs.writeFileSync(nfcFile, "- [ ] Task\n", "utf8");

  const editTool = FILE_TOOLS.find((t) => t.name === "files_edit")!;
  const writeTool = FILE_TOOLS.find((t) => t.name === "files_write")!;
  const ctx = { userId: uid, chatId: "c-norm", chatTitle: "Obsidian", projectId: null, memoryAllowed: false };

  // NFC vs NFD normalization passes across all OSes
  const reviewedNfc = JSON.stringify(fileTarget(nfcFile));
  assert.equal(reviewedFile(nfdFile, { reviewedTarget: reviewedNfc }).exists, true);
  const editNfdRev = editTool.review!(
    { path: nfdFile, edits: [{ old_text: "Task", new_text: "Done" }] },
    { ...ctx, reviewedTarget: reviewedNfc },
  );
  assert.equal(editNfdRev.outcome, "ask");

  // Case-insensitive path equality on APFS / NTFS while rejecting a different filename everywhere
  const todoLower = path.join(root, "Todo.md");
  const todoCamel = path.join(root, "ToDo.md");
  fs.writeFileSync(todoLower, "- [ ] One\n", "utf8");
  const reviewedTodo = JSON.stringify(fileTarget(todoLower));
  if (process.platform === "darwin" || process.platform === "win32") {
    assert.equal(reviewedFile(todoCamel, { reviewedTarget: reviewedTodo }).exists, true);
    const editCaseRev = editTool.review!(
      { path: todoCamel, edits: [{ old_text: "One", new_text: "Two" }] },
      { ...ctx, reviewedTarget: reviewedTodo },
    );
    assert.equal(editCaseRev.outcome, "ask");
  }
  assert.throws(
    () => reviewedFile(path.join(root, "Other.md"), { reviewedTarget: reviewedTodo }),
    /The inspected path changed/,
  );

  // files_write.review refuses cleanly (never throws) on missing/malformed snapshots or { inspectError }
  const writeMissing = writeTool.review!({ path: todoLower, content: "hi" }, { ...ctx, reviewedTarget: "" });
  assert.equal(writeMissing.outcome, "refuse");
  assert.match(writeMissing.outcome === "refuse" ? writeMissing.reason : "", /not been inspected/);

  const writeMalformed = writeTool.review!({ path: todoLower, content: "hi" }, { ...ctx, reviewedTarget: "{" });
  assert.equal(writeMalformed.outcome, "refuse");
  assert.match(writeMalformed.outcome === "refuse" ? writeMalformed.reason : "", /could not be inspected/);

  const writeErr = writeTool.review!(
    { path: todoLower, content: "hi" },
    { ...ctx, reviewedTarget: JSON.stringify({ inspectError: "Notes cannot be changed here." }) },
  );
  assert.equal(writeErr.outcome, "refuse");
  assert.equal(writeErr.outcome === "refuse" ? writeErr.reason : "", "Notes cannot be changed here.");

  // Live Obsidian file-worker inspection through RunSession.callTool() preserves retryable match errors & exact refusals
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const broker = startTestBroker();
  t.after(() => broker.close());
  const { probeSandbox, resetFileHelper } = await import("../server/files/sandbox/index.ts");
  const status = await probeSandbox();
  if (status.level !== "os") return t.skip(status.detail);
  t.after(() => resetFileHelper());

  await broker.client.call("permissions.folder", { path: root, mode: "write" });
  const { RunSession } = await import("../server/engine/session.ts");
  const session = new RunSession(
    uid,
    {
      id: "obsidian-edit-err-chat",
      title: "Obsidian edit errors",
      projectId: null,
      createdAt: 1,
      updatedAt: 1,
      model: null,
      pinned: false,
      memoryPaused: false,
      running: false,
      waiting: null,
      preview: "",
    },
    { provider: "test", id: "fixture", name: "Fixture" },
    FILE_TOOLS,
  );
  t.after(() => session.stop());

  // 1. Non-matching old_text returns actionable mismatch reason WITHOUT "Do not retry" or "could not be checked"
  const mismatchOut = await session.callTool("edit-mismatch", "files_edit", {
    path: todoLower,
    edits: [{ old_text: "- [ ] Nonexistent task line", new_text: "- [ ] Added" }],
  });
  assert.equal(mismatchOut.isError, true);
  assert.match(mismatchOut.text, /Edit 1 did not match any text in Todo\.md/);
  assert.doesNotMatch(mismatchOut.text, /could not be checked|Do not retry/i);

  // 2. Active Obsidian note syntax (dataviewjs / remote image) surfaces exact safeNoteContent refusal WITH "Do not retry"
  const activeOut = await session.callTool("edit-active", "files_edit", {
    path: todoLower,
    edits: [{ old_text: "- [ ] One", new_text: "- [ ] One\n```dataviewjs\nalert(1)\n```" }],
  });
  assert.equal(activeOut.isError, true);
  assert.match(activeOut.text, /Notes can contain supported documents, images and plain text\. Executable content is refused\./);
  assert.match(activeOut.text, /Do not retry/);
  assert.doesNotMatch(activeOut.text, /could not be checked/i);
});

it("updates an Obsidian table when another section links to a local PDF in angle brackets", async (t) => {
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const broker = startTestBroker();
  t.after(() => broker.close());
  const { probeSandbox, resetFileHelper } = await import("../server/files/sandbox/index.ts");
  const status = await probeSandbox();
  if (status.level !== "os") return t.skip(status.detail);
  const root = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-obsidian-table-")));
  t.after(() => { resetFileHelper(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, ".obsidian"));
  await broker.client.call("permissions.folder", { path: root, mode: "write" });
  const uid = "obsidian-table-user";
  const state = user(uid);
  state.settings.notes = { provider: "obsidian", path: root };
  state.folders = [{ id: "fld_table", name: "Vault", path: root, mode: "write", writePolicy: "never", addedAt: 1 }];
  const { RunSession } = await import("../server/engine/session.ts");
  const { buildNotesTools } = await import("../server/notes/tools.ts");
  const session = new RunSession(uid, {
    id: "obsidian-table", title: "Update plan", projectId: null, createdAt: 1, updatedAt: 1, model: null,
    pinned: false, memoryPaused: false, running: false, waiting: null, preview: "",
  }, { provider: "test", id: "fixture", name: "Fixture" }, [...FILE_TOOLS, ...buildNotesTools(uid)]);
  t.after(() => session.stop());

  const header = "| Project | Fee | Hours | Status |\n| --- | ---: | ---: | --- |";
  const first = "| Alpha | US$100/mês | 1h | Active |";
  const total = "| **TOTAL** | US$100/mês | 1h | |";
  const pending = "| Beta — Phase 2 | US$200/mês | Até 2h | Pending |";
  const other = "| Gamma | US$150/mês | 2h | Pending |";
  const added = "| **Beta — Phase 2** | **US$200/mês** | **Até 2h** | Active |";
  const revised = "| **TOTAL** | **US$300/mês** | **3h** | |";
  const original = ["## Active", header, first, total, "", "## Pending", header, pending, other].join("\n");
  const updated = ["## Active", header, first, added, revised, "", "## Pending", header, other].join("\n");
  const source = "\n\n## Sources\nSee [R01](<Local%20Docs/Year%202025/reports/01.02.03_Example%20-%20%5Bdraft%5D.docx.pdf>) — pp. 1–2.\n";
  const edits = [
    { old_text: first, new_text: first + "\n" + added },
    { old_text: total, new_text: revised },
    { old_text: pending + "\n", new_text: "" },
  ];
  // The old worker saved the control but refused the same edits with the untouched citation.
  for (const [name, suffix] of [["Control.md", ""], ["Plan.md", source]]) {
    const target = path.join(root, name);
    fs.writeFileSync(target, original + suffix);
    const edit = await session.callTool("update-" + name, "files_edit", { path: target, edits });
    assert.equal(edit.isError, false, name + " " + edit.text);
    assert.equal(fs.readFileSync(target, "utf8"), updated + suffix);
  }

  const file = path.join(root, "Plan.md");
  const append = await session.callTool("append-note", "notes_write", { path: "Plan.md", mode: "append", content: "Reviewed." });
  assert.equal(append.isError, false, append.text);
  const expected = updated + source + "\nReviewed.";
  assert.equal(fs.readFileSync(file, "utf8"), expected);
  const unsafe = await session.callTool("embed-remote", "files_edit", {
    path: file, edits: [{ old_text: "Reviewed.", new_text: "![pixel](<https://example.test/pixel.png>)" }],
  });
  assert.equal(unsafe.isError, true);
  assert.match(unsafe.text, /Do not retry/);
  assert.equal(fs.readFileSync(file, "utf8"), expected);

  resetFileHelper();
  const reopened = await session.callTool("reopen-plan", "notes_read", { path: "Plan.md" });
  assert.equal(reopened.isError, false, reopened.text);
  assert.ok(reopened.text.includes(expected), "A fresh Notes worker must read the saved table and original citation");
});

it("distinguishes angle-bracketed local Markdown destinations from HTML and unsafe references", async (t) => {
  const root = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-note-links-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { decideHostWrite } = await import("../server/files/rules.mjs");
  const grant = { path: root, mode: "write", writePolicy: "never" } as const;
  const check = (content: string, name = "Plan.md") =>
    decideHostWrite({ path: path.join(root, name), grant, notesRoot: root, content }).outcome;
  const source = "[source](<Local%20Docs/Reports/Example%20%5Bdraft%5D.pdf>)";
  assert.equal(check(source), "allow");
  assert.equal(check("[plan](<Projetos/Próximo mês (versão 2).md>)"), "allow");
  assert.equal(check("![chart](<Images/Plot%201.png>)"), "allow");
  assert.equal(check(source, "Plan.txt"), "refuse");
  for (const unsafe of [
    "<Docs/file.pdf>",
    "](<div hidden report.pdf>)",
    "[other] text ](<Docs/file.pdf>)",
    "\\[source](<Docs/file.pdf>)",
    "[source](<Docs/file.pdf>",
    "[source](<script/file.pdf>)",
    "[source](<img/src=x/onerror=bad.png>)",
    "[source](<div autofocus/file.md>)",
    "[source](<Docs/<script>file.pdf>)",
    "[source](<Docs/bad%ZZ.pdf>)",
    "[source](<Docs/%2e%2e/file.pdf>)",
    "[source](<Docs/.obsidian/file.md>)",
    "[source](<Docs/run.js>)",
    source + "<script>example()</script>",
    source + " ![pixel](<https://example.test/pixel.png>)",
  ]) {
    assert.equal(check(unsafe), "refuse", unsafe);
  }
});

it("refuses HTML5 non-alphanumeric tag names and autolink-lookalike XSS vectors while allowing ordinary autolinks", async (t) => {
  const root = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-html5-rules-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { decideHostWrite } = await import("../server/files/rules.mjs");
  const noteGrant = { path: root, mode: "write" as const, writePolicy: "never" as const };
  const notePath = path.join(root, "Note.md");
  for (const evilHtml of [
    "<x_y autofocus onfocus=alert(1)>",
    '<x.y style="background:url(javascript:alert(1))">',
    "<a:b/autofocus/onfocus=alert(1)>",
    "<user@example.com onfocus=alert(1)>",
    "<https://x/onmouseover=alert(1)>",
    "<div<script>alert(1)</script>",
  ]) {
    assert.equal(
      decideHostWrite({ path: notePath, grant: noteGrant, notesRoot: root, content: evilHtml }).outcome,
      "refuse",
      `expected HTML bypass to be refused: ${evilHtml}`,
    );
  }
  for (const safeMd of [
    "Visit <https://example.com/data/2025?page=1> or email <alice@example.com>.",
    "Ratio x < y and 1<2 stayed unchanged.",
  ]) {
    assert.equal(
      decideHostWrite({ path: notePath, grant: noteGrant, notesRoot: root, content: safeMd }).outcome,
      "allow",
      `expected safe Markdown note to be allowed: ${safeMd}`,
    );
  }
});

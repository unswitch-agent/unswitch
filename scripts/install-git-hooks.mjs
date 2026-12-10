// Configures repo-local git hooks (`.githooks`) automatically on `npm install` / `npm ci`.
// No-op in CI, release tarballs without `.git`, or when a developer already configured custom hooks.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hooksDir = path.join(rootDir, ".githooks");

function main() {
  if (process.env.CI || process.env.UNSWITCH_SKIP_GIT_HOOKS === "1") return;
  if (!fs.existsSync(path.join(rootDir, ".git")) || !fs.existsSync(hooksDir)) return;

  if (process.platform !== "win32") {
    for (const hook of ["pre-commit", "pre-push"]) {
      const p = path.join(hooksDir, hook);
      if (fs.existsSync(p)) {
        try {
          fs.chmodSync(p, 0o755);
        } catch {
          // Ignore read-only worktree permissions.
        }
      }
    }
  }

  let current = "";
  try {
    current = execFileSync("git", ["config", "--local", "--get", "core.hooksPath"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Unset in local git config.
  }

  if (current) return;

  try {
    execFileSync("git", ["config", "--local", "core.hooksPath", ".githooks"], {
      cwd: rootDir,
      stdio: ["ignore", "ignore", "ignore"],
    });
  } catch {
    // Non-fatal in read-only sandboxes or environments without git.
  }
}

main();

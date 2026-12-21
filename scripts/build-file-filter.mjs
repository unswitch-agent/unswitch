import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

if (process.platform === "linux") {
  const out = "server/files/build/file-filter.node";
  // Signed distributions include the target's helper. Source checkouts rebuild on npm ci.
  if (!existsSync(out) || existsSync(".git") || process.argv.includes("--force")) {
    const include = [resolve(dirname(realpathSync(process.execPath)), "../include/node"), "/usr/include/node"]
      .find(dir => existsSync(join(dir, "node_api.h")));
    if (!include) throw new Error("Building the Linux file worker requires Node headers and a C compiler.");
    mkdirSync(dirname(out), { recursive: true });
    const temporary = out + "." + process.pid;
    execFileSync("cc", ["-std=c11", "-Wall", "-Werror", "-shared", "-fPIC", "-O2", "-I", include,
      "-Wl,-z,relro,-z,now,-z,noexecstack", "server/files/sandbox/file-filter.c", "-o", temporary], { stdio: "inherit" });
    renameSync(temporary, out);
  }
}

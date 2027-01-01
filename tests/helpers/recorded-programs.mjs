// Loaded before the command line in tests of uninstalling and stopping. Every program it would run is written down instead,
// so that a test never resets a privacy permission, opens an app or changes a desktop setting of the computer it runs on.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { execFileSync } = childProcess;
/** These only look at processes. */
const REAL = new Set(["/bin/ps", "/usr/sbin/lsof"]);
const note = (program, args = []) => fs.appendFileSync(process.env.TEST_PROGRAMS, `${[program, ...args].join(" ")}\n`);

childProcess.execFileSync = (program, args, options) => {
  if (process.env.TEST_BROKEN_PS === "1" && program === "/bin/ps") throw Object.assign(new Error("ps did not answer"), { code: "ETIMEDOUT" });
  if (REAL.has(program)) return execFileSync(program, args, options);
  note(program, args);
  return "";
};
childProcess.spawnSync = (program, args) => {
  note(program, args);
  return { status: 0, stdout: "", stderr: "" };
};
childProcess.spawn = (program, args) => {
  note(program, args);
  throw new Error("Nothing is started in this test.");
};
syncBuiltinESMExports();
if (process.env.TEST_PLATFORM) Object.defineProperty(process, "platform", { value: process.env.TEST_PLATFORM });

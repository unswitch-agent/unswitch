// Loaded before every test file (see the "test" script in package.json).
//
// The data store decides which folder it uses the moment it is first imported. A test file that
// reaches it through a static import does so before any line of the file itself runs, so setting
// UNSWITCH_DATA_DIR inside the test file is too late: the store has already opened the person's
// real data folder. This file runs first and points every test process at a throwaway folder, so no
// test can read or change real data whether or not it remembers to ask.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// On Windows runners with long usernames (e.g. `runneradmin`), TEMP/TMP often use DOS 8.3
// short paths (`RUNNER~1`), which disagree with `realpathSync.native` / `realTarget()`.
if (process.platform === "win32") {
  const realTmp = (realpathSync.native ?? realpathSync)(tmpdir());
  process.env.TEMP = realTmp;
  process.env.TMP = realTmp;
}

const dir = mkdtempSync(join(tmpdir(), "unswitch-test-data-"));
// Always replaced, never kept: a data folder exported in the shell is exactly what must not be used.
process.env.UNSWITCH_DATA_DIR = dir;
// The broker removes runtime logs during reset. Isolate those even if the shell overrides the log path.
process.env.UNSWITCH_LOG_DIR = join(dir, "logs");
process.env.NODE_ENV ||= "test";
delete process.env.UNSWITCH_MASTER_KEY;
// tsx is already loaded here, so this test process keeps its transform cache, which starts files much faster.
// The app always runs without that cache, and so does every process a test starts. The process that only
// starts the test files has no NODE_TEST_CONTEXT and must not pass this on to them.
if (process.env.NODE_TEST_CONTEXT) process.env.TSX_DISABLE_CACHE = "1";
await import("./disposable-keyring.mjs");

process.on("exit", () => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort.
  }
});

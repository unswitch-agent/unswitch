// Tests must never open the person's real data folder.
//
// The store is imported statically here on purpose: that is the case that used to slip through,
// because a static import is evaluated before any line of the importing test file runs.

import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { DATA_DIR, defaultDataDir } from "../server/store/db.ts";

test("the data store under the test runner uses a throwaway folder, never the real one", () => {
  assert.notEqual(DATA_DIR, resolve(defaultDataDir()), "tests resolved the person's real data folder");
  const tmp = realpathSync(tmpdir());
  assert.ok(realpathSync(DATA_DIR).startsWith(tmp), `expected ${DATA_DIR} to be inside ${tmp}`);
});

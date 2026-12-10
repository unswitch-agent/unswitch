import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "unswitch-browse-test-data-"));
process.env.UNSWITCH_DATA_DIR = dataDir;

// Laid out like a home folder with a cloud drive: the drive's files live somewhere else and the
// folder people see is a link to them.
const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-browse-test-")));
const home = join(root, "home");
const cloud = join(root, "CloudStorage", "GoogleDrive-someone");

let browse: typeof import("../server/files/grants.ts").browse;

before(async () => {
  mkdirSync(join(home, "Documents"), { recursive: true });
  mkdirSync(join(home, ".hidden"));
  mkdirSync(join(cloud, "My Drive"), { recursive: true });
  writeFileSync(join(home, "notes.txt"), "a file");
  symlinkSync(cloud, join(home, "someone - Google Drive"));
  symlinkSync(join(home, "notes.txt"), join(home, "link to a file"));
  symlinkSync(join(root, "nowhere"), join(home, "broken link"));
  symlinkSync(cloud, join(home, ".hidden link"));
  ({ browse } = await import("../server/files/grants.ts"));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe("folder picker", () => {
  it("lists a link to a folder beside ordinary folders, as Finder does", () => {
    const names = browse(home).folders.map((f) => f.name);
    assert.deepEqual(names, ["Documents", "someone - Google Drive"]);
  });

  it("leaves out files, links to files, broken links and hidden entries", () => {
    const names = browse(home).folders.map((f) => f.name);
    for (const name of ["notes.txt", "link to a file", "broken link", ".hidden", ".hidden link"]) assert.ok(!names.includes(name), `${name} must not be listed`);
  });

  it("opens a linked folder at its real location, which is what gets shared", () => {
    const link = browse(home).folders.find((f) => f.name === "someone - Google Drive");
    assert.ok(link);
    const opened = browse(link.path);
    assert.equal(opened.path, cloud);
    assert.deepEqual(opened.folders.map((f) => f.name), ["My Drive"]);
    assert.equal(opened.shareable, true);
    assert.equal(opened.unreadable, undefined);
  });

  it("says so when a folder's contents cannot be read, instead of showing it as empty", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const closed = join(home, "Closed");
    mkdirSync(join(closed, "inside"), { recursive: true });
    chmodSync(closed, 0o000);
    try {
      const opened = browse(closed);
      assert.equal(opened.path, closed);
      assert.deepEqual(opened.folders, []);
      assert.equal(opened.unreadable, true);
    } finally {
      chmodSync(closed, 0o700);
    }
  });
});

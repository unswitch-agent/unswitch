// Windows folders as the runtime sees them from its own Linux system, with a stand-in for the Windows launcher.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { HostPermissions } from "../server/broker/host-permissions.ts";
import { WindowsFolders } from "../server/broker/windows-folders.ts";
import { bestGrant, inside, isSecretFile, unshareable } from "../server/files/paths.ts";
import { attachedFolders, fromWindowsPath, shownPath, toWindowsPath } from "../shared/windows-paths.ts";

const HOME = "C:\\Users\\alice";

/** The launcher and the Linux mount table, over an imaginary Windows disk. */
function windows(disk: Record<string, string>) {
  const mounts = new Set<string>();
  const dead = new Set<string>();
  const calls: string[] = [];
  const real = (asked: string) => {
    const found = Object.keys(disk).find(name => name.toLowerCase() === asked.toLowerCase());
    if (!found) throw new Error("That folder could not be found.");
    return found;
  };
  const launcher = {
    listFolders: async (asked: string) => {
      const at = real(asked || HOME);
      const folders = Object.keys(disk).filter(name => path.win32.dirname(name) === at && name !== at).map(name => path.win32.basename(name));
      return { path: at, home: HOME, folders, places: [{ name: "Home", path: HOME }, { name: "D:", path: "D:\\" }], unreadable: false, protected: at === "D:\\Tools" };
    },
    openFolder: async (asked: string, attach: boolean) => {
      const at = real(asked);
      if (attach) {
        calls.push(`attach ${at}`);
        mounts.add(fromWindowsPath(at)!);
        dead.delete(fromWindowsPath(at)!);
      }
      return { path: at, volume: "1a2b3c4d", id: disk[at]! };
    },
    detachFolders: async (paths: string[]) => {
      for (const at of paths) {
        calls.push(`detach ${at}`);
        mounts.delete(fromWindowsPath(at)!);
      }
    },
  };
  const system = {
    mountinfo: async () => ["24 1 8:32 / / rw - ext4 /dev/sdc rw", ...[...mounts].map((mount, at) =>
      `${200 + at} 24 0:${60 + at} / ${mount.replaceAll(" ", "\\040")} rw,nosuid,nodev,noexec - 9p C:\\134 rw,aname=drvfs;path=C:\\`)].join("\n"),
    locate: async (folder: string) => {
      const mount = [...mounts].find(root => inside(root, folder));
      if (!mount || dead.has(mount)) throw new Error("ENODEV");
      return folder;
    },
  };
  return { folders: new WindowsFolders(launcher, system), mounts, dead, calls, disk };
}

const DISK = {
  "C:\\": "5", "D:\\": "5", "D:\\Tools": "70",
  [HOME]: "10",
  [`${HOME}\\Documents`]: "20",
  [`${HOME}\\Documents\\Taxes 2026`]: "21",
  [`${HOME}\\Pictures`]: "30",
  [`${HOME}\\.ssh`]: "40",
};
const DOCUMENTS = "/windows/c/Users/alice/Documents";
const TAXES = `${DOCUMENTS}/Taxes 2026`;

function permissions(t: TestContext, folders: WindowsFolders, prompts: string[] = [], confirm = async () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usw-win-folders-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new HostPermissions(dir, () => {}, async message => { prompts.push(message); await confirm(); }, async () => {},
    data => createHash("sha256").update(`k:${data}`).digest("hex"), undefined, undefined, undefined, folders.permissionHooks);
}

describe("Windows folders", { skip: process.platform === "win32" && "The runtime sees them from Linux" }, () => {
  it("translates paths both ways", () => {
    for (const [windowsPath, attached] of [
      ["C:\\Users\\alice\\Documents", DOCUMENTS],
      ["D:\\", "/windows/d"],
      ["E:\\Fotos de família\\2026", "/windows/e/Fotos de família/2026"],
    ] as const) {
      assert.equal(fromWindowsPath(windowsPath), attached);
      assert.equal(toWindowsPath(attached), windowsPath);
      assert.equal(shownPath(attached), windowsPath);
    }
    assert.equal(fromWindowsPath("c:/Users//alice/"), "/windows/c/Users/alice");
    for (const other of ["/home/alice", "/windows", "/windows/cd/x", "relative", "\\\\server\\share", "C:\\a\\..\\b", "C:\\a:stream"]) {
      assert.equal(fromWindowsPath(other), null, other);
      assert.equal(toWindowsPath(other), null, other);
      assert.equal(shownPath(other), other);
    }
  });

  it("compares names as Windows does, only below an attached drive", () => {
    assert.equal(inside(DOCUMENTS, "/windows/c/users/ALICE/documents/a.txt"), true);
    assert.equal(bestGrant([{ path: DOCUMENTS }], "/windows/c/users/alice/documents/a.txt")?.path, DOCUMENTS);
    if (process.platform === "linux") assert.equal(inside("/srv/Data", "/srv/data/a.txt"), false);
    assert.equal(isSecretFile("/windows/c/Users/alice/.ssh/id_ed25519"), true);
  });

  it("shares personal folders and refuses Windows' own places", () => {
    for (const ok of [DOCUMENTS, TAXES, "/windows/c/Users/alice/OneDrive/Work", "/windows/d/Projects", "/windows/c/Users/Public/Documents"]) {
      assert.equal(unshareable(ok), null, ok);
    }
    for (const closed of [
      "/windows", "/windows/c", "/windows/c/Windows", "/windows/c/WINDOWS/System32", "/windows/c/Program Files (x86)/App", "/windows/c/ProgramData",
      "/windows/c/$Recycle.Bin", "/windows/c/Users", "/windows/c/Users/alice", "/windows/c/users/alice/appdata/Roaming", "/windows/c/Users/alice/.aws",
      "/windows/c/Users/alice/go/bin", "/windows/d/Projects/app/.git", "/windows/d/Projects/app/.vscode",
    ]) assert.ok(unshareable(closed), closed);
  });

  it("reads attached folders from the mount table, and nothing else", () => {
    assert.deepEqual(attachedFolders([
      "24 1 8:32 / / rw,relatime - ext4 /dev/sdc rw",
      "90 24 0:44 / /usr/lib/wsl/drivers ro,nosuid - 9p drivers ro,aname=drivers",
      "91 24 0:45 / /windows/c rw - 9p C:\\134 rw,aname=drvfs",
      "92 24 0:46 / /windows/c/Users/alice/Taxes\\0402026 rw - 9p C:\\134 rw,aname=drvfs",
      "93 24 0:47 / /windows/d/Reunião rw - virtiofs drvfsD rw",
      "",
    ].join("\n")), ["/windows/c/Users/alice/Taxes 2026", "/windows/d/Reunião"]);
  });

  it("lists the Windows home folder first, and asks before showing any names", async () => {
    const { folders, mounts } = windows(DISK);
    const asked: string[] = [];
    const allow = async (root: string) => { asked.push(root); };
    const start = await folders.browse(undefined, allow);
    assert.deepEqual(asked, ["/windows/c/Users/alice"]);
    assert.equal(start.path, HOME);
    assert.equal(start.parent, "C:\\Users");
    assert.equal(start.shareable, false);
    const documents = await folders.browse(`${HOME}\\documents`, allow);
    assert.deepEqual(documents.folders, [{ name: "Taxes 2026", path: `${HOME}\\Documents\\Taxes 2026` }]);
    assert.equal(documents.shareable, true);
    assert.equal((await folders.browse("D:\\", allow)).parent, null);
    // Windows knows that this one holds programs. Its name does not say so.
    assert.equal((await folders.browse("D:\\Tools", allow)).shareable, false);
    asked.length = 0;
    await assert.rejects(folders.browse(`${HOME}\\.ssh`, allow), /private/);
    await assert.rejects(folders.browse(HOME, async () => { throw new Error("Declined"); }), /Declined/);
    assert.deepEqual([asked, [...mounts]], [[], []]);
    assert.deepEqual([undefined, "", "~", HOME, DOCUMENTS, "/home/unswitch"].map(input => folders.holds(input)), [true, true, true, true, true, false]);
  });

  it("attaches a folder while it is shared, under its real name, and lets go of it afterwards", async t => {
    const { folders, mounts, calls } = windows(DISK);
    const prompts: string[] = [];
    const host = permissions(t, folders, prompts);
    assert.equal(await host.setFolder("c:\\users\\ALICE\\documents", "write"), DOCUMENTS);
    assert.deepEqual([...mounts], [DOCUMENTS]);
    assert.match(prompts[0]!, /read and change files in this folder\?\n\n"C:\\Users\\alice\\Documents"$/);
    // A folder inside it needs no attachment of its own.
    await host.setFolder(TAXES, "write");
    assert.deepEqual(calls, ["attach C:\\Users\\alice\\Documents"]);
    // After a restart nothing is attached until the folder is used.
    mounts.clear();
    assert.deepEqual(await host.checkFoldersAsync([{ path: DOCUMENTS, mode: "write" }]), [{ path: DOCUMENTS, mode: "write" }]);
    assert.deepEqual([...mounts], [DOCUMENTS]);
    await host.setFolder(DOCUMENTS, null);
    assert.deepEqual([...mounts], []);
    await host.checkFoldersAsync([{ path: TAXES, mode: "write" }]);
    assert.deepEqual([...mounts], [TAXES]);
    // Shared later, the outer folder is attached over the inner one, so it has to go first.
    await host.setFolder(DOCUMENTS, "write");
    assert.deepEqual([...mounts], [TAXES, DOCUMENTS]);
    calls.length = 0;
    await host.clear();
    assert.deepEqual([...mounts], []);
    assert.deepEqual(calls, ["detach C:\\Users\\alice\\Documents", "detach C:\\Users\\alice\\Documents\\Taxes 2026"]);
  });

  it("leaves nothing attached when the person declines", async t => {
    const { folders, mounts, calls } = windows(DISK);
    const host = permissions(t, folders, [], async () => { throw new Error("Declined"); });
    await assert.rejects(host.setFolder(DOCUMENTS, "read"), /Declined/);
    assert.deepEqual([[...mounts], calls], [[], ["attach C:\\Users\\alice\\Documents", "detach C:\\Users\\alice\\Documents"]]);
  });

  it("stops when the folder was replaced or moved, and recovers a reconnected disk", async t => {
    const { folders, mounts, dead, calls, disk } = windows({ ...DISK });
    const host = permissions(t, folders);
    await host.setFolder(DOCUMENTS, "read");
    const use = () => host.checkFoldersAsync([{ path: DOCUMENTS, mode: "read" }]);
    for (const mount of mounts) dead.add(mount);
    calls.length = 0;
    await use();
    assert.deepEqual(calls, ["detach C:\\Users\\alice\\Documents", "attach C:\\Users\\alice\\Documents"]);
    disk[`${HOME}\\Documents`] = "99";
    await assert.rejects(use());
    delete disk[`${HOME}\\Documents`];
    await assert.rejects(use());
  });

  it("refuses different access for a folder and one inside it", async t => {
    const { folders } = windows(DISK);
    const host = permissions(t, folders);
    await host.setFolder(DOCUMENTS, "write");
    await assert.rejects(host.setFolder(TAXES, "read"), /need the same access/);
    await host.setFolder(TAXES, "write");
    await assert.rejects(host.setFolder(DOCUMENTS, "read"), /already inside|need the same access/);
    await host.setFolder(`${HOME}\\Pictures`, "read");
  });

  it("refuses private and Windows folders before asking anything", async t => {
    const { folders, calls } = windows(DISK);
    const prompts: string[] = [];
    const host = permissions(t, folders, prompts);
    for (const closed of [HOME, "C:\\", `${HOME}\\.ssh`, "C:\\Windows", "C:\\Users\\alice\\AppData\\Local"]) {
      await assert.rejects(host.setFolder(closed, "read"), closed);
    }
    assert.deepEqual([prompts, calls], [[], []]);
  });

  it("lets code run beside shared folders, and never beside a whole Windows drive", () => {
    const controller = fs.readFileSync("packaging/windows/wsl-controller", "utf8");
    const check = /^if (grep -E .*) >&2; then\n {4}fail 78 "drvfs mount present"$/m.exec(controller)?.[1];
    assert.ok(check);
    const refused = (line: string) => {
      const table = path.join(os.tmpdir(), `usw-mountinfo-${process.pid}`);
      fs.writeFileSync(table, `24 1 8:32 / / rw - ext4 /dev/sdc rw\n${line}\n`);
      try {
        return execFileSync("/bin/sh", ["-c", `${check.replace("/proc/self/mountinfo", '"$1"')} || true`, "_", table], { encoding: "utf8" }).trim();
      } finally {
        fs.rmSync(table);
      }
    };
    const mount = (at: string) => `92 24 0:46 / ${at} rw - 9p C:\\134 rw,aname=drvfs;path=C:\\`;
    assert.equal(refused(mount("/windows/c/Users/alice/Taxes\\0402026")), "");
    for (const place of ["/mnt/c", "/windows/c", "/windows/c/", "/windows/cd/x", "/opt/windows/c/x"]) assert.equal(refused(mount(place)), mount(place));
    assert.equal(refused("93 24 0:47 / /mnt/d rw - drvfs D: rw"), "93 24 0:47 / /mnt/d rw - drvfs D: rw");
  });
});

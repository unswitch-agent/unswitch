// Folders on the Windows side, for the broker inside the managed WSL 2 distribution.
//
// The distribution has no Windows drives. The Windows launcher lists folder names for the picker and attaches one
// folder at a time, under the path `shared/windows-paths.ts` gives it. A folder stays attached while it is shared.

import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { FolderListing } from "../../shared/types.ts";
import { attachedFolders, fromWindowsPath, toWindowsPath } from "../../shared/windows-paths.ts";
import { inGitFolder, inside, isSecretFile, unshareable } from "../files/paths.ts";
import { assertShareable, expand, verifyFolder } from "../files/picker.ts";
import { defaultPinAsync, type HostPermissionsOptions } from "./host-permissions.ts";
import type { WinHostBridge } from "./win-host-bridge.ts";

const MOVED = "The shared folder moved. Remove it and add it again in Settings.";

const linux = {
  mountinfo: () => readFile("/proc/self/mountinfo", "utf8"),
  /** The real location of a folder that can be opened. */
  async locate(folder: string): Promise<string> {
    const real = await realpath(folder);
    if (!(await lstat(real)).isDirectory()) throw new Error(MOVED);
    return real;
  },
};

export class WindowsFolders {
  constructor(
    private readonly launcher: Pick<WinHostBridge, "listFolders" | "openFolder" | "detachFolders">,
    private readonly system: typeof linux = linux,
  ) {}

  /** How host permissions check, identify and let go of folders on Windows. */
  readonly permissionHooks = {
    pinFolder: async folder => await this.identify(folder) ?? defaultPinAsync(folder),
    verifyFolder: input => this.verify(input),
    onFoldersChanged: shared => this.release(shared),
  } satisfies HostPermissionsOptions;

  /** The folder to share, by its real name on Windows. Any other location is checked on the Linux side. */
  readonly verify = async (input: string): Promise<string> => {
    const asked = input.trim() ? expand(input) : "";
    const windowsPath = toWindowsPath(asked);
    if (!windowsPath) return verifyFolder(input);
    assertShareable(asked);
    const real = fromWindowsPath((await this.launcher.openFolder(windowsPath, false)).path);
    if (!real) throw new Error("That folder could not be found.");
    assertShareable(real);
    return real;
  };

  /** Attached folders, the last one first: it may lie over an earlier one inside it. */
  private async attached(): Promise<string[]> {
    return attachedFolders(await this.system.mountinfo()).reverse();
  }

  /** Attaches a shared folder when needed and returns its identity on the Windows disk, or undefined for a Linux folder. */
  private async identify(folder: string): Promise<{ dev: string; ino: string; volumeUuid: string } | undefined> {
    const windowsPath = toWindowsPath(folder);
    if (!windowsPath) return undefined;
    const attached = (await this.attached()).filter(mount => inside(mount, folder));
    const found = await this.launcher.openFolder(windowsPath, attached.length === 0);
    if (fromWindowsPath(found.path) !== folder) throw new Error(MOVED);
    const real = await this.system.locate(folder).catch(async (error: unknown) => {
      // The disk was disconnected and came back, which leaves the old attachment dead.
      if (!attached.length) throw error;
      await this.launcher.detachFolders(attached.flatMap(mount => toWindowsPath(mount) ?? []));
      await this.launcher.openFolder(windowsPath, true);
      return this.system.locate(folder);
    });
    if (real !== folder) throw new Error(MOVED);
    // Linux numbers the disk anew each time a folder is attached, so only what Windows reports can be kept.
    return { dev: "windows", ino: found.id, volumeUuid: found.volume };
  }

  /** Detaches every folder that is no longer shared. */
  private async release(shared: readonly string[]): Promise<void> {
    const stale = (await this.attached()).filter(mount => !shared.includes(mount));
    if (stale.length) await this.launcher.detachFolders(stale.flatMap(mount => toWindowsPath(mount) ?? []));
  }

  /** Whether the picker shows this location through Windows. It starts in the person's Windows home folder. */
  holds(input: string | undefined): boolean {
    return !input?.trim() || input.trim() === "~" || toWindowsPath(expand(input)) !== null;
  }

  /** Lists a Windows folder once `allow` has passed for it. Paths are the ones the person knows. */
  async browse(input: string | undefined, allow: (root: string) => Promise<void>): Promise<FolderListing> {
    const asked = input?.trim() && input.trim() !== "~" ? toWindowsPath(expand(input)) ?? "" : "";
    const listing = await this.launcher.listFolders(asked);
    const current = fromWindowsPath(listing.path);
    if (!current || isSecretFile(current) || inGitFolder(current)) throw new Error("This location is private.");
    await allow(current);
    const reason = unshareable(current) ??
      (listing.protected ? "That folder holds Windows, programs or app data, so it cannot be shared. Choose a folder with your own files." : null);
    const parent = path.posix.dirname(current);
    return {
      path: listing.path,
      parent: toWindowsPath(parent),
      home: listing.home,
      folders: listing.folders.map(name => ({ name, path: path.win32.join(listing.path, name) })),
      shortcuts: listing.places,
      shareable: reason === null,
      reason: reason ?? undefined,
      ...(listing.unreadable ? { unreadable: true } : {}),
    };
  }
}

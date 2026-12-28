/**
 * On Windows, Unswitch runs inside its own Linux system. A shared Windows folder is attached there under
 * `/windows/<drive letter>/`, so `C:\Users\alice\Documents` is `/windows/c/Users/alice/Documents` inside.
 * No other system uses that location, so the name alone tells a Windows folder apart.
 */
const ATTACHED = /^\/windows\/([a-z])(?:\/(.*))?$/;
const DRIVE_PATH = /^([a-z]):(?:[\\/]+(.*))?$/i;

/** The Windows path of an attached location, or null for any other path. */
export function toWindowsPath(path: string): string | null {
  const [, letter, rest = ""] = ATTACHED.exec(path) ?? [];
  return letter ? `${letter.toUpperCase()}:\\${rest.replace(/\/+$/, "").replaceAll("/", "\\")}` : null;
}

/** Where a Windows path on a lettered drive is attached, or null for any other path. */
export function fromWindowsPath(path: string): string | null {
  const [, letter, rest = ""] = DRIVE_PATH.exec(path.trim()) ?? [];
  if (!letter) return null;
  const names = rest.split(/[\\/]+/).filter(Boolean);
  // `..` and names with other reserved characters have no place in a finished Windows path.
  if (names.some(name => name === "." || name === ".." || /[:*?"<>|]/.test(name))) return null;
  return ["/windows", letter.toLowerCase(), ...names].join("/");
}

/** The path as the person knows it. */
export function shownPath(path: string): string {
  return toWindowsPath(path) ?? path;
}

/** Attached Windows folders in the contents of `/proc/self/mountinfo`. */
export function attachedFolders(mountinfo: string): string[] {
  return mountinfo.split("\n")
    .map(line => (line.split(" ")[4] ?? "").replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8))))
    .filter(mount => /^\/windows\/[a-z]\/./.test(mount));
}

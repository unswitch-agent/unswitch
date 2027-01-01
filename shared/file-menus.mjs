// Where the file managers of Linux look for entries, and which files there were made by Unswitch. The app writes them
// (server/broker/file-menu.ts) and the command line takes them away with the installation (cli/unswitch.mjs).
import fs from "node:fs";
import path from "node:path";

/** Inside the data folder. A launcher leaves a picture of the screen here for the vault process, which deletes it as it reads it. */
export const PICTURES_FOLDER = "broker-private/pictures";

/** Stands in every file made here. Without it, a script belongs to the person and stays. */
export const MADE_HERE = "Made by Unswitch. It is replaced whenever your skills change.";

export function linuxDataHome(env, home) {
  return env.XDG_DATA_HOME?.startsWith("/") ? env.XDG_DATA_HOME : path.join(home, ".local/share");
}

export const fileMenuPlaces = dataHome => ({
  kde: path.join(dataHome, "kio/servicemenus/unswitch.desktop"),
  extension: path.join(dataHome, "nautilus-python/extensions/unswitch.py"),
  scripts: path.join(dataHome, "nautilus/scripts/Unswitch"),
});

/** Takes a file away when it was made here. */
export function removeMadeHere(file) {
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(file, "utf8").includes(MADE_HERE)) fs.rmSync(file);
}

/** Takes away the scripts made here, apart from the names to keep, and the folder once it is empty. */
export function clearMenuScripts(folder, keep = []) {
  if (!fs.existsSync(folder) || !fs.lstatSync(folder).isDirectory()) return;
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!keep.includes(entry.name)) removeMadeHere(path.join(folder, entry.name));
  }
  if (!fs.readdirSync(folder).length) fs.rmdirSync(folder);
}

export function removeFileMenus(dataHome) {
  const at = fileMenuPlaces(dataHome);
  for (const file of [at.kde, at.extension]) removeMadeHere(file);
  clearMenuScripts(at.scripts);
}

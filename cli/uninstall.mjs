// Takes an installation away again: the code, and the command, app and menu entries that start it. Everything here first
// asks what belongs to this installation. Other files in the same folders, another installation and the person's data stay.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { linuxDataHome, removeFileMenus } from "../shared/file-menus.mjs";
import { linuxAutostart } from "../shared/linux-autostart.mjs";
import { isValidReleaseVersion } from "../shared/release-policy.mjs";
import { setShortcuts } from "./linux-desktop.mjs";
import { shimInstall } from "./node-runtime.mjs";
import { appInstall, belongsToInstall, binDir, samePlace } from "./paths.mjs";
import { assertSeparateInstall } from "./release-install.mjs";

/** What install.sh and the updater write, apart from `releases` and `src`. The numbers are from an install that was interrupted. */
const ROOT_FILES = /^(?:current|release\.json|agent-desktop\.version|launcher-prefs\.json|\.current\.(?:tmp|prev)\.\d+|\.release\.\d+|launcher-prefs\.json\.tmp\.\d+\.\d+)$/;
/** The same names as in `pruneReleases`: a version, which has two numbers after it when it was installed again, or an unfinished one. */
const isRelease = name => isValidReleaseVersion(name.replace(/\.r\d+\.\d+$/, "")) || /^(?:\.download-|.+\.staging\.)[A-Za-z0-9]+$/.test(name);
const RUNTIME_PARTS = /^(?:node|qemu|\.(?:node|qemu)\.backup\.\d+|\.qemu-staged\.\d+)$/;

const entries = dir => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? fs.readdirSync(dir).map(name => [name, path.join(dir, name)]) : [];

function isOurCheckout(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name === "unswitch" && fs.existsSync(path.join(dir, "cli/unswitch.mjs")); }
  catch { return false; } // Something else is called src here.
}

/** The files and folders of this installation, before the folders that hold them. */
function installedParts(root) {
  const source = path.join(root, "src");
  return [
    ...entries(path.join(root, "releases")).filter(([name]) => isRelease(name)).map(([, file]) => file),
    ...entries(path.join(root, "runtime")).filter(([name]) => RUNTIME_PARTS.test(name)).map(([, file]) => file),
    ...(isOurCheckout(source) ? [source] : []),
    ...entries(root).filter(([name]) => ROOT_FILES.test(name) || (process.platform === "win32" && name === "bin")).map(([, file]) => file),
  ];
}

/** Stops with a reason when this is not an installation that can be removed on its own. Changes nothing. */
export function checkUninstall(installRoot) {
  assertSeparateInstall(installRoot);
  const current = path.join(installRoot, "current");
  if (!fs.existsSync(current) || !belongsToInstall(installRoot, fs.realpathSync(current))) {
    throw new Error(`There is no Unswitch installation in ${installRoot}.`);
  }
  for (const dir of ["", "releases", "runtime"].map(name => path.join(installRoot, name))) {
    if (fs.existsSync(dir)) fs.accessSync(dir, fs.constants.W_OK);
  }
}

/** Every Unswitch.app in the two usual places, and whether this installation made it. */
function macApps(installRoot, home, systemAppsDir) {
  return [...new Set([path.join(systemAppsDir, "Unswitch.app"), path.join(home, "Applications", "Unswitch.app")].map(app => path.resolve(app)))]
    .filter(app => fs.existsSync(app))
    .map(app => ({ app, own: samePlace(appInstall(app), installRoot) }));
}

/** Removes the Mac apps that start this installation. An app of another one, or one that carries its own code, stays. */
export function removeMacAppIcons(installRoot, {
  home = os.homedir(),
  systemAppsDir = process.env.UNSWITCH_SYSTEM_APPS_DIR || "/Applications",
} = {}) {
  const removed = [], notRemoved = [], others = [];
  for (const { app, own } of macApps(installRoot, home, systemAppsDir)) {
    if (!own) {
      others.push(app);
      continue;
    }
    try { fs.rmSync(app, { recursive: true, force: true }); }
    catch { /* Reported below, because it is still there. */ }
    (fs.existsSync(app) ? notRemoved : removed).push(app);
  }
  return { removed, notRemoved, others };
}

const MAC_BUNDLE_ID = "com.unswitch.app";
export const MAC_PRIVACY_TCC_SERVICES = ["Accessibility", "ScreenCapture", "ListenEvent", "AppleEvents"];

/** Takes Unswitch out of the lists under System Settings → Privacy & Security. False when macOS refused all of it. */
export function resetMacPrivacyPermissions(run = execFileSync) {
  const reset = service => {
    try {
      run("/usr/bin/tccutil", ["reset", service, MAC_BUNDLE_ID], { stdio: "pipe", timeout: 5_000, env: { PATH: "/usr/bin:/bin" } });
      return true;
    } catch {
      return false; // Told to the person, who can do it in System Settings.
    }
  };
  return reset("All") || MAC_PRIVACY_TCC_SERVICES.map(reset).includes(true);
}

/** Removes the app menu entry on Linux when it runs this command, and the icons that install-icon.sh made for it. */
function removeLinuxIcon(shim, dataHome) {
  const entry = path.join(dataHome, "applications/unswitch.desktop");
  const command = shim.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  if (fs.existsSync(entry) && !fs.readFileSync(entry, "utf8").split("\n").includes(`Exec="${command}" open`)) return;
  fs.rmSync(entry, { force: true });
  for (const size of ["64x64", "128x128", "256x256", "512x512"]) fs.rmSync(path.join(dataHome, "icons/hicolor", size, "apps/unswitch.png"), { force: true });
}

const shimPath = () => path.join(binDir(), "unswitch");
/** Whether the `unswitch` command of this account, and so everything that runs it, belongs to another installation. */
const shimIsTaken = installRoot => fs.existsSync(shimPath()) && !samePlace(shimInstall(shimPath()), installRoot);

/** Removes the icon of this installation. Returns what to tell the person. */
export function removeIcon(installRoot) {
  if (process.platform === "darwin") {
    const { notRemoved, others } = removeMacAppIcons(installRoot);
    return [
      ...notRemoved.map(app => `Could not remove ${app} automatically. Drag it to the Trash.`),
      ...others.map(app => `Left ${app}, which belongs to another installation.`),
    ];
  }
  if (process.platform === "linux") {
    if (shimIsTaken(installRoot)) return ["Left the app menu entry, which belongs to another installation."];
    removeLinuxIcon(shimPath(), linuxDataHome(process.env, os.homedir()));
  }
  return [];
}

/** Removes the installation after `checkUninstall`, once nothing runs from it. Returns what to tell the person. */
export function removeInstall(installRoot, dataRoot) {
  const said = [], root = fs.realpathSync(installRoot);
  // macOS finds the entry by the app, so this comes before the app goes. All apps of Unswitch share it.
  if (process.platform === "darwin" && !macApps(root, os.homedir(), process.env.UNSWITCH_SYSTEM_APPS_DIR || "/Applications").some(({ own }) => !own)) {
    said.push(resetMacPrivacyPermissions()
      ? "Removed Unswitch from macOS Privacy & Security permissions."
      : "Could not clear the macOS permissions. Remove Unswitch in System Settings -> Privacy & Security.");
  }
  said.push(...removeIcon(root));
  if (process.platform === "darwin") said.push("If you added Unswitch to System Settings -> General -> Login Items, remove it there as well.");
  if (shimIsTaken(root)) said.push(`Left ${shimPath()}, which starts something else.`);
  else {
    if (process.platform === "linux") {
      const dataHome = linuxDataHome(process.env, os.homedir());
      removeFileMenus(dataHome);
      linuxAutostart({ dataRoot }).set(false);
      try { setShortcuts(false, { command: "", dataHome }); }
      catch (err) { said.push(err.message); }
    }
    fs.rmSync(shimPath(), { force: true });
  }
  for (const part of installedParts(root)) fs.rmSync(part, { recursive: true, force: true });
  for (const dir of [path.join(root, "releases"), path.join(root, "runtime"), root]) {
    if (fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
  }
  if (fs.existsSync(root)) said.push(`Left ${root}, because it also holds files that Unswitch did not make.`);
  return said;
}

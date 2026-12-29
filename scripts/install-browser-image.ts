// Builds the Hosted Browser image for a checkout with the installer that people get, so CI tests what they run.
// It needs the base guest in server/guest/build, and replaces the image that a checkout already has.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserGuestInstaller } from "../server/broker/browser-guest-installer.ts";
import { checkBrowserHardwareAccel } from "../server/guest/browser-launch.ts";

const parent = fileURLToPath(new URL("../server/guest/build-browser", import.meta.url));
const name = `${process.platform}-${process.arch}`;
fs.mkdirSync(parent, { recursive: true });
const dataDir = fs.mkdtempSync(path.join(parent, ".install-"));
try {
  const installer = new BrowserGuestInstaller(dataDir, { webRule: () => "allow" }, {
    // Otherwise the installer finds the image of this checkout and stops.
    getImageStatus: () => ({ installed: false, ready: false, disabled: false, imageDir: null, hardwareAccel: checkBrowserHardwareAccel() }),
  });
  let shown = "";
  const show = () => {
    const { detail } = installer.getStatus();
    if (detail !== shown) console.log(shown = detail);
  };
  const timer = setInterval(show, 1_000);
  installer.startInstall();
  const result = await installer.whenIdle().finally(() => clearInterval(timer));
  if (result.state !== "ready") throw new Error(result.error ?? result.detail);
  fs.rmSync(path.join(parent, name), { recursive: true, force: true });
  fs.renameSync(path.join(dataDir, "browser-guest", name), path.join(parent, name));
  console.log(`${result.detail} It is in server/guest/build-browser/${name}.`);
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}

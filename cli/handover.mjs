// What the command line hands to the running app: files, text, or a part of the screen for a new message or a skill. Also the
// list of the skills, and on Linux the keys that do this from any other app.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { linuxDataHome, PICTURES_FOLDER } from "../shared/file-menus.mjs";
import { capturePart, selectedText, setShortcuts, shortcutsOn } from "./linux-desktop.mjs";
import { sendControlCommand } from "./supervisor.mjs";

/** What a message to the runtime can hold with room to spare. Text beyond that is cut, and further files are only counted. */
const MAX_SENT_BYTES = 48 * 1024;

/** Full locations, because the file manager may start this command in the folder that is open. */
export function sendBody({ args, flags, text = "", picture }, cwd = process.cwd()) {
  const paths = [];
  let room = MAX_SENT_BYTES, end = 0;
  for (const letter of text) {
    const size = Buffer.byteLength(letter);
    if (size > room) break;
    room -= size;
    end += letter.length;
  }
  for (const name of args) {
    const full = path.resolve(cwd, name);
    room -= Buffer.byteLength(full);
    if (room < 0) break;
    paths.push(full);
  }
  const more = args.length - paths.length;
  return JSON.stringify({ paths, ...(more ? { more } : {}), ...(end ? { text: text.slice(0, end) } : {}), ...(end < text.length ? { cut: true } : {}), ...(picture ? { picture } : {}), ...(flags.skill ? { skill: flags.skill } : {}), ...(flags.choose ? { choose: true } : {}) });
}

/** What another program passes on. A little more than what goes along shows that there was more. */
async function sentText(input = process.stdin) {
  if (input.isTTY) throw new Error("Pass the text on from another command, for example: pbpaste | unswitch send --text");
  const parts = [];
  let bytes = 0;
  for await (const part of input) {
    parts.push(part);
    bytes += part.length;
    if (bytes > MAX_SENT_BYTES + 4) break;
  }
  return Buffer.concat(parts).toString("utf8");
}

async function send({ args, flags }, { sockPath, dataRoot, start, askMacApp }) {
  if (!args.length && !["skill", "choose", "text", "selection", "screen"].some(flag => flags[flag])) {
    throw new Error("Usage: unswitch send [--skill ID] [--choose] [--text] -- FILES");
  }
  if ((flags.selection || flags.screen) && process.platform !== "linux") {
    throw new Error("On this computer, use the Unswitch icon in the menu bar or next to the clock for that.");
  }
  const text = flags.selection ? selectedText() : flags.text ? await sentText() : "";
  if ((flags.selection || flags.text) && !text.trim() && !args.length && !flags.choose && !flags.skill) throw new Error("There is no text to send.");
  const existing = await sendControlCommand(sockPath, { cmd: "status" }, 800).catch(() => null);
  if (!existing?.ok && process.platform !== "linux") {
    const files = args.map(name => path.resolve(name));
    const options = [...(flags.skill ? ["--skill", flags.skill] : []), ...(flags.choose ? ["--choose"] : []), ...(flags.text ? ["--text"] : [])];
    if (askMacApp(["--send", ...options, "--", ...files], text) === null) throw new Error("Unswitch is not running. Start it and try again.");
    return;
  }
  if (existing?.state !== "running") await start();
  let picture, pictureFile;
  if (flags.screen) {
    const folder = path.join(dataRoot, PICTURES_FOLDER);
    fs.rmSync(folder, { recursive: true, force: true });
    fs.mkdirSync(folder, { mode: 0o700 });
    picture = randomBytes(16).toString("hex");
    pictureFile = path.join(folder, `${picture}.png`);
  }
  try {
    // Without a word when the person changed their mind.
    if (pictureFile && !capturePart(pictureFile)) return;
    const sent = await sendControlCommand(sockPath, { cmd: "send", body: sendBody({ args, flags, text, picture }) }, 45_000);
    if (!sent?.ok) throw new Error(sent?.error ?? "This could not be handed over.");
  } finally {
    if (pictureFile) fs.rmSync(pictureFile, { force: true });
  }
}

async function skills(_parsed, { sockPath, askMacApp }) {
  const running = await sendControlCommand(sockPath, { cmd: "skills" }, 5_000).catch(() => null);
  const listed = running?.ok ? null : askMacApp(["--skills"]);
  const found = running?.ok ? running.skills : listed ? JSON.parse(listed) : null;
  if (!found) throw new Error(running?.error ?? "Unswitch is not running. Start it and try again.");
  return found.map(({ id, name }) => `${id}  ${name}`).join("\n");
}

async function shortcuts({ subcommand: wanted }, { command }) {
  if (process.platform !== "linux") throw new Error("On this computer, turn them on in the menu of the Unswitch icon in the menu bar or next to the clock.");
  const dataHome = linuxDataHome(process.env, os.homedir());
  if (wanted === undefined) return shortcutsOn(dataHome) ? "on" : "off";
  if (wanted !== "on" && wanted !== "off") throw new Error("Usage: unswitch shortcuts [on|off]");
  if (!setShortcuts(wanted === "on", { command, dataHome })) throw new Error("This works on KDE and GNOME. Elsewhere, give a key to: unswitch send --selection --choose");
  return wanted === "on" ? "Ctrl+Alt+Shift+U opens your skills with the selected text. Ctrl+Alt+Shift+S captures a part of the screen. Linux gives Unswitch whatever was selected last, in any app, so select the text right before you press the keys." : "The keyboard shortcuts are off.";
}

/** Each returns what to print, if anything. */
export const HANDOVERS = { send, skills, shortcuts };

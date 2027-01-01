// What the desktops of Linux let a command do for the person who started it: read the selected text, capture a part of the
// screen, and run two commands on a key. Works on KDE and GNOME. Everything here belongs to the person's own account.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MADE_HERE, removeMadeHere } from "../shared/file-menus.mjs";

const MOST_OUTPUT = 4 * 1024 * 1024;
/** For someone to draw around a part of the screen. */
const DRAWING_MS = 5 * 60_000;

/** Runs a program of the desktop. Its output, or null when it is not installed or did not work. */
export function runProgram(program, args, { timeout = 3_000 } = {}) {
  const done = spawnSync(program, args, { encoding: "utf8", timeout, maxBuffer: MOST_OUTPUT, stdio: ["ignore", "pipe", "ignore"] });
  return done.error || done.status !== 0 ? null : done.stdout;
}

const desktops = env => (env.XDG_CURRENT_DESKTOP ?? "").split(":").map(name => name.trim().toUpperCase());

/**
 * What was selected last in any app, which Linux keeps next to the clipboard. Nothing tells which app or field it
 * came from, or when.
 */
export function selectedText(env = process.env, run = runProgram) {
  const ways = [
    ...(env.WAYLAND_DISPLAY ? [["wl-paste", ["--primary", "--no-newline", "--type", "text"]]] : []),
    ["xclip", ["-o", "-selection", "primary"]],
    ["xsel", ["-o", "-p"]],
  ];
  for (const [program, args] of ways) {
    const text = run(program, args);
    if (text !== null) return text;
  }
  return "";
}

/** Asks GNOME through the interface for apps, which shows its own screen for choosing a part, and prints where the picture is. */
const PORTAL = `
const { Gio, GLib } = imports.gi;
const loop = new GLib.MainLoop(null, false), bus = Gio.DBus.session, token = "unswitch" + GLib.random_int();
const request = "/org/freedesktop/portal/desktop/request/" + bus.get_unique_name().slice(1).replace(/\\./g, "_") + "/" + token;
bus.signal_subscribe("org.freedesktop.portal.Desktop", "org.freedesktop.portal.Request", "Response", request, null, Gio.DBusSignalFlags.NONE, (_bus, _from, _path, _interface, _name, answer) => {
  const [code, results] = answer.recursiveUnpack();
  if (code === 0 && results.uri) print(results.uri);
  loop.quit();
});
bus.call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.Screenshot", "Screenshot",
  new GLib.Variant("(sa{sv})", ["", { handle_token: new GLib.Variant("s", token), interactive: new GLib.Variant("b", true) }]),
  null, Gio.DBusCallFlags.NONE, -1, null, (from, result) => {
    try { from.call_finish(result); } catch (error) { printerr(error.message); loop.quit(); }
  });
loop.run();
`;

/**
 * Lets the person choose a part of the screen and leaves the picture in `file`. False when they changed their mind. The
 * folder of `file` is private, so a picture is never readable by another account.
 */
export function capturePart(file, env = process.env, run = runProgram, now = Date.now()) {
  const drawing = { timeout: DRAWING_MS };
  if (desktops(env).includes("KDE") && run("spectacle", ["--version"]) !== null) {
    run("spectacle", ["--region", "--background", "--nonotify", "--output", file], drawing);
    return fs.existsSync(file);
  }
  if (run("gjs", ["--version"]) !== null) {
    const uri = run("gjs", ["-c", PORTAL], drawing)?.trim();
    if (!uri?.startsWith("file:///")) return false;
    const taken = fileURLToPath(uri), info = fs.lstatSync(taken);
    if (!info.isFile()) return false;
    fs.copyFileSync(taken, file, fs.constants.COPYFILE_EXCL);
    // The desktop also keeps a copy among the person's pictures. This one was only meant for Unswitch.
    if (info.mtimeMs >= now) fs.rmSync(taken);
    return true;
  }
  const part = run("slurp", [], drawing)?.trim();
  if (part === undefined && run("slurp", ["-h"]) === null) throw new Error("Install Spectacle on KDE, or gjs on GNOME, to capture a part of the screen.");
  if (!part) return false;
  run("grim", ["-g", part, file]);
  return fs.existsSync(file);
}

/** The same keys as on Windows. */
const SHORTCUTS = [
  { id: "skills", name: "Unswitch: skill for the selected text", kde: "Ctrl+Alt+Shift+U", gnome: "<Primary><Alt><Shift>u", args: ["send", "--selection", "--choose"] },
  { id: "screen", name: "Unswitch: part of the screen", kde: "Ctrl+Alt+Shift+S", gnome: "<Primary><Alt><Shift>s", args: ["send", "--screen", "--choose"] },
];
const GNOME_KEYS = "org.gnome.settings-daemon.plugins.media-keys";
const gnomePlace = id => `/${GNOME_KEYS.replaceAll(".", "/")}/custom-keybindings/unswitch-${id}/`;
const kdeFile = dataHome => path.join(dataHome, "applications/unswitch-shortcuts.desktop");

const shellWord = text => `'${text.replaceAll("'", "'\\''")}'`;
/** One argument in the Exec line of a desktop file: first quoted for the command, then written as a value. */
const execWord = text => `"${text.replace(/["`$\\]/g, "\\$&")}"`.replaceAll("\\", "\\\\").replaceAll("%", "%%");
/** A text in the notation of gsettings. */
const settingText = text => `'${text.replace(/[\\']/g, "\\$&")}'`;

function kdeShortcuts(command) {
  const line = args => `Exec=${[execWord(command), ...args].join(" ")}`;
  return [
    `# ${MADE_HERE}`, "[Desktop Entry]", "Type=Application", "Name=Unswitch", "Icon=unswitch", line(["open"]), "NoDisplay=true",
    "X-KDE-GlobalShortcutType=Service", `Actions=${SHORTCUTS.map(({ id }) => id).join(";")};`,
    ...SHORTCUTS.flatMap(({ id, name, kde, args }) => ["", `[Desktop Action ${id}]`, `Name=${name}`, line(args), `X-KDE-Shortcuts=${kde}`]),
    "",
  ].join("\n");
}

/** The places of all custom shortcuts, or null without GNOME. */
function gnomePlaces(run) {
  const listed = run("gsettings", ["get", GNOME_KEYS, "custom-keybindings"]);
  return listed === null ? null : [...listed.matchAll(/'([^']*)'/g)].map(([, place]) => place);
}

export function shortcutsOn(dataHome, run = runProgram) {
  return fs.existsSync(kdeFile(dataHome)) || (gnomePlaces(run) ?? []).includes(gnomePlace("skills"));
}

/**
 * Turns both shortcuts on or off. False when this desktop has no known way. Off means off on either desktop, whichever runs
 * now. The other shortcuts of the person stay as they are. Throws when the desktop did not take the change.
 */
export function setShortcuts(on, { command, dataHome, env = process.env, run = runProgram }) {
  const file = kdeFile(dataHome), kde = desktops(env).includes("KDE");
  if (on && kde) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, kdeShortcuts(command));
  } else removeMadeHere(file);
  // KDE reads its applications again when this list changes.
  if (kde && run("kbuildsycoca6", [], { timeout: 30_000 }) === null) run("kbuildsycoca5", [], { timeout: 30_000 });
  if (on && kde) return true;

  const places = gnomePlaces(run), ours = SHORTCUTS.map(({ id }) => gnomePlace(id));
  if (!places) return !on;
  const refused = () => { throw new Error("GNOME did not save the change to the keyboard shortcuts. Try again, or change them in its settings."); };
  const change = (...args) => run("gsettings", ["set", ...args]) ?? refused();
  const others = places.filter(place => !ours.includes(place));
  if (on) {
    for (const { id, name, gnome, args } of SHORTCUTS) {
      const at = `${GNOME_KEYS}.custom-keybinding:${gnomePlace(id)}`;
      for (const [key, value] of [["name", name], ["command", [shellWord(command), ...args].join(" ")], ["binding", gnome]]) change(at, key, settingText(value));
    }
  }
  if (on || others.length < places.length) {
    const next = on ? [...others, ...ours] : others;
    change(GNOME_KEYS, "custom-keybindings", next.length ? `[${next.map(settingText).join(", ")}]` : "[]");
    // gsettings also reports success when nothing could be stored.
    if (gnomePlaces(run)?.join() !== next.join()) refused();
  }
  if (!on) for (const place of ours) run("gsettings", ["reset-recursively", `${GNOME_KEYS}.custom-keybinding:${place}`]);
  return true;
}

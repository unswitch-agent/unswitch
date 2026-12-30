// The entries for Unswitch in the file managers. This process writes those of Linux. On Windows the launcher writes them
// (packaging/windows/launcher/FileMenu.cs), and the Mac asks the launcher each time and stores nothing.
//
// KDE and the Scripts folder of GNOME read a list from the disk, so the names of the skills are in it as plain text. The
// GNOME extension asks the launcher while the menu opens. Everything here belongs to the person's own account, and every
// entry only starts the installed `unswitch send` command.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Locale } from "../../shared/brand.ts";
import { clearMenuScripts, fileMenuPlaces, linuxDataHome, MADE_HERE } from "../../shared/file-menus.mjs";
import { isRecord } from "../../shared/record.ts";
import { isSkillId, MAX_SAVED_SKILLS, MAX_SKILL_NAME } from "../../shared/saved-skills.ts";
import { message, RUNTIME_CATALOGS } from "../../shared/messages.ts";

export interface MenuSkill { id: string; name: string }

/** Only IDs of skills, and names without line breaks or characters that nobody can see. */
export function menuSkills(value: unknown): MenuSkill[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_SAVED_SKILLS).flatMap(item => {
    if (!isRecord(item) || !isSkillId(item.id) || typeof item.name !== "string") return [];
    const name = item.name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim().slice(0, MAX_SKILL_NAME);
    return name ? [{ id: item.id, name }] : [];
  });
}

/** A menu shows the skills used last. The others are one step away, in the list that Unswitch opens. */
const IN_MENU = 10;
const inMenu = (skills: readonly MenuSkill[]) => ({ shown: skills.slice(0, IN_MENU), more: skills.length > IN_MENU });

/** For the Windows launcher, which writes the entries. Without further skills there is no entry for all of them. */
export function windowsMenu(skills: readonly MenuSkill[], locale: Locale) {
  const { shown, more } = inMenu(skills);
  return { send: message(locale, "files.send"), all: more ? message(locale, "files.allSkills") : "", skills: shown };
}

/** For a value in a desktop file. */
const plain = (text: string) => text.replaceAll("\\", "\\\\");
/** One argument in the Exec line of a desktop file: first quoted for the command, then written as a value. */
const execArgument = (text: string) => plain(`"${text.replace(/["`$\\]/g, "\\$&")}"`).replaceAll("%", "%%");
const shellArgument = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** KDE sorts the entries by their IDs, so these are in the order they should have: send, skill0 to skill9, skills. */
export function kdeMenu(command: string, skills: readonly MenuSkill[]): string {
  const { shown, more } = inMenu(skills);
  const run = (...args: string[]) => `Exec=${[execArgument(command), "send", ...args].join(" ")} -- %F`;
  const named = (key: "files.send" | "files.allSkills") => (Object.keys(RUNTIME_CATALOGS) as Locale[]).map(locale =>
    `Name${locale === "en" ? "" : `[${locale.replace("-", "_")}]`}=${plain(message(locale, key))}`);
  return [
    `# ${MADE_HERE}`,
    "[Desktop Entry]", "Type=Service", "MimeType=application/octet-stream;inode/directory;",
    `Actions=${["send", ...shown.map((_, at) => `skill${at}`), ...(more ? ["skills"] : [])].join(";")};`,
    "X-KDE-Submenu=Unswitch", "X-KDE-Priority=TopLevel", "Icon=unswitch",
    "", "[Desktop Action send]", ...named("files.send"), "Icon=unswitch", run(),
    ...shown.flatMap(({ id, name }, at) => ["", `[Desktop Action skill${at}]`, `Name=${plain(name)}`, "Icon=system-run", run("--skill", id)]),
    ...(more ? ["", "[Desktop Action skills]", ...named("files.allSkills"), "Icon=system-run", run("--choose")] : []),
    "",
  ].join("\n");
}

export function gnomeScript(command: string, ...options: string[]): string {
  return `#!/bin/sh\n# ${MADE_HERE}\nexec ${[command, "send", ...options, "--"].map(shellArgument).join(" ")} "$@"\n`;
}

/** Works with both versions of the interface. The list comes from the launcher, and without it only the first entry shows. */
export function gnomeExtension(command: string, socket: string, locale: Locale): string {
  const text = (value: string) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `# ${MADE_HERE}
import json
import socket
import subprocess

from gi.repository import GObject, Nautilus

COMMAND = ${text(command)}
SOCKET = ${text(socket)}
SEND = ${text(message(locale, "files.send"))}
ALL = ${text(message(locale, "files.allSkills"))}
IN_MENU = ${IN_MENU}


def skills():
    """The names, asked for while the menu opens. Nothing is kept."""
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as line:
            line.settimeout(0.4)
            line.connect(SOCKET)
            line.sendall(b'{"cmd":"skills"}\\n')
            answer = b""
            while not answer.endswith(b"\\n") and len(answer) < 262144:
                part = line.recv(65536)
                if not part:
                    break
                answer += part
        return [(str(item["id"]), str(item["name"])) for item in json.loads(answer)["skills"]]
    except (OSError, ValueError, KeyError, TypeError):
        return []


class UnswitchMenu(GObject.GObject, Nautilus.MenuProvider):
    def get_file_items(self, *args):
        paths = [item.get_location().get_path() for item in args[-1]]
        paths = [path for path in paths if path]
        if not paths:
            return []
        top = Nautilus.MenuItem(name="Unswitch::Top", label="Unswitch")
        menu = Nautilus.Menu()
        top.set_submenu(menu)
        send = Nautilus.MenuItem(name="Unswitch::Send", label=SEND)
        send.connect("activate", self.start, [], paths)
        menu.append_item(send)
        found = skills()
        for skill, name in found[:IN_MENU]:
            entry = Nautilus.MenuItem(name="Unswitch::" + skill, label=name.replace("_", "__"))
            entry.connect("activate", self.start, ["--skill", skill], paths)
            menu.append_item(entry)
        if len(found) > IN_MENU:
            more = Nautilus.MenuItem(name="Unswitch::All", label=ALL)
            more.connect("activate", self.start, ["--choose"], paths)
            menu.append_item(more)
        return [top]

    def get_background_items(self, *args):
        return []

    def start(self, _item, options, paths):
        subprocess.Popen([COMMAND, "send", *options, "--", *paths], start_new_session=True)
`;
}

/** A file name holds 255 bytes, which is fewer letters in some alphabets. */
function shortened(name: string): string {
  let end = name.length;
  while (Buffer.byteLength(name.slice(0, end)) > 200) end--;
  return name.slice(0, end).replace(/[\ud800-\udbff]$/, "").trim();
}

/** File names that a folder can hold, each only once. */
export function scriptNames(skills: readonly MenuSkill[], taken: readonly string[]): string[] {
  const used = new Set(taken.map(name => name.toLowerCase()));
  return skills.map(({ name }) => {
    const base = shortened(name.replaceAll("/", "\u2215").replace(/^\.+/, "").trim()) || "Skill";
    let free = base;
    for (let at = 2; used.has(free.toLowerCase()); at++) free = `${base} ${at}`;
    used.add(free.toLowerCase());
    return free;
  });
}

export interface LinuxDesktop { dataHome: string; kde: boolean; gnome: boolean; gnomeExtensions: boolean }

export function linuxDesktop(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): LinuxDesktop {
  const has = (name: string) => (env.PATH ?? "").split(":").concat("/usr/bin").some(dir => dir.startsWith("/") && fs.existsSync(path.join(dir, name)));
  const libraries = ["/usr/lib", "/usr/lib64", ...["x86_64", "aarch64"].map(arch => `/usr/lib/${arch}-linux-gnu`)];
  return {
    dataHome: linuxDataHome(env, home),
    kde: has("dolphin"), gnome: has("nautilus"),
    gnomeExtensions: libraries.some(library => ["extensions-4", "extensions-3.0"].some(version => fs.existsSync(path.join(library, "nautilus", version, "libnautilus-python.so")))),
  };
}

function put(file: string, text: string, mode: number): void {
  if (fs.existsSync(file)) {
    // Something of the person's own under this name stays as it is.
    const there = fs.lstatSync(file).isFile() ? fs.readFileSync(file, "utf8") : "";
    if (there === text || !there.includes(MADE_HERE)) return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = `${file}.${process.pid}.new`;
  fs.writeFileSync(next, text, { mode, flag: "wx" });
  fs.chmodSync(next, mode);
  fs.renameSync(next, file);
}

/** Brings the entries on the disk in line with the skills that can be started now. */
export function writeLinuxMenus(desktop: LinuxDesktop, command: string, socket: string, skills: readonly MenuSkill[], locale: Locale): void {
  const at = fileMenuPlaces(desktop.dataHome);
  if (desktop.kde) put(at.kde, kdeMenu(command, skills), 0o755);
  if (!desktop.gnome) return;
  if (desktop.gnomeExtensions) {
    put(at.extension, gnomeExtension(command, socket, locale), 0o644);
    return clearMenuScripts(at.scripts);
  }
  // The names of the files are what the menu shows, in the order of the alphabet.
  const { shown, more } = inMenu(skills), send = message(locale, "files.send"), all = message(locale, "files.allSkills");
  const names = scriptNames(shown, [send, all]);
  clearMenuScripts(at.scripts, [send, ...names, ...(more ? [all] : [])]);
  put(path.join(at.scripts, send), gnomeScript(command), 0o755);
  shown.forEach(({ id }, index) => put(path.join(at.scripts, names[index]!), gnomeScript(command, "--skill", id), 0o755));
  if (more) put(path.join(at.scripts, all), gnomeScript(command, "--choose"), 0o755);
}

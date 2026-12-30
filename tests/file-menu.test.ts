// The entries of Unswitch in the file managers of Linux, and what the Windows launcher writes into its menu. The names in them are a person's own words, so none of them may
// turn into a command, and what belongs to the person in the same folders stays.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { gnomeExtension, gnomeScript, kdeMenu, type MenuSkill, menuSkills, scriptNames, windowsMenu, writeLinuxMenus } from "../server/broker/file-menu.ts";
import { fileMenuPlaces, removeFileMenus } from "../shared/file-menus.mjs";

const windows = process.platform === "win32" ? "These menus are for Linux" : false;
const folder = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-menu-"));
after(() => fs.rmSync(folder, { recursive: true, force: true }));
const skill = (at: number, name = `Skill ${at}`): MenuSkill => ({ id: `skl_${at.toString(16).padStart(16, "0")}`, name });
const odd = 'Pay "$(touch owned)" `id` 100% \\n & it\'s_done; rm -rf ~';

/** What the documented rules make of a value: first as text, then as a command line. */
const value = (text: string) => text.replace(/\\(.)/g, (_, letter: string) => ({ s: " ", n: "\n", t: "\t", r: "\r" })[letter] ?? letter);
const command = (line: string) => [...value(line).matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map(([, quoted, bare]) => (quoted?.replace(/\\(.)/g, "$1") ?? bare ?? "").replaceAll("%%", "%"));

describe("file menus", () => {
  it("keeps only real skills, and names that are one visible line", () => {
    assert.deepEqual(menuSkills([skill(1, " Two\nlines\u202e "), { id: "../x", name: "x" }, { id: skill(2).id }, skill(3, "\u200b"), null]), [skill(1, "Two lines")]);
    assert.deepEqual(menuSkills("x"), []);
  });

  it("gives the Windows launcher the ten skills used last, in the person's language", () => {
    const skills = Array.from({ length: 11 }, (_, at) => skill(at));
    assert.deepEqual(windowsMenu(skills, "pt-BR"), { send: "Enviar para o Unswitch", all: "Todas as habilidades…", skills: skills.slice(0, 10) });
    assert.deepEqual(windowsMenu([], "en"), { send: "Send to Unswitch", all: "", skills: [] });
  });

  it("writes a KDE menu in the right order, with the ten skills used last", () => {
    const text = kdeMenu("/home/alice/my $bin/un\"switch", [skill(0, odd), ...Array.from({ length: 11 }, (_, at) => skill(at + 1))]);
    const actions = /^Actions=(.*);$/m.exec(text)![1]!.split(";");
    assert.equal(actions.length, 12);
    assert.deepEqual([...actions].sort(), actions, "KDE sorts by ID");
    const entry = (id: string) => text.split(`[Desktop Action ${id}]`)[1]!.split("\n[")[0]!;
    for (const id of actions) assert.match(entry(id), /^Name=/m);
    assert.equal(value(/^Name=(.*)$/m.exec(entry("skill0"))![1]!), odd);
    const run = (id: string) => command(/^Exec=(.*)$/m.exec(entry(id))![1]!);
    assert.deepEqual(run("send"), ["/home/alice/my $bin/un\"switch", "send", "--", "%F"]);
    assert.deepEqual(run("skill0"), ["/home/alice/my $bin/un\"switch", "send", "--skill", skill(0).id, "--", "%F"]);
    assert.deepEqual(run("skills"), ["/home/alice/my $bin/un\"switch", "send", "--choose", "--", "%F"]);
    assert.ok(entry("send").includes("Name[pt_BR]=Enviar para o Unswitch"));
    assert.ok(!kdeMenu("/x", [skill(1)]).includes("--choose"));
  });

  it("writes scripts that pass on the files and nothing else", { skip: windows }, () => {
    const seen = path.join(folder, "seen.sh"), script = path.join(folder, "script");
    fs.writeFileSync(seen, '#!/bin/sh\nfor each in "$@"; do printf "%s|" "$each"; done\n', { mode: 0o755 });
    fs.writeFileSync(script, gnomeScript(seen, "--skill", skill(1).id), { mode: 0o755 });
    assert.equal(execFileSync("/bin/sh", [script, "a b.txt", "-f", "$(id)"], { encoding: "utf8" }), `send|--skill|${skill(1).id}|--|a b.txt|-f|$(id)|`);
  });

  it("gives each skill a file name of its own that fits", () => {
    const names = scriptNames([skill(1, "a/b"), skill(2, "A/B"), skill(3, ".."), skill(4, "Умение ".repeat(20)), skill(5, "Send")], ["Send"]);
    assert.deepEqual([names[0], names[1], names[2], names[4]], ["a\u2215b", "A\u2215B 2", "Skill", "Send 2"]);
    assert.ok(Buffer.byteLength(names[3]!) <= 200);
  });

  it("follows the skills, leaves the person's own scripts alone and goes away with the installation", { skip: windows }, () => {
    const dataHome = path.join(folder, "share"), at = fileMenuPlaces(dataHome), desktop = { dataHome, kde: true, gnome: true, gnomeExtensions: false };
    const write = (skills: MenuSkill[], extra = {}) => writeLinuxMenus({ ...desktop, ...extra }, "/home/alice/.local/bin/unswitch", "/x.sock", skills, "en");
    fs.mkdirSync(at.scripts, { recursive: true });
    fs.writeFileSync(path.join(at.scripts, "Mine"), "#!/bin/sh\n");
    write([skill(1, "Save an invoice"), skill(2, "Mine")]);
    assert.deepEqual(fs.readdirSync(at.scripts).sort(), ["Mine", "Save an invoice", "Send to Unswitch"]);
    assert.equal(fs.readFileSync(path.join(at.scripts, "Mine"), "utf8"), "#!/bin/sh\n");
    assert.ok(fs.statSync(at.kde).mode & 0o100, "KDE only trusts a file that can be run");
    write([skill(1, "Keep an invoice")]);
    assert.deepEqual(fs.readdirSync(at.scripts).sort(), ["Keep an invoice", "Mine", "Send to Unswitch"]);
    assert.ok(!fs.readFileSync(at.kde, "utf8").includes("Save an invoice"));
    write([skill(1)], { gnomeExtensions: true });
    assert.deepEqual(fs.readdirSync(at.scripts), ["Mine"]);
    assert.ok(!fs.readFileSync(at.extension, "utf8").includes("Skill 1"), "the extension asks and stores no names");
    removeFileMenus(dataHome);
    assert.deepEqual([at.kde, at.extension].map(file => fs.existsSync(file)), [false, false]);
    assert.deepEqual(fs.readdirSync(at.scripts), ["Mine"]);
  });

  it("builds the GNOME menu from what the launcher answers, and still offers sending without an answer", { skip: windows || spawnSync("python3", ["--version"]).status !== 0 }, async t => {
    // Stand-ins for the parts of GNOME that the extension uses.
    const stub = path.join(folder, "gi"), socket = path.join(folder, "l.sock"), file = path.join(folder, "unswitch.py");
    fs.mkdirSync(path.join(stub, "repository"), { recursive: true });
    fs.writeFileSync(path.join(stub, "__init__.py"), "");
    fs.writeFileSync(path.join(stub, "repository/__init__.py"), `
class GObject:
    class GObject: pass
class Nautilus:
    class MenuProvider: pass
    class Menu:
        def __init__(self): self.items = []
        def append_item(self, item): self.items.append(item)
    class MenuItem:
        def __init__(self, name, label): self.name, self.label = name, label
        def set_submenu(self, menu): self.menu = menu
        def connect(self, event, call, *rest): self.press = lambda: call(self, *rest)
`);
    fs.writeFileSync(file, gnomeExtension("/home/alice/bin/un\"switch", socket, "bg"));
    fs.writeFileSync(path.join(folder, "ask.py"), `
import json, sys
sys.path.insert(0, ${JSON.stringify(folder)})
import unswitch
ran = []
unswitch.subprocess.Popen = lambda args, **rest: ran.append(args)
class Place:
    def __init__(self, path): self.path = path
    def get_location(self): return self
    def get_path(self): return self.path
menu = unswitch.UnswitchMenu()
files = [Place("/home/alice/a.txt"), Place(None)]
top = menu.get_file_items(files)[0]
same = menu.get_file_items("window", files)[0]
for item in top.menu.items: item.press()
print(json.dumps({"labels": [item.label for item in top.menu.items], "same": len(same.menu.items), "ran": ran, "none": menu.get_file_items([Place(None)])}))
`);
    const ask = async () => {
      const { spawn } = await import("node:child_process");
      const run = spawn("python3", ["-B", path.join(folder, "ask.py")]);
      let out = "", err = "";
      run.stdout.on("data", part => { out += part; }); run.stderr.on("data", part => { err += part; });
      await new Promise(done => run.once("close", done));
      assert.equal(err, "");
      return JSON.parse(out) as { labels: string[]; same: number; ran: string[][]; none: unknown[] };
    };
    const alone = await ask();
    assert.deepEqual(alone.labels, ["Изпращане до Unswitch"]);
    assert.deepEqual(alone.ran, [["/home/alice/bin/un\"switch", "send", "--", "/home/alice/a.txt"]]);
    assert.deepEqual(alone.none, []);

    const skills = [skill(0, "a_b"), ...Array.from({ length: 10 }, (_, at) => skill(at + 1))];
    const launcher = net.createServer(line => line.once("data", asked => {
      assert.equal(asked.toString(), '{"cmd":"skills"}\n');
      line.end(JSON.stringify({ ok: true, skills }) + "\n");
    }));
    t.after(() => launcher.close());
    await new Promise<void>(ready => launcher.listen(socket, ready));
    const full = await ask();
    assert.equal(full.labels.length, 12);
    assert.equal(full.same, 12, "both versions of the interface");
    assert.deepEqual([full.labels[1], full.labels.at(-1)], ["a__b", "Всички умения…"]);
    assert.deepEqual(full.ran[1]?.slice(1), ["send", "--skill", skill(0).id, "--", "/home/alice/a.txt"]);
    assert.deepEqual(full.ran.at(-1)?.slice(1), ["send", "--choose", "--", "/home/alice/a.txt"]);
  });
});

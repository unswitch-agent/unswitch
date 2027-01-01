// Selected text, a part of the screen and keyboard shortcuts on KDE and GNOME, with their programs replaced by recorded answers.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import { capturePart, selectedText, setShortcuts, shortcutsOn } from "../cli/linux-desktop.mjs";

const PNG = "\x89PNG";
const KEYS = "org.gnome.settings-daemon.plugins.media-keys";
const AT = "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings";

describe("the desktops of Linux", { skip: process.platform === "win32" }, () => {
  let folder;
  beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-desktop-")); });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it("reads the selected text with whatever is installed", () => {
    const asked = [], only = (name, text) => program => { asked.push(program); return program === name ? text : null; };
    assert.equal(selectedText({ WAYLAND_DISPLAY: "wayland-0" }, only("wl-paste", "Обща сума")), "Обща сума");
    assert.equal(selectedText({}, only("xsel", "Total")), "Total");
    assert.deepEqual(asked, ["wl-paste", "xclip", "xsel"], "Wayland is only asked where it runs");
    assert.equal(selectedText({}, () => null), "", "without any of them the skills still open");
  });

  it("captures with Spectacle on KDE, and says when nothing was chosen", () => {
    const file = path.join(folder, "part.png"), env = { XDG_CURRENT_DESKTOP: "KDE" };
    assert.equal(capturePart(file, env, () => ""), false);
    const run = (program, args) => {
      assert.equal(program, "spectacle");
      if (args[0] === "--region") fs.writeFileSync(args.at(-1), PNG);
      return "";
    };
    assert.equal(capturePart(file, env, run), true);
  });

  it("takes over the picture of GNOME, and leaves alone one that was there before", () => {
    const env = { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }, taken = path.join(folder, "Picture é 1.png");
    const run = answer => (program, args) => program === "gjs" ? args[0] === "--version" ? "gjs 1.80" : answer : null;
    fs.writeFileSync(taken, PNG);
    const uri = `${pathToFileURL(taken).href}\n`;
    assert.equal(capturePart(path.join(folder, "a.png"), env, run(uri), Date.now() + 60_000), true);
    assert.ok(fs.existsSync(taken), "older than this capture");
    assert.equal(capturePart(path.join(folder, "b.png"), env, run(uri), Date.now() - 60_000), true);
    assert.equal(fs.existsSync(taken), false);
    assert.equal(fs.readFileSync(path.join(folder, "b.png"), "utf8"), PNG);
    for (const nothing of ["", "https://example.com/a.png", null]) assert.equal(capturePart(path.join(folder, "c.png"), env, run(nothing)), false);
    assert.throws(() => capturePart(path.join(folder, "d.png"), {}, () => null), /Install Spectacle/);
  });

  it("gives KDE a hidden entry with both keys, and takes it away again", () => {
    const ran = [], env = { XDG_CURRENT_DESKTOP: "KDE" }, file = path.join(folder, "applications/unswitch-shortcuts.desktop");
    const options = { command: "/home/alice/my $bin/100%/unswitch", dataHome: folder, env, run: program => { ran.push(program); return program === "kbuildsycoca6" ? null : ""; } };
    assert.equal(setShortcuts(true, options), true);
    const entry = fs.readFileSync(file, "utf8");
    assert.match(entry, /^NoDisplay=true$/m);
    assert.match(entry, /\[Desktop Action skills\]\n.*\nExec="\/home\/alice\/my \\\\\$bin\/100%%\/unswitch" send --selection --choose\nX-KDE-Shortcuts=Ctrl\+Alt\+Shift\+U\n/);
    assert.match(entry, /\[Desktop Action screen\]\n.*\nExec=.* send --screen --choose\nX-KDE-Shortcuts=Ctrl\+Alt\+Shift\+S\n/);
    assert.deepEqual(ran, ["kbuildsycoca6", "kbuildsycoca5"], "Plasma 5 as well");
    assert.equal(shortcutsOn(folder, () => null), true);
    setShortcuts(false, options);
    assert.equal(fs.existsSync(file), false);
  });

  /** The settings of GNOME, with a shortcut of the person's own. Change `kept` to change them from outside. */
  function gnome(kept = { [`${KEYS} custom-keybindings`]: `['${AT}/custom0/']` }) {
    const run = (program, [verb, schema, key, value]) => {
      if (program !== "gsettings") return null;
      if (verb === "get") return kept[`${schema} ${key}`];
      if (verb === "set") kept[`${schema} ${key}`] = value;
      else for (const name of Object.keys(kept)) if (name.startsWith(`${schema} `)) delete kept[name];
      return "";
    };
    return { kept, run };
  }

  it("turns them off on both desktops, whichever one runs now", () => {
    const { kept, run } = gnome(), before = { ...kept };
    const options = { command: "/home/alice/unswitch", dataHome: folder, run };
    setShortcuts(true, { ...options, env: { XDG_CURRENT_DESKTOP: "GNOME" } });
    const onKde = { ...options, env: { XDG_CURRENT_DESKTOP: "KDE" } };
    setShortcuts(true, onKde);
    assert.equal(setShortcuts(false, onKde), true);
    assert.deepEqual(kept, before, "back on GNOME the keys do nothing");
    assert.equal(shortcutsOn(folder, run), false);

    const file = path.join(folder, "applications/unswitch-shortcuts.desktop");
    setShortcuts(true, onKde);
    assert.equal(setShortcuts(false, { ...options, env: {} }), true);
    assert.equal(fs.existsSync(file), false);
    fs.writeFileSync(file, "[Desktop Entry]\nName=Mine\n");
    setShortcuts(false, onKde);
    assert.ok(fs.existsSync(file), "made by somebody else");
  });

  it("says when GNOME did not take a change", () => {
    const list = `${KEYS} custom-keybindings`;
    for (const on of [true, false]) {
      // A program that fails, and one that only says that it worked.
      for (const answer of [null, ""]) {
        const { kept, run } = gnome(), env = { XDG_CURRENT_DESKTOP: "GNOME" }, options = { command: "/x", dataHome: folder, env };
        if (!on) setShortcuts(true, { ...options, run });
        const before = kept[list];
        const stuck = (program, args) => args[0] === "set" && args[2] === "custom-keybindings" ? answer : run(program, args);
        assert.throws(() => setShortcuts(on, { ...options, run: stuck }), /did not save/);
        assert.equal(kept[list], before);
      }
    }
    const { kept, run } = gnome();
    const halfway = (program, args) => args[0] === "set" && args[2] === "binding" ? null : run(program, args);
    assert.throws(() => setShortcuts(true, { command: "/x", dataHome: folder, env: {}, run: halfway }), /did not save/);
    assert.equal(kept[list], `['${AT}/custom0/']`, "no key without what it runs");
  });

  it("adds two shortcuts to those that GNOME already has, once, and takes away only those", () => {
    const { kept, run } = gnome();
    const options = { command: "/home/alice/it's/unswitch", dataHome: folder, env: { XDG_CURRENT_DESKTOP: "GNOME" }, run };
    for (let twice = 0; twice < 2; twice++) assert.equal(setShortcuts(true, options), true);
    assert.equal(kept[`${KEYS} custom-keybindings`], `['${AT}/custom0/', '${AT}/unswitch-skills/', '${AT}/unswitch-screen/']`);
    assert.equal(kept[`${KEYS}.custom-keybinding:${AT}/unswitch-skills/ binding`], "'<Primary><Alt><Shift>u'");
    assert.equal(kept[`${KEYS}.custom-keybinding:${AT}/unswitch-skills/ command`], String.raw`'\'/home/alice/it\'\\\'\'s/unswitch\' send --selection --choose'`);
    assert.equal(shortcutsOn(folder, run), true);
    setShortcuts(false, options);
    assert.deepEqual(kept, { [`${KEYS} custom-keybindings`]: `['${AT}/custom0/']` });
    kept[`${KEYS} custom-keybindings`] = "@as []\n";
    setShortcuts(true, options);
    assert.equal(kept[`${KEYS} custom-keybindings`], `['${AT}/unswitch-skills/', '${AT}/unswitch-screen/']`);
    setShortcuts(false, options);
    assert.equal(kept[`${KEYS} custom-keybindings`], "[]");
    assert.equal(setShortcuts(true, { ...options, run: () => null }), false, "a desktop without either");
  });
});

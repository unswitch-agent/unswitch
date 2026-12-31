// The Linux startup entry: an XDG autostart file that runs the installed CLI when the person logs in to their desktop.
// Shared by the CLI (`unswitch autostart`) and the broker (Settings → This computer), so both write and recognize the same one.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultDataDirForBrand } from "./paths.mjs";

/** Desktops disagree on how to escape these inside a quoted `Exec` argument, so a folder that has one is not supported. */
const UNSUPPORTED = /["`$\\\u0000-\u001f\u007f]/;

export function linuxAutostart({ dataRoot, env = process.env, home = os.homedir() }) {
  const bin = path.posix.join(home, ".local", "bin", "unswitch");
  const config = env.XDG_CONFIG_HOME && path.posix.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.posix.join(home, ".config");
  const file = path.posix.join(config, "autostart", "unswitch.desktop");
  // A login session does not have the terminal's variables, so a data folder of the person's own is named here.
  const ownData = dataRoot === defaultDataDirForBrand(undefined, "linux", {}, home) ? [] : ["/usr/bin/env", `UNSWITCH_DATA_DIR=${dataRoot}`];
  const command = [...ownData, bin];
  const supported = !command.some((part) => UNSUPPORTED.test(part));
  // In the foreground, because some session managers stop whatever a finished startup command left behind.
  const exec = `Exec=${command.map((part) => `"${part.replaceAll("%", "%%")}"`).join(" ")} start --background --foreground`;

  return {
    file,
    available() {
      if (!supported) return false;
      try {
        fs.accessSync(bin, fs.constants.X_OK);
        return fs.statSync(bin).isFile();
      } catch {
        return false; // No usable command to start.
      }
    },
    enabled() {
      let lines;
      try {
        lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      } catch (err) {
        if (err?.code === "ENOENT") return false;
        throw err;
      }
      // Desktop settings turn an entry off by adding one of these instead of deleting it.
      const turnedOff = lines.some((line) => /^(?:Hidden\s*=\s*true|X-[\w-]+-Autostart-enabled\s*=\s*false)\s*$/i.test(line));
      return !turnedOff && lines.includes(exec);
    },
    set(enabled) {
      if (!enabled) {
        fs.rmSync(file, { force: true });
        return;
      }
      if (!supported) throw new Error("Unswitch cannot start at login from this location.");
      const entry = ["[Desktop Entry]", "Type=Application", "Name=Unswitch", exec, "Icon=unswitch", "Terminal=false", ""].join("\n");
      fs.mkdirSync(path.posix.dirname(file), { recursive: true });
      const staged = `${file}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(staged, entry, { mode: 0o644 });
        fs.renameSync(staged, file);
      } finally {
        fs.rmSync(staged, { force: true });
      }
    },
  };
}

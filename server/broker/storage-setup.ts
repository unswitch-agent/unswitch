import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { envName } from "../../shared/brand.ts";
import { pickEnv } from "./child-env.ts";
import type { WinHostBridge } from "./win-host-bridge.ts";
import { platformKeys, readRecoveryFile } from "../store/profile-keys.ts";
import type { ProfileOptions } from "../store/profile.ts";

const failure =
  "Storage setup cancelled. Save and confirm a recovery code on the host, or provide an owner-only UNSWITCH_RECOVERY_FILE.";

function promptHost(offer: string | null, bytes: number) {
  if (process.env[envName("DISABLE_HOST_PROMPTS")] === "1") throw new Error(failure);
  const intro = bytes
    ? "Encrypt " + Math.ceil(bytes / 1048576) + " MiB of existing data and keep a local encrypted backup. "
    : "";
  const message = offer
    ? intro + "Save this code separately. Anyone with the code and backup can read your data, including credentials."
    : "Enter your Unswitch recovery code.";
  const display = offer?.match(/.{8}/g)?.join("-") ?? "";
  // Never put codes in an argument, log, browser, or exception.
  if (process.platform === "darwin") {
    const script = [
      ...(offer
        ? [
            'display dialog "' +
              message +
              '" default answer "' +
              display +
              '" with title "Unswitch recovery" buttons {"Cancel", "Saved"} default button "Saved"',
          ]
        : []),
      'text returned of (display dialog "Enter your saved recovery code." default answer "" with hidden answer with title "Unswitch recovery" buttons {"Cancel", "Continue"} default button "Continue")',
    ].join("\n");
    const res = spawnSync("/usr/bin/osascript", ["-"], {
      input: script,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
      timeout: 300_000,
    });
    if (res.status === 0) return res.stdout;
  } else if (process.platform === "linux" && existsSync("/usr/bin/zenity")) {
    const env = pickEnv(
      new Set(["HOME", "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "LANG"]),
      process.env,
    );
    if (offer) {
      const shown = spawnSync(
        "/usr/bin/zenity",
        ["--text-info", "--title=Unswitch recovery", "--width=680", "--height=260", "--ok-label=Saved"],
        { input: message + "\n\n" + display + "\n", encoding: "utf8", env, timeout: 300_000 },
      );
      if (shown.status !== 0) throw new Error(failure);
    }
    const res = spawnSync(
      "/usr/bin/zenity",
      ["--entry", "--hide-text", "--title=Unswitch recovery", "--text=Enter your saved recovery code."],
      { env, encoding: "utf8", timeout: 300_000 },
    );
    if (res.status === 0) return res.stdout;
  }
  throw new Error(failure);
}

export function hostOptions(dir: string, stdinKey?: Buffer | null, win?: WinHostBridge): ProfileOptions {
  const file = process.env[envName("RECOVERY_FILE")];
  const previousDir = process.env[envName("PREVIOUS_DATA_DIR")];
  const keys = platformKeys(dir, { stdinKey, previousDir, windowsSlot: win?.storageSlot.bind(win) });
  // The removable recovery medium may be offline on a normal cold start.
  const recoveryFile = file ? () => readRecoveryFile(file, dir) : undefined;
  return {
    keys,
    recoveryFile,
    offerRecovery: Boolean(win),
    prompt: async (offer, bytes) => (win ? win.storageRecovery(offer, bytes) : promptHost(offer, bytes)),
  };
}

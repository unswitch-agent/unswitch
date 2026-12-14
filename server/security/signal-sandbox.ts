// Only the broker can start this process. It gets a read-only, verified Java distribution,
// a dedicated device profile and private pipes. It never shares the user's signal-cli home.
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { quoteSeatbelt } from "../files/sandbox/macos.ts";
import {
  bwrapBaseArgs, detectProcessSandboxEngine, findBwrap, LINUX_SYSTEM_RO_MOUNTS,
  macosKeychainDenyLines, SANDBOX_EXEC, SANDBOX_SIGNAL_RULES, withoutEngine, type WrappedSpawn,
} from "./sandbox-platform.ts";

export function buildSignalMacProfile(root: string, binary: string, device: string) {
  return [
    "(version 1)", "(deny default)", ...SANDBOX_SIGNAL_RULES,
    "(allow sysctl-read)", "(allow process-info* (target self))", "(allow file-read-metadata)",
    '(allow file-read-data (literal "/") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/zero"))',
    '(allow file-read-data file-map-executable (subpath "/usr/lib") (subpath "/System") (subpath "/Library/Apple") (subpath "/private/var/db/dyld"))',
    '(allow file-read-data (subpath "/usr/share") (literal "/private/etc/localtime") (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf"))',
    '(allow file-write-data (literal "/dev/null"))',
    `(allow file-read-data file-map-executable (subpath ${quoteSeatbelt(root)}))`,
    `(allow file-read* file-write* file-map-executable (subpath ${quoteSeatbelt(device)}))`,
    `(allow process-exec* (literal ${quoteSeatbelt(binary)}))`,
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.dnssd.service") (global-name "com.apple.SystemConfiguration.configd"))',
    '(allow network-outbound (remote tcp "*:443") (remote unix-socket (path "/private/var/run/mDNSResponder")))',
    ...macosKeychainDenyLines(),
  ].join("\n");
}

export function wrapSignalCommand(cli: { binary: string; args: string[]; root: string }, dir: string): WrappedSpawn {
  const engine = detectProcessSandboxEngine();
  const device = realpathSync(dir);
  const root = realpathSync(cli.root);
  const binary = realpathSync(cli.binary);
  const env = { HOME: device, TMPDIR: device, LANG: "en_US.UTF-8", PATH: "/usr/bin:/bin" };
  const launch = [
    "-Xmx256m", "-XX:+DisableAttachMechanism", "-XX:-UsePerfData", "-Djava.awt.headless=true",
    "-Duser.home=" + device, "-Djava.io.tmpdir=" + device, ...cli.args,
    "--config", join(device, "config"), "jsonRpc", "--ignore-attachments",
  ];
  if (engine === "macos-seatbelt") {
    const profile = buildSignalMacProfile(root, binary, device);
    return { command: SANDBOX_EXEC, args: ["-p", profile, binary, ...launch], engine, env, profile };
  }
  if (engine === "linux-bwrap") {
    // signal-cli's native Signal protocol needs its own network connection. It listens on stdin only.
    const args = bwrapBaseArgs({ env, chdir: device, tmpfsTmp: 32 * 1024 * 1024 });
    args.push("--share-net");
    for (const system of LINUX_SYSTEM_RO_MOUNTS) if (existsSync(system)) args.push("--ro-bind", system, system);
    args.push("--ro-bind", root, root, "--bind", device, device, "--remount-ro", "/", "--", binary, ...launch);
    return { command: findBwrap() ?? "/usr/bin/bwrap", args, env, engine };
  }
  return withoutEngine("signal-cli", "Signal");
}

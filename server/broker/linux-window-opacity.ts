// Native Linux Unswitch browser-window opacity controller used by the outside Vault Broker
// during Computer Use operation. Supports Hyprland (Wayland, e.g. Omarchy Linux), Sway (Wayland),
// and X11 compositors via `_NET_WM_WINDOW_OPACITY`. Always restores modified windows to 100%
// opacity on completion, Esc, pause, approval prompts, or broker shutdown.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ownPorts as defaultOwnPorts } from "../../shared/brand.ts";
import { isBrowserApp, isUnswitchWindowTitle } from "../desktop/guardrails.ts";

const execFileAsync = promisify(execFile);

const VALID_HYPRLAND_SIG_RE = /^[A-Za-z0-9._-]{1,128}$/;
const VALID_X11_DISPLAY_RE = /^:[0-9]{1,3}(?:\.[0-9]{1,2})?$/;
const VALID_HEX_ID_RE = /^0x[0-9a-fA-F]{1,20}$/;
const CHROMIUM_APP_LOCALHOST_CLASS_RE =
  /^(?:google-)?(?:chrome|chromium|brave(?:-browser)?|msedge|microsoft-edge|vivaldi|opera|thorium|helium)-(?:localhost|127\.0\.0\.1)__/i;

const EXTRA_LINUX_BROWSER_CLASSES = new Set([
  "vivaldi-stable",
  "vivaldi-snapshot",
  "librewolf",
  "floorp",
  "waterfox",
  "epiphany",
  "org.gnome.epiphany",
  "thorium-browser",
  "ungoogled-chromium",
  "zen-alpha",
  "zen-browser",
  "zen-twilight",
  "navigator",
  "firefox-default",
  "org.mozilla.firefox",
  "org.chromium.chromium",
  "com.google.chrome",
  "com.brave.browser",
  "com.microsoft.edge",
]);

const MAX_X11_CLIENTS = 200;
const CMD_TIMEOUT_MS = 2_500;
const CMD_MAX_BUFFER = 2 * 1024 * 1024;

export interface LinuxExecResult {
  stdout: string;
  stderr: string;
}

export type LinuxExecFn = (
  file: string,
  args: readonly string[],
  opts: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
) => Promise<LinuxExecResult>;

export interface LinuxWindowOpacityDeps {
  execFile?: LinuxExecFn;
  which?: (name: string) => string | null;
  env?: () => NodeJS.ProcessEnv;
  ownPorts?: () => readonly number[];
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  opts: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
): Promise<LinuxExecResult> {
  return execFileAsync(file, [...args], { ...opts, encoding: "utf8" }).then((r) => ({
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
  }));
}

function defaultWhich(name: string, env: NodeJS.ProcessEnv): string | null {
  const dirs = [
    ...(env.PATH ?? "").split(":").filter(Boolean),
    "/usr/bin",
    "/usr/local/bin",
    "/bin",
  ];
  for (const dir of dirs) {
    const full = path.posix.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      }
    } catch {
      // Binary not present or not executable in this PATH directory.
    }
  }
  return null;
}

function scrubbedGuiEnv(src: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: "/usr/local/bin:/usr/bin:/bin" };
  for (const key of [
    "HOME",
    "USER",
    "LOGNAME",
    "DISPLAY",
    "XAUTHORITY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "HYPRLAND_INSTANCE_SIGNATURE",
    "SWAYSOCK",
    "I3SOCK",
  ]) {
    const v = src[key];
    if (typeof v === "string" && v.trim()) out[key] = v;
  }
  return out;
}

/** True when any WM class / app_id / desktop class identifies a web browser (including Chromium `--app=localhost` PWAs). */
export function isLinuxBrowserClass(...rawCandidates: Array<string | undefined | null>): boolean {
  for (const raw of rawCandidates) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (isBrowserApp(trimmed, trimmed)) return true;
    if (EXTRA_LINUX_BROWSER_CLASSES.has(lower)) return true;
    if (CHROMIUM_APP_LOCALHOST_CLASS_RE.test(trimmed)) return true;
  }
  return false;
}

function parseXpropQuotedValues(line: string): string[] {
  const eq = line.indexOf("=");
  if (eq === -1) return [];
  const rhs = line.slice(eq + 1);
  const out: string[] = [];
  for (const m of rhs.matchAll(/"((?:\\.|[^"\\])*)"/g)) {
    out.push(m[1]!.replace(/\\(.)/g, "$1"));
  }
  return out;
}

function parseXpropCardinal(line: string): number | null {
  const m = /=\s*(\d+)/.exec(line);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff ? n : null;
}

interface SwayNode {
  id?: unknown;
  name?: unknown;
  app_id?: unknown;
  window_properties?: { class?: unknown; instance?: unknown };
  nodes?: unknown;
  floating_nodes?: unknown;
}

function collectSwayUnswitchConIds(node: unknown, ports: readonly number[], out: number[]): void {
  if (!node || typeof node !== "object") return;
  const n = node as SwayNode;
  const children = [
    ...(Array.isArray(n.nodes) ? n.nodes : []),
    ...(Array.isArray(n.floating_nodes) ? n.floating_nodes : []),
  ];
  if (children.length === 0) {
    const id = typeof n.id === "number" && Number.isSafeInteger(n.id) && n.id > 0 ? n.id : null;
    const title = typeof n.name === "string" ? n.name : "";
    const appId = typeof n.app_id === "string" ? n.app_id : undefined;
    const wmClass = typeof n.window_properties?.class === "string" ? n.window_properties.class : undefined;
    const wmInst = typeof n.window_properties?.instance === "string" ? n.window_properties.instance : undefined;
    if (id && isLinuxBrowserClass(appId, wmClass, wmInst) && isUnswitchWindowTitle(title, ports)) {
      out.push(id);
    }
    return;
  }
  for (const child of children) {
    collectSwayUnswitchConIds(child, ports, out);
  }
}

export class LinuxWindowOpacityController {
  private readonly execFn: LinuxExecFn;
  private readonly whichFn: (name: string) => string | null;
  private readonly getEnv: () => NodeJS.ProcessEnv;
  private readonly getOwnPorts: () => readonly number[];

  private readonly dimmedHyprland = new Set<string>();
  private readonly dimmedSway = new Set<number>();
  private readonly dimmedX11 = new Map<string, number | null>();

  constructor(deps: LinuxWindowOpacityDeps = {}) {
    this.execFn = deps.execFile ?? defaultExecFile;
    this.getEnv = deps.env ?? (() => process.env);
    this.whichFn = deps.which ?? ((name) => defaultWhich(name, this.getEnv()));
    this.getOwnPorts = deps.ownPorts ?? (() => defaultOwnPorts());
  }

  get hasTrackedDimmedWindows(): boolean {
    return this.dimmedHyprland.size > 0 || this.dimmedSway.size > 0 || this.dimmedX11.size > 0;
  }

  async setOpacity(rawOpacity: number): Promise<boolean> {
    const clamped = Number.isFinite(rawOpacity) ? Math.max(0.2, Math.min(1, rawOpacity)) : 1;
    const restoring = clamped >= 0.99;
    const srcEnv = this.getEnv();
    const env = scrubbedGuiEnv(srcEnv);
    const ports = this.getOwnPorts();

    // 1. Hyprland (Wayland — e.g. Omarchy Linux)
    const hyprSig = srcEnv.HYPRLAND_INSTANCE_SIGNATURE?.trim() ?? "";
    if (hyprSig && VALID_HYPRLAND_SIG_RE.test(hyprSig)) {
      const hyprctl = this.whichFn("hyprctl");
      if (hyprctl) {
        return await this.applyHyprland(hyprctl, env, ports, clamped, restoring);
      }
    }

    // 2. Sway (Wayland)
    const swaySock = srcEnv.SWAYSOCK?.trim() ?? "";
    if (swaySock) {
      const swaymsg = this.whichFn("swaymsg");
      if (swaymsg) {
        return await this.applySway(swaymsg, env, ports, clamped, restoring);
      }
    }

    // 3. X11 (_NET_WM_WINDOW_OPACITY via xprop)
    const display = srcEnv.DISPLAY?.trim() ?? "";
    if (display && VALID_X11_DISPLAY_RE.test(display)) {
      const xprop = this.whichFn("xprop");
      if (xprop) {
        return await this.applyX11(xprop, env, ports, clamped, restoring);
      }
    }

    return false;
  }

  private async run(bin: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<LinuxExecResult | null> {
    try {
      return await this.execFn(bin, args, { env, timeout: CMD_TIMEOUT_MS, maxBuffer: CMD_MAX_BUFFER });
    } catch {
      return null;
    }
  }

  private async listHyprlandUnswitchAddresses(
    hyprctl: string,
    env: NodeJS.ProcessEnv,
    ports: readonly number[],
  ): Promise<string[]> {
    const res = await this.run(hyprctl, ["-j", "clients"], env);
    if (!res) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const addrs: string[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { address?: unknown; class?: unknown; initialClass?: unknown; title?: unknown };
      const addr = typeof rec.address === "string" ? rec.address.trim() : "";
      const title = typeof rec.title === "string" ? rec.title : "";
      const cls = typeof rec.class === "string" ? rec.class : undefined;
      const initCls = typeof rec.initialClass === "string" ? rec.initialClass : undefined;
      if (!VALID_HEX_ID_RE.test(addr)) continue;
      if (isLinuxBrowserClass(cls, initCls) && isUnswitchWindowTitle(title, ports)) {
        addrs.push(addr);
      }
    }
    return addrs;
  }

  private async applyHyprland(
    hyprctl: string,
    env: NodeJS.ProcessEnv,
    ports: readonly number[],
    opacity: number,
    restoring: boolean,
  ): Promise<boolean> {
    const current = await this.listHyprlandUnswitchAddresses(hyprctl, env, ports);
    if (restoring) {
      const toRestore = [...new Set([...this.dimmedHyprland, ...current])];
      this.dimmedHyprland.clear();
      if (toRestore.length === 0) return true;
      const batch = toRestore
        .map(
          (addr) =>
            `dispatch setprop address:${addr} alpha 1.0 ; dispatch setprop address:${addr} alphainactive 1.0 ; dispatch setprop address:${addr} alphaoverride 0 ; dispatch setprop address:${addr} alphainactiveoverride 0`,
        )
        .join(" ; ");
      const res = await this.run(hyprctl, ["--batch", batch], env);
      return res !== null;
    }

    if (current.length === 0) return false;
    const val = opacity.toFixed(2);
    const batch = current
      .map(
        (addr) =>
          `dispatch setprop address:${addr} alphaoverride 1 ; dispatch setprop address:${addr} alphainactiveoverride 1 ; dispatch setprop address:${addr} alpha ${val} ; dispatch setprop address:${addr} alphainactive ${val}`,
      )
      .join(" ; ");
    const res = await this.run(hyprctl, ["--batch", batch], env);
    if (!res) return false;
    for (const addr of current) this.dimmedHyprland.add(addr);
    return true;
  }

  private async listSwayUnswitchConIds(
    swaymsg: string,
    env: NodeJS.ProcessEnv,
    ports: readonly number[],
  ): Promise<number[]> {
    const res = await this.run(swaymsg, ["-t", "get_tree"], env);
    if (!res) return [];
    let tree: unknown;
    try {
      tree = JSON.parse(res.stdout);
    } catch {
      return [];
    }
    const ids: number[] = [];
    collectSwayUnswitchConIds(tree, ports, ids);
    return [...new Set(ids)];
  }

  private async applySway(
    swaymsg: string,
    env: NodeJS.ProcessEnv,
    ports: readonly number[],
    opacity: number,
    restoring: boolean,
  ): Promise<boolean> {
    const current = await this.listSwayUnswitchConIds(swaymsg, env, ports);
    if (restoring) {
      const toRestore = [...new Set([...this.dimmedSway, ...current])];
      this.dimmedSway.clear();
      let ok = true;
      for (const id of toRestore) {
        const res = await this.run(swaymsg, [`[con_id=${id}] opacity 1`], env);
        if (!res) ok = false;
      }
      return ok;
    }

    if (current.length === 0) return false;
    const val = opacity.toFixed(2);
    let updated = 0;
    for (const id of current) {
      const res = await this.run(swaymsg, [`[con_id=${id}] opacity ${val}`], env);
      if (res) {
        this.dimmedSway.add(id);
        updated++;
      }
    }
    return updated > 0;
  }

  private async inspectX11Clients(
    xprop: string,
    env: NodeJS.ProcessEnv,
    ports: readonly number[],
  ): Promise<Array<{ id: string; priorOpacity: number | null }>> {
    const rootRes = await this.run(xprop, ["-root", "_NET_CLIENT_LIST"], env);
    if (!rootRes) return [];
    const ids = [...new Set(rootRes.stdout.match(/0x[0-9a-fA-F]+/g) ?? [])]
      .filter((id) => VALID_HEX_ID_RE.test(id))
      .slice(0, MAX_X11_CLIENTS);

    const matched: Array<{ id: string; priorOpacity: number | null }> = [];
    for (const id of ids) {
      const info = await this.run(xprop, ["-id", id, "WM_CLASS", "_NET_WM_NAME", "WM_NAME", "_NET_WM_WINDOW_OPACITY"], env);
      if (!info) continue;
      let wmClasses: string[] = [];
      let netTitle = "";
      let wmTitle = "";
      let priorOpacity: number | null = null;
      for (const line of info.stdout.split(/\r?\n/)) {
        if (line.startsWith("WM_CLASS(")) {
          wmClasses = parseXpropQuotedValues(line);
        } else if (line.startsWith("_NET_WM_NAME(")) {
          netTitle = parseXpropQuotedValues(line)[0] ?? "";
        } else if (line.startsWith("WM_NAME(")) {
          wmTitle = parseXpropQuotedValues(line)[0] ?? "";
        } else if (line.startsWith("_NET_WM_WINDOW_OPACITY(")) {
          priorOpacity = parseXpropCardinal(line);
        }
      }
      const title = netTitle || wmTitle;
      if (isLinuxBrowserClass(...wmClasses) && isUnswitchWindowTitle(title, ports)) {
        matched.push({ id, priorOpacity });
      }
    }
    return matched;
  }

  private async applyX11(
    xprop: string,
    env: NodeJS.ProcessEnv,
    ports: readonly number[],
    opacity: number,
    restoring: boolean,
  ): Promise<boolean> {
    if (restoring) {
      const tracked = [...this.dimmedX11.entries()];
      this.dimmedX11.clear();
      const restoredIds = new Set<string>();
      for (const [id, prior] of tracked) {
        restoredIds.add(id);
        if (prior !== null) {
          await this.run(xprop, ["-id", id, "-f", "_NET_WM_WINDOW_OPACITY", "32c", "-set", "_NET_WM_WINDOW_OPACITY", String(prior)], env);
        } else {
          await this.run(xprop, ["-id", id, "-remove", "_NET_WM_WINDOW_OPACITY"], env);
        }
      }
      // Safety sweep for any visible Unswitch browser window still left dimmed on X11.
      const visible = await this.inspectX11Clients(xprop, env, ports);
      for (const win of visible) {
        if (restoredIds.has(win.id)) continue;
        if (win.priorOpacity !== null && win.priorOpacity < 0xffffffff) {
          await this.run(xprop, ["-id", win.id, "-remove", "_NET_WM_WINDOW_OPACITY"], env);
        }
      }
      return true;
    }

    const targets = await this.inspectX11Clients(xprop, env, ports);
    if (targets.length === 0) return false;
    const cardinal = Math.max(1, Math.min(0xffffffff, Math.round(opacity * 0xffffffff)));
    let updated = 0;
    for (const target of targets) {
      if (!this.dimmedX11.has(target.id)) {
        this.dimmedX11.set(target.id, target.priorOpacity);
      }
      const res = await this.run(
        xprop,
        ["-id", target.id, "-f", "_NET_WM_WINDOW_OPACITY", "32c", "-set", "_NET_WM_WINDOW_OPACITY", String(cardinal)],
        env,
      );
      if (res) updated++;
    }
    return updated > 0;
  }
}

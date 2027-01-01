import { brandCopy } from "../../shared/brand.ts";
import { toWindowsPath } from "../../shared/windows-paths.ts";
import { commitPermissionChange, recoverHostChange } from "../security/permission-change.ts";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpath, realpathSync, rmSync } from "node:fs";
import { lstat as lstatAsync, realpath as realpathPromises } from "node:fs/promises";
import os from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { showInvisible } from "../connectors/review-card.ts";
import { LIVE_DELEGATE_DISPLAY_NAME } from "../desktop/live-models.ts";
import { inside } from "../files/paths.ts";
import { verifyFolder } from "../files/picker.ts";
import type { EventReview } from "../../shared/event-review.ts";
import { readBrokerRecord, writeBrokerRecord } from "../store/broker-records.ts";
import { pickEnv } from "./child-env.ts";
import { sameSecret } from "./protocol.ts";
import { wasmIntersectHostPermissions, type WasmHostPermissionsValue } from "../security/policy-kernel.mjs";

type Grant = { path: string; mode: "read" | "write" };
type FolderPin = { dev: string; ino: string; volumeUuid?: string };
type StoredGrant = Grant & FolderPin & { inactive?: boolean; source: "shared" | "icloud" };

// macOS can renumber a mounted disk at boot. Once a volume was identified,
// never fall back to its old device number (which another disk could reuse).
function matchesPin(saved: FolderPin, current: FolderPin) {
  return saved.ino === current.ino && (saved.volumeUuid === undefined
    ? saved.dev === current.dev
    : saved.volumeUuid === current.volumeUuid);
}

// Policy intersections must agree on every field, including whether a stable
// identity was available.
function samePin(a: FolderPin, b: FolderPin) {
  return a.dev === b.dev && a.ino === b.ino && a.volumeUuid === b.volumeUuid;
}

// The two samples around a prompt must show the same device and directory. The
// volume lookup can fail for the first sample and succeed for the second, so a
// UUID may be learned in between, but a known one must never change or go missing.
function unchangedPin(before: FolderPin, after: FolderPin) {
  return before.dev === after.dev && matchesPin(before, after);
}
/** `clicks` belongs to the next-clicks experiment. The policy kernel does not know it, so an intersection always drops it. */
export type ObserverPermissions = { prompt: boolean; typed: boolean; ghost: boolean; endpoint: string; clicks?: boolean };
const noObserver = (): ObserverPermissions => ({ prompt: false, typed: false, ghost: false, endpoint: "" });
export type DesktopSettings = { enabled: boolean; readOnly?: boolean; fullControl?: boolean; commitGate?: boolean; physical?: boolean; liveStreaming?: boolean; blocked?: string[] };
export type HostCapabilities = {
  desktop: { enabled: boolean; readOnly: boolean; fullControl?: boolean; commitGate?: boolean; physical: boolean; liveStreaming?: boolean; blocked: string[] };
  observer: ObserverPermissions;
  paused: boolean;
};
// Never carry a session-wide action grant across a change in its meaning.
const LIVE_CONSENT_VERSION = 2;
type Permissions = { liveConsentVersion?: number; paused?: boolean; observer?: ObserverPermissions; folders: StoredGrant[]; desktop: boolean; readOnly?: boolean; fullControl?: boolean; commitGate?: boolean; physical?: boolean; liveStreaming?: boolean; blocked?: string[] };
type SignedEnvelope = { version: 1; machine: string; generation?: number; payload: Permissions; mac: string };
export type HostPolicyMeta = { generation: number; blocked: string[]; readOnly: boolean };
export type HostPolicyMetaStore = {
  read: () => HostPolicyMeta | undefined;
  write: (meta: HostPolicyMeta) => void;
};
export const HOST_POLICY_META_KEY = "policy:host-meta:v1";
function toWasmHostPermissions(p: Permissions): WasmHostPermissionsValue {
  const obs = p.observer ?? noObserver();
  return {
    live_consent_version: p.liveConsentVersion,
    paused: p.paused,
    observer: { prompt: obs.prompt, typed: obs.typed, ghost: obs.ghost, endpoint: obs.endpoint },
    folders: p.folders.map(g => ({
      path: g.path,
      mode: g.mode,
      dev: g.dev,
      ino: g.ino,
      ...(g.volumeUuid !== undefined ? { volume_uuid: g.volumeUuid } : {}),
      ...(g.inactive !== undefined ? { inactive: g.inactive } : {}),
      source: g.source,
    })),
    desktop: p.desktop,
    read_only: p.readOnly,
    full_control: p.fullControl,
    commit_gate: p.commitGate,
    physical: p.physical,
    live_streaming: p.liveStreaming,
    blocked: p.blocked ? [...p.blocked] : undefined,
  };
}

function fromWasmHostPermissions(w: WasmHostPermissionsValue): Permissions {
  const obs = w.observer;
  if (!obs || typeof obs.endpoint !== "string" || w.live_consent_version !== LIVE_CONSENT_VERSION ||
      [obs.prompt, obs.typed, obs.ghost, w.paused, w.desktop, w.read_only, w.full_control, w.commit_gate,
        w.physical, w.live_streaming].some(value => typeof value !== "boolean") ||
      !Array.isArray(w.blocked) || w.blocked.some(item => typeof item !== "string") ||
      !Array.isArray(w.folders) || w.folders.some(g =>
        !["read", "write"].includes(g.mode) || !["shared", "icloud"].includes(g.source) ||
        [g.path, g.dev, g.ino].some(value => typeof value !== "string" || !value) ||
        (g.inactive !== undefined && typeof g.inactive !== "boolean") ||
        (g.volume_uuid !== undefined && typeof g.volume_uuid !== "string"))) {
    throw new Error("Invalid host permission intersection.");
  }
  return {
    folders: w.folders.map(g => ({
      path: g.path,
      mode: g.mode,
      dev: g.dev,
      ino: g.ino,
      ...(g.volume_uuid !== undefined ? { volumeUuid: g.volume_uuid } : {}),
      ...(g.inactive !== undefined ? { inactive: g.inactive } : {}),
      source: g.source,
    })),
    paused: Boolean(w.paused),
    desktop: Boolean(w.desktop),
    readOnly: Boolean(w.read_only),
    fullControl: Boolean(w.full_control),
    commitGate: true,
    physical: Boolean(w.physical),
    liveStreaming: Boolean(w.live_streaming),
    liveConsentVersion: w.live_consent_version ?? LIVE_CONSENT_VERSION,
    blocked: w.blocked ? [...w.blocked] : [],
    observer: { prompt: Boolean(obs.prompt), typed: Boolean(obs.typed), ghost: Boolean(obs.ghost), endpoint: obs.endpoint },
  };
}

/** Retain only overlapping host authority when a confirmed change cannot be saved. */
function restrictedHostPolicy(previous: Permissions, next: Permissions): Permissions {
  const result = fromWasmHostPermissions(wasmIntersectHostPermissions({
    previous: toWasmHostPermissions(previous),
    next: toWasmHostPermissions(next),
    is_win32: process.platform === "win32",
    case_insensitive_fs: process.platform === "darwin" || process.platform === "win32",
  }));
  if ([...(previous.blocked ?? []), ...(next.blocked ?? [])].some(app => !result.blocked?.includes(app))) {
    throw new Error("Host policy lost blocked applications.");
  }
  return result;
}

/** Pure JS fail-closed restriction used only if the WASM policy kernel is unavailable during recovery. */
function failClosedRestricted(previous: Permissions, next?: Permissions): Permissions {
  const blocked = [...new Set([...(previous.blocked ?? []), ...(next?.blocked ?? [])])];
  return {
    ...empty(),
    paused: true,
    readOnly: true,
    fullControl: false,
    commitGate: true,
    physical: false,
    liveStreaming: false,
    liveConsentVersion: LIVE_CONSENT_VERSION,
    observer: noObserver(),
    ...(blocked.length ? { blocked } : {}),
  };
}

const empty = (): Permissions => ({ folders: [], desktop: false });
const run = promisify(execFile);
// A Windows name cannot hold a quote, and JSON would double every backslash.
const displayPath = (value: string) => {
  const windowsPath = toWindowsPath(value);
  return windowsPath ? `"${showInvisible(windowsPath)}"` : JSON.stringify(showInvisible(value));
};
const CANCEL_COOLDOWN_MS = 15_000;

function verifyPin(saved: StoredGrant, current: FolderPin) {
  if (matchesPin(saved, current)) return;
  if (saved.ino === current.ino) {
    if (saved.source === "shared" && saved.volumeUuid === undefined && current.volumeUuid) {
      throw new Error(`The shared folder needs confirmation after a disk change. In Settings → Folders on this computer, choose Check access for ${displayPath(basename(saved.path))}.`);
    }
    throw new Error("The shared folder's disk could not be verified. Check that the original disk is connected and try again.");
  }
  throw new Error("The shared folder was replaced. Remove and add it again in Settings.");
}

const ZENITY_WAYLAND_ENV: ReadonlySet<string> = new Set([
  "PATH", "HOME", "LANG", "LANGUAGE", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
]);
const ZENITY_X11_ENV: ReadonlySet<string> = new Set([
  ...ZENITY_WAYLAND_ENV, "DISPLAY", "XAUTHORITY",
]);

let cachedStableHostId: string | undefined;

function stableHostId(): string {
  if (cachedStableHostId !== undefined) return cachedStableHostId;
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { PATH: "/usr/bin:/bin" },
      });
      const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
      if (match?.[1]) {
        cachedStableHostId = match[1].trim();
        return cachedStableHostId;
      }
    } catch {
      // Fall through when ioreg is unavailable in a confined environment.
    }
  } else if (process.platform === "linux") {
    for (const candidate of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      try {
        const id = readFileSync(candidate, "utf8").trim();
        if (id) {
          cachedStableHostId = id;
          return cachedStableHostId;
        }
      } catch {
        // Try next candidate.
      }
    }
  }
  // Do not permanently cache the hostname fallback so transient lookup failures can recover.
  return os.hostname();
}

function localMachineBinding(): string {
  const user = (() => {
    try { return os.userInfo().username; } catch { return ""; }
  })();
  return createHash("sha256").update(`${process.platform}|${stableHostId()}|${user}`).digest("hex").slice(0, 32);
}

type HostPromptHooks = { onStart?: () => void; onEnd?: () => void };
let hostPromptHooks: HostPromptHooks | null = null;
export function setHostPromptHooks(hooks: HostPromptHooks | null): void {
  hostPromptHooks = hooks;
}
type HostConfirmBridge = (message: string, dialogTitle: string) => Promise<boolean>;
let hostConfirmBridge: HostConfirmBridge | null = null;
export function setHostConfirmBridge(bridge: HostConfirmBridge | null): void {
  hostConfirmBridge = bridge;
}

export const WSL_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const WSL_DIALOG_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "$tB64 = [Console]::In.ReadLine()",
  "$mB64 = [Console]::In.ReadLine()",
  "if ([string]::IsNullOrEmpty($tB64) -or [string]::IsNullOrEmpty($mB64)) { exit 1 }",
  "$title = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($tB64))",
  "$msg = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($mB64))",
  "$r = [System.Windows.Forms.MessageBox]::Show($msg, $title, [System.Windows.Forms.MessageBoxButtons]::OKCancel, [System.Windows.Forms.MessageBoxIcon]::Question, [System.Windows.Forms.MessageBoxDefaultButton]::Button2, [System.Windows.Forms.MessageBoxOptions]::DefaultDesktopOnly)",
  "if ($r -eq [System.Windows.Forms.DialogResult]::OK) { exit 0 } else { exit 1 }",
].join("\n");
const WSL_DIALOG_ENCODED = Buffer.from(WSL_DIALOG_SCRIPT, "utf16le").toString("base64");

function runPromptCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  stdinText?: string,
): Promise<void> {
  if (stdinText === undefined) {
    return run(command, args, { timeout: 95_000, env }).then(() => undefined);
  }
  return new Promise<void>((resolve, reject) => {
    const child = execFile(command, args, { timeout: 95_000, env }, (err) => {
      if (err) reject(err);
      else resolve();
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.write(stdinText);
    child.stdin?.end();
  });
}

type HostPromptPlan =
  | { kind: "exec"; command: string; args: string[]; env: NodeJS.ProcessEnv; stdin?: string }
  | { kind: "tty" }
  | { kind: "unavailable"; reason: string };

/** Pure command/mode selector for independent host confirmations (exported for cross-platform tests). */
export function hostPromptCommand(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  tty: boolean,
  message: string,
  dialogTitle: string,
  hasZenity: boolean = existsSync("/usr/bin/zenity"),
  hasWslPowershell: boolean = existsSync(WSL_POWERSHELL),
): HostPromptPlan {
  if (env.UNSWITCH_DISABLE_HOST_PROMPTS === "1") {
    return { kind: "unavailable", reason: "Host permission requests are disabled." };
  }
  if (platform === "darwin") {
    return {
      kind: "exec",
      command: "/usr/bin/osascript",
      // Never put message bodies on a command line visible to other processes.
      args: ["-l", "JavaScript", "-e", [
        'ObjC.import("Foundation");',
        'const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;',
        'const [title, text] = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));',
        'const app = Application.currentApplication(); app.includeStandardAdditions = true;',
        'const result = app.displayDialog(text, {withTitle:title, buttons:["Cancel","Allow"], defaultButton:"Cancel", cancelButton:"Cancel", givingUpAfter:90});',
        'if (result.gaveUp || result.buttonReturned !== "Allow") throw Error("Cancelled");',
      ].join("\n")],
      stdin: JSON.stringify([dialogTitle, message]),
      env: { PATH: "/usr/bin:/bin" },
    };
  }
  if (platform === "win32") {
    const titleB64 = Buffer.from(dialogTitle, "utf8").toString("base64");
    const msgB64 = Buffer.from(message, "utf8").toString("base64");
    const sysRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
    const sys32 = join(sysRoot, "System32");
    return {
      kind: "exec",
      command: join(sys32, "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", WSL_DIALOG_ENCODED],
      env: { PATH: sys32, SystemRoot: sysRoot, WINDIR: sysRoot },
      stdin: `${titleB64}\n${msgB64}\n`,
    };
  }
  if (platform === "linux" && hasZenity && env.WAYLAND_DISPLAY) {
    // Pin GTK to Wayland with a minimal allowlist env so X11 sockets and broker secrets cannot reach the dialog.
    return {
      kind: "exec",
      command: "/usr/bin/zenity",
      args: ["--text-info", "--checkbox=Allow this operation", "--ok-label=Allow", "--timeout=90", `--title=${dialogTitle}`],
      stdin: message,
      env: { ...pickEnv(ZENITY_WAYLAND_ENV, env, { locale: true }), GDK_BACKEND: "wayland" },
    };
  }
  if (tty) return { kind: "tty" };
  if (platform === "linux" && env.WSL_DISTRO_NAME === "Unswitch") {
    if (hasWslPowershell) {
      const titleB64 = Buffer.from(dialogTitle, "utf8").toString("base64");
      const msgB64 = Buffer.from(message, "utf8").toString("base64");
      return {
        kind: "exec",
        command: WSL_POWERSHELL,
        args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", WSL_DIALOG_ENCODED],
        env: { PATH: "/usr/bin:/bin" },
        stdin: `${titleB64}\n${msgB64}\n`,
      };
    }
    return {
      kind: "unavailable",
      reason: "Start Unswitch from the Start Menu or Desktop shortcut so Windows can show the confirmation dialog.",
    };
  }
  if (platform === "linux" && hasZenity && env.DISPLAY && env.UNSWITCH_ALLOW_LINUX_X11_PROMPTS === "1") {
    return {
      kind: "exec",
      command: "/usr/bin/zenity",
      args: ["--text-info", "--checkbox=Allow this operation", "--ok-label=Allow", "--timeout=90", `--title=${dialogTitle}`],
      stdin: message,
      env: pickEnv(ZENITY_X11_ENV, env, { locale: true }),
    };
  }
  return { kind: "unavailable", reason: "No trusted display or foreground terminal available." };
}

/** Discards any buffered type-ahead bytes on stdin before prompting on a TTY. */
function drainPendingStdin(): void {
  try {
    // Non-blocking drain of any readable chunks already buffered by Node's stream layer.
    while (process.stdin.read() !== null) { /* discard */ }
  } catch { /* Ignore non-readable stream states. */ }
  if (process.platform === "linux" || process.platform === "darwin") {
    try {
      // Flush kernel TTY input queue via POSIX termios (`tcflush` via python/stty if available is avoided;
      // switching raw mode briefly + draining readable events consumes queued canonical lines cleanly).
      if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        while (process.stdin.read() !== null) { /* discard */ }
        process.stdin.pause();
        process.stdin.setRawMode(false);
      }
    } catch { /* Best-effort flush. */ }
  }
}

export class HostPromptError extends Error {
  constructor(
    public readonly kind: "cancelled" | "unavailable",
    message: string,
  ) {
    super(message);
  }
}

export async function confirmOnHostPrompt(
  message: string,
  dialogTitle = `${brandCopy().name} permissions`,
): Promise<void> {
  if (hostConfirmBridge && process.env.UNSWITCH_DISABLE_HOST_PROMPTS !== "1") {
    let confirmed: boolean;
    try {
      confirmed = await hostConfirmBridge(message, dialogTitle);
    } catch (err) {
      throw new HostPromptError("unavailable", err instanceof Error ? err.message : "Windows host confirmation failed.");
    }
    if (!confirmed) {
      throw new HostPromptError("cancelled", "Access was not confirmed on this computer.");
    }
    return;
  }
  const plan = hostPromptCommand(
    process.platform,
    process.env,
    Boolean(process.stdin.isTTY && process.stderr.isTTY),
    message,
    dialogTitle,
  );
  if (plan.kind === "unavailable") {
    throw new HostPromptError("unavailable", plan.reason);
  }
  try {
    if (plan.kind === "exec") {
      await runPromptCommand(plan.command, plan.args, plan.env, plan.stdin);
    } else {
      hostPromptHooks?.onStart?.();
      drainPendingStdin();
      const code = randomBytes(2).toString("hex");
      const expected = `ALLOW ${code}`;
      const prompt = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = await prompt.question(`\n${message}\nType "${expected}" to confirm: `, { signal: AbortSignal.timeout(90_000) });
        if (answer.trim() !== expected) throw new Error("Cancelled");
      } finally {
        prompt.close();
        hostPromptHooks?.onEnd?.();
      }
    }
  } catch {
    throw new HostPromptError("cancelled", "Access was not confirmed on this computer.");
  }
}

async function confirmOnHost(message: string) {
  try {
    await confirmOnHostPrompt(message);
  } catch (err) {
    if (err instanceof HostPromptError && err.kind === "unavailable") {
      throw new Error(`Access was not confirmed on this computer. ${err.message}`);
    }
    throw new Error("Access was not confirmed on this computer. Open Settings and confirm the request on the host.");
  }
}

export const DEFAULT_FOLDER_PIN_TIMEOUT_MS = 10_000;

export class FolderPinTimeoutError extends Error {
  constructor(public readonly folder: string, message?: string) {
    const label = basename(folder) || folder;
    super(
      message ??
        (process.platform === "darwin"
          ? `macOS is waiting for permission to access "${label}" (${displayPath(folder)}). Check this computer for a system permission dialog or open Settings → Privacy and security → Folders, then try again.`
          : `Could not verify folder "${label}" (${displayPath(folder)}) in time. Check that the drive is connected and try again.`),
    );
    this.name = "FolderPinTimeoutError";
  }
}

const realpathNativeAsync: (path: string) => Promise<string> =
  typeof realpath.native === "function"
    ? promisify(realpath.native)
    : realpathPromises;

// Only the boot Data volume stays mounted for the broker's lifetime. A
// removable disk or a mount inside CloudStorage must never inherit its UUID.
const DATA_VOLUME = "/System/Volumes/Data";
const diskInfoArgs = ["info", "-plist", DATA_VOLUME];
const diskInfoOptions = { timeout: 2_000, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, encoding: "utf8" } as const;
type DataVolume = { dev: bigint; uuid: string };
let dataVolume: DataVolume | undefined;
let probingVolume: Promise<DataVolume | undefined> | undefined;

function parseDataVolume(dev: bigint, plist: string): DataVolume | undefined {
  const uuid = /<key>VolumeUUID<\/key>\s*<string>([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})<\/string>/i.exec(plist)?.[1];
  if (uuid && /<key>MountPoint<\/key>\s*<string>\/System\/Volumes\/Data<\/string>/.test(plist)) {
    dataVolume = { dev, uuid: uuid.toUpperCase() };
  }
  return dataVolume;
}

async function bootDataVolume() {
  if (process.platform !== "darwin" || dataVolume) return dataVolume;
  probingVolume ??= (async () => {
    try {
      const st = await lstatAsync(DATA_VOLUME, { bigint: true });
      const { stdout } = await run("/usr/sbin/diskutil", diskInfoArgs, diskInfoOptions);
      return parseDataVolume(st.dev, stdout);
    } catch {
      // Unidentified volumes retain strict device checks. Retry on the next request.
      return undefined;
    } finally {
      probingVolume = undefined;
    }
  })();
  return probingVolume;
}

function folderPin(st: { dev: bigint; ino: bigint }, volume?: DataVolume): FolderPin {
  return { dev: String(st.dev), ino: String(st.ino), ...(volume?.dev === st.dev ? { volumeUuid: volume.uuid } : {}) };
}

function pin(folder: string): FolderPin {
  if (realpathSync.native(folder) !== folder) throw new Error("The shared folder moved. Remove it and add it again in Settings.");
  const st = lstatSync(folder, { bigint: true });
  if (!st.isDirectory()) throw new Error("Select an existing folder.");
  if (process.platform === "darwin" && !dataVolume) {
    try {
      const data = lstatSync(DATA_VOLUME, { bigint: true });
      parseDataVolume(data.dev, execFileSync("/usr/sbin/diskutil", diskInfoArgs, { ...diskInfoOptions, stdio: ["ignore", "pipe", "ignore"] }));
    } catch {
      // Same fail-closed fallback as the asynchronous check.
    }
  }
  return folderPin(st, dataVolume);
}

export async function defaultPinAsync(folder: string): Promise<FolderPin> {
  const volume = await bootDataVolume();
  let resolved: string;
  try {
    resolved = await realpathNativeAsync(folder);
  } catch (err) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Select an existing folder.");
    }
    throw err;
  }
  if (resolved !== folder) throw new Error("The shared folder moved. Remove it and add it again in Settings.");
  const st = await lstatAsync(folder, { bigint: true });
  if (!st.isDirectory()) throw new Error("Select an existing folder.");
  return folderPin(st, volume);
}

type FolderPinFn = (folder: string) => Promise<FolderPin>;
const inFlightFolderPins = new WeakMap<FolderPinFn, Map<string, Promise<FolderPin>>>();

/**
 * Verifies a shared folder asynchronously off the broker event loop, deduplicated per folder path
 * and bounded by `timeoutMs` so a stalled macOS FileProvider TCC dialog never wedges the broker.
 */
export async function pinFolderBounded(
  folder: string,
  opts?: { timeoutMs?: number; pinImpl?: FolderPinFn },
): Promise<FolderPin> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_FOLDER_PIN_TIMEOUT_MS;
  const impl = opts?.pinImpl ?? defaultPinAsync;
  let byFolder = inFlightFolderPins.get(impl);
  if (!byFolder) {
    byFolder = new Map();
    inFlightFolderPins.set(impl, byFolder);
  }
  let pending = byFolder.get(folder);
  if (!pending) {
    const scopeMap = byFolder;
    pending = Promise.resolve().then(() => impl(folder)).finally(() => {
      if (scopeMap.get(folder) === pending) {
        scopeMap.delete(folder);
      }
    });
    // Prevent unhandled rejection if every caller timed out before the OS syscall later rejects.
    pending.catch(() => {});
    byFolder.set(folder, pending);
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new FolderPinTimeoutError(folder)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface HostPermissionsOptions {
  onDesktopConfirmation?: (pending: boolean) => void;
  reviewAction?: (message: string, signal: AbortSignal, event?: EventReview, computer?: boolean) => Promise<void>;
  pinFolder?: FolderPinFn;
  pinTimeoutMs?: number;
  /** Replaces `verifyFolder` where shared folders are not on this file system (Windows). */
  verifyFolder?: (input: string) => Promise<string>;
  /** Runs after every change with the folders that are still shared. */
  onFoldersChanged?: (shared: string[]) => Promise<void>;
}

/** The supervisor alone can access this file. No grants are imported from runtime state. */
export class HostPermissions {
  private state: Permissions;
  private readonly file: string;
  private readonly tombstoneFile: string;
  private readonly machine: string;
  private changing = false;
  private desktopConfirming = false;
  private policySavePending = false;
  private pendingChange: Promise<void> | null = null;
  private pendingDesktopConfirm: Promise<void> | null = null;
  private lastCancelAt = 0;
  private consecutiveCancels = 0;
  private recentPromptTimes: number[] = [];
  private generation = 0;
  revision = 0;
  observerRevision = 0;
  recoveryWarning?: string;
  private browsePermission?: { root: string; expires: number };
  constructor(
    directory: string,
    private readonly invalidate: () => void | Promise<void>,
    private readonly testConfirm: ((message: string) => Promise<void>) | undefined,
    private readonly stopObservers: () => Promise<void> = async () => {},
    private readonly signMac: (data: string) => string | null,
    private readonly invalidateDesktop: () => void | Promise<void> = invalidate,
    private readonly cancelCooldownMs = process.env.NODE_ENV === "test" ? 0 : CANCEL_COOLDOWN_MS,
    private readonly metaStore?: HostPolicyMetaStore,
    private readonly options?: HostPermissionsOptions,
  ) {
    if (typeof signMac !== "function") {
      throw new Error("HostPermissions requires a MAC signer.");
    }
    this.file = join(directory, "permissions.json");
    this.tombstoneFile = join(directory, "permissions.revoked");
    this.machine = localMachineBinding();
    this.state = this.loadState();
  }
  private readMeta(): HostPolicyMeta | undefined {
    try {
      const meta = this.metaStore?.read();
      if (!meta || typeof meta !== "object") return undefined;
      return {
        generation: typeof meta.generation === "number" && Number.isFinite(meta.generation) && meta.generation >= 0 ? meta.generation : 0,
        blocked: Array.isArray(meta.blocked) ? meta.blocked.filter((x): x is string => typeof x === "string") : [],
        readOnly: meta.readOnly === true,
      };
    } catch {
      return undefined;
    }
  }
  private failClosedState(meta: HostPolicyMeta | undefined, warning?: string): Permissions {
    if (warning) this.recoveryWarning = warning;
    if (!meta) return empty();
    this.generation = Math.max(this.generation, meta.generation);
    return {
      ...empty(),
      ...(meta.blocked.length ? { blocked: [...meta.blocked] } : {}),
      ...(meta.readOnly ? { readOnly: true } : {}),
    };
  }
  private mergeVaultRestrictions(loaded: Permissions, meta: HostPolicyMeta | undefined): Permissions {
    if (!meta) return loaded;
    const blocked = [...new Set([...(loaded.blocked ?? []), ...meta.blocked])];
    return {
      ...loaded,
      ...(blocked.length ? { blocked } : {}),
      ...(loaded.readOnly || meta.readOnly ? { readOnly: true } : {}),
    };
  }
  private requestConfirmation(message: string) {
    return this.guardedReview(() => (this.testConfirm ?? confirmOnHost)(message));
  }
  private async guardedReview(review: () => Promise<void>): Promise<void> {
    const now = Date.now();
    if (this.cancelCooldownMs > 0) {
      const backoffMs = Math.min(this.cancelCooldownMs * Math.pow(2, Math.max(0, this.consecutiveCancels - 1)), 300_000);
      if (this.lastCancelAt && now - this.lastCancelAt < backoffMs) {
        throw new Error("A permission request was just cancelled. Wait a few seconds before trying again.");
      }
      this.recentPromptTimes = this.recentPromptTimes.filter(ts => now - ts < 60_000);
      if (this.recentPromptTimes.length >= 10) {
        throw new Error("Too many host permission prompts in a short period. Wait a moment before trying again.");
      }
      this.recentPromptTimes.push(now);
    }
    // Stop overlays and observation for both enrollment and inline review.
    await this.stopObservers().catch(() => undefined);
    try {
      await review();
      this.lastCancelAt = 0;
      this.consecutiveCancels = 0;
    } catch (err) {
      this.lastCancelAt = Date.now();
      this.consecutiveCancels = Math.min(this.consecutiveCancels + 1, 8);
      throw err;
    }
  }
  private readTombstone(): { exists: false } | { exists: true; corrupt: true } | { exists: true; corrupt: false; scope: "all" | "desktop" | "restricted"; permissions?: Permissions } {
    let rawText: string;
    try {
      rawText = readBrokerRecord(this.tombstoneFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { exists: false };
      return { exists: true, corrupt: true };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(rawText);
    } catch {
      return { exists: true, corrupt: true };
    }
    const obj = raw && typeof raw === "object" ? (raw as { scope?: unknown; permissions?: unknown }) : undefined;
    if (obj?.scope === "all" || obj?.scope === "desktop") {
      return { exists: true, corrupt: false, scope: obj.scope };
    }
    if (obj?.scope === "restricted") {
      const p = obj.permissions as Permissions | undefined;
      if (p && typeof p === "object" && Array.isArray(p.folders) && typeof p.desktop === "boolean") {
        return { exists: true, corrupt: false, scope: "restricted", permissions: p };
      }
    }
    return { exists: true, corrupt: true };
  }
  private applyRevocationTombstone(loaded: Permissions): Permissions {
    const tombstone = this.readTombstone();
    if (!tombstone.exists) return loaded;
    if (tombstone.corrupt || tombstone.scope === "all") {
      return {
        ...empty(),
        ...(loaded.blocked?.length ? { blocked: [...loaded.blocked] } : {}),
        ...(loaded.readOnly ? { readOnly: true } : {}),
      };
    }
    if (tombstone.scope === "desktop") {
      return { ...loaded, paused: false, desktop: false, physical: false, liveStreaming: false, observer: noObserver() };
    }
    try {
      return restrictedHostPolicy(loaded, tombstone.permissions!);
    } catch {
      // Fail closed if WASM is unavailable during startup tombstone recovery.
      return failClosedRestricted(loaded, tombstone.permissions);
    }
  }
  private writeMonotonicTombstone(scope: "desktop" | "all" | "restricted", restricted?: Permissions): void {
    const existing = this.readTombstone();
    if (existing.exists && (existing.corrupt || existing.scope === "all")) {
      // Never downgrade an "all" or corrupt fail-closed tombstone.
      writeBrokerRecord(this.tombstoneFile, JSON.stringify({ scope: "all", at: Date.now() }));
      return;
    }
    if (scope === "all") {
      writeBrokerRecord(this.tombstoneFile, JSON.stringify({ scope: "all", at: Date.now() }));
      return;
    }
    if (scope === "desktop") {
      if (existing.exists && existing.scope === "restricted" && existing.permissions) {
        const merged: Permissions = {
          ...existing.permissions,
          paused: false,
          desktop: false,
          physical: false,
          liveStreaming: false,
          observer: noObserver(),
        };
        writeBrokerRecord(this.tombstoneFile, JSON.stringify({ scope: "restricted", permissions: merged, at: Date.now() }));
        return;
      }
      writeBrokerRecord(this.tombstoneFile, JSON.stringify({ scope: "desktop", at: Date.now() }));
      return;
    }
    // scope === "restricted"
    let merged = restricted ?? empty();
    if (existing.exists && existing.scope === "desktop") {
      merged = { ...merged, paused: false, desktop: false, physical: false, liveStreaming: false, observer: noObserver() };
    } else if (existing.exists && existing.scope === "restricted" && existing.permissions) {
      try {
        merged = restrictedHostPolicy(existing.permissions, merged);
      } catch {
        merged = failClosedRestricted(existing.permissions, merged);
      }
    }
    writeBrokerRecord(this.tombstoneFile, JSON.stringify({ scope: "restricted", permissions: merged, at: Date.now() }));
  }
  private loadState(): Permissions {
    const meta = this.readMeta();
    let raw: unknown;
    try {
      raw = JSON.parse(readBrokerRecord(this.file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // If permissions.json was deleted after prior saves, fail closed while preserving vault-anchored blocked/readOnly.
        return this.failClosedState(meta, meta && meta.generation > 0 ? "Host permissions file was missing and permissions were reset." : undefined);
      }
      if (error instanceof SyntaxError) {
        return this.failClosedState(meta, "Host permissions file was unreadable and permissions were reset.");
      }
      throw error;
    }
    // Authenticate desktop/observer/folder grants with vault HMAC + machine binding + vault freshness; fail closed on tamper or rollback.
    const env = raw as Partial<SignedEnvelope> | null;
    if (!env || typeof env !== "object" || env.version !== 1 || env.machine !== this.machine || typeof env.mac !== "string" || !env.payload) {
      return this.failClosedState(meta, "Host permissions could not be verified and were reset.");
    }
    const hasGen = typeof env.generation === "number" && Number.isInteger(env.generation) && env.generation >= 0;
    const signingBody = hasGen
      ? JSON.stringify({ version: 1, machine: env.machine, generation: env.generation, payload: env.payload })
      : JSON.stringify({ version: 1, machine: env.machine, payload: env.payload });
    const expected = this.signMac(signingBody);
    if (!expected || !sameSecret(env.mac, expected)) {
      return this.failClosedState(meta, "Host permissions signature failed verification and permissions were reset.");
    }
    const envGen = hasGen ? env.generation! : 0;
    if (meta && envGen < meta.generation) {
      return this.failClosedState(meta, "Host permissions were older than the vault record and were reset.");
    }
    const loaded = env.payload;
    if (!Array.isArray(loaded.folders) || typeof loaded.desktop !== "boolean") {
      return this.failClosedState(meta, "Host permissions were malformed and were reset.");
    }
    this.generation = Math.max(envGen, meta?.generation ?? 0);
    return this.applyRevocationTombstone(this.mergeVaultRestrictions(loaded, meta));
  }
  private persist(next: Permissions): void {
    const meta = this.readMeta();
    const nextGen = Math.max(this.generation, meta?.generation ?? 0) + 1;
    const mac = this.signMac(JSON.stringify({ version: 1, machine: this.machine, generation: nextGen, payload: next }));
    if (!mac) throw new Error("Cannot authenticate host permissions while the vault is locked.");
    writeBrokerRecord(this.file, JSON.stringify({ version: 1, machine: this.machine, generation: nextGen, payload: next, mac } satisfies SignedEnvelope));
    this.metaStore?.write({ generation: nextGen, blocked: [...(next.blocked ?? [])], readOnly: next.readOnly === true });
    this.generation = nextGen;
    this.recoveryWarning = undefined;
    try { rmSync(this.tombstoneFile, { force: true }); } catch { /* Best-effort cleanup. */ }
  }
  private persistRevocation(next: Permissions, scope: "desktop" | "all"): void {
    this.state = next;
    try {
      this.persist(next);
    } catch (err) {
      // Record a monotonic fail-closed revocation tombstone so capabilities stay revoked across restart
      // without deleting permissions.json and wiping user-blocked apps (which require host confirmation to remove).
      try {
        this.writeMonotonicTombstone(scope);
      } catch {
        if (!next.blocked?.length) {
          try { rmSync(this.file, { force: true }); } catch { /* Best-effort removal. */ }
        }
      }
      throw err;
    }
  }
  folderModes() { return this.state.folders.filter(g => g.source === "shared").map(({ path, mode }) => ({ path, mode })); }
  /** Intersect shared grants with runtime policy. No new paths, modes or inode pins are accepted. */
  async restrictSharedFolders(runtime: readonly Grant[]) {
    if (this.changing || this.desktopConfirming) throw new Error("A host permission change is in progress.");
    const modes = new Map(runtime.map(g => [g.path, g.mode]));
    const desired: StoredGrant[] = [];
    for (const grant of this.state.folders) {
      if (grant.source !== "shared") {
        desired.push(grant);
        continue;
      }
      const mode = modes.get(grant.path);
      if (mode) desired.push({ ...grant, mode });
    }
    await this.restrictFolders(desired);
    return this.folderModes();
  }
  private intersectOrRevoke(next: Permissions): Permissions {
    try {
      return restrictedHostPolicy(this.state, next);
    } catch (error) {
      // A failed intersection must never reactivate the pre-change grant.
      this.state = failClosedRestricted(this.state, next);
      this.revision++;
      this.observerRevision++;
      this.policySavePending = true;
      try {
        this.persist(this.state);
      } catch (saveError) {
        try {
          this.writeMonotonicTombstone("restricted", this.state);
        } catch (recordError) {
          throw new AggregateError([error, saveError, recordError], "Host restrictions could not be recorded.");
        }
      }
      throw error;
    }
  }
  private async restrictFolders(desired: StoredGrant[]) {
    // An unmatched nested read-only grant may be the only fence on a writable ancestor.
    // Use the same monotonic intersection as recovery from a failed host-policy write.
    const { folders } = this.intersectOrRevoke({ ...this.state, folders: desired });
    const unchanged = folders.length === this.state.folders.length && folders.every(g =>
      this.state.folders.some(old => old.source === g.source && old.path === g.path && old.mode === g.mode &&
        samePin(old, g) && old.inactive === g.inactive));
    if (!unchanged || this.policySavePending) await this.change(async () => ({ ...this.state, folders }));
  }
  /** Roll back a failed vault commit without prompting for fresh access or replacing old pins. */
  async enrollDrive<T>(folder: string, mode: Grant["mode"], save: (confirmed: string) => T): Promise<T> {
    const previous = this.state.folders;
    const confirmed = await this.setFolder(folder, mode, "icloud");
    try {
      return await save(confirmed);
    } catch (error) {
      return recoverHostChange(error, () => this.restrictFolders(previous));
    }
  }
  get desktopEnabled() { return !this.changing && !this.desktopConfirming && !this.state.paused && this.state.desktop; }
  private async change(update: () => Promise<Permissions>) {
    if (this.changing || this.desktopConfirming) throw new Error("Another host permission request is open.");
    this.changing = true;
    let done!: () => void;
    this.pendingChange = new Promise<void>(resolve => { done = resolve; });
    try {
      this.revision++;
      await this.invalidate();
      const next = await update();
      const restrictions = this.intersectOrRevoke(next);
      this.policySavePending = true;
      try {
        commitPermissionChange(this.state, next, restrictions, () => this.persist(next));
      } catch (err) {
        try {
          this.writeMonotonicTombstone("restricted", restrictions);
        } catch { /* Best-effort restriction tombstone. */ }
        throw err;
      }
      this.policySavePending = false;
    } finally {
      await this.foldersChanged();
      this.changing = false;
      this.pendingChange = null;
      done();
    }
  }
  private async foldersChanged() {
    try {
      await this.options?.onFoldersChanged?.(this.state.folders.map(g => g.path));
    } catch {
      // The change itself stands. The next one tries again, and no worker can open a folder that is not shared.
    }
  }
  /** Non-prompting fail-closed revocation used when the Fast-Forward plugin is removed. */
  async revokeDesktopCapabilities(): Promise<void> {
    while (this.pendingChange || this.pendingDesktopConfirm) {
      await (this.pendingChange ?? this.pendingDesktopConfirm)?.catch(() => undefined);
    }
    this.changing = true;
    let done!: () => void;
    this.pendingChange = new Promise<void>(resolve => { done = resolve; });
    try {
      this.revision++;
      this.observerRevision++;
      await this.invalidate();
      await this.stopObservers();
      const next: Permissions = {
        ...this.state,
        paused: false,
        desktop: false,
        fullControl: false,
        commitGate: true,
        physical: false,
        liveStreaming: false,
        observer: noObserver(),
      };
      // Fail closed in memory BEFORE disk persistence so a locked vault or I/O error never leaves capabilities enabled.
      this.persistRevocation(next, "desktop");
    } finally {
      this.changing = false;
      this.pendingChange = null;
      done();
    }
  }
  private pinAsync(folder: string): Promise<FolderPin> {
    return pinFolderBounded(folder, {
      timeoutMs: this.options?.pinTimeoutMs,
      pinImpl: this.options?.pinFolder,
    });
  }
  /** Settings can bind an existing grant to the boot volume without changing its path or mode. */
  async reconnectFolder(path: string, mode: Grant["mode"]) {
    if (this.changing) throw new Error("A host permission change is in progress.");
    const rev = this.revision;
    const saved = this.state.folders.find(g => g.source === "shared" && !g.inactive && g.path === path && g.mode === mode);
    if (!saved) throw new Error("Remove this folder and add it again in Settings to authorize access.");
    const before = await this.pinAsync(path);
    if (this.changing || this.revision !== rev) throw new Error("A host permission change is in progress.");
    if (saved.volumeUuid === undefined && before.volumeUuid && saved.ino === before.ino) {
      await this.change(async () => {
        if (saved.dev !== before.dev) {
          const access = mode === "write" ? "read and change" : "read";
          await this.requestConfirmation(`The disk number changed. Allow ${brandCopy().name} to continue to ${access} files here with the existing chat and scheduled permissions?\n\n${displayPath(path)}`);
        }
        if (!unchangedPin(before, await this.pinAsync(path))) throw new Error("The selected folder changed.");
        return { ...this.state, folders: this.state.folders.map(g => g === saved ? { ...saved, ...before } : g) };
      });
    } else {
      verifyPin(saved, before);
    }
    // Verify any additional owners and nested read-only protections too.
    await this.checkFoldersAsync([{ path, mode }]);
  }
  async setFolder(input: string, mode: Grant["mode"] | null, source: StoredGrant["source"] = "shared") {
    const folder = mode ? await (this.options?.verifyFolder ?? verifyFolder)(input) : input;
    await this.change(async () => {
      const existing = this.state.folders.find(g => g.path === folder && g.source === source);
      const folders = this.state.folders.filter(g => g !== existing);
      if (mode) {
        const before = await this.pinAsync(folder);
        if (folders.length >= 128) throw new Error("Remove a shared folder before adding another.");
        if (mode === "write" && folders.some(g => !g.inactive && g.mode === "read" && inside(g.path, folder))) throw new Error("This folder is inside a read-only shared folder.");
        if (mode === "read" && folders.some(g => !g.inactive && g.mode === "write" && inside(folder, g.path))) throw new Error("A writable shared folder is already inside this folder. Remove or change it to read-only first.");
        // Windows opens a folder under any casing of its name, and the worker's sandbox protects an inner folder under one.
        if (toWindowsPath(folder) && folders.some(g => !g.inactive && g.mode !== mode && (inside(g.path, folder) || inside(folder, g.path)))) {
          throw new Error("On Windows, a shared folder and one inside it need the same access. Remove the other one first.");
        }
        if (!existing || existing.inactive || !matchesPin(existing, before) || existing.mode !== mode) {
          await this.requestConfirmation(`Allow ${brandCopy().name} to ` + (mode === "write" ? "read and change" : "read") + " files in this folder?\n\n" + displayPath(folder));
        }
        const after = await this.pinAsync(folder);
        if (!unchangedPin(before, after)) throw new Error("The selected folder changed.");
        folders.push({ path: folder, mode, source, ...after });
      } else if (existing?.mode === "read" && folders.some(g => g.mode === "write" && inside(g.path, folder))) {
        await this.requestConfirmation("Remove read-only protection from this folder? Its enclosing folder allows changes.\n\n" + displayPath(folder));
      }
      return { ...this.state, folders };
    });
    return folder;
  }
  get desktopPolicy() {
    return {
      readOnly: this.state.readOnly === true,
      fullControl: this.state.desktop === true && this.state.readOnly !== true && this.state.fullControl === true,
      commitGate: true,
      physical: this.state.physical === true,
      liveStreaming: this.state.desktop === true && this.state.readOnly !== true &&
        this.state.fullControl === true && this.state.liveStreaming === true && this.state.liveConsentVersion === LIVE_CONSENT_VERSION,
      blocked: this.state.blocked ?? [],
    };
  }
  get observerPolicy() { return this.changing || this.desktopConfirming || this.state.paused ? noObserver() : this.state.observer ?? noObserver(); }
  get capabilities(): HostCapabilities {
    return { desktop: { enabled: this.state.desktop, ...this.desktopPolicy }, observer: this.state.observer ?? noObserver(), paused: this.state.paused === true };
  }
  /** `computer`: only a click on this computer can approve it, as the prompt for Full control promised. */
  async confirmDesktop(message: string, observation = false, signal?: AbortSignal, computer = false) {
    if (this.changing || this.desktopConfirming) throw new Error("Another host permission request is open.");
    if (observation ? !this.observerPolicy.prompt : !this.desktopEnabled) throw new Error("Computer Use is paused or disabled.");
    return this.confirmTransaction(message, signal, undefined, computer);
  }
  async confirmTransaction(message: string, cancellation?: AbortSignal, event?: EventReview, computer = false) {
    const timeout = AbortSignal.timeout(90_000);
    const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
    const review = this.options?.reviewAction ?? this.testConfirm;
    if (!review) throw new Error("No paired action reviewer.");
    if (this.changing || this.desktopConfirming) throw new Error("Another host permission request is open.");
    this.desktopConfirming = true;
    let done!: () => void;
    this.pendingDesktopConfirm = new Promise<void>(resolve => { done = resolve; });
    try {
      this.options?.onDesktopConfirmation?.(true);
      await this.invalidateDesktop();
      await this.guardedReview(() => review(message, signal, event, computer));
    } finally {
      this.desktopConfirming = false;
      this.pendingDesktopConfirm = null;
      done();
      this.options?.onDesktopConfirmation?.(false);
    }
  }
  async setCapabilities(desktop?: Partial<DesktopSettings>, observer?: Partial<ObserverPermissions>, paused = this.state.paused === true) {
    if (this.changing || this.desktopConfirming) throw new Error("Another host permission request is open.");
    const previous = this.state.observer ?? noObserver();
    const next = { ...previous, ...observer };
    if (!next.prompt && observer?.typed) throw new Error("Enable prompt preparation before sharing typing and clipboard cues.");
    if (!next.ghost && observer?.endpoint) throw new Error("Enable Ghost Text before choosing a completion service.");
    if (!next.prompt) next.typed = false;
    if (!next.ghost) next.endpoint = "";
    if (!next.clicks) delete next.clicks;
    const resuming = this.state.paused === true && !paused;
    const enabled = desktop?.enabled ?? this.state.desktop;
    if (!enabled && desktop?.physical) throw new Error("Enable Computer Use before allowing physical input.");
    if (!enabled && desktop?.liveStreaming) throw new Error("Enable Computer Use before enabling Live Desktop streaming.");
    if (desktop?.commitGate === false) throw new Error("Review of sensitive desktop actions is required.");
    const blocked = desktop?.blocked ?? this.desktopPolicy.blocked;
    const enrolling = !this.state.desktop && enabled;
    const readOnly = desktop?.readOnly ?? (enrolling ? desktop?.fullControl !== true : this.desktopPolicy.readOnly);
    if (readOnly && desktop?.liveStreaming) throw new Error("Turn off read-only mode before enabling Live Desktop streaming.");
    const physical = enabled && !readOnly && (desktop?.physical ?? (!enrolling && this.desktopPolicy.physical));
    const fullControl = enabled && !readOnly && (desktop?.fullControl ?? (!enrolling && this.desktopPolicy.fullControl));
    const commitGate = true;
    if (!fullControl && desktop?.liveStreaming) throw new Error("Live Desktop requires Full control.");
    const liveStreaming = fullControl && (desktop?.liveStreaming ?? this.desktopPolicy.liveStreaming);
    if (!Array.isArray(blocked) || blocked.length > 50 || blocked.some(item => typeof item !== "string" || !item.trim() || item.length > 120 || /[\u0000-\u001f]/.test(item))) throw new Error("Invalid blocked app list.");
    const old = this.desktopPolicy;
    if (!this.policySavePending && paused === (this.state.paused === true) && enabled === this.state.desktop && physical === old.physical && readOnly === old.readOnly && fullControl === old.fullControl && commitGate === old.commitGate && liveStreaming === old.liveStreaming &&
        blocked.length === old.blocked.length && blocked.every((id, i) => id === old.blocked[i]) &&
        next.prompt === previous.prompt && next.typed === previous.typed && next.ghost === previous.ghost && next.endpoint === previous.endpoint && next.clicks === previous.clicks) return;
    await this.change(async () => {
      this.observerRevision++;
      await this.stopObservers();
      const powers: string[] = [];
      const nextBlockedLower = new Set(blocked.map(item => item.toLowerCase()));
      const removed = old.blocked.filter(item => !nextBlockedLower.has(item.toLowerCase()));
      if (enabled && (resuming || !this.state.desktop || (old.readOnly && !readOnly) || (!old.fullControl && fullControl) || (physical && !old.physical))) {
        powers.push(
          readOnly
            ? "Computer Use can read approved windows."
            : fullControl
              ? "Computer Use can operate approved windows in full control. Detected sends, deletions, payments and posts require host confirmation. Detection can miss actions. Press Esc to stop."
              : "Computer Use can operate approved windows.",
        );
        if (physical) powers.push("Allow physical keyboard and pointer input.");
      }
      if (liveStreaming && (resuming || !this.state.desktop || !old.liveStreaming)) {
        powers.push(
          "Allow experimental Live Desktop in Full control? Google (gemini-live-1) receives microphone audio, screenshots up to once a second, " +
          "window titles, field values and off-screen text from apps or windows you select each session. Only detected password fields are masked. " +
          `Gemini can read, click and type. Finish detected sends, deletions, payments and posts yourself. Detection can miss actions. Optional delegation shares tasks, screenshots and tool results with ${LIVE_DELEGATE_DISPLAY_NAME}. ` +
          "You choose separately whether Gemini Live can receive delegated answers. Press Esc to stop.",
        );
      }
      // Removing a previously blocked app always requires host confirmation even when features are currently off.
      if (removed.length) powers.push("Remove apps from the blocked list: " + removed.map(displayPath).join(", "));
      if (next.prompt && (resuming || !previous.prompt)) powers.push("Keep recent window text and redacted images in memory for prompt preparation.");
      if (next.typed && (resuming || !previous.typed)) powers.push("Include recent clipboard cues (and typed cues when Inline Ghost-Text Writer is also enabled) in prompt preparation.");
      if (next.ghost && (resuming || !previous.ghost)) powers.push("Read the active text field and insert completions you accept.");
      if (next.clicks && (resuming || !previous.clicks)) powers.push("Next-click hints: record which buttons and links you click, with the app, window title and names of the other visible controls. Stays encrypted on this computer. Press a suggested control when you use its shortcut.");
      if (next.endpoint && (resuming || next.endpoint !== previous.endpoint)) powers.push("Send completion context to the local service at " + displayPath(next.endpoint));
      if (powers.length) await this.requestConfirmation(`Allow ${brandCopy().name} to use these features on this computer?\n\n` + powers.join("\n"));
      return { ...this.state, paused, desktop: enabled, readOnly, fullControl, commitGate, physical, liveStreaming, liveConsentVersion: liveStreaming ? LIVE_CONSENT_VERSION : undefined, blocked: [...blocked], observer: next };
    });
  }
  async allowBrowse(root: string) {
    if (this.changing || this.desktopConfirming) throw new Error("Another host permission request is open.");
    for (const g of this.state.folders) {
      if (g.inactive || !inside(g.path, root)) continue;
      try {
        const identity = await this.pinAsync(g.path);
        if (matchesPin(g, identity)) return;
      } catch {
        // Ignore inaccessible or timed-out folders when checking existing browse grants.
      }
    }
    if (this.changing || this.desktopConfirming) throw new Error("Another host permission request is open.");
    if (this.browsePermission && Date.now() < this.browsePermission.expires && inside(this.browsePermission.root, root)) return;
    this.changing = true;
    let done!: () => void;
    this.pendingChange = new Promise<void>(resolve => { done = resolve; });
    try {
      await this.invalidate();
      await this.requestConfirmation(`Show folder names under this location in the ${brandCopy().name} folder picker for two minutes?\n\n` + displayPath(root));
      this.browsePermission = { root, expires: Date.now() + 120_000 };
    } finally {
      this.changing = false;
      this.pendingChange = null;
      done();
    }
  }
  /** Startup is not a stored grant, but its prompt follows the same rules: one at a time, limited, and never answered by automation. */
  async confirmAutostart(): Promise<void> {
    if (this.changing || this.desktopConfirming) throw new Error("Another host permission request is open.");
    this.changing = true;
    let done!: () => void;
    this.pendingChange = new Promise<void>(resolve => { done = resolve; });
    try {
      await this.invalidate();
      await this.requestConfirmation(`Start ${brandCopy().name} in the background each time you log in to this computer?`);
    } finally {
      this.changing = false;
      this.pendingChange = null;
      done();
    }
  }
  async driveAccess(mode: Grant["mode"] | null) {
    await this.change(async () => {
      const drives = this.state.folders.filter(g => g.source === "icloud");
      const verifyDrive = async (g: StoredGrant) => {
        const current = await this.pinAsync(g.path);
        if (!matchesPin(g, current)) throw new Error("Could not verify the iCloud folder. Remove it and add it again.");
        if (mode === "write" && this.state.folders.some(other => other.source === "shared" && other.mode === "read" && inside(other.path, g.path))) {
          throw new Error("This iCloud folder is inside a read-only shared folder.");
        }
      };
      const exposed = !mode && drives.filter(g => !g.inactive && g.mode === "read" && this.state.folders.some(other =>
        other.source === "shared" && other.mode === "write" && inside(other.path, g.path)));
      if (exposed && exposed.length) await this.requestConfirmation("Removing these read-only iCloud folders will allow changes through an enclosing shared folder. Continue?\n\n" + exposed.map(g => displayPath(g.path)).join("\n"));
      if (mode) for (const g of drives) await verifyDrive(g);
      if (mode && drives.length && drives.some(g => g.inactive || (mode === "write" && g.mode !== "write"))) {
        await this.requestConfirmation(`Allow ${brandCopy().name} to ` + (mode === "write" ? "read and change" : "read") + " files in these iCloud folders?\n\n" + drives.map(g => displayPath(g.path)).join("\n"));
      }
      if (mode) for (const g of drives) await verifyDrive(g);
      const folders = this.state.folders.map(g => g.source === "icloud" ? { ...g, inactive: !mode, mode: mode ?? g.mode } : g);
      return { ...this.state, folders };
    });
  }
  async clear() {
    while (this.pendingChange || this.pendingDesktopConfirm) {
      await (this.pendingChange ?? this.pendingDesktopConfirm)?.catch(() => undefined);
    }
    this.changing = true;
    let done!: () => void;
    this.pendingChange = new Promise<void>(resolve => { done = resolve; });
    try {
      this.browsePermission = undefined;
      this.revision++;
      this.observerRevision++;
      await this.invalidate();
      await this.stopObservers();
      // Preserve blocked apps and readOnly across clear() so loosening restrictions still requires host confirmation.
      const next: Permissions = {
        ...empty(),
        ...(this.state.blocked?.length ? { blocked: [...this.state.blocked] } : {}),
        ...(this.state.readOnly ? { readOnly: true } : {}),
      };
      // Fail closed in memory BEFORE disk persistence so a locked vault or I/O error never leaves grants active.
      this.persistRevocation(next, "all");
    } finally {
      await this.foldersChanged();
      this.changing = false;
      this.pendingChange = null;
      done();
    }
  }
  inactiveDrivePaths(): string[] {
    return this.state.folders.filter(f => f.source === "icloud" && f.inactive).map(f => f.path);
  }
  readOnlyDrivePaths(): string[] {
    return this.state.folders.filter(f => f.source === "icloud" && !f.inactive && f.mode === "read").map(f => f.path);
  }
  async checkFoldersAsync(request: Grant[]): Promise<Grant[]> {
    if (this.changing) throw new Error("A host permission change is in progress.");
    const rev = this.revision;
    const accepted = new Map<string, Grant>();
    for (const g of request) {
      const owners = this.state.folders.filter(f => !f.inactive && f.path === g.path);
      if (!owners.length || (g.mode === "write" && this.state.folders.some(f => !f.inactive && f.mode === "read" && inside(f.path, g.path)))) throw new Error("Remove this folder and add it again in Settings to authorize access: " + g.path);
      const current = await this.pinAsync(g.path);
      if (this.changing || this.revision !== rev) throw new Error("A host permission change is in progress.");
      for (const owner of owners) verifyPin(owner, current);
      if (accepted.get(g.path)?.mode !== "read") accepted.set(g.path, g);
    }
    for (const fence of this.state.folders) {
      if (!fence.inactive && fence.mode === "read" && request.some(g => g.mode === "write" && inside(g.path, fence.path))) {
        const current = await this.pinAsync(fence.path);
        if (this.changing || this.revision !== rev) throw new Error("A host permission change is in progress.");
        verifyPin(fence, current);
        accepted.set(fence.path, { path: fence.path, mode: "read" });
      }
    }
    return [...accepted.values()];
  }
  checkFolders(request: Grant[]): Grant[] {
    if (this.changing) throw new Error("A host permission change is in progress.");
    const accepted = new Map<string, Grant>();
    for (const g of request) {
      const owners = this.state.folders.filter(f => !f.inactive && f.path === g.path);
      if (!owners.length || (g.mode === "write" && this.state.folders.some(f => !f.inactive && f.mode === "read" && inside(f.path, g.path)))) throw new Error("Remove this folder and add it again in Settings to authorize access: " + g.path);
      const current = pin(g.path);
      for (const owner of owners) verifyPin(owner, current);
      if (accepted.get(g.path)?.mode !== "read") accepted.set(g.path, g);
    }
    for (const fence of this.state.folders) {
      if (!fence.inactive && fence.mode === "read" && request.some(g => g.mode === "write" && inside(g.path, fence.path))) {
        const current = pin(fence.path);
        verifyPin(fence, current);
        accepted.set(fence.path, { path: fence.path, mode: "read" });
      }
    }
    return [...accepted.values()];
  }
}

import { isBlockedAppName, parseKeyCombo, protectedTitleWait } from "../desktop/guardrails.ts";
import { ownPorts } from "../../shared/brand.ts";
import { detectHostPlatform, type HostPlatform } from "../../shared/host-platform.ts";

export type PointerModifier = "cmd" | "shift" | "alt" | "ctrl";
export type NormalizedPoint = { x: number; y: number };

const AGENT_DESKTOP_KEY_NAMES: Readonly<Record<string, string>> = { bracketleft: "leftbracket", bracketright: "rightbracket" };

/** agent-desktop has its own names for a few keys and refuses ours. */
export function agentDesktopKey(normalizedKey: string): string {
  return normalizedKey.split("+").map((part) => AGENT_DESKTOP_KEY_NAMES[part] ?? part).join("+");
}

export interface DesktopCommand {
  verb: string;
  access: "status" | "session" | "inventory" | "read" | "operate";
  headed?: boolean;
  app?: string;
  window?: string;
  ref?: string;
  /** Optional second element ref for `drag --from ... --to ...`. */
  toRef?: string;
  /** Window-relative normalized point (`0..1`) translated to screen coordinates inside `DesktopAuthority`. */
  relPoint?: NormalizedPoint;
  /** Window-relative normalized endpoints (`0..1`) for `drag`. */
  fromRelPoint?: NormalizedPoint;
  toRelPoint?: NormalizedPoint;
  button?: "left" | "right" | "middle";
  count?: 1 | 2 | 3;
  modifiers?: PointerModifier[];
  wheel?: { dx: number; dy: number };
  dragOptions?: { duration?: number; dropDelay?: number; timeoutMs?: number };
  /** Validated option text for `select <ref> <option>`. */
  selectOption?: string;
  /** Canonicalized key chord for `press` so the broker forwards `parsed.normalized`, never raw input. */
  normalizedKey?: string;
  /** Validated `--surface` value for `snapshot`/`find`. */
  surface?: string;
  /** True when the surface reads outside the window bounds (e.g. focused/menubar) and requires window focus check. */
  requiresFocus?: boolean;
}
export const ALLOWED_SURFACES_LIST = ["window", "focused", "menu", "menubar", "sheet", "popover", "alert"] as const;
export const ALLOWED_SURFACES: ReadonlySet<string> = new Set(ALLOWED_SURFACES_LIST);
export const ALLOWED_POINTER_MODIFIERS_LIST = ["cmd", "shift", "alt", "ctrl"] as const;
export const ALLOWED_POINTER_MODIFIERS: ReadonlySet<string> = new Set(ALLOWED_POINTER_MODIFIERS_LIST);
const FOCUS_SURFACES = new Set(["focused", "menu", "menubar"]);
const refPattern = /^@[A-Za-z0-9:_-]{1,100}$/;
const NORM_NUM_RE = /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/;
const value = (s?: string) => !!s && s.length <= 512 && !/^[-@]/.test(s) && !/[\x00-\x1f\x7f]/.test(s);
const reject = (): never => { throw new Error("This desktop command or target is unavailable."); };

function parseNormalizedXY(raw: string): NormalizedPoint {
  const parts = raw.split(",");
  const p0 = parts[0] ?? "";
  const p1 = parts[1] ?? "";
  if (parts.length !== 2 || !NORM_NUM_RE.test(p0) || !NORM_NUM_RE.test(p1)) reject();
  const x = Number(p0);
  const y = Number(p1);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) reject();
  return { x, y };
}

function parseIntInRange(raw: string, min: number, max: number): number {
  if (!/^-?\d{1,5}$/.test(raw)) reject();
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) reject();
  return n;
}

/** Only options emitted by the shipped desktop tools have an interpretation at the host boundary. */
export function desktopCommand(input: string[], hostPlatform: HostPlatform = detectHostPlatform()): DesktopCommand {
  const args = [...input];
  const headed = args[0] === "--headed";
  if (headed) args.shift();
  if (args[0] === "--wait-timeout") {
    const ms = args[1] ?? "";
    if (!/^\d{1,5}$/.test(ms) || +ms > 15000 || args[2] !== "wait") reject();
    args.splice(0, 2);
  }
  const verb = args.shift() ?? "";
  if (args.length > 24) reject();
  if (["permissions", "version", "list-apps"].includes(verb) && !headed && !args.length)
    return { verb, access: verb.startsWith("list-") ? "inventory" : "status" };
  if (verb === "list-windows" && !headed) {
    if (!args.length) return { verb, access: "inventory" };
    const seen = new Set<string>();
    let app: string | undefined;
    let winId: string | undefined;
    while (args.length) {
      const key = args.shift()!;
      if ((key !== "--app" && key !== "--window-id") || seen.has(key)) reject();
      seen.add(key);
      const v = args.shift() ?? "";
      if (!value(v)) reject();
      if (key === "--app") {
        if (isBlockedAppName(v)) reject();
        app = v;
      } else {
        winId = v;
      }
    }
    return { verb, access: "inventory", ...(app ? { app } : {}), ...(winId ? { window: winId } : {}) };
  }
  if (!headed && verb === "session" && (args.join(" ") === "start --name Unswitch --cursor" ||
      (args.length === 2 && args[0] === "end" && /^[a-zA-Z0-9_.:][a-zA-Z0-9_.:-]{0,119}$/.test(args[1] ?? ""))))
    return { verb, access: "session" };
  if (!headed && verb === "cursor-overlay" && (args.join(" ") === "disable" ||
      (args.length === 5 && args[0] === "enable" && args[1] === "--label" && value(args[2]) && args[3] === "--accent" && args[4] === "#4299FF")))
    return { verb, access: "session" };
  if (verb === "launch" && args.length === 3 && args[0] === "--activate" && args[1] === "--" && value(args[2]) && !/[/\\]/.test(args[2] ?? "") && !isBlockedAppName(args[2] ?? ""))
    return { verb, access: "operate", app: args[2], headed };
  if (verb === "hover") {
    if (!headed) reject();
    if (args.length === 1 && refPattern.test(args[0] ?? "")) {
      return { verb, access: "operate", ref: args[0], headed: true, requiresFocus: true };
    }
    const flags = new Map<string, string>();
    while (args.length) {
      const key = args.shift()!;
      if (!["--window-id", "--rel-xy"].includes(key) || flags.has(key)) reject();
      const v = args.shift() ?? "";
      if (!value(v)) reject();
      flags.set(key, v);
    }
    const winId = flags.get("--window-id"), rel = flags.get("--rel-xy");
    if (!winId || !rel) return reject();
    return { verb, access: "operate", headed: true, window: winId, relPoint: parseNormalizedXY(rel), requiresFocus: true };
  }
  if (["click", "double-click", "triple-click", "right-click", "check", "uncheck", "toggle", "expand", "collapse", "focus", "clear", "scroll-to", "select", "scroll", "set-value", "type"].includes(verb)) {
    if (verb === "triple-click" && !headed) reject();
    const ref = args.shift() ?? "";
    if (!refPattern.test(ref)) reject();
    if (verb === "set-value" || verb === "type") { if (args.length !== 1 || args[0] !== "--stdin") reject(); }
    else if (verb === "select") {
      if (args.length !== 1 || !value(args[0])) reject();
      return { verb, access: "operate", ref, headed, selectOption: args[0] };
    }
    else if (verb === "scroll") {
      const amount = args[3] ?? "";
      if (args.length !== 4 || args[0] !== "--direction" || !["up","down","left","right"].includes(args[1] ?? "") ||
          args[2] !== "--amount" || !/^\d{1,2}$/.test(amount) || +amount < 1 || +amount > 30) reject();
    } else if (args.length) reject();
    return { verb, access: "operate", ref, headed };
  }
  // Keystrokes for Live Desktop on Windows. The broker sends them itself, so agent-desktop never sees this verb.
  if (verb === "type-text") {
    const [key, at, stdin, ...rest] = args;
    if (!headed || stdin !== "--stdin" || rest.length || !at) reject();
    if (key === "--ref" && refPattern.test(at!)) return { verb, access: "operate", ref: at, headed: true, requiresFocus: true };
    if (key === "--window-id" && value(at)) return { verb, access: "operate", window: at, headed: true, requiresFocus: true };
    return reject();
  }
  if (verb === "mouse-click") {
    if (!headed) reject();
    const seen = new Set<string>();
    const modifiers: PointerModifier[] = [];
    let winId: string | undefined;
    let relPoint: NormalizedPoint | undefined;
    let ref: string | undefined;
    let button: "left" | "right" | "middle" | undefined;
    let count: 1 | 2 | 3 | undefined;
    while (args.length) {
      const key = args.shift()!;
      if (key === "--modifiers") {
        const mod = args.shift() ?? "";
        if (!ALLOWED_POINTER_MODIFIERS.has(mod) || modifiers.includes(mod as PointerModifier) || modifiers.length >= 4) reject();
        modifiers.push(mod as PointerModifier);
        continue;
      }
      if (seen.has(key)) reject();
      seen.add(key);
      const v = args.shift() ?? "";
      if (key === "--window-id") { if (!value(v)) reject(); winId = v; }
      else if (key === "--rel-xy") { if (!value(v)) reject(); relPoint = parseNormalizedXY(v); }
      else if (key === "--ref") { if (!refPattern.test(v)) reject(); ref = v; }
      else if (key === "--button") {
        if (v !== "left" && v !== "right" && v !== "middle") return reject();
        button = v;
      } else if (key === "--count") {
        const n = parseIntInRange(v, 1, 3);
        count = n as 1 | 2 | 3;
      } else {
        reject();
      }
    }
    const byWindow = Boolean(winId && relPoint && !ref);
    const byRef = Boolean(ref && !winId && !relPoint);
    if (!byWindow && !byRef) reject();
    return {
      verb,
      access: "operate",
      headed: true,
      requiresFocus: true,
      ...(winId ? { window: winId } : {}),
      ...(ref ? { ref } : {}),
      ...(relPoint ? { relPoint } : {}),
      ...(button ? { button } : {}),
      ...(count ? { count } : {}),
      ...(modifiers.length ? { modifiers } : {}),
    };
  }
  if (verb === "drag") {
    if (!headed) reject();
    const seen = new Set<string>();
    let winId: string | undefined;
    let fromRef: string | undefined;
    let toRef: string | undefined;
    let fromRelPoint: NormalizedPoint | undefined;
    let toRelPoint: NormalizedPoint | undefined;
    let duration: number | undefined;
    let dropDelay: number | undefined;
    let timeoutMs: number | undefined;
    while (args.length) {
      const key = args.shift()!;
      if (seen.has(key)) reject();
      seen.add(key);
      const v = args.shift() ?? "";
      if (key === "--window-id") { if (!value(v)) reject(); winId = v; }
      else if (key === "--from") { if (!refPattern.test(v)) reject(); fromRef = v; }
      else if (key === "--to") { if (!refPattern.test(v)) reject(); toRef = v; }
      else if (key === "--from-rel-xy") { if (!value(v)) reject(); fromRelPoint = parseNormalizedXY(v); }
      else if (key === "--to-rel-xy") { if (!value(v)) reject(); toRelPoint = parseNormalizedXY(v); }
      else if (key === "--duration") { duration = parseIntInRange(v, 50, 5000); }
      else if (key === "--drop-delay") { dropDelay = parseIntInRange(v, 0, 2000); }
      else if (key === "--timeout-ms") { timeoutMs = parseIntInRange(v, 1000, 15000); }
      else { reject(); }
    }
    if (!winId) reject();
    if (Boolean(fromRef) === Boolean(fromRelPoint)) reject();
    if (Boolean(toRef) === Boolean(toRelPoint)) reject();
    return {
      verb,
      access: "operate",
      headed: true,
      requiresFocus: true,
      window: winId,
      ...(fromRef ? { ref: fromRef } : {}),
      ...(toRef ? { toRef } : {}),
      ...(fromRelPoint ? { fromRelPoint } : {}),
      ...(toRelPoint ? { toRelPoint } : {}),
      ...(duration !== undefined || dropDelay !== undefined || timeoutMs !== undefined
        ? { dragOptions: { ...(duration !== undefined ? { duration } : {}), ...(dropDelay !== undefined ? { dropDelay } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) } }
        : {}),
    };
  }
  if (verb === "mouse-wheel") {
    if (!headed) reject();
    const seen = new Set<string>();
    let winId: string | undefined;
    let relPoint: NormalizedPoint | undefined;
    let dx = 0;
    let dy = 0;
    while (args.length) {
      const key = args.shift()!;
      if (seen.has(key)) reject();
      seen.add(key);
      const v = args.shift() ?? "";
      if (key === "--window-id") { if (!value(v)) reject(); winId = v; }
      else if (key === "--rel-xy") { if (!value(v)) reject(); relPoint = parseNormalizedXY(v); }
      else if (key === "--dx") { dx = parseIntInRange(v, -30, 30); }
      else if (key === "--dy") { dy = parseIntInRange(v, -30, 30); }
      else { reject(); }
    }
    if (!winId || !relPoint || (dx === 0 && dy === 0)) reject();
    return { verb, access: "operate", headed: true, requiresFocus: true, window: winId, relPoint, wheel: { dx, dy } };
  }
  if (verb === "press") {
    if (args.length !== 3 || args[1] !== "--window-id" || !value(args[2])) reject();
    let parsed: ReturnType<typeof parseKeyCombo>;
    try {
      parsed = parseKeyCombo(args[0] ?? "", hostPlatform);
    } catch {
      return reject();
    }
    if (parsed.blocked) reject();
    return { verb, access: "operate", window: args[2], headed, normalizedKey: parsed.normalized, requiresFocus: true };
  }
  const filters: Record<string, readonly string[]> = {
    snapshot: ["-i","--compact","--include-bounds","--timeout-ms","--skeleton","--root","--surface","--window-id","--app"],
    find: ["--root","--surface","--role","--name","--text","--value","--native-id","--exact","--timeout-ms","--limit","--window-id","--app"],
    "focus-window": ["--window-id","--app"], screenshot: ["--window-id","--app"],
    wait: ["--app","--element","--text","--predicate","--window"],
  };
  const allowedFilterFlags = filters[verb];
  if (!allowedFilterFlags || (headed && verb !== "focus-window")) reject();
  const flags = new Map<string, string>();
  while (args.length) {
    const key = args.shift()!;
    if (!allowedFilterFlags!.includes(key) || flags.has(key)) reject();
    if (["-i","--compact","--include-bounds","--skeleton","--exact"].includes(key)) { flags.set(key, ""); continue; }
    const v = args.shift() ?? "";
    if (key === "--root" || key === "--element") { if (!refPattern.test(v)) reject(); }
    else if (!value(v)) reject();
    if (key === "--surface" && !ALLOWED_SURFACES.has(v)) reject();
    if (key === "--timeout-ms" && (!/^\d{1,5}$/.test(v) || +v > 15000)) reject();
    if (key === "--limit" && (!/^\d{1,3}$/.test(v) || +v < 1 || +v > 100)) reject();
    if (key === "--predicate" && v !== "actionable") reject();
    flags.set(key, v);
  }
  const app = flags.get("--app"), window = flags.get("--window-id"), ref = flags.get("--root") ?? flags.get("--element");
  const waitWindow = flags.get("--window");
  const surface = flags.get("--surface");
  if ((!app && !window && !ref) || (window && app) || isBlockedAppName(app)) reject();
  if (verb === "wait" && waitWindow && protectedTitleWait(waitWindow, ownPorts())) reject();
  return {
    verb,
    access: verb === "focus-window" ? "operate" : "read",
    app,
    window,
    ref,
    headed,
    ...(surface ? { surface, requiresFocus: FOCUS_SURFACES.has(surface) } : {}),
  };
}

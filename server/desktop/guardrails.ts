// Defense-in-depth safety and privacy guardrails for Computer Use and Fast-Forward.
// Pure, platform-independent TypeScript with zero OS dependencies.

import { BRAND, brandCopy, ownPorts } from "../../shared/brand.ts";
import desktopGuardrails from "../../shared/desktop-guardrails.json" with { type: "json" };
import { detectHostPlatform, type HostPlatform } from "../../shared/host-platform.ts";
import { isLoopbackHost } from "../../shared/http-target.ts";

/** Own app brand tokens derived dynamically from BRAND so renamed forks keep the own-window guard. */
const BRAND_APP_NAMES: readonly string[] = [
  ...new Set(
    [BRAND.id, ...Object.values(BRAND.copy).map((c) => c.name)]
      .map((v) => v.normalize("NFKC").trim().toLowerCase())
      .filter(Boolean),
  ),
];
const LEADING_TAB_DECORATION_RE = /^(?:(?:\(\d+\)|\[\d+\]|[•●🔊🔇🔈🔉])\s+)+/u;
const BRAND_TITLE_REGEXES: readonly RegExp[] = BRAND_APP_NAMES.map(
  (name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[—–|:·•]|\\s+(?:—|–|\\||·|•|:|\\(|-(?:\\s|$)))`, "i"),
);

/** Terminal apps excluded from passive screen text, SourceMemory, and PhraseMemory learning. */
export const TERMINAL_EXCLUDE_BUNDLE_IDS: readonly string[] = desktopGuardrails.terminalBundleIds;

export const DEFAULT_BLOCKED_BUNDLE_IDS: readonly string[] = [
  ...desktopGuardrails.defaultBlockedBundleIds,
  ...TERMINAL_EXCLUDE_BUNDLE_IDS,
  BRAND.bundleId,
];

const CROSS_PLATFORM_BLOCKED_BUNDLE_IDS: readonly string[] = desktopGuardrails.crossPlatformBlockedBundleIds;

/** Friendly app names blocked in addition to bundle IDs (for switch_to / open_app checks). */
export const DEFAULT_BLOCKED_APP_NAMES: readonly string[] = [
  ...desktopGuardrails.defaultBlockedAppNames,
  ...BRAND_APP_NAMES,
];

const CROSS_PLATFORM_BLOCKED_APP_NAMES: readonly string[] = desktopGuardrails.crossPlatformBlockedAppNames;

/** Exact 29 destructive phrases that ALWAYS trigger mandatory user confirmation (word-boundary matched). */
export const DESTRUCTIVE_PHRASES: readonly string[] = [
  "delete",
  "remove",
  "erase",
  "send",
  "pay",
  "purchase",
  "buy",
  "empty trash",
  "don't save",
  "dont save",
  "discard",
  "uninstall",
  "log out",
  "sign out",
  "shut down",
  "restart",
  "transfer",
  "place order",
  "move to trash",
  "overwrite",
  "reset",
  "revoke",
  "unsubscribe",
  "wipe",
  "force quit",
  "submit",
  "publish",
  "deploy",
  "merge",
];

/** Additional localized (pt-BR) destructive phrases matched alongside the core English set. */
export const LOCALIZED_DESTRUCTIVE_PHRASES: readonly string[] = [
  "excluir",
  "apagar",
  "remover",
  "enviar",
  "pagar",
  "comprar",
  "esvaziar lixeira",
  "não salvar",
  "descartar",
  "desinstalar",
  "sair",
  "encerrar sessão",
  "desligar",
  "reiniciar",
  "transferir",
  "fazer pedido",
  "mover para lixeira",
  "sobrescrever",
  "redefinir",
  "revogar",
  "cancelar assinatura",
  "forçar encerramento",
  "publicar",
  "implantar",
  "mesclar",
];

/** Additional committing-click phrases (EN + pt-BR) that also trigger mandatory confirmation. */
export const COMMITTING_CLICK_PHRASES: readonly string[] = [
  "post",
  "reply",
  "checkout",
  "check out",
  "order now",
  "confirm order",
  "complete order",
  "complete purchase",
  "download",
  "wire",
  "sign",
  "tweet",
  "comment",
  "quit",
  "sleep",
  "lock screen",
  // pt-BR equivalents
  "postar",
  "responder",
  "finalizar compra",
  "fechar pedido",
  "pedir agora",
  "confirmar pedido",
  "concluir compra",
  "concluir pedido",
  "baixar",
  "assinar",
  "comentar",
  "encerrar",
  "repousar",
  "bloquear tela",
];

/**
 * Menu-item equivalents of unconditionally blocked shortcuts (quit, sleep, lock screen, log out, shut down, restart).
 * Clicking these on a menu item (or invoking system-terminating actions) is blocked for safety.
 */
export const BLOCKED_MENU_PHRASES: readonly string[] = [
  "quit",
  "force quit",
  "sleep",
  "lock screen",
  "log out",
  "sign out",
  "shut down",
  "restart",
  "encerrar",
  "forçar encerramento",
  "repousar",
  "bloquear tela",
  "finalizar sessão",
  "encerrar sessão",
  "desligar",
  "reiniciar",
];

const SYSTEM_BLOCKED_CLICK_PHRASES = new Set([
  "force quit",
  "lock screen",
  "shut down",
  "restart",
  "forçar encerramento",
  "bloquear tela",
  "desligar",
  "reiniciar",
]);

/**
 * Consent-style labels (word-boundary matched). A click or control change on one of these always
 * shows a card, because it is how a dialog, permission prompt or installer gets accepted.
 */
export const CONSENT_PHRASES: readonly string[] = [
  "yes",
  "ok",
  "allow",
  "approve",
  "accept",
  "agree",
  "confirm",
  "continue",
  "run",
  "open",
  "install",
  "enable",
  "turn on",
  "grant",
  "authorize",
  "save",
  "share",
  "go ahead",
  // pt-BR equivalents
  "sim",
  "permitir",
  "aprovar",
  "aceitar",
  "concordar",
  "confirmar",
  "continuar",
  "executar",
  "abrir",
  "instalar",
  "ativar",
  "ligar",
  "conceder",
  "autorizar",
  "salvar",
  "compartilhar",
  "prosseguir",
];

/** Unconditionally rejected key combinations across all platforms that quit, lock, launch, or leave the approved window. */
export const BLOCKED_KEY_COMBOS = new Set<string>([
  "cmd+space",
  "cmd+alt+space",
  "alt+space",
  "ctrl+space",
  "cmd+tab",
  "cmd+shift+tab",
  "cmd+grave",
  "cmd+shift+grave",
  "alt+tab",
  "alt+shift+tab",
  "alt+f2",
  "alt+f4",
  "ctrl+escape",
  "ctrl+shift+escape",
  "ctrl+alt+delete",
  "ctrl+alt+forwarddelete",
  "ctrl+alt+t",
  "ctrl+alt+f1",
  "ctrl+alt+f2",
  "ctrl+alt+f3",
  "ctrl+alt+f4",
  "ctrl+alt+f5",
  "ctrl+alt+f6",
  "ctrl+alt+f7",
  "ctrl+alt+f8",
  "ctrl+alt+f9",
  "ctrl+alt+f10",
  "ctrl+alt+f11",
  "ctrl+alt+f12",
  "ctrl+f2",
  "ctrl+f3",
  "ctrl+f4",
  "ctrl+f7",
  "ctrl+f8",
  "ctrl+left",
  "ctrl+right",
  "ctrl+up",
  "ctrl+down",
  "ctrl+1",
  "ctrl+2",
  "ctrl+3",
  "ctrl+4",
  "ctrl+5",
  "ctrl+6",
  "ctrl+7",
  "ctrl+8",
  "ctrl+9",
  "f3",
  "f4",
  "f11",
  "cmd+f5",
  "cmd+alt+f5",
  "cmd+shift+3",
  "cmd+shift+4",
  "cmd+shift+5",
  "cmd+ctrl+shift+3",
  "cmd+ctrl+shift+4",
  "cmd+q",
  "cmd+shift+q",
  "cmd+alt+shift+q",
  "cmd+alt+escape",
  "cmd+ctrl+q",
  "cmd+w",
  "cmd+shift+w",
  "cmd+alt+w",
  "cmd+delete",
  "cmd+shift+delete",
  "cmd+alt+shift+escape",
  "cmd+h",
  "cmd+alt+h",
  "cmd+m",
  "cmd+alt+m",
  "cmd+alt+d",
]);

/**
 * The only key presses that run without a card in "ask before risky actions" mode: pure navigation,
 * plus copy / select all / find. Every other key or chord asks, whatever the model says about it.
 */
export const NAVIGATION_KEY_COMBOS = new Set<string>([
  "tab",
  "shift+tab",
  "up",
  "down",
  "left",
  "right",
  "shift+up",
  "shift+down",
  "shift+left",
  "shift+right",
  "pageup",
  "pagedown",
  "home",
  "end",
  "escape",
  "cmd+c",
  "cmd+a",
  "cmd+f",
]);

function phraseRegexes(phrases: readonly string[]): { phrase: string; re: RegExp }[] {
  return phrases.map((phrase) => {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    return { phrase, re: new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu") };
  });
}

const DESTRUCTIVE_REGEXES = phraseRegexes([
  ...DESTRUCTIVE_PHRASES,
  ...LOCALIZED_DESTRUCTIVE_PHRASES,
  ...COMMITTING_CLICK_PHRASES,
]);
const BLOCKED_MENU_REGEXES = phraseRegexes(BLOCKED_MENU_PHRASES);
const CONSENT_REGEXES = phraseRegexes(CONSENT_PHRASES);

const CARD_NUMBER_RE = new RegExp(desktopGuardrails.cardNumberPattern, "g");
const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,})\b/g,
  /\b(?:gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(?:AKIA[0-9A-Z]{16})\b/g,
  /\b(?:AIza[0-9A-Za-z_-]{35})\b/g,
  /\b(?:xox[baprs]-[0-9A-Za-z-]{10,})\b/g,
  /\b(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/gi,
];

/** Always-on payment/card-number scrubbing. */
export function scrubCardNumbers(text: string): string {
  return text.replace(CARD_NUMBER_RE, "[number]");
}

/** Scrubs both payment card numbers and common API keys/JWT/Bearer tokens from passive observer cues. */
export function scrubSensitiveText(text: string): string {
  let out = scrubCardNumbers(text);
  for (const re of SECRET_TOKEN_PATTERNS) {
    out = out.replace(re, "[redacted]");
  }
  return out;
}

/** Strips control characters and collapses whitespace into a single clean line. */
export function cleanText(raw: string, maxChars = 2000): string {
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

/** Checks if a UI label or action description matches one of the 29 destructive phrases. */
export function matchDestructivePhrase(label: string | undefined): string | null {
  if (!label) return null;
  const normalized = label.replace(/[\u2018\u2019]/g, "'");
  for (const { phrase, re } of DESTRUCTIVE_REGEXES) {
    if (re.test(normalized)) return phrase;
  }
  return null;
}

/** Checks if a UI label matches a consent-style phrase (OK, Allow, Open, Install, ...). */
export function matchConsentPhrase(label: string | undefined): string | null {
  if (!label) return null;
  for (const { phrase, re } of CONSENT_REGEXES) {
    if (re.test(label)) return phrase;
  }
  return null;
}

/**
 * Checks whether clicking a control with `label` and `role` duplicates an unconditionally blocked
 * system/app shortcut (Quit, Force Quit, Sleep, Lock Screen, Log Out, Shut Down, Restart).
 * Menu items reject every blocked menu phrase; non-menu controls reject unambiguous system
 * commands (Force Quit, Lock Screen, Shut Down, Restart, or exact "Quit"/"Quit <App>"/"Sleep")
 * while letting other matches fall through to mandatory confirmation.
 */
export function matchBlockedMenuPhrase(label: string | undefined, role?: string): string | null {
  if (!label) return null;
  const normalized = label.replace(/[\u2018\u2019]/g, "'").trim();
  const lower = normalized.toLowerCase();
  const isMenu = typeof role === "string" && /menu/i.test(role);
  for (const { phrase, re } of BLOCKED_MENU_REGEXES) {
    if (!re.test(normalized)) continue;
    if (isMenu || SYSTEM_BLOCKED_CLICK_PHRASES.has(phrase)) return phrase;
    if ((phrase === "quit" || phrase === "encerrar") && (lower === phrase || lower.startsWith(`${phrase} `))) return phrase;
    if ((phrase === "sleep" || phrase === "repousar") && lower === phrase) return phrase;
  }
  return null;
}

export function isBlockedBundleId(bundleId: string | undefined, extra: readonly string[] = []): boolean {
  if (!bundleId) return false;
  const needle = bundleId.normalize("NFKC").trim().toLowerCase();
  if (!needle) return false;
  return (
    DEFAULT_BLOCKED_BUNDLE_IDS.some((id) => id.toLowerCase() === needle) ||
    CROSS_PLATFORM_BLOCKED_BUNDLE_IDS.some((id) => id.toLowerCase() === needle) ||
    extra.some((id) => id.normalize("NFKC").trim().toLowerCase() === needle)
  );
}

/**
 * The app name as it is shown and compared: the basename of a path, without a trailing ".app",
 * trimmed. "/System/Applications/Utilities/Terminal.app" and "Terminal.app" both give "Terminal".
 */
export function appDisplayName(raw: string | undefined): string {
  if (!raw) return "";
  let name = raw.normalize("NFKC").trim().replace(/[\\/]+$/, "");
  const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  if (slash >= 0) name = name.slice(slash + 1);
  name = name.trim();
  while (/\.(?:app|exe)$/i.test(name)) name = name.slice(0, -4).trim();
  return name;
}

/** Case-insensitive identity of an app name, used for blocklist matching and for comparing targets. */
export function normalizeAppName(raw: string | undefined): string {
  return appDisplayName(raw).toLowerCase();
}

export function isBlockedAppName(appName: string | undefined, extraBundleIds: readonly string[] = []): boolean {
  if (!appName) return false;
  const raw = appName.trim().toLowerCase();
  const needle = normalizeAppName(appName);
  if (!raw && !needle) return false;
  if (
    needle &&
    (DEFAULT_BLOCKED_APP_NAMES.some((name) => needle === name || needle.startsWith(`${name} `)) ||
      CROSS_PLATFORM_BLOCKED_APP_NAMES.some((name) => needle === name || needle.startsWith(`${name} `)))
  ) return true;
  // The label may itself be a bundle ID, or match a bundle ID or app name the user added.
  if (isBlockedBundleId(raw, extraBundleIds) || isBlockedBundleId(needle, extraBundleIds)) return true;
  if (needle && extraBundleIds.some((id) => normalizeAppName(id) === needle)) return true;
  return false;
}

/**
 * Sanitized placeholder title for a browser window whose active tab is Unswitch itself.
 * Intentionally omits the brand name and ports so it never leaks Unswitch's title/URL
 * and never triggers `isUnswitchWindowTitle` on tab-strip-only snapshots.
 */
export const SELF_TAB_WINDOW_TITLE = "Browser window — other open tabs (active tab protected)";

const BROWSER_BUNDLE_IDS = new Set([
  "com.google.chrome",
  "com.google.chrome.canary",
  "com.google.chrome.beta",
  "com.google.chrome.dev",
  "com.apple.safari",
  "com.apple.safaritechnologypreview",
  "com.microsoft.edgemac",
  "com.microsoft.edgemac.beta",
  "com.microsoft.edgemac.dev",
  "com.microsoft.edgemac.canary",
  "com.brave.browser",
  "com.brave.browser.beta",
  "com.brave.browser.nightly",
  "company.thebrowser.browser",
  "company.thebrowser.dia",
  "org.mozilla.firefox",
  "org.mozilla.firefoxdeveloperedition",
  "org.mozilla.nightly",
  "app.zen-browser.zen",
  "com.vivaldi.vivaldi",
  "com.operasoftware.opera",
  "com.operasoftware.operagx",
  "com.kagi.kagimacos",
  "org.chromium.chromium",
  "com.sigmaos.sigmaos.macos",
  "net.imput.helium",
  "com.openai.atlas",
  "chromium-browser",
  "google-chrome",
  "microsoft-edge",
  "firefox-esr",
  "brave-browser",
  "win:chrome",
  "win:msedge",
  "win:firefox",
  "win:brave",
  "win:vivaldi",
  "win:opera",
  "app:google chrome",
  "app:microsoft edge",
  "app:firefox",
  "app:brave",
  "app:vivaldi",
  "app:opera",
  "app:chromium",
]);

const BROWSER_APP_NAMES = new Set([
  "google chrome",
  "chrome",
  "google-chrome",
  "google chrome canary",
  "google chrome beta",
  "google chrome dev",
  "safari",
  "safari technology preview",
  "microsoft edge",
  "msedge",
  "microsoft-edge",
  "microsoft edge beta",
  "microsoft edge dev",
  "microsoft edge canary",
  "brave browser",
  "brave",
  "brave-browser",
  "brave browser beta",
  "brave browser nightly",
  "arc",
  "dia",
  "firefox",
  "firefox developer edition",
  "firefox nightly",
  "zen",
  "zen browser",
  "vivaldi",
  "opera",
  "opera gx",
  "orion",
  "chromium",
  "sigmaos",
  "helium",
  "chatgpt atlas",
]);

const CHROMIUM_APP_SHIM_PREFIXES: readonly string[] = [
  "com.google.chrome.app.",
  "com.google.chrome.canary.app.",
  "com.google.chrome.beta.app.",
  "com.google.chrome.dev.app.",
  "com.brave.browser.app.",
  "com.microsoft.edgemac.app.",
];

/**
 * Returns true when an application is a multi-tab web browser that may host Unswitch
 * in one tab alongside unrelated user tabs in the same OS window.
 */
export function isBrowserApp(appName?: string, bundleId?: string): boolean {
  const bundle = bundleId?.trim().toLowerCase();
  if (bundle && (BROWSER_BUNDLE_IDS.has(bundle) || CHROMIUM_APP_SHIM_PREFIXES.some((prefix) => bundle.startsWith(prefix)))) {
    return true;
  }
  const name = normalizeAppName(appName);
  return Boolean(name && BROWSER_APP_NAMES.has(name));
}

/**
 * Returns true if a browser/app window title looks like Unswitch's own UI tab (preventing
 * Computer Use from self-approving cards or weakening app access levels in the browser).
 */
export function isUnswitchWindowTitle(title: string | undefined, ports: readonly number[] = ownPorts()): boolean {
  if (!title) return false;
  const lower = title.normalize("NFKC").trim().toLowerCase();
  if (!lower) return false;
  for (const port of ports) {
    if (lower.includes(`localhost:${port}`) || lower.includes(`127.0.0.1:${port}`) || lower.includes(`[::1]:${port}`)) return true;
  }
  const stripped = lower.replace(LEADING_TAB_DECORATION_RE, "");
  return BRAND_TITLE_REGEXES.some((re) => re.test(stripped));
}

export function protectedTitleWait(value: string, ports: readonly number[]): boolean {
  const needle = value.normalize("NFKC").trim().toLowerCase();
  return !!needle && (isUnswitchWindowTitle(needle, ports) || BRAND_APP_NAMES.some((name) => name.includes(needle)) ||
    ports.some(port => [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].some(title => title.includes(needle))));
}

const RISKY_SHELL_TEXT_RE =
  /(?:^|[\s;&|`$])(?:sudo|bash|zsh|sh\s+-c|osascript|powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?\s+\/c|curl\s+.*\|\s*(?:ba)?sh|wget\s+.*\|\s*(?:ba)?sh|rm\s+-[a-z]*r[a-z]*f|chmod\s+\+x|python3?\s+-c|node\s+-e|perl\s+-e|ruby\s+-e|eval\s)/i;

/** Inspects text typed by Computer Use for newlines (which submit forms/commands) or shell/destructive patterns. */
export function matchRiskyTypedText(text: string): string | null {
  if (!text) return null;
  if (/[\r\n]/.test(text)) return "Typed text contains a newline/Return that may submit a form or command.";
  if (RISKY_SHELL_TEXT_RE.test(text)) return "Typed text looks like a shell or script command.";
  const phrase = matchDestructivePhrase(text);
  if (phrase) return `Typed text matched destructive phrase "${phrase}".`;
  return null;
}

const MODIFIER_ALIAS: Record<string, string> = {
  cmd: "cmd",
  command: "cmd",
  meta: "cmd",
  super: "cmd",
  win: "cmd",
  windows: "cmd",
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  opt: "alt",
  option: "alt",
  shift: "shift",
};

const KEY_ALIAS: Record<string, string> = {
  enter: "return",
  ret: "return",
  esc: "escape",
  del: "delete",
  backspace: "delete",
  bs: "delete",
  " ": "space",
  pgup: "pageup",
  pgdn: "pagedown",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
};

const MODIFIER_ORDER = ["cmd", "ctrl", "alt", "shift"];
const ALLOWED_KEY_RE = /^([a-z0-9]|f[1-9]|f1[0-2]|return|tab|space|escape|delete|forwarddelete|left|right|up|down|home|end|pageup|pagedown|minus|equal|comma|period|slash|backslash|semicolon|quote|bracketleft|bracketright|grave)$/;

export interface ParsedKeyCombo {
  normalized: string;
  blocked: boolean;
  /** True for everything outside NAVIGATION_KEY_COMBOS: it needs a card in "ask before risky actions" mode. */
  risky: boolean;
  /** True for Return with or without modifiers (submits forms and commands). */
  submits: boolean;
  reason?: string;
}

const CMD_SUPERSET_BLOCKED_KEYS = new Set([
  "q",
  "w",
  "h",
  "m",
  "tab",
  "grave",
  "space",
  "delete",
  "forwarddelete",
  "escape",
  "f5",
]);
const CMD_SHIFT_SUPERSET_BLOCKED_KEYS = new Set(["3", "4", "5"]);
const ALT_SUPERSET_BLOCKED_KEYS = new Set(["f2", "f4", "tab", "space"]);
const CTRL_SUPERSET_BLOCKED_KEYS = new Set([
  "escape",
  "f2",
  "f3",
  "f4",
  "f7",
  "f8",
  "left",
  "right",
  "up",
  "down",
  "space",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
]);
const CTRL_ALT_SUPERSET_BLOCKED_KEYS = new Set([
  "delete",
  "forwarddelete",
  "t",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
]);
const NON_MAC_CTRL_SUPERSET_BLOCKED_KEYS = new Set(["q", "w"]);

function isBlockedChordSuperset(
  mods: ReadonlySet<string>,
  key: string,
  normalized: string,
  hostPlatform: HostPlatform,
): boolean {
  if (BLOCKED_KEY_COMBOS.has(normalized)) return true;
  // On Windows and Linux, `cmd` maps to the Windows/Super OS shell modifier (Win+R, Win+X, Super+*, etc.).
  if (hostPlatform !== "darwin" && mods.has("cmd")) return true;
  if (hostPlatform !== "darwin" && mods.has("ctrl") && NON_MAC_CTRL_SUPERSET_BLOCKED_KEYS.has(key)) return true;
  if (mods.has("cmd") && CMD_SUPERSET_BLOCKED_KEYS.has(key)) return true;
  if (mods.has("cmd") && mods.has("shift") && CMD_SHIFT_SUPERSET_BLOCKED_KEYS.has(key)) return true;
  if (mods.has("cmd") && mods.has("alt") && key === "d") return true;
  if (mods.has("alt") && ALT_SUPERSET_BLOCKED_KEYS.has(key)) return true;
  if (mods.has("ctrl") && CTRL_SUPERSET_BLOCKED_KEYS.has(key)) return true;
  if (mods.has("ctrl") && mods.has("alt") && CTRL_ALT_SUPERSET_BLOCKED_KEYS.has(key)) return true;
  return false;
}

/**
 * Normalizes and validates a key combination string (e.g. "Command+Shift+Q" -> "cmd+shift+q").
 * Rejects all unconditionally blocked combos (BLOCKED_KEY_COMBOS, cross-platform Windows/Linux
 * shell/launcher chords, and modifier supersets with the same or stronger destructive/system effect)
 * and flags everything that is not a plain navigation key (NAVIGATION_KEY_COMBOS) as risky.
 */
export function parseKeyCombo(raw: string, hostPlatform: HostPlatform = detectHostPlatform()): ParsedKeyCombo {
  const parts = raw
    .toLowerCase()
    .split(/[+\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) throw new Error("Provide a key combination (for example: return, tab, cmd+c).");

  const mods = new Set<string>();
  let key: string | null = null;
  for (const part of parts) {
    const mod = MODIFIER_ALIAS[part];
    if (mod) {
      mods.add(mod);
      continue;
    }
    const mapped = KEY_ALIAS[part] ?? part;
    if (key) throw new Error(`Key combination "${raw}" has more than one main key.`);
    if (!ALLOWED_KEY_RE.test(mapped)) throw new Error(`Unsupported key "${part}" in "${raw}".`);
    key = mapped;
  }
  if (!key) throw new Error(`Key combination "${raw}" needs a main key.`);

  const orderedMods = MODIFIER_ORDER.filter((m) => mods.has(m));
  const normalized = [...orderedMods, key].join("+");
  const submits = key === "return";
  if (isBlockedChordSuperset(mods, key, normalized, hostPlatform)) {
    return { normalized, blocked: true, risky: true, submits, reason: `Shortcut "${normalized}" is blocked for safety.` };
  }
  // Only the navigation allowlist passes without a card — never rely on a model-declared flag.
  const risky = !NAVIGATION_KEY_COMBOS.has(normalized);
  if (!risky) return { normalized, blocked: false, risky, submits };
  return {
    normalized,
    blocked: false,
    risky,
    submits,
    reason: submits ? "Submitting with Return/Cmd+Return always asks first." : "Only plain navigation keys run without asking; every other key or shortcut asks first.",
  };
}

/**
 * Leak-free diagnostic shape helper (Section 10.3): replaces letters with 'x' and digits with '0'
 * so malformed model outputs can be logged without ever exposing screen text.
 */
export function shapeOf(raw: string): string {
  const masked = raw.replace(/[A-Za-z]/g, "x").replace(/[0-9]/g, "0");
  if (masked.length <= 150) return masked;
  return `${masked.slice(0, 100)}…(${masked.length} chars)…${masked.slice(-40)}`;
}

/** Validates that a local LLM completion endpoint stays strictly on loopback (127.0.0.1 / localhost / ::1), without credentials or Unswitch's own ports. */
export function validateLocalLlmUrl(raw: string, ports: readonly number[] = ownPorts()): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Local completion server URL must be a valid http://127.0.0.1 or http://localhost URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Local completion server URL must use http:// or https://.");
  }
  if (url.username || url.password) {
    throw new Error("Local completion server URL cannot contain embedded credentials.");
  }
  if (url.hostname.endsWith(".") || !isLoopbackHost(url.hostname)) {
    throw new Error("Inline Ghost-Text local LLM server must stay on loopback (127.0.0.1, localhost, or ::1) so keystrokes never leave this computer.");
  }
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (ports.includes(port)) {
    throw new Error(`Local completion server URL cannot point to ${brandCopy().name}'s own port.`);
  }
  return url.href;
}

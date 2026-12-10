// The environment each kind of child process is started with.
//
// Every list here names what a child may inherit. Nothing else crosses: provider keys, the master
// key and anything else in the parent's environment stay behind. The broker builds child
// environments from these lists and its own environment (the only request-supplied variable is the
// format-validated AGENT_DESKTOP_SESSION ID for computer-use), never arbitrary variables or loader
// hooks such as LD_PRELOAD. This file imports nothing, so both the broker and the runtime can use it.

/** The Claude Code CLI (macOS/Linux only): locale/runtime variables alongside its broker-assigned private `CLAUDE_CONFIG_DIR` and broker TLS gateway. */
export const CLAUDE_CODE_ENV: ReadonlySet<string> = new Set([
  "HOME", "USER", "LOGNAME", "PATH", "SHELL", "TMPDIR", "TERM", "LANG", "LANGUAGE", "TZ",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
]);

/**
 * Set on every Claude Code start, whoever builds the environment. The CLI turns `@path` in prompt
 * text into the contents of that file, without any tool being enabled. Prompt text here includes
 * pasted and attached documents, so that would read local files on a document's say-so.
 */
export const CLAUDE_CODE_FIXED_ENV: Readonly<Record<string, string>> = { CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };

/** Local voice and memory model workers: only what a download or OS library needs. */
export const ML_WORKER_ENV: ReadonlySet<string> = new Set([
  "PATH", "HOME", "TMPDIR", "LANG",
  "SystemRoot", "TEMP", "TMP",
]);

/** The `agent-desktop` helper. PATH is not inherited: it is always `AGENT_DESKTOP_PATH`. */
export const AGENT_DESKTOP_ENV: ReadonlySet<string> = new Set([
  "HOME", "USER", "LOGNAME", "TMPDIR", "TERM", "LANG", "LANGUAGE", "TZ",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "AT_SPI_BUS_ADDRESS",
  "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "TEMP", "TMP", "PATHEXT", "COMSPEC",
]);
export const AGENT_DESKTOP_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/** Tailscale CLI helper: runtime/locale vars only (provider keys and secrets never cross). */
export const TAILSCALE_CLI_ENV: ReadonlySet<string> = new Set([
  "HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "LANGUAGE", "TZ",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "TEMP", "TMP", "PATHEXT", "COMSPEC",
]);

/** The named variables (and, where asked, every `LC_*` one) that are set in `source`. */
export function pickEnv(names: ReadonlySet<string>, source: NodeJS.ProcessEnv = process.env, opts: { locale?: boolean } = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (names.has(key) || (opts.locale === true && key.startsWith("LC_")))) out[key] = value;
  }
  return out;
}

// The subscription CLI runs on the provider side of the boundary. Its caller can choose a
// supported operation, never the command line, an MCP endpoint, hooks, or configuration files.
import { homedir } from "node:os";
import path, { delimiter, join } from "node:path";
import { BRAND } from "../../shared/brand.ts";
import { resolveTrustedExecutable } from "../security/sealed-binary.ts";

/** Locates an installed Claude CLI executable safely without pulling runtime client modules into the broker. */
export function findBinary(): string | undefined {
  if (process.platform === "win32") return undefined;
  const dirs = [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const candidates = dirs.map((dir) => join(dir, "claude"));
  // Mode-only check (`!(mode & 0o022)`) so Homebrew/shared-prefix installations remain supported (`F56`).
  return resolveTrustedExecutable(candidates, { requireTrustedOwner: false }) ?? undefined;
}

export const CLAUDE_SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const LOCKED_DOWN = ["--disable-slash-commands", "--setting-sources", "local", "--settings", '{"disableAllHooks":true}', "--tools", "", "--strict-mcp-config", "--permission-mode", "dontAsk"];

/** Single source of truth for the broker-confined Claude CLI configuration directory (`F167`). */
export function claudeConfigDir(dataDir: string): string {
  return path.join(dataDir, "child-work", "claude-config");
}

export type ClaudeInvocation =
  | { action: "version" | "status" | "login" | "logout" }
  | { action: "verify"; model: string }
  | { action: "complete"; model: string; system: string }
  | { action: "turn"; model: string; system: string; session: string; effort?: string; tools: string[]; bridgeToken: string };

export function parseClaudeInvocation(value: unknown): ClaudeInvocation {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Missing Claude operation.");
  const v = value as Record<string, unknown>;
  switch (v.action) {
    case "version": case "status": case "login": case "logout": return { action: v.action };
    case "verify": case "complete": case "turn": break;
    default: throw new Error("Unknown Claude operation.");
  }
  if (typeof v.model !== "string" || !["sonnet", "opus", "haiku"].includes(v.model)) throw new Error("Unknown Claude model.");
  if (v.action === "verify") return { action: "verify", model: v.model };
  if (typeof v.system !== "string" || Buffer.byteLength(v.system) > 512 * 1024) throw new Error("Invalid Claude system prompt.");
  const { model, system } = v;
  if (v.action === "complete") return { action: "complete", model, system };
  if (typeof v.session !== "string" || !CLAUDE_SESSION_UUID_RE.test(v.session) || v.resume !== undefined) throw new Error("Invalid Claude session.");
  if (typeof v.bridgeToken !== "string" || !/^[0-9a-f]{64}$/.test(v.bridgeToken)) throw new Error("Invalid tool bridge identity.");
  if (!Array.isArray(v.tools) || v.tools.length > 1024 || !v.tools.every(t => typeof t === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(t))) throw new Error("Invalid tool list.");
  if (v.effort !== undefined && (typeof v.effort !== "string" || !["low", "medium", "high", "max"].includes(v.effort))) throw new Error("Unsupported thinking effort.");
  return { action: "turn", model, system, session: v.session, bridgeToken: v.bridgeToken, tools: [...new Set<string>(v.tools)], ...(typeof v.effort === "string" ? { effort: v.effort } : {}) };
}

export function claudeCommand(call: ClaudeInvocation, turnDir: string, port: number): { args: string[]; mcp?: string } {
  switch (call.action) {
    case "version": return { args: ["--version"] };
    case "status": return { args: ["auth", "status", "--json"] };
    case "login": return { args: ["auth", "login"] };
    case "logout": return { args: ["auth", "logout"] };
    case "verify":
    case "complete":
    case "turn": {
      const args = ["-p", "--model", call.model, ...LOCKED_DOWN, "--system-prompt-file", path.join(turnDir, "system.txt"), "--mcp-config", path.join(turnDir, "mcp.json")];
      if (call.action !== "turn") {
        args.push("--output-format", "json", "--no-session-persistence");
        if (call.action === "verify") args.push("Reply with the single word: ready");
        return { args, mcp: '{"mcpServers":{}}' };
      }
      if (call.effort) args.push("--effort", call.effort);
      // Wildcard only Unswitch's own bridge namespace so tools added mid-turn via
      // `notifications/tools/list_changed` remain callable while Unswitch's RunSession
      // gates every tool call against the live spec registry and approval policy.
      if (call.tools.length) args.push("--allowedTools", "mcp__" + BRAND.id + "__*");
      args.push("--output-format", "stream-json", "--verbose", "--include-partial-messages", "--system-prompt-snapshot", "off", "--no-session-persistence", "--session-id", call.session);
      return { args, mcp: JSON.stringify({ mcpServers: { [BRAND.id]: { type: "http", url: "http://127.0.0.1:" + port + "/mcp/" + call.bridgeToken } } }) };
    }
  }
}

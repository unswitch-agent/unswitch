import { desktopCommand } from "./desktop-command.ts";
import { isDesktopScope } from "./desktop-state.ts";
import { isSealed } from "../store/sealed.ts";
import { claudeConfigDir, parseClaudeInvocation, type ClaudeInvocation } from "./claude-invocation.ts";
// What the broker will start for the runtime, and with what.
//
// The broker runs outside the sandbox, so anything it starts on request is started with the
// broker's reach unless the broker itself decides the details. A request therefore says what it
// wants (which worker, which folders, which arguments), and this module replaces or checks every
// part that decides what the new process can touch:
//
//   - which program runs: fixed here, or found by the broker itself, never taken from the request
//     (the one exception is a local MCP server, whose command is the person's own choice and
//     always runs inside a dedicated offline Gondolin guest);
//   - which files it may reach: checked against the same rules as sharing a folder, with the
//     never-shared list computed here;
//   - its environment: built from the broker's own, from the lists in `child-env.ts`.
//
// Nothing here starts a process. It turns an untrusted request into a profile the broker can act
// on, or refuses, so it can be tested without spawning anything.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND, envName, ownPorts } from "../../shared/brand.ts";
import { defaultAgentDesktopInstallCommand, detectHostPlatform } from "../../shared/host-platform.ts";
import { findObsidianRoot, notesFolderOutsideData } from "../files/notes-roots.ts";
import { alwaysDenied, deniedForBuiltinNotes, hasUnsafePathChars, realTarget, unshareable } from "../files/paths.ts";
import { MAX_EXTRA_RESTRICTIONS } from "../files/sandbox/types.ts";
import { DATA_DIR } from "../store/data-dir.ts";
import { brokerDirectory } from "../store/private.ts";
import { EMBEDDING_DTYPE, EMBEDDING_ENGINE, EMBEDDING_MODEL } from "../memory/config.mjs";
import { KOKORO_DTYPE, KOKORO_MODEL, SUPERTONIC_MODEL, WHISPER_DTYPE, WHISPER_MODEL } from "../voice/config.mjs";
import {
  AGENT_DESKTOP_ENV,
  AGENT_DESKTOP_PATH,
  CLAUDE_CODE_ENV,
  CLAUDE_CODE_FIXED_ENV,
  ML_WORKER_ENV,
  pickEnv,
} from "./child-env.ts";

/** A spawn request the broker will not act on. The message is safe to return to the runtime. */
export class SpawnRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpawnRefusedError";
  }
}

export interface SpawnPolicyContext {
  dataDir?: string;
  /** The broker's own environment. Child environments are built from this and nothing else. */
  env?: NodeJS.ProcessEnv;
  /** The never-shared locations, as the broker computes them. */
  denied?: () => string[];
  /** Finds the Claude Code CLI. The broker looks for it itself. */
  findClaude: () => string | undefined;
  /** Finds the `agent-desktop` helper. The broker looks for it itself. */
  findAgentDesktop: (overridePath?: string) => string | null;
}

const FILE_WORKER = fileURLToPath(new URL("../files/worker.mjs", import.meta.url));
const DOCUMENT_WORKER = fileURLToPath(new URL("../documents/worker.mjs", import.meta.url));
const ML_WORKERS = {
  voice: fileURLToPath(new URL("../voice/worker.mjs", import.meta.url)),
  supertonic: fileURLToPath(new URL("../voice/supertonic-worker.mjs", import.meta.url)),
  memory: fileURLToPath(new URL("../memory/index-worker.mjs", import.meta.url)),
  clicks: fileURLToPath(new URL("../../plugins/next-clicks/model-worker.mjs", import.meta.url)),
} as const;

const MAX_GRANTS = 64;
const MAX_PATH_CHARS = 4096;
const MAX_NOTES_ROOTS = 4;
const MAX_ARGS = 256;
const MAX_ARG_CHARS = 512 * 1024;

const refuse = (message: string): never => {
  throw new SpawnRefusedError(message);
};

function verifyBrokerSubdir(dataDir: string, name: string, label: string): string {
  const target = path.join(dataDir, name);
  let resolved: string;
  try {
    brokerDirectory(target);
    resolved = fs.realpathSync.native(target);
  } catch {
    return refuse(`${label} must live directly inside the app data directory.`);
  }
  if (resolved !== target) return refuse(`${label} must live directly inside the app data directory.`);
  return resolved;
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse(`The ${what} was not in a form the broker can check.`);
  return value as Record<string, unknown>;
}

function stringArgs(value: unknown, max = MAX_ARGS): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) refuse("The arguments were not in a form the broker can check.");
  return (value as unknown[]).map((arg) => {
    if (typeof arg !== "string" || arg.length > MAX_ARG_CHARS || arg.includes("\u0000")) refuse("An argument was not in a form the broker can check.");
    return arg as string;
  });
}

function sameFile(a: string, b: string): boolean {
  return realTarget(a) === realTarget(b);
}

/** Broker-approved spawn specification after stripping/replacing every security-sensitive field. */
export type ApprovedSpawn =
  | { kind: "native-observer"; action: "run" | "status" | "accessibility" | "screen-recording" | "input-monitoring" | "setup-prompts" }
  | { kind: "run-guest" }
  | { kind: "document-worker"; workerPath: string; env: Record<string, string> }
  | {
      kind: "file-worker";
      grants: { path: string; mode: "read" | "write" }[];
      workerPath: string;
      configJson: string;
      denied: string[];
      readOnlyRoots?: string[];
      builtinNotes?: boolean;
    }
  | {
      kind: "stdio-mcp";
      serverId?: string;
      command: string;
      args: string[];
    }
  | {
      kind: "claude-code";
      binaryPath: string;
      workDir: string;
      tmpDir: string;
      port: number;
      env: Record<string, string>;
      invocation: ClaudeInvocation;
    }
  | {
      kind: "ml-worker";
      workerPath: string;
      configJson: string;
      cacheDir: string;
      extraWriteDirs?: string[];
      env: Record<string, string>;
    }
  | {
      kind: "computer-use";
      binaryPath: string;
      args: string[];
      agentDesktopHome: string;
      desktopScope?: string;
      commitToken?: string;
      allowSessionCommit?: boolean;
      tmpDir: string;
      env: Record<string, string>;
    };

/** Turns a spawn request into one the broker can act on, or throws `SpawnRefusedError`. */
export function sanitizeSpawnProfile(raw: unknown, ctx: SpawnPolicyContext): ApprovedSpawn {
  const request = record(raw, "request");
  const env = ctx.env ?? process.env;
  const dataDir = realTarget(ctx.dataDir ?? DATA_DIR);
  const ports = ownPorts(env);
  const runtimePort = ports[0] ?? BRAND.defaultPort;

  switch (request.kind) {
    case "native-observer": {
      const action = request.action;
      if (action !== "run" && action !== "status" && action !== "accessibility" && action !== "screen-recording" && action !== "input-monitoring" && action !== "setup-prompts") return refuse("Invalid native observer operation.");
      return { kind: "native-observer", action };
    }
    case "run-guest": return { kind: "run-guest" };
    case "document-worker": return {
      kind: "document-worker",
      workerPath: DOCUMENT_WORKER,
      // PDF.js canvas must never probe the user home directory or load system fonts.
      env: { PATH: "/usr/bin:/bin", LANG: "C", DISABLE_SYSTEM_FONTS_LOAD: "1" },
    };
    case "file-worker": {
      if (request.builtinNotes === true) {
        const notesDir = verifyBrokerSubdir(dataDir, "notes", "Built-in notes folder");
        const grants = [{ path: notesDir, mode: "write" as const }];
        const denied = deniedForBuiltinNotes(dataDir, notesDir);
        return {
          kind: "file-worker",
          grants,
          workerPath: FILE_WORKER,
          configJson: JSON.stringify({ grants, denied, notesRoots: [notesDir], builtinNotes: true, ...(isSealed() ? { sealedNotes: true } : {}) }),
          denied,
          builtinNotes: true,
        };
      }
      if (!Array.isArray(request.grants) || request.grants.length > MAX_GRANTS) refuse("The shared folders were not in a form the broker can check.");
      const grants = (request.grants as unknown[]).map((entry) => {
        const grant = record(entry, "shared folder");
        if (typeof grant.path !== "string" || grant.path.length > MAX_PATH_CHARS || !path.isAbsolute(grant.path) || hasUnsafePathChars(grant.path)) refuse("A shared folder path was not in a form the broker can check.");
        if (grant.mode !== "read" && grant.mode !== "write") refuse("A shared folder had no valid access mode.");
        const resolved = realTarget(grant.path as string);
        // The same rule the app applies when a folder is shared: never the home folder as a whole,
        // a system tree, or anywhere keys, sign-ins and the app's own data live.
        const why = unshareable(resolved);
        if (why) refuse(`The broker will not open ${resolved} to the file helper. ${why}`);
        return { path: resolved, mode: grant.mode as "read" | "write" };
      });
      // The never-shared list is the broker's own. Client-supplied extraDenied/readOnlyRoots only ADD
      // restrictions; notesRoots selects the Notes classification in decideHostWrite (which applies active-note
      // checks and enables note-specific types such as `.canvas` inside eligible non-system roots).
      const deniedSet = new Set((ctx.denied ?? alwaysDenied)());
      const readOnlyRoots = new Set<string>();
      const notesRoots = new Set(notesFolderOutsideData(dataDir));
      // Detect any Obsidian vault enclosing a shared subfolder (walking ancestors outside the grant root
      // so Linux Bubblewrap workers still know the grant lies inside a vault).
      for (const grant of grants) {
        const vault = findObsidianRoot(grant.path);
        if (vault) notesRoots.add(vault);
      }
      let restricted: {
        probe?: unknown;
        notesRoots?: unknown;
        extraDenied?: unknown;
        readOnlyRoots?: unknown;
      } = {};
      try {
        const parsed = JSON.parse(String(request.configJson ?? "{}"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) restricted = parsed;
      } catch {
        restricted = {};
      }
      if (restricted.probe === true) refuse("Only the broker can start a sandbox self-test.");
      const checkedPaths = (rawList: unknown, max: number, label: string): string[] => {
        if (rawList === undefined) return [];
        if (!Array.isArray(rawList) || rawList.length > max) return refuse(`The ${label} list was not in a form the broker can check.`);
        return (rawList as unknown[]).map((entry) => {
          if (typeof entry !== "string" || entry.length > MAX_PATH_CHARS || !path.isAbsolute(entry) || hasUnsafePathChars(entry)) {
            return refuse(`A ${label} path was not in a form the broker can check.`);
          }
          return realTarget(entry);
        });
      };
      // Only accept runtime-reported Notes vaults that actually contain a real Obsidian vault marker,
      // so a compromised runtime cannot widen `.canvas` write rules to ordinary shared folders.
      for (const root of checkedPaths(restricted.notesRoots, MAX_NOTES_ROOTS, "notes root")) {
        if (findObsidianRoot(root) === root) notesRoots.add(root);
      }
      for (const root of checkedPaths(restricted.extraDenied, MAX_EXTRA_RESTRICTIONS, "denied folder")) {
        deniedSet.add(root);
      }
      for (const root of checkedPaths(restricted.readOnlyRoots, MAX_EXTRA_RESTRICTIONS, "read-only folder")) {
        readOnlyRoots.add(root);
      }
      const denied = [...deniedSet];
      const readOnlyList = [...readOnlyRoots];
      return {
        kind: "file-worker",
        grants,
        workerPath: FILE_WORKER,
        configJson: JSON.stringify({
          grants,
          denied,
          notesRoots: [...notesRoots],
          ...(readOnlyList.length ? { readOnlyRoots: readOnlyList } : {}),
        }),
        denied,
        ...(readOnlyList.length ? { readOnlyRoots: readOnlyList } : {}),
      };
    }

    case "ml-worker": {
      const asked = typeof request.workerPath === "string" ? request.workerPath : "";
      const which = (Object.keys(ML_WORKERS) as (keyof typeof ML_WORKERS)[]).find((name) => asked && sameFile(asked, ML_WORKERS[name]));
      if (!which) return refuse("The broker only starts the app's own voice and memory workers.");
      const models = path.join(dataDir, "models");
      const bundled = env[envName("BUNDLED_MODELS_DIR")]?.trim();
      const askedCache = typeof request.cacheDir === "string" ? request.cacheDir : "";
      const usesBundled = Boolean(bundled && askedCache && sameFile(askedCache, bundled));
      if (!usesBundled && !(askedCache && sameFile(askedCache, models))) refuse("The model folder must be the app's own.");
      // Models shipped inside the app are read-only and never need the network.
      // Inference workers always run offline; reject any explicit opt-out attempt.
      if (request.offline !== undefined && request.offline !== true) return refuse("Inference workers require offline confinement. Models must be downloaded by the policy controller.");
      const cacheDir = usesBundled ? realTarget(bundled as string) : verifyBrokerSubdir(dataDir, "models", "The model folder");
      const indexDir = path.join(dataDir, "memory-index");
      const extraWriteDirs = stringArgs(request.extraWriteDirs, 4).map((dir) => {
        if (which !== "memory" || !sameFile(dir, indexDir)) refuse("A worker may only write to its own folder inside the app's data.");
        return verifyBrokerSubdir(dataDir, "memory-index", "The memory index folder");
      });
      let config: Record<string, unknown> = {};
      try {
        config = record(JSON.parse(String(request.configJson ?? "{}")), "worker settings");
      } catch (err) {
        if (err instanceof SpawnRefusedError) throw err;
        refuse("The worker settings were not in a form the broker can check.");
      }
      // Pin model identifiers, dtypes, and storage paths inside the broker rather than echoing
      // arbitrary runtime-supplied worker settings (`F222`). Workers install their offline fence
      // unconditionally, so omit the dead `offline` config field (`F320`).
      const workerConfig: Record<string, unknown> =
        which === "memory"
          ? {
              cacheDir,
              indexDir: verifyBrokerSubdir(dataDir, "memory-index", "The memory index folder"),
              model: EMBEDDING_MODEL,
              dtype: EMBEDDING_DTYPE,
              pooling: config.pooling === "cls" ? "cls" : "mean",
              threshold:
                typeof config.threshold === "number" && Number.isFinite(config.threshold)
                  ? Math.max(0, Math.min(1, config.threshold))
                  : 0.1,
              engine: EMBEDDING_ENGINE,
            }
          : which === "supertonic" ? { cacheDir, model: SUPERTONIC_MODEL } : which === "clicks" ? { cacheDir } : {
              cacheDir,
              whisperModel: WHISPER_MODEL,
              whisperDtype: WHISPER_DTYPE,
              kokoroModel: config.kokoroModel ? KOKORO_MODEL : null,
              kokoroDtype: KOKORO_DTYPE,
              language:
                typeof config.language === "string" && (/^[a-z]{2,8}(?:-[A-Za-z0-9]{2,8})?$/.test(config.language) || config.language === "auto")
                  ? config.language
                  : "auto",
              defaultVoice:
                typeof config.defaultVoice === "string" && /^[a-z]{2}_[a-z0-9_]{1,32}$/.test(config.defaultVoice)
                  ? config.defaultVoice
                  : "af_heart",
            };
      return {
        kind: "ml-worker",
        workerPath: ML_WORKERS[which],
        configJson: JSON.stringify(workerConfig),
        cacheDir,
        ...(extraWriteDirs.length ? { extraWriteDirs } : {}),
        env: pickEnv(ML_WORKER_ENV, env),
      };
    }

    case "claude-code": {
      const binaryPath = ctx.findClaude();
      if (!binaryPath) return refuse("Claude Code was not found on this computer.");
      const workDir = path.join(dataDir, "child-work", "claude");
      let invocation: ClaudeInvocation;
      try { invocation = parseClaudeInvocation(request.invocation); }
      catch (error) { throw new SpawnRefusedError(error instanceof Error ? error.message : "Invalid Claude invocation."); }
      const tmpDir = path.join(dataDir, "child-work", "claude-tmp");
      return {
        kind: "claude-code", binaryPath, invocation, workDir, tmpDir, port: runtimePort,
        env: { ...pickEnv(CLAUDE_CODE_ENV, env, { locale: true }), ...CLAUDE_CODE_FIXED_ENV, ...(invocation.action === "login" ? { BROWSER: "/usr/bin/false" } : {}), MCP_TOOL_TIMEOUT: "3600000",
          CLAUDE_CONFIG_DIR: claudeConfigDir(dataDir), CLAUDE_CODE_TMPDIR: tmpDir, TMPDIR: tmpDir },
      };
    }

    case "computer-use": {
      // A custom location for the helper is the broker's own setting. One kept in the app's
      // settings reaches the broker through the runtime, so it is not used to choose a program.
      const binaryPath = ctx.findAgentDesktop(env[envName("AGENT_DESKTOP_PATH")]?.trim() || undefined);
      if (!binaryPath) {
        const hostPlatform = detectHostPlatform(process.platform, env);
        const hint = defaultAgentDesktopInstallCommand(hostPlatform);
        return refuse(
          `The agent-desktop helper was not found. Install it (${hint}) or set ${envName("AGENT_DESKTOP_PATH")} before starting the app.`,
        );
      }
      const scope = request.desktopScope;
      if (scope !== undefined && !isDesktopScope(scope)) return refuse("Invalid desktop session.");
      const commitToken = request.commitToken;
      if (commitToken !== undefined && (typeof commitToken !== "string" || !/^[a-f0-9]{48}$/.test(commitToken))) {
        return refuse("Invalid desktop confirmation token.");
      }
      const allowSessionCommit = request.allowSessionCommit;
      if (allowSessionCommit !== undefined && typeof allowSessionCommit !== "boolean") {
        return refuse("Invalid desktop session confirmation flag.");
      }
      const home = path.join(dataDir, "child-work", scope ? "ad-" + scope : "agent-desktop");
      const tmpDir = scope ? path.join(home, "tmp") : path.join(dataDir, "child-work", "agent-tmp");
      const asked = request.env && typeof request.env === "object" ? (request.env as Record<string, unknown>) : {};
      const session: Record<string, string> = typeof asked.AGENT_DESKTOP_SESSION === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(asked.AGENT_DESKTOP_SESSION) ? { AGENT_DESKTOP_SESSION: asked.AGENT_DESKTOP_SESSION } : {};
      const checkedArgs = stringArgs(request.args);
      desktopCommand(checkedArgs);
      return {
        kind: "computer-use",
        binaryPath,
        args: checkedArgs,
        // Its state folder is always the app's own. It is the only place it may write, temp files included.
        agentDesktopHome: home,
        desktopScope: scope as string | undefined,
        ...(commitToken ? { commitToken } : {}),
        ...(allowSessionCommit === true ? { allowSessionCommit: true } : {}),
        tmpDir,
        env: { PATH: AGENT_DESKTOP_PATH, ...pickEnv(AGENT_DESKTOP_ENV, env, { locale: true }), TMPDIR: tmpDir, AGENT_DESKTOP_HOME: home, ...session },
      };
    }

    case "stdio-mcp": {
      const command = typeof request.command === "string" ? request.command.trim() : "";
      if (!command || command.startsWith("-") || command.length > 300 || /[\u0000\r\n]/.test(command)) refuse("The MCP server command was not in a form the broker can check.");
      if (request.overrideEnv !== undefined) {
        refuse("This server requires managed credentials. Configure a destination-bound HTTP MCP connection.");
      }
      const serverId = typeof request.serverId === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(request.serverId) ? request.serverId : undefined;
      return { kind: "stdio-mcp", ...(serverId ? { serverId } : {}), command, args: stringArgs(request.args, 40) };
    }

    default:
      return refuse("The broker does not start that kind of process.");
  }
}

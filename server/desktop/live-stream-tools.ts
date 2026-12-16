import { createHash, randomUUID } from "node:crypto";
import type { LiveDesktopActivity, LiveDesktopIssue, LiveDesktopPendingApproval, LiveDesktopPhase, LiveDesktopStall, LiveDesktopStateSnapshot } from "../../shared/types.ts";
import { getBrokerClient, isBrokerActive } from "../broker/client.ts";
import { INVISIBLE } from "../connectors/review-card.ts";
import {
  DEFAULT_GEMINI_LIVE_THINKING_LEVEL,
  GEMINI_LIVE_MODEL,
  type GeminiLiveFunctionCall,
  type GeminiLiveFunctionDeclaration,
  type GeminiLiveFunctionResponse,
  type GeminiLiveServerEvent,
  type GeminiLiveThinkingLevel,
} from "../broker/gemini-live-protocol.ts";
import { LIVE_BATCH_ACTIONS, LIVE_BATCH_KEYS, LIVE_BATCH_MAX, LIVE_BATCH_MIN, LIVE_BATCH_MODIFIERS } from "./live-batch-policy.ts";

const LIVE_FILL_MAX = 8;

export const LIVE_DESKTOP_FUNCTION_DECLARATIONS = [
  {
    name: "desktop_list_windows",
    description: "List selected apps and their window IDs, including running apps with no visible window.",
    parameters: { type: "OBJECT", properties: {} },
  },
  {
    name: "desktop_snapshot",
    description:
      "Inspect the Accessibility tree of a selected app window to get element refs, including browser tab refs (even when Unswitch is the active tab).",
    parameters: {
      type: "OBJECT",
      properties: {
        app: { type: "STRING", description: "Selected app name." },
        window_id: { type: "STRING", description: "Window id from desktop_list_windows." },
        skeleton: { type: "BOOLEAN", description: "Return compact top-level structure for large windows." },
        include_all: { type: "BOOLEAN", description: "Include non-interactive text when reading source data for a transfer." },
      },
    },
  },
  {
    name: "desktop_look",
    description:
      "Get a new live picture of the window the user is in, or of one listed window, and learn which window it shows. Use it when the picture is missing, old or of another window.",
    parameters: {
      type: "OBJECT",
      properties: {
        window_id: { type: "STRING", description: "Optional window id from desktop_list_windows. Omit to follow the user." },
      },
    },
  },
  {
    name: "desktop_find",
    description: "Find qualified element refs. For an Excel cell use its window_id, role cell and native_id such as B7.",
    parameters: {
      type: "OBJECT",
      properties: {
        app: { type: "STRING", description: "Selected app name." },
        window_id: { type: "STRING", description: "Window id from desktop_list_windows." },
        role: { type: "STRING", description: "Accessibility role (button, textfield, link, cell)." },
        name: { type: "STRING", description: "Element name substring." },
        text: { type: "STRING", description: "Element text substring." },
        native_id: { type: "STRING", description: "Native automation ID or A1 cell address, e.g. B7." },
        value: { type: "STRING", description: "Current element value." },
        exact: { type: "BOOLEAN", description: "Match name exactly, ignoring case." },
      },
    },
  },
  {
    name: "desktop_select_cell",
    description: "Find and single-click one exact Excel cell in the current sheet, without editing it. Requires a listed Excel window.",
    parameters: {
      type: "OBJECT",
      properties: {
        window_id: { type: "STRING", description: "Exact Excel window id from desktop_list_windows." },
        cell: { type: "STRING", description: "One A1 address such as B7, without a range or sheet name." },
      },
      required: ["window_id", "cell"],
    },
  },
  {
    name: "desktop_click",
    description:
      'Click, modifier-click (e.g. modifiers: ["cmd"] to multi-select Excel cells or ["shift"] to extend a range), hover, or drag (x,y to to_x,to_y) in a selected app.',
    parameters: {
      type: "OBJECT",
      properties: {
        app: { type: "STRING", description: "Selected app name." },
        window_id: { type: "STRING", description: "Window id from desktop_list_windows." },
        ref: { type: "STRING", description: "Full tab ref from desktop_list_windows, or element ref from desktop_snapshot or desktop_find." },
        x: { type: "NUMBER", description: "Normalized x coordinate (0.0 to 1.0)." },
        y: { type: "NUMBER", description: "Normalized y coordinate (0.0 to 1.0)." },
        to_x: { type: "NUMBER", description: 'Destination normalized x (0.0 to 1.0) when action is "drag".' },
        to_y: { type: "NUMBER", description: 'Destination normalized y (0.0 to 1.0) when action is "drag".' },
        modifiers: {
          type: "ARRAY",
          minItems: "0",
          maxItems: "4",
          items: { type: "STRING", enum: LIVE_BATCH_MODIFIERS },
          description: 'Optional modifier keys held during click, e.g. ["cmd"] or ["shift"].',
        },
        action: { type: "STRING", enum: ["click", "double_click", "right_click", "hover", "drag"] },
      },
    },
  },
  {
    name: "desktop_type",
    description: "Fill one destination field directly using its current tab's qualified ref. No clipboard, focus click or key shortcut needed.",
    parameters: {
      type: "OBJECT",
      properties: {
        app: { type: "STRING", description: "Selected app name." },
        window_id: { type: "STRING", description: "Window id from desktop_list_windows." },
        ref: { type: "STRING", description: "Full qualified element ref of the field, including the snapshot prefix." },
        text: { type: "STRING", description: "Text to type." },
      },
      required: ["ref", "text"],
    },
  },
  {
    name: "desktop_fill_fields",
    description:
      "Fill several destination fields of one page in order, using their current refs. Each field is checked on its own. Stops at the first problem and lists what was filled.",
    parameters: {
      type: "OBJECT",
      properties: {
        app: { type: "STRING", description: "Selected app name." },
        window_id: { type: "STRING", description: "Window id from desktop_list_windows." },
        fields: {
          type: "ARRAY",
          minItems: "1",
          maxItems: String(LIVE_FILL_MAX),
          items: {
            type: "OBJECT",
            properties: {
              ref: { type: "STRING", description: "Full qualified element ref of the field, including the snapshot prefix." },
              text: { type: "STRING", description: "Text to enter." },
            },
            required: ["ref", "text"],
          },
        },
      },
      required: ["window_id", "fields"],
    },
  },
  {
    name: "desktop_press",
    description: "Press a keyboard key or shortcut in a selected app.",
    parameters: {
      type: "OBJECT",
      properties: {
        app: { type: "STRING", description: "Selected app name." },
        window_id: { type: "STRING", description: "Window id from desktop_list_windows." },
        keys: { type: "STRING", description: "Key or shortcut such as return, tab, escape, or cmd+c." },
      },
      required: ["keys"],
    },
  },
  {
    name: "desktop_scroll",
    description: "Scroll inside a selected app window.",
    parameters: {
      type: "OBJECT",
      properties: {
        app: { type: "STRING", description: "Selected app name." },
        window_id: { type: "STRING", description: "Window id from desktop_list_windows." },
        ref: { type: "STRING", description: "Optional element ref to scroll inside." },
        x: { type: "NUMBER", description: "Optional normalized x coordinate (0.0 to 1.0)." },
        y: { type: "NUMBER", description: "Optional normalized y coordinate (0.0 to 1.0)." },
        direction: { type: "STRING", enum: ["up", "down", "left", "right"] },
        amount: { type: "NUMBER", description: "Scroll amount (1 to 10)." },
      },
      required: ["direction"],
    },
  },
  {
    name: "desktop_act_batch",
    description:
      'Run 1–25 sequential non-commit pointer, drag, scroll, or navigation-key actions in one verified window. Ideal for multi-cell Excel selection (click first cell, then click with modifiers: ["cmd"] for remaining cells; chain batches keeping modifiers: ["cmd"] on follow-up batches). Stops on changes. No typing, commit keys, or app switches.',
    parameters: {
      type: "OBJECT",
      properties: {
        app: { type: "STRING", description: "Selected app name." },
        window_id: { type: "STRING", description: "Exact window id from desktop_list_windows." },
        actions: {
          type: "ARRAY",
          minItems: String(LIVE_BATCH_MIN),
          maxItems: String(LIVE_BATCH_MAX),
          items: {
            type: "OBJECT",
            properties: {
              action: { type: "STRING", enum: LIVE_BATCH_ACTIONS },
              x: { type: "NUMBER", description: "Window x in 0..1. Required for click, double_click, right_click, hover, and drag." },
              y: { type: "NUMBER", description: "Window y in 0..1. Required for click, double_click, right_click, hover, and drag." },
              to_x: { type: "NUMBER", description: 'Destination window x in 0..1 when action is "drag".' },
              to_y: { type: "NUMBER", description: 'Destination window y in 0..1 when action is "drag".' },
              modifiers: {
                type: "ARRAY",
                minItems: "0",
                maxItems: "4",
                items: { type: "STRING", enum: LIVE_BATCH_MODIFIERS },
                description: 'Optional modifier keys held during click, e.g. ["cmd"] or ["shift"].',
              },
              keys: { type: "STRING", enum: LIVE_BATCH_KEYS, description: "Navigation key for press." },
              direction: { type: "STRING", enum: ["up", "down", "left", "right"], description: "Direction for scroll." },
              amount: { type: "INTEGER", description: "Scroll amount, 1 to 10." },
            },
            required: ["action"],
          },
        },
      },
      required: ["window_id", "actions"],
    },
  },
  {
    name: "desktop_switch_app",
    description: "Bring one of the selected apps to the front.",
    parameters: {
      type: "OBJECT",
      properties: {
        app: { type: "STRING", description: "Selected app name." },
        window_id: { type: "STRING", description: "Optional window id." },
      },
      required: ["app"],
    },
  },
  {
    name: "run_agent_task",
    description:
      "Ask Google Gemini 4 Hydrogen to run a task using Unswitch tools, subject to their permissions. Use include_screen only when the task needs a fresh picture.",
    behavior: "NON_BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        task: { type: "STRING", description: "Clear instruction for what Unswitch's full agent should accomplish or answer." },
        include_screen: { type: "BOOLEAN", description: "Attach a fresh password-redacted screenshot of the current selected window (default false)." },
      },
      required: ["task"],
    },
  },
] as const satisfies readonly GeminiLiveFunctionDeclaration[];

// Every provider-visible declaration must have an explicit dispatch path. Neither the
// capture loop nor a delegation may fall through to the plugin's ordinary ToolSpec lookup.
export type LiveToolName = typeof LIVE_DESKTOP_FUNCTION_DECLARATIONS[number]["name"];
type LiveDispatch = "read" | "action" | "capture" | "delegate";
const LIVE_DISPATCH = {
  desktop_list_windows: "read",
  desktop_snapshot: "read",
  desktop_look: "capture",
  desktop_find: "read",
  desktop_select_cell: "action",
  desktop_click: "action",
  desktop_type: "action",
  desktop_fill_fields: "action",
  desktop_press: "action",
  desktop_scroll: "action",
  desktop_act_batch: "action",
  desktop_switch_app: "action",
  run_agent_task: "delegate",
} satisfies Record<LiveToolName, LiveDispatch>;

export const LIVE_DESKTOP_READ_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(LIVE_DISPATCH).filter(([, path]) => path === "read" || path === "capture").map(([name]) => name),
);

// Validate the declared subset before adapting calls to the more capable ordinary desktop tools.
// The tools and broker still check semantics, target identity, focus and permission at dispatch.
function matchesSchema(value: unknown, schema: unknown): boolean {
  if (!schema || typeof schema !== "object" || !("type" in schema)) return false;
  switch (schema.type) {
    case "STRING":
      return typeof value === "string" && value.trim().length > 0 &&
        (!("enum" in schema) || (Array.isArray(schema.enum) && schema.enum.includes(value)));
    case "NUMBER": return typeof value === "number" && Number.isFinite(value);
    case "INTEGER": return Number.isSafeInteger(value);
    case "BOOLEAN": return typeof value === "boolean";
    case "ARRAY":
      return Array.isArray(value) && "items" in schema && "minItems" in schema && "maxItems" in schema &&
        value.length >= Number(schema.minItems) && value.length <= Number(schema.maxItems) &&
        value.every((item) => matchesSchema(item, schema.items));
    case "OBJECT": {
      if (!value || typeof value !== "object" || Array.isArray(value) || !("properties" in schema)) return false;
      const props = schema.properties;
      if (!props || typeof props !== "object") return false;
      if ("required" in schema && Array.isArray(schema.required) && schema.required.some((key) => !Object.hasOwn(value, key))) return false;
      return Object.entries(value).every(([key, item]) => Object.hasOwn(props, key) && matchesSchema(item, Reflect.get(props, key)));
    }
    default: return false;
  }
}

function inUnit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

// Gemini's single object schema describes all action variants together. Reject
// mixed variants rather than silently dropping some of the supplied arguments.
function validateBatchStep(step: unknown): string | undefined {
  if (!step || typeof step !== "object" || !("action" in step)) return "Each batch step must be an object with an action.";
  const s = step as Record<string, unknown>;
  const has = (key: string) => Object.hasOwn(s, key) && s[key] !== undefined;
  const coords = inUnit(s.x) && inUnit(s.y);
  const keys = Object.keys(s).filter((k) => s[k] !== undefined);
  switch (s.action) {
    case "click": {
      const allowed = new Set(["action", "x", "y", "modifiers"]);
      if (!coords || keys.some((k) => !allowed.has(k))) {
        return 'Batch "click" requires x and y in 0..1 (plus optional modifiers: ["cmd"|"shift"|"alt"|"ctrl"]).';
      }
      return undefined;
    }
    case "double_click":
    case "right_click":
    case "hover":
      if (!coords || keys.length !== 3) return `Batch "${String(s.action)}" requires only x and y in 0..1 (no modifiers or keys).`;
      return undefined;
    case "drag": {
      const toCoords = inUnit(s.to_x) && inUnit(s.to_y);
      if (!coords || !toCoords || keys.length !== 5) return 'Batch "drag" requires only x, y, to_x, and to_y in 0..1.';
      return undefined;
    }
    case "press":
      if (!has("keys") || keys.length !== 2) return `Batch "press" requires only keys (${LIVE_BATCH_KEYS.join(", ")}); use desktop_press for other keys.`;
      return undefined;
    case "scroll": {
      const allowed = new Set(["action", "direction", "x", "y", "amount"]);
      const xyOk = coords || (!has("x") && !has("y"));
      const amtOk = !has("amount") || (typeof s.amount === "number" && Number.isSafeInteger(s.amount) && s.amount >= 1 && s.amount <= 10);
      if (!has("direction") || !xyOk || !amtOk || keys.some((k) => !allowed.has(k))) {
        return 'Batch "scroll" requires direction (up/down/left/right), optional x/y in 0..1, and optional amount 1..10.';
      }
      return undefined;
    }
    default:
      return `Unsupported batch action. Use ${LIVE_BATCH_ACTIONS.join(", ")}.`;
  }
}

function validateClickArgs(args: Record<string, unknown>): string | undefined {
  const action = typeof args.action === "string" ? args.action : "click";
  const hasTo = Object.hasOwn(args, "to_x") || Object.hasOwn(args, "to_y");
  const hasMods = Array.isArray(args.modifiers) && args.modifiers.length > 0;
  if (action === "drag") {
    if (Object.hasOwn(args, "ref") || hasMods || !inUnit(args.x) || !inUnit(args.y) || !inUnit(args.to_x) || !inUnit(args.to_y)) {
      return 'desktop_click with action "drag" requires x, y, to_x, and to_y in 0..1 (without ref or modifiers).';
    }
    return undefined;
  }
  if (hasTo) return 'to_x and to_y are only supported when desktop_click action is "drag".';
  if (hasMods && action === "hover") return 'modifiers cannot be combined with action "hover".';
  return undefined;
}

/** The fields of a validated desktop_fill_fields call, or undefined when a field repeats. */
export function liveFillFields(args: Record<string, unknown>): { ref: string; text: string }[] | undefined {
  if (!Array.isArray(args.fields)) return;
  const fields = args.fields.map((field: { ref: string; text: string }) => ({ ref: field.ref.trim(), text: field.text }));
  return new Set(fields.map((field) => field.ref)).size === fields.length ? fields : undefined;
}

export function validateLiveDesktopCall(call: GeminiLiveFunctionCall): { ok: true; dispatch: LiveDispatch } | { ok: false; reason: string } {
  const declaration = LIVE_DESKTOP_FUNCTION_DECLARATIONS.find((item) => item.name === call.name);
  if (!call.id?.trim() || !declaration) {
    return { ok: false, reason: "Unsupported Live Desktop tool. Use only the declared desktop tools." };
  }
  if (!matchesSchema(call.args, declaration.parameters)) {
    if (call.name === "desktop_act_batch") {
      if (!Object.hasOwn(call.args, "window_id")) {
        return { ok: false, reason: "desktop_act_batch requires window_id from desktop_list_windows and 1–25 actions." };
      }
      if (!Array.isArray(call.args.actions) || call.args.actions.length < LIVE_BATCH_MIN || call.args.actions.length > LIVE_BATCH_MAX) {
        return {
          ok: false,
          reason: `desktop_act_batch accepts ${LIVE_BATCH_MIN}–${LIVE_BATCH_MAX} actions per call. Split larger tasks into multiple batches (keep modifiers: ["cmd"] on follow-up clicks to preserve selection).`,
        };
      }
      return {
        ok: false,
        reason: `Invalid desktop_act_batch action parameters. Allowed actions: ${LIVE_BATCH_ACTIONS.join(", ")}; modifiers: ${LIVE_BATCH_MODIFIERS.join(", ")}; batch keys: ${LIVE_BATCH_KEYS.join(", ")}; scroll amount: 1–10.`,
      };
    }
    return { ok: false, reason: `Invalid arguments for ${declaration.name}. Check its declared parameters and required refs.` };
  }
  if (call.name === "desktop_click") {
    const err = validateClickArgs(call.args);
    if (err) return { ok: false, reason: err };
  }
  if (call.name === "desktop_fill_fields" && !liveFillFields(call.args)) {
    return { ok: false, reason: "desktop_fill_fields cannot repeat the same field ref twice in one call." };
  }
  if (call.name === "desktop_act_batch" && Array.isArray(call.args.actions)) {
    for (const step of call.args.actions) {
      const err = validateBatchStep(step);
      if (err) return { ok: false, reason: err };
    }
  }
  return { ok: true, dispatch: LIVE_DISPATCH[declaration.name] };
}

export function liveDesktopDispatch(call: GeminiLiveFunctionCall): LiveDispatch | undefined {
  const checked = validateLiveDesktopCall(call);
  return checked.ok ? checked.dispatch : undefined;
}

export function isLiveDesktopCallAllowed(call: GeminiLiveFunctionCall): boolean {
  return liveDesktopDispatch(call) !== undefined;
}

export interface LiveDesktopBrokerStatus {
  available: boolean;
  hostEnabled: boolean;
  hasGoogleKey: boolean;
  model: string;
  activeSessionCount: number;
  activeChatIds: string[];
}

export interface LiveDesktopBrokerBridge {
  status(): Promise<LiveDesktopBrokerStatus>;
  runSession(
    params: {
      sessionId: string;
      chatId: string;
      selectedApps: string[];
      allowDelegation: boolean;
      shareResults: boolean;
      thinkingLevel: GeminiLiveThinkingLevel;
      voiceName?: string;
      systemInstructions?: string;
      functionDeclarations: readonly GeminiLiveFunctionDeclaration[];
    },
    onEvent: (event: GeminiLiveServerEvent) => void,
    signal: AbortSignal,
  ): Promise<{ sessionId: string; reason: string }>;
  sendAudio(sessionId: string, input: { dataBase64: string; mimeType?: string }): Promise<{ accepted: boolean; reason?: string }>;
  sendVideoFrame(
    sessionId: string,
    input: { dataBase64: string; mimeType: string; app: string; bundleId?: string; redacted: boolean; prePostVerified: boolean },
  ): Promise<{ accepted: boolean; reason?: string }>;
  sendToolResponse(
    sessionId: string,
    functionResponses: readonly GeminiLiveFunctionResponse[],
  ): Promise<{ sentIds: string[]; skippedCancelledIds: string[] }>;
  sendClientContent(sessionId: string, input: { text: string; turnComplete?: boolean }): Promise<{ accepted: boolean }>;
  setPaused(
    sessionId: string,
    input: { paused?: boolean; approvalPaused?: boolean; reason?: string },
  ): Promise<{ paused: boolean; approvalPaused: boolean }>;
  stop(sessionId: string, reason?: string): Promise<{ stopped: boolean }>;
}

export const defaultBrokerBridge: LiveDesktopBrokerBridge = {
  async status() {
    if (!isBrokerActive()) {
      return {
        available: false,
        hostEnabled: false,
        hasGoogleKey: false,
        model: GEMINI_LIVE_MODEL,
        activeSessionCount: 0,
        activeChatIds: [],
      };
    }
    return getBrokerClient().call<LiveDesktopBrokerStatus>("geminiLive.status");
  },
  runSession(params, onEvent, signal) {
    return getBrokerClient().call<{ sessionId: string; reason: string }>(
      "geminiLive.session",
      params,
      { signal, onEvent: (ev) => onEvent(ev as GeminiLiveServerEvent) },
    );
  },
  sendAudio(sessionId, input) {
    return getBrokerClient().call("geminiLive.sendAudio", { sessionId, ...input });
  },
  sendVideoFrame(sessionId, input) {
    return getBrokerClient().call("geminiLive.sendVideoFrame", { sessionId, ...input });
  },
  sendToolResponse(sessionId, functionResponses) {
    return getBrokerClient().call("geminiLive.sendToolResponse", { sessionId, functionResponses });
  },
  sendClientContent(sessionId, input) {
    return getBrokerClient().call("geminiLive.sendClientContent", { sessionId, ...input });
  },
  setPaused(sessionId, input) {
    return getBrokerClient().call("geminiLive.setPaused", { sessionId, ...input });
  },
  async stop(sessionId, reason) {
    if (!isBrokerActive()) return { stopped: false };
    return getBrokerClient().call("geminiLive.stop", { sessionId, reason });
  },
};

export type LiveDesktopCapturedFrame =
  | {
      ok: true;
      jpegBase64: string;
      app: string;
      bundleId?: string;
      windowTitle: string;
      /** False when the user is in a different window. Absent when that was not checked for this frame. */
      inFront?: boolean;
      redacted: true;
      prePostVerified: true;
    }
  | { ok: false; pauseReason: string };

export interface LiveDesktopApprovalRequest {
  tool: string;
  title: string;
  fields: { label: string; value: string }[];
  body?: string;
  details?: string;
  expiresAt?: number;
  app: string;
}

export interface LiveDesktopToolExecContext {
  selectedApps: readonly string[];
  signal: AbortSignal;
  canDispatch: () => boolean;
  requestLocalApproval: (req: LiveDesktopApprovalRequest) => Promise<boolean>;
}

export interface LiveDesktopToolExecOutcome {
  ok: boolean;
  issue?: LiveDesktopIssue;
  tabAttempt?: boolean;
  output: string;
  summary: string;
  mutated?: boolean;
  /** Broker-verified tab label for short-lived repetition detection only. */
  tabSwitch?: string;
  isError?: boolean;
  /** The window moved on before any input was sent. Retrying with the returned refs is expected, not a failure. */
  targetChanged?: boolean;
}

export interface LiveDesktopSelectableApp {
  app: string;
  windowCount: number;
  sampleTitle?: string;
}

export type LiveSharingState = "sharing" | "paused" | "reconnecting";

export interface LiveDesktopRuntimeHooks {
  isEnabled: () => boolean;
  getBlockedApps: () => readonly string[];
  listSelectableApps: (chatId: string | null, signal?: AbortSignal) => Promise<LiveDesktopSelectableApp[]>;
  checkCapturePermissions?: () => Promise<string | undefined>;
  captureFreshRedactedFrame: (
    chatId: string,
    selectedApps: readonly string[],
    signal: AbortSignal,
  ) => Promise<LiveDesktopCapturedFrame>;
  reviewAndExecuteTool: (
    chatId: string,
    call: GeminiLiveFunctionCall,
    ctx: LiveDesktopToolExecContext,
  ) => Promise<LiveDesktopToolExecOutcome>;
  /** Aim the next frame at one listed window, or at the user's own window. False when it is not available. */
  aimCapture?: (chatId: string, windowId?: string) => boolean;
  /** The user started a new spoken instruction, which is a new turn for per-turn action limits. */
  onInstruction?: (chatId: string) => void;
  /** Require a visible native indicator before sending even the initial Live setup. */
  beforeConnect?: (chatId: string, signal: AbortSignal) => Promise<void>;
  onSharingState?: (chatId: string, state: LiveSharingState) => void;
  onSessionStarted?: (chatId: string, selectedApps: readonly string[], sessionId: string, signal?: AbortSignal) => void | Promise<void>;
  onSessionEnded?: (chatId: string) => void | Promise<void>;
  onApprovalWaiting?: (chatId: string, waiting: boolean) => void;
  onReleaseInputs?: (chatId: string) => Promise<void> | void;
}

export const unavailableHooks: LiveDesktopRuntimeHooks = {
  isEnabled: () => false,
  getBlockedApps: () => [],
  listSelectableApps: async () => [],
  captureFreshRedactedFrame: async () => ({ ok: false, pauseReason: "unavailable" }),
  reviewAndExecuteTool: async () => ({
    ok: false,
    output: "Computer Use runtime is not ready.",
    summary: "Computer Use unavailable",
    isError: true,
  }),
};

/** Hash the exact, one-use card. The broker separately checks the action and target on retry. */
function hashApprovalPayload(card: Omit<LiveDesktopPendingApproval, "displayedHash">): string {
  const { id, tool, title, app, fields, body, details, createdAt, expiresAt } = card;
  return createHash("sha256").update(JSON.stringify({ id, tool, title, app, fields, body, details, createdAt, expiresAt })).digest("hex");
}

export interface PendingLocalApproval {
  card: LiveDesktopPendingApproval;
  callId: string;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
}

export function buildLiveApprovalCard(req: LiveDesktopApprovalRequest): LiveDesktopPendingApproval {
  // Keep all text and spacing. Direction overrides and invisible characters must be visible to the reviewer.
  const visible = (text: string) => text.replace(INVISIBLE, (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
  const createdAt = Date.now();
  const card = {
    id: `ldapp_${randomUUID()}`,
    tool: req.tool,
    title: visible(req.title),
    fields: req.fields.map((f) => ({ label: visible(f.label), value: visible(f.value) })),
    ...(req.body !== undefined ? { body: visible(req.body) } : {}),
    ...(req.details !== undefined ? { details: visible(req.details) } : {}),
    app: visible(req.app),
    createdAt,
    expiresAt: Math.min(req.expiresAt ?? Infinity, createdAt + 120_000),
  };
  return { ...card, displayedHash: hashApprovalPayload(card) };
}

export function resolveLivePendingApproval(
  pending: PendingLocalApproval | null | undefined,
  input: { approvalId: string; decision: "approve" | "deny"; displayedHash: string; via: "click" | "local-voice" },
): boolean {
  if (!pending || pending.card.id !== input.approvalId) {
    throw new Error("This Live Desktop approval request is no longer active.");
  }
  if (input.via !== "click" && input.via !== "local-voice") {
    throw new Error("Live Desktop approvals can only be decided locally by click or local voice.");
  }
  if (input.decision === "approve" && !(pending.card.expiresAt > Date.now())) {
    throw new Error("This Live Desktop approval request has expired.");
  }
  if (input.decision === "approve" && (input.displayedHash !== pending.card.displayedHash ||
      input.displayedHash !== hashApprovalPayload(pending.card))) {
    throw new Error("Approval details changed. Review the current request before approving.");
  }
  clearTimeout(pending.timer);
  const approved = input.decision === "approve";
  pending.resolve(approved);
  return approved;
}

export function buildLiveDesktopSnapshot(
  chatId: string,
  active?: {
    chatId: string;
    sessionId: string;
    mediaGeneration: number;
    phase: LiveDesktopPhase;
    hasFrames: boolean;
    selectedApps: readonly string[];
    paused: boolean;
    approvalPaused: boolean;
    stalled?: LiveDesktopStall;
    historyId?: string;
    lastActivity?: LiveDesktopActivity;
    videoPausedReason?: string;
    videoSharingApp?: string;
    videoFramesSent?: number;
    thinkingLevel: GeminiLiveThinkingLevel;
    pendingApproval: PendingLocalApproval | null;
    error?: string;
    startedAt: number;
  },
): LiveDesktopStateSnapshot {
  if (!active) {
    return {
      chatId, sessionId: null, mediaGeneration: 0, phase: "idle", model: GEMINI_LIVE_MODEL,
      selectedApps: [], paused: false, approvalPaused: false, thinkingLevel: DEFAULT_GEMINI_LIVE_THINKING_LEVEL, pendingApproval: null,
    };
  }
  return {
    chatId: active.chatId, sessionId: active.sessionId, mediaGeneration: active.mediaGeneration,
    ...(active.historyId ? { historyId: active.historyId } : {}),
    ...(active.lastActivity ? { lastActivity: { ...active.lastActivity } } : {}),
    phase: active.phase === "live" && !active.hasFrames ? "connecting" : active.phase,
    model: GEMINI_LIVE_MODEL, selectedApps: [...active.selectedApps],
    paused: active.paused, approvalPaused: active.approvalPaused,
    ...(active.stalled ? { stalled: active.stalled } : {}),
    ...(active.videoPausedReason ? { videoPausedReason: active.videoPausedReason } : {}),
    ...(active.videoSharingApp ? { videoSharingApp: active.videoSharingApp } : {}),
    ...(active.videoFramesSent ? { videoFramesSent: active.videoFramesSent } : {}),
    thinkingLevel: active.thinkingLevel,
    pendingApproval: active.pendingApproval ? structuredClone(active.pendingApproval.card) : null,
    ...(active.error ? { error: active.error } : {}),
    startedAt: active.startedAt,
  };
}

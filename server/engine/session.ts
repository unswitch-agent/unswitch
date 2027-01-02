import { isDeepStrictEqual } from "node:util";
import { alertForChat } from "../alerts/index.ts";
import { prepareDelivery, finishDelivery } from "../jobs/delivery.ts";
import { observeProviderChanges } from "../triggers/evaluator.ts";
import { wasmAssembleAuthorization, wasmCurrentAuthorization, type AuthorizationFacts, type AuthorizationSnapshot } from "../security/policy-kernel.mjs";
import { message as runtimeMessage, translator, type RuntimeMessageKey } from "../../shared/messages.ts";
import { browserToolPolicy, isBrowserPageAction, type BrowserSessionGrant } from "../../shared/browser-navigation.ts";
import { changeBrowserChatTyping, validBrowserDecision } from "../store/browser-sites.ts";
import { isLocalOnlyProvider } from "../core/providers.ts";
import { LIVE_DELEGATE_MODEL } from "../desktop/live-models.ts";
import type { LivePromptListener } from "../desktop/live-agent-bridge.ts";
import { desktopModelConsent, hasDesktopFullControlConsent } from "../connectors/health-consent.ts";
import { composioDisclosureBinding, isComposioDisclosureTrusted } from "../connectors/composio/policy.ts";
import { connectionIsOff, connectionPolicyBinding } from "../connectors/connection-permissions.ts";
import { directAuthorization } from "../connectors/direct/authorization.ts";
import { commitPermission, PermissionSaveError } from "../store/permission-commit.ts";
import { SAVED_FILES } from "../files/saved-scope.ts";
import type { PageContext } from "../../shared/chat-about.ts";
import type { SavedSkill, SkillRun } from "../../shared/saved-skills.ts";
import { skillBlock } from "../saved-skills/prompt.ts";
import { noteSkillUse, runOf, skillById, skillToRun } from "../saved-skills/store.ts";
import { reviewedFolder } from "../files/grants.ts";
import { isMemoryExpired } from "../memory/store.ts";
import { permissionRevision, whileWaiting } from "../security/permission-revision.ts";
import { bindChatProject, effectiveChatModel, modelSelectionKey, chatModelSources, incompleteChatEvidence, modelTransferDecision } from "../disclosure/model-transfer.ts";
import { withProviderDispatch, getBrokerClient, trackTaskRefusal } from "../broker/client.ts";
import type { Exposure } from "../../shared/disclosure.ts";
import { createHash } from "node:crypto";
import { recordDesktopStepTiming } from "../desktop/telemetry.ts";
import { STALE_TOOL_IMAGE_NOTE } from "./compaction.ts";
import { hostedBrowserModel } from "./browser-model.ts";
import { DEFAULT_READ_CHARS } from "../core/read-budget.ts";
import { onlineOcrForRun } from "./online-ocr.ts";
import { assessDisclosure, applyDisclosureReview, type StagedWebReview } from "../disclosure/policy.ts";
import { resolveSingleUntrustedTarget, restrictDisclosureTrust } from "../disclosure/targets.ts";
import { type CredentialPlace, locateCredential } from "../disclosure/credential-place.ts";
import { credentialFinding, deterministicDisclosureCheck, extractHighSignalTokens, isJwtOnlyUrlFinding } from "../disclosure/precheck.ts";
import {
  modelDisclosureBinding,
  modelDisclosureRules,
  modelCategoriesForSource,
  setModelDisclosureCategories,
  setModelDisclosureSensitive,
} from "../store/model-context.ts";
import { isMcpDisclosureTrusted, parseMcpTargetCredential } from "../connectors/mcp.ts";
import { changeAccess, commitConsent, disclosureTrusted, type ConsentEvidence } from "./remember.ts";
import { offerRefusedPermission, offerSchedulePermission } from "../schedules/consent.ts";
import { permissionAccountName } from "../connectors/unconfirmed-reads.ts";
import { extractUrlsFromText } from "../security/prompt-urls.ts";
import { unwrapUntrustedForDisplay } from "../security/untrusted-text.ts";
import { isScheduledRun, runConnections, setScheduledReadChoice, scheduledAccessSignal, scheduledAccessBinding, canScheduleTool, canScheduleConnector } from "../schedules/connectors.ts";
import { todayAccessBinding, todayCall, todayConnector } from "../today/access.ts";
import { validNotePath } from "../../shared/today-source.ts";
import { beginTodayAction, liveTodayScope, settleTodayAction } from "../today/store.ts";
import { recordTodaySource } from "../today/sources.ts";
import type { ScheduleStop } from "../../shared/types/schedules.ts";
import { resolveCardConsent } from "../security/card-consent.ts";
import { isLookupDisclosurePlugin, canAllowBrowserChatTyping, canRememberBrowserResources, DISCLOSURE_TRUST_OWNERS, type RememberOffer } from "../../shared/consent-registry.ts";
import { isBuiltInConnector, ownsWebPermission } from "../../shared/types.ts";
import { hasOnlyReadControls } from "../connectors/access.ts";
import { planAccountReads, saveAccountConsent, type ReadReview } from "../connectors/read-policy.ts";
import { jsonDetails, reviewJson } from "../../shared/review-json.ts";
import { buildReadDisclosure, reviewLabel, showInvisible } from "../connectors/review-card.ts";
import { formatDuration } from "../../shared/format.ts";
import type {
  ActivityPart,
  ApprovalPart,
  Chat,
  ChatMessage,
  ConnectPart,
  Connection,
  DecisionBody,
  DisclosureTrustTarget,
  Memory,
  MemoryPart,
  ModelInfo,
  ModelDisclosureCategory,
  ModelDisclosureScope,
  Part,
  SourceId,
  TextPart,
  ThinkingPart,
} from "../../shared/types.ts";
import { extensionEnrollment, getPlugin, hasActiveExtension, lookupDisclosureGranted, notifyPluginsToolStart, notifyPluginsUserPromptWaiting } from "../core/plugins.ts";
import type { ApprovalRequest, ConnectorTransfer, DesktopCommitApprovalInput, ReadDisclosureRequest, InspectedResponse, Review, ToolContext, ToolImageBlock, ToolOutcome, ToolSpec } from "../core/tools.ts";
import { clearReviewPayload, emit, findChat, generation, isResetting, newId, save, saveSoon, touchChat, user, type UserState } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { noteAppendSpec, type NoteAppend } from "../docks/note-append.ts";

/** Preserve live permission getters and their enumerability for connector option spreads. */
function withReviewedTarget(ctx: ToolContext, target: string): ToolContext {
  return Object.defineProperties({ reviewedTarget: target }, Object.getOwnPropertyDescriptors(ctx)) as ToolContext;
}

function formatDisclosureCategories(categories: readonly ModelDisclosureCategory[], locale: string): string {
  const t = translator(locale);
  return new Intl.ListFormat(locale).format(categories.map(c => t(`disclosure.category.${c}`)));
}

function formatPrivateSources(sources: ReadonlySet<string>, locale: string): string {
  const names: Record<string, RuntimeMessageKey> = {
    memory: "disclosure.source.memory",
    personalization: "disclosure.source.personalization",
    "local-files": "disclosure.source.local-files",
    notes: "disclosure.source.notes",
    canvas: "disclosure.source.canvas",
    attachment: "disclosure.source.attachment",
    read_chat_file: "disclosure.source.attachment",
    search_tool_output: "disclosure.source.search_tool_output",
    search_chats: "disclosure.source.search_chats",
    search_saved_files: "disclosure.source.search_saved_files",
    composio: "disclosure.source.composio",
    connector_catalog: "disclosure.source.composio",
    "older-chat": "disclosure.source.older-chat",
    "scheduled-task": "disclosure.source.scheduled-task",
    project: "disclosure.source.project",
    "connected-tools": "disclosure.source.connected-tools",
    desktop: "disclosure.source.desktop",
    browser: "disclosure.source.browser",
  };
  const labels: string[] = [];
  for (const raw of sources) {
    const key = raw.trim();
    if (!key) continue;
    const mapped = Object.hasOwn(names, key) ? names[key] : undefined;
    const label = mapped ? runtimeMessage(locale, mapped) : key.startsWith("mcp:") ? key.slice(4) : key;
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.join(", ");
}

interface Waiter {
  card: ApprovalPart | ConnectPart;
  reserved?: boolean;
  resolve: (decision: DecisionBody | null) => void;
}

export interface SystemPromptSection { text: string; source?: "profile" | "connected-tools" | "memory" | "personalization" | "project" }
export interface ModelPromptPart { text: string; tool?: string; historyRole?: "assistant" | "user"; sectionSource?: SystemPromptSection["source"] }

export interface ToolResultInfo {
  newBrowserSessionActive?: ToolOutcome["newBrowserSessionActive"];
  modelCallId?: string;
  httpResponse?: InspectedResponse;
  isError: boolean;
  localRefusal?: boolean;
  text: string;
  paged?: boolean;
  images?: ToolImageBlock[];
  didReadPrivate?: boolean;
  details?: { summary?: string; artifactId?: string; memoryId?: string; suggestionId?: string; notePaths?: string[]; dockId?: string; skillReview?: true; tileId?: ToolOutcome["tileId"]; panel?: ToolOutcome["panel"]; links?: ToolOutcome["links"]; unsent?: ToolOutcome["unsent"] };
  durationMs?: number;
}

export function modelResultContent(result: ToolResultInfo) {
  return [{ type: "text" as const, text: result.text },
    ...(result.images ?? []).map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType }))];
}

const MAX_PRIVATE_IDENTIFIERS = 4096;

/** A turn that has already put this many review or connect cards in front of the person shows no more. */
const MAX_CARDS_PER_TURN = 25;
/** Cap persisted activity parts per message so nested guest/tool loops cannot bloat state.json. */
const MAX_ACTIVITY_PARTS_PER_MESSAGE = 128;
/** Cap persisted thinking parts and characters per block so long reasoning runs cannot bloat state.json. */
const MAX_THINKING_PARTS_PER_MESSAGE = 40;
const MAX_THINKING_CHARS = 12_000;

/** Neutralizes whitespace-delimited `@` mentions the same way Claude Code prompt replay does. */
export function claudeCliText(text: string): string {
  return text.replace(/(^|\s)@/gu, "$1\u200b@\u200b");
}

function summarizeTraceArgs(value: unknown, depth = 0, keyName?: string): unknown {
  if (depth > 6) return "[truncated]";
  if (typeof value === "string") {
    const bodyField = keyName === "body" || keyName === "bodyBase64" || keyName === "content" || keyName === "data";
    const limit = bodyField ? 512 : 1024;
    if (value.length > limit) {
      return {
        _truncated: true,
        bytes: Buffer.byteLength(value, "utf8"),
        sha256: createHash("sha256").update(value).digest("hex").slice(0, 16),
        preview: value.slice(0, 128),
      };
    }
    return value;
  }
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const items = value.slice(0, 32).map((item) => summarizeTraceArgs(item, depth + 1));
    if (value.length > 32) items.push(`[+${value.length - 32} more]`);
    return items;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries.slice(0, 64)) {
    out[k] = summarizeTraceArgs(v, depth + 1, k);
  }
  if (entries.length > 64) out._omittedKeys = entries.length - 64;
  return out;
}

export function toolReadsPrivateData(spec: ToolSpec | undefined, _toolName?: string): boolean {
  return spec?.readsPrivateData ?? true;
}

function toolReadsUntrustedExternal(spec: ToolSpec | undefined, _toolName: string, args: unknown): boolean {
  if (spec?.readsUntrustedExternal !== undefined) {
    return typeof spec.readsUntrustedExternal === "function"
      ? spec.readsUntrustedExternal(args)
      : spec.readsUntrustedExternal;
  }
  return Boolean(spec?.live && spec?.readsPrivateData !== false);
}

export type RunPhaseKind = "starting" | "loading-tools" | "waiting-for-model" | "running-tool";

export interface RunPhaseSnapshot {
  kind: RunPhaseKind;
  label?: string;
  startedAt: number;
  stepsCompleted: number;
  activeToolLabel?: string;
}

const MAX_CHAT_DESKTOP_RECEIPT_CACHE = 128;

/**
 * In-memory per-chat desktop tool result receipts bound strictly to the active Full Control grant UUID.
 * Allows multi-turn Voice Mode & chat conversations with the same approved model and live grant to
 * continue without re-prompting "Send this private context? (Desktop)" on Turn 2+, while failing closed
 * immediately on model switches, grant revocation, non-desktop sources, or tampered history.
 */
const chatDesktopGrantReceipts = new Map<
  string,
  {
    grant: string;
    results: Map<string, { digest: string; grant: string }>;
    incompleteSoleGrant: boolean;
  }
>();

export interface RunSessionOptions {
  /** Optional server-owned reply adapter, never accepted from the browser or model. */
  deliverReply?: (session: RunSession) => Promise<void>;
  /** Only the local coordinator may start an isolated Today run. */
  todayStart?: boolean;
  approvedUrls?: string[];
  requestText?: string;
  unattended?: boolean;
  /** This turn answers something typed after a task's own request, so it is a chat message and not the task. */
  followUp?: boolean;
  attachmentEvidence?: { text?: string; opaque: boolean };
  /** Text written by a card from another conversation, from `cardExcerpt`. */
  cardEvidence?: { text: string; opaque: boolean };
  /** What was open on the page the message was written on. The app looked it up by itself. */
  page?: PageContext;
  /** The skill the person picked for this message, as it was looked up when it went out. */
  skill?: SavedSkill;
  /** True when the caller is about to extract current-turn PDF attachments asynchronously before the turn runs. */
  deferredAttachments?: boolean;
  /** Server-internal prompt content override (used by voice barge-in redirection to pass completed-step context while displaying clean spoken text). */
  promptContentOverride?: string;
  /** Optional server-internal callback fired when this run pauses/resumes on any approval or connect card (used by Live Desktop delegation). */
  onPromptWaiting?: LivePromptListener;
  /** The app started this by itself. The chat keeps its place in the list unless the person was asked something. */
  quiet?: boolean;
  /** Server-owned proposal, with no user intent or prior conversation in the delegated model input. */
  liveDelegation?: { task: string };
  /** Strictly narrowing isolation for untrusted external triggers (e.g., Telebee inbound). Can only remove tools and ambient context. */
  restrictedExternal?: {
    onlyTools: readonly ToolSpec[];
    maxToolCalls: number;
    notice: string;
  };
}

/**
 * One piece of work in one chat. It owns what the person sees (the assistant message and its
 * parts) and the trusted checks every tool call goes through: is the app connected, and does
 * this action need the person's review. Both engines (Pi's agent loop and the Claude Code
 * bridge) drive tools through this class, so neither can skip those checks.
 */
export class RunSession {
  toolCatalog?: import("./tool-catalog.ts").ToolCatalog;
  /** Follows the context window of the model answering this turn. */
  maxReadChars = DEFAULT_READ_CHARS;

  get modelSpecs(): ReadonlyMap<string, ToolSpec> {
    const catalog = this.toolCatalog;
    return catalog ? new Map([...this.specs].filter(([name]) => catalog.visible(name))) : this.specs;
  }

  readonly state: UserState;
  readonly list: ChatMessage[];
  readonly ctx: ToolContext;
  readonly specs: Map<string, ToolSpec>;
  private readonly adapterCalls = new Map<string, ToolSpec>();
  readonly unattended: boolean;
  readonly externalChat: boolean;
  readonly restrictedExternal?: RunSessionOptions["restrictedExternal"];
  private restrictedToolCalls = 0;
  readonly liveDelegation?: { task: string };
  readonly scheduled: boolean;
  private readonly taskId?: string;
  private readonly task?: UserState["schedules"][number];
  private readonly taskRevision?: number;
  stoppedFor?: ScheduleStop;
  current: ChatMessage;
  stopped = false;
  stopError?: ChatMessage["error"];
  private readonly stopController = new AbortController();
  private phase: { kind: RunPhaseKind; label?: string; startedAt: number } = { kind: "starting", startedAt: Date.now() };
  queuedSteers = 0;
  /** Where the private data this chat has read came from. Kept on the chat, so it outlives the turn. */
  readonly privateSources: Set<string>;
  private readonly readNotePaths = new Set<string>();
  private readonly modelMetadataSources: Set<string>;
  /** True once this chat has taken in outside content. Kept on the chat too, so a later turn cannot distil it into memory unreviewed. */
  externalUntrustedRead: boolean;

  private userText = "";
  private userUrls: string[] = [];
  private cardsShown = 0;
  private exposureRevision = 0;
  private promptSourceEvents = 0;
  private pendingPrivateReads = 0;
  private recentPrivateResult?: string;
  // A result identifier may return to its originating account in an ordinary read.
  // Configured account metadata may belong to one or more of the user's own accounts (e.g., the same email
  // connected in Gmail and Google Calendar); global metadata (`null`) and cross-source private tokens have no exemption.
  private metadataTokens = new Map<string, Set<string> | null>();
  private privateTokens = new Map<string, Set<string> | null>();
  private connectedAccountIds = new Set<string>();
  private systemSections: readonly SystemPromptSection[] = [];
  /** Every skill this run follows, in the version it started with. */
  private skillRuns = new Map<string, SkillRun>();
  private turnContextBlocks = new Map<string, readonly SystemPromptSection[]>();
  private turnContextSectionSources = new Map<string, SystemPromptSection["source"]>();
  private resultOwners = new Map<string, string[] | null>();
  private resultSelfTokens = new Map<string, Set<string>>();
  private assistantMessageModels = new Map<string, string>();
  private sentTurnMessages = new Map<string, string>();
  private desktopResults = new Map<string, { digest: string; grant: string }>();
  private usedDesktopGrant?: string;
  /** Where the latest model request held text that looks like a credential. */
  credentialPlace?: CredentialPlace;
  private reviewedModelEnvelope?: string;
  private incompleteDesktopGrant?: string;
  private evidenceOverflow = false;
  private incompletePrivateEvidence = false;
  private dispatchedIds = new Set<string>();
  private reviewInProgress = new Set<string>();
  private readonly signedReviewIds = new Set<string>();
  private callBindings = new Map<string, { snapshot: AuthorizationSnapshot; browserGrant?: BrowserSessionGrant; digest: string; expires: number; folder?: ApprovalRequest["folderPermission"]; egressPermit?: string; provenance?: string; accounts?: string; action?: string; target?: string; policy: string; localOnly?: boolean; checkDisclosure?: () => void; directEffect?: Review["directEffect"] }>();
  private reviewQueue: Promise<unknown> = Promise.resolve();
  private waiters = new Map<string, Waiter>();
  private activities = new Map<string, { message: ChatMessage; part: ActivityPart; persisted: boolean }>();
  private textPart: TextPart | null = null;
  private thinkingPart: ThinkingPart | null = null;
  private thinkingStartedAt = 0;
  private stopHandlers: (() => void)[] = [];
  private readonly projectCurrent: () => boolean;
  private boundModelSelection: string;
  private readonly startGeneration: number;
  private readonly existedInStore: boolean;
  private readonly historyRevision: number;
  private readonly todayRunId?: string;
  private readonly initialTodayAccess?: string;
  private readonly constructed: boolean = false;
  private promptMemories: { note: Memory; revision: number }[] = [];
  private userWaitMs = 0;
  private userWaitListeners = new Set<(waiting: boolean) => void>();
  private readonly onPromptWaiting?: LivePromptListener;
  private readonly quiet: boolean;

  get info(): ModelInfo { return this.activeModel; }

  get totalUserWaitMs(): number {
    return this.userWaitMs;
  }

  onUserWait(listener: (waiting: boolean) => void): () => void {
    this.userWaitListeners.add(listener);
    if (this.waiters.size > 0) listener(true);
    return () => {
      this.userWaitListeners.delete(listener);
    };
  }

  constructor(
    readonly userId: string,
    readonly chat: Chat,
    private activeModel: ModelInfo,
    specs: ToolSpec[],
    options: RunSessionOptions = {},
  ) {
    this.projectCurrent = bindChatProject(chat);
    this.startGeneration = generation(userId);
    this.state = user(userId);
    this.todayRunId = chat.todayRunId;
    const todayScope = this.todayRunId && liveTodayScope(this.state, chat);
    if (todayScope) this.initialTodayAccess = todayAccessBinding(this.state, todayScope);
    this.boundModelSelection = this.selectedModelKey();
    this.existedInStore = Boolean(findChat(this.state, chat.id));
    this.list = this.state.messages[chat.id] ??= [];
    this.historyRevision = permissionRevision(this.list);
    this.specs = new Map(specs.map((s) => [s.name, s]));
    this.externalChat = Boolean(options.deliverReply);
    this.restrictedExternal = options.restrictedExternal;
    this.liveDelegation = options.liveDelegation;
    if (this.liveDelegation && this.modelDestination !== modelSelectionKey(LIVE_DELEGATE_MODEL)) {
      throw new Error("The Live delegation model changed.");
    }
    this.unattended = options.unattended === true;
    this.scheduled = isScheduledRun(chat, this.unattended, options.followUp);
    this.taskId = chat.scheduledTaskId;
    if (this.scheduled && this.taskId && !this.todayRunId) {
      this.task = this.state.schedules.find(task => task.id === this.taskId);
      if (this.task) this.taskRevision = permissionRevision(this.task);
    }
    this.onPromptWaiting = options.onPromptWaiting;
    this.quiet = options.quiet === true;
    this.privateSources = new Set(chat.privateSources ?? []);
    this.modelMetadataSources = new Set(chat.modelMetadataSources ?? []);
    const retained = this.state.disclosureEvidence?.[chat.id];
    this.incompletePrivateEvidence = incompleteChatEvidence(this.state, chat);
    if (retained) {
      this.privateTokens = new Map(retained.tokens.map(([token, owner]) => [
        token,
        owner === null ? null : Array.isArray(owner) ? (owner.length ? new Set(owner) : null) : new Set([owner]),
      ]));
      this.resultOwners = new Map(retained.results.map(([receipt, owner]) => [
        receipt,
        owner === null ? null : Array.isArray(owner) ? (owner.length ? [...owner] : null) : [owner],
      ]));
      this.resultSelfTokens = new Map((retained.resultSelfTokens ?? []).map(([receipt, tokens]) => [receipt, new Set(tokens)]));
      this.assistantMessageModels = new Map(retained.assistantMessages ?? []);
      this.evidenceOverflow = retained.overflow;
    } else if (this.privateSources.size || chat.privateSources === undefined) {
      // Older transcripts have no verified account receipts. Recover retained identifiers conservatively.
      for (const message of this.state.transcripts[chat.id] ?? []) {
        const item = message as { role?: string; content?: { type?: string; text?: string }[] };
        if (item?.role === "toolResult" && Array.isArray(item.content))
          for (const block of item.content) if (block?.type === "text" && typeof block.text === "string") this.recordTokens(block.text);
      }
      for (const message of this.list) {
        if (message.role !== "assistant") continue;
        if (message.text) this.recordTokens(message.text);
        for (const part of message.parts ?? []) {
          if (part.type === "text") this.recordTokens(part.text);
          if (part.type === "thinking") this.recordTokens(part.text);
          if (part.type === "activity" && part.trace?.result) this.recordTokens(part.trace.result);
        }
      }
    }
    this.externalUntrustedRead = chat.untrustedContentRead === true;
    if (chat.privateSources === undefined) {
      const hasHistory = Boolean(this.state.transcripts[chat.id]?.length || this.list.some((m) => m.role === "assistant"));
      chat.privateSources = [];
      if (hasHistory) this.recordPromptSource("older-chat", true);
    }
    // A fresh conversation can later acquire private source labels without adding an identifier.
    if (!retained && !chatModelSources(chat).length) this.persistEvidence();
    if (options.cardEvidence) this.recordPromptSource(SAVED_FILES, true, options.cardEvidence.text, options.cardEvidence.opaque);
    if (options.page) this.recordPage(options.page);
    if (options.attachmentEvidence) {
      this.recordPromptSource("attachment", true, options.attachmentEvidence.text, options.attachmentEvidence.opaque);
    } else if (options.deferredAttachments) {
      const priorHadAttachments = this.list.slice(0, -1).some((m) => m.attachments?.length);
      this.recordPromptSource("attachment", true, undefined, priorHadAttachments && !retained);
    } else if (this.list.some((m) => m.attachments?.length)) {
      this.recordPromptSource("attachment", true, undefined, !retained);
    }
    if (this.liveDelegation) this.recordPromptSource("desktop", true, this.liveDelegation.task);
    else if (options.approvedUrls !== undefined) this.userUrls = [...options.approvedUrls];
    else if (options.requestText) this.recordUserRequest(options.requestText);
    const activeDesktopGrant = this.desktopGrant();
    const cachedDesktop = chatDesktopGrantReceipts.get(chat.id);
    if (activeDesktopGrant && cachedDesktop && cachedDesktop.grant === activeDesktopGrant) {
      this.desktopResults = new Map(cachedDesktop.results);
      if (this.incompletePrivateEvidence && cachedDesktop.incompleteSoleGrant) {
        this.incompleteDesktopGrant = activeDesktopGrant;
      }
    } else if (cachedDesktop && cachedDesktop.grant !== activeDesktopGrant) {
      chatDesktopGrantReceipts.delete(chat.id);
    }
    const state = this.state;
    const ctxBase = {
      runIdentity: {},
      liveDelegation: Boolean(this.liveDelegation),
      onlineOcr: this.scheduled || this.unattended || this.liveDelegation ? undefined : onlineOcrForRun(this, (review, signal) => {
        const result = this.reviewQueue.then(async () => {
          if (signal.aborted || !this.isLive()) return false;
          const blocked = await this.ask(newId("ocr"), { name: "online_ocr", app: "model-provider" }, {}, review, signal, undefined, undefined, "images");
          return blocked === null;
        });
        this.reviewQueue = result.catch(() => false);
        return result;
      }),
      userId,
      chatId: chat.id,
      chatTitle: chat.title,
      projectId: chat.projectId,
      loadSkill: this.externalChat || chat.externalOrigin || this.liveDelegation || this.unattended || this.scheduled || chat.todayRunId ? undefined : (id: string) => {
        const skill = skillById(state, id);
        if (skill) this.recordSkill(skill);
        return skill;
      },
      recordPrivate: (source: string, evidence?: string) => {
        this.recordPromptSource(source, false, evidence);
      },
      appendToNote: this.scheduled || this.unattended || this.liveDelegation ? undefined : async (note: NoteAppend, signal?: AbortSignal) => {
        const notesWrite = this.specs.get("notes_write");
        if (!notesWrite) return { isError: true, text: "Notes cannot be changed from this conversation." };
        return this.callAdapter(noteAppendSpec(notesWrite, note.source), { path: note.path, content: note.content, mode: "append" }, signal ?? this.stopSignal);
      },
    };
    Object.defineProperties(ctxBase, {
      model: { enumerable: true, get: () => ({ provider: this.info.provider, id: this.info.id }) },
      maxReadChars: { enumerable: true, get: () => this.maxReadChars },
      // Looked up each time it is read, so pausing memory mid-answer takes effect on the next step.
      memoryAllowed: { enumerable: true, get: () => !this.liveDelegation && state.settings.memoryEnabled && !chat.memoryPaused && this.allowsScheduledConnector("memory") },
      privateDataRead: { enumerable: true, get: () => this.privateDataRead },
      externalUntrustedRead: { enumerable: true, get: () => this.externalUntrustedRead },
      privateSources: { enumerable: true, get: () => this.privateSources },
      readNotePaths: { enumerable: true, get: () => this.readNotePaths },
      userRequestText: { enumerable: true, get: () => this.userText },
      userPromptUrls: { enumerable: true, get: () => this.userUrls },
      scheduled: { enumerable: true, get: () => this.scheduled },
    });
    this.ctx = ctxBase as ToolContext;
    this.current = this.newMessage();
    if (options.skill) this.recordSkill(options.skill);
    if (this.liveDelegation) this.current.liveDelegation = this.liveDelegation;
    this.constructed = true;
  }

  /** Settles the model before anything is sent. Only a route this turn pinned itself also becomes the chat's reviewed choice. */
  useRoute(model: ModelInfo, pinned: boolean): void {
    this.activeModel = model;
    this.current.model = model;
    if (pinned) this.boundModelSelection = modelSelectionKey(model);
  }

  /** True once this chat has read private data: outbound requests are reviewed from then on. */
  get privateDataRead(): boolean {
    return this.privateSources.size > 0;
  }

  /** High-signal private tokens observed during this turn (account emails, IDs, etc.). */
  get trackedPrivateTokens(): string[] {
    return this.tokensOutsideAccounts();
  }

  private tokensOutsideAccount(readOwner?: string): string[] {
    return this.tokensOutsideAccounts(readOwner ? [readOwner] : undefined);
  }

  private tokensOutsideAccounts(readOwners?: readonly string[]): string[] {
    const tokens: string[] = [];
    const covered = (owners: Set<string> | null | undefined) =>
      Boolean(readOwners?.length && owners && readOwners.some(ro => owners.has(ro)));
    for (const [token, owners] of this.metadataTokens) {
      if (!covered(owners)) tokens.push(token);
    }
    for (const [token, owners] of this.privateTokens) {
      if (!covered(owners)) tokens.push(token);
    }
    return tokens;
  }

  /** Records where a call's private data comes from, on the chat itself so later turns still know. */
  private sourcesFor(spec: ToolSpec, toolName: string, args: unknown): string[] {
    try { return [...new Set(spec.sources?.(args ?? {}, this.ctx) ?? [spec.app ?? toolName])]; }
    catch { return [spec.app ?? toolName]; }
  }

  private notePrivateSources(spec: ToolSpec, toolName: string, args: unknown): void {
    const sources = this.sourcesFor(spec, toolName, args);
    let added = false;
    for (const source of sources) {
      if (!source || this.privateSources.has(source)) continue;
      this.privateSources.add(source);
      added = true;
    }
    if (!added) return;
    this.chat.privateSources = [...this.privateSources];
    if (this.isLive()) save();
  }

  private syncDesktopGrantReceiptCache(grant: string | undefined): void {
    if (!grant) {
      chatDesktopGrantReceipts.delete(this.chatId);
      return;
    }
    const existing = chatDesktopGrantReceipts.get(this.chatId);
    if (existing && existing.grant === grant) {
      existing.results = new Map(this.desktopResults);
      existing.incompleteSoleGrant = Boolean(this.incompletePrivateEvidence && this.incompleteDesktopGrant === grant);
      return;
    }
    if (!chatDesktopGrantReceipts.has(this.chatId) && chatDesktopGrantReceipts.size >= MAX_CHAT_DESKTOP_RECEIPT_CACHE) {
      const oldest = chatDesktopGrantReceipts.keys().next().value;
      if (oldest !== undefined) chatDesktopGrantReceipts.delete(oldest);
    }
    chatDesktopGrantReceipts.set(this.chatId, {
      grant,
      results: new Map(this.desktopResults),
      incompleteSoleGrant: Boolean(this.incompletePrivateEvidence && this.incompleteDesktopGrant === grant),
    });
  }

  private markIncompleteEvidence(desktopGrant?: string): void {
    const soleGrant = this.incompletePrivateEvidence && this.incompleteDesktopGrant !== desktopGrant ? undefined : desktopGrant;
    if (this.incompletePrivateEvidence && this.incompleteDesktopGrant === soleGrant) return;
    this.incompleteDesktopGrant = soleGrant;
    this.incompletePrivateEvidence = true;
    this.exposureRevision++;
    this.persistEvidence();
    const cached = chatDesktopGrantReceipts.get(this.chatId);
    if (cached) {
      cached.incompleteSoleGrant = Boolean(soleGrant && cached.grant === soleGrant);
    }
  }

  private appendPrivateEvidence(text?: string, opaqueBinary = false, owner?: string | readonly string[], desktopGrant?: string): void {
    if (opaqueBinary) this.markIncompleteEvidence(desktopGrant);
    if (!text) return;
    this.recordTokens(text, owner);
    this.persistEvidence();
    const combined = this.recentPrivateResult ? this.recentPrivateResult + "\n" + text : text;
    if (Buffer.byteLength(combined) <= 2048) {
      this.recentPrivateResult = combined;
      return;
    }
    // Keep a bounded sliding tail (<= 2048 UTF-8 bytes) so the local reviewer remains usable across large reads.
    let slice = combined.slice(-2048);
    while (Buffer.byteLength(slice) > 2048) slice = slice.slice(Math.ceil((Buffer.byteLength(slice) - 2048) / 2));
    this.recentPrivateResult = slice;
  }

  recordSystemSections(sections: readonly SystemPromptSection[]) {
    this.systemSections = sections;
  }

  historyCurrent(): boolean {
    return this.historyRevision === permissionRevision(this.list);
  }

  assertHistoryCurrent(): void {
    if (!this.historyCurrent()) {
      throw new Error(runtimeMessage(this.state.settings.locale, "chat.changed"));
    }
  }

  recordPromptMemories(notes: Memory[]): void {
    this.promptMemories = notes.map(note => ({ note, revision: permissionRevision(note) }));
    if (notes.length) this.recordPromptSource("memory", false, notes.map(note => note.text).join("\n"));
  }

  private promptCurrent(): boolean {
    if (!this.todayCurrent() || !this.taskCurrent()) return false;
    return this.historyCurrent() && (!this.promptMemories.length || (
      this.state.settings.memoryEnabled && !this.chat.memoryPaused && this.allowsScheduledConnector("memory") &&
      this.promptMemories.every(({ note, revision }) => revision === permissionRevision(note) &&
        !note.outdated && !isMemoryExpired(note) && this.state.memories.includes(note))
    ));
  }

  recordTurnContext(text: string, sections: readonly SystemPromptSection[]) {
    if (!text) return;
    this.turnContextBlocks.set(text, sections);
    for (const s of sections) {
      this.turnContextSectionSources.set(s.text, s.source);
      this.turnContextSectionSources.set(claudeCliText(s.text), s.source);
    }
  }

  recordConnectedAccountId(accountId: string): void {
    for (const token of extractHighSignalTokens(accountId, 16)) this.connectedAccountIds.add(token);
  }

  /** Records an exact assistant message emitted by the selected model in this chat for replay on subsequent steps/turns. */
  recordModelAssistantMessage(message: unknown): void {
    if (this.unattended || this.assistantMessageModels.size >= MAX_PRIVATE_IDENTIFIERS) return;
    const digest = this.callDigest("assistant", message);
    if (this.assistantMessageModels.get(digest) === this.modelDestination) return;
    this.assistantMessageModels.set(digest, this.modelDestination);
    this.persistEvidence();
  }

  /** Records exact assistant or user history prose exchanged with the selected model in this chat. */
  recordModelHistoryText(role: "assistant" | "user", text: string): void {
    const trimmed = text.trim();
    if (!trimmed || this.unattended || this.assistantMessageModels.size >= MAX_PRIVATE_IDENTIFIERS) return;
    let changed = false;
    for (const variant of new Set([trimmed, claudeCliText(trimmed)])) {
      const digest = this.callDigest(`history:${role}`, variant);
      if (this.assistantMessageModels.get(digest) === this.modelDestination) continue;
      this.assistantMessageModels.set(digest, this.modelDestination);
      changed = true;
    }
    if (changed) this.persistEvidence();
  }

  private sentTurnBinding(msg?: unknown): string {
    const base = `${this.modelDestination}|${modelDisclosureBinding(this.state)}`;
    const rec = msg && typeof msg === "object" ? msg as Record<string, unknown> : undefined;
    if (rec?.role === "toolResult" && typeof rec.toolName === "string" && rec.toolName.startsWith("desktop_")) {
      return `${base}|${this.desktopGrant() ?? ""}`;
    }
    return base;
  }

  /** Records messages already reviewed and dispatched to this selected model earlier in this live turn (in-memory only). */
  recordSentTurnMessages(messages: readonly unknown[]): void {
    for (const msg of messages) {
      if (!msg || typeof msg !== "object") continue;
      this.sentTurnMessages.set(this.callDigest("turn-sent", msg), this.sentTurnBinding(msg));
    }
  }

  /**
   * Preserves verified desktop disclosure receipts and live sent-turn bindings when older
   * tool screenshots are replaced with text eviction placeholders mid-turn.
   */
  recordEvictedDesktopToolResult(previous: unknown, next: unknown): void {
    if (!previous || typeof previous !== "object" || !next || typeof next !== "object") return;
    const prev = previous as Record<string, unknown>;
    const updated = next as Record<string, unknown>;
    if (
      prev.role !== "toolResult" ||
      updated.role !== "toolResult" ||
      typeof prev.toolName !== "string" ||
      prev.toolName !== updated.toolName ||
      typeof prev.toolCallId !== "string" ||
      prev.toolCallId !== updated.toolCallId ||
      !Array.isArray(prev.content) ||
      !Array.isArray(updated.content) ||
      prev.content.length !== updated.content.length ||
      prev.isError !== updated.isError
    ) {
      return;
    }
    for (let i = 0; i < prev.content.length; i++) {
      const a = prev.content[i] as { type?: unknown; text?: unknown } | undefined;
      const b = updated.content[i] as { type?: unknown; text?: unknown } | undefined;
      if (!a || !b) return;
      if (a.type === "image" && b.type === "text" && b.text === STALE_TOOL_IMAGE_NOTE) continue;
      if (JSON.stringify(a) !== JSON.stringify(b)) return;
    }
    if (prev.toolName.startsWith("desktop_")) {
      const receipt = this.desktopResults.get(prev.toolCallId);
      const grant = this.desktopGrant();
      if (
        receipt &&
        grant &&
        receipt.grant === grant &&
        receipt.digest === this.callDigest(prev.toolName, [prev.content, prev.isError])
      ) {
        this.desktopResults.set(prev.toolCallId, {
          digest: this.callDigest(prev.toolName, [updated.content, updated.isError]),
          grant,
        });
        this.syncDesktopGrantReceiptCache(grant);
      }
    }
    const prevSentKey = this.callDigest("turn-sent", previous);
    const prevSentBinding = this.sentTurnBinding(previous);
    if (this.sentTurnMessages.get(prevSentKey) === prevSentBinding) {
      this.sentTurnMessages.set(this.callDigest("turn-sent", next), this.sentTurnBinding(next));
    }
  }

  recordModelMetadata(source: string) {
    if (this.modelMetadataSources.has(source)) return;
    this.modelMetadataSources.add(source);
    this.chat.modelMetadataSources = [...this.modelMetadataSources];
    if (!this.state.disclosureEvidence?.[this.chatId]) this.persistEvidence();
    else if (this.isLive()) save();
  }

  /** Records high-signal identifiers from static prompt metadata (e.g. account emails) without tainting clean turns. */
  recordPromptMetadata(text: string, owner?: string): void {
    // Account labels come from trusted settings. Large tool results cannot consume their space.
    const before = this.exposureRevision;
    for (const token of extractHighSignalTokens(text, Infinity)) {
      const priorPrivate = this.privateTokens.has(token) ? this.privateTokens.get(token) : undefined;
      if (this.privateTokens.has(token)) this.privateTokens.delete(token);
      if (this.metadataTokens.has(token)) {
        const previous = this.metadataTokens.get(token);
        if (previous === null) continue;
        if (!owner || priorPrivate === null) {
          this.metadataTokens.set(token, null);
          this.exposureRevision++;
        } else if (previous) {
          if (!previous.has(owner)) {
            previous.add(owner);
            this.exposureRevision++;
          }
          if (priorPrivate) {
            for (const p of priorPrivate) {
              if (!previous.has(p)) {
                previous.add(p);
                this.exposureRevision++;
              }
            }
          }
        }
        continue;
      }
      if (!owner || priorPrivate === null) {
        this.metadataTokens.set(token, null);
      } else {
        const owners = new Set<string>([owner]);
        if (priorPrivate) for (const p of priorPrivate) owners.add(p);
        this.metadataTokens.set(token, owners);
      }
      this.exposureRevision++;
    }
    if (before !== this.exposureRevision) this.persistEvidence();
  }

  private serializeOwners(owners: Set<string> | null): string | string[] | null {
    if (owners === null) return null;
    const list = [...owners];
    return list.length === 0 ? null : list.length === 1 ? (list[0] ?? null) : list;
  }

  private persistEvidence() {
    if (!this.isLive()) return;
    const store = this.state.disclosureEvidence ??= {};
    const tokens: [string, string | string[] | null][] = Array.from(this.privateTokens, ([token, owners]) => [token, this.serializeOwners(owners)]);
    for (const [token, owners] of this.metadataTokens) {
      tokens.push([token, this.serializeOwners(owners)]);
    }
    const results: [string, string | string[] | null][] = Array.from(this.resultOwners, ([receipt, owners]): [string, string | string[] | null] =>
      [receipt, owners === null ? null : owners.length === 1 ? (owners[0] ?? null) : owners]);
    const resultSelfTokens = this.resultSelfTokens.size
      ? Array.from(this.resultSelfTokens, ([receipt, tokens]): [string, string[]] => [receipt, [...tokens]])
      : undefined;
    const assistantMessages = this.assistantMessageModels.size ? [...this.assistantMessageModels] : undefined;
    store[this.chatId] = {
      ...(store[this.chatId]?.scheduleBound ? { scheduleBound: true } : {}),
      tokens,
      results,
      ...(resultSelfTokens ? { resultSelfTokens } : {}),
      ...(assistantMessages ? { assistantMessages } : {}),
      overflow: this.evidenceOverflow,
      incomplete: this.incompletePrivateEvidence,
    };
    this.saveEvidence();
  }

  /** What a new turn starts with is saved by begin(), where a disk that refuses it can still be reported in the chat. */
  private saveEvidence(): void {
    if (this.constructed) save();
    else saveSoon();
  }

  private recordTokens(text: string, owner?: string | readonly string[]): void {
    this.retainTokens(extractHighSignalTokens(text, MAX_PRIVATE_IDENTIFIERS + 1), owner);
  }

  private retainTokens(tokens: string[], owner?: string | readonly string[]): void {
    if (tokens.length > MAX_PRIVATE_IDENTIFIERS && !this.evidenceOverflow) {
      this.evidenceOverflow = true;
      this.exposureRevision++;
    }
    const ownerList = typeof owner === "string" ? [owner] : owner?.length ? [...owner] : undefined;
    for (const token of tokens) {
      if (this.metadataTokens.has(token)) {
        const existing = this.metadataTokens.get(token);
        if (existing === null) continue;
        if (!ownerList) {
          this.metadataTokens.set(token, null);
          this.exposureRevision++;
        } else if (existing) {
          for (const o of ownerList) {
            if (!existing.has(o)) {
              existing.add(o);
              this.exposureRevision++;
            }
          }
        }
        continue;
      }
      if (this.privateTokens.has(token)) {
        const previous = this.privateTokens.get(token);
        if (previous === null) continue;
        if (!ownerList) {
          this.privateTokens.set(token, null);
          this.exposureRevision++;
        } else if (previous) {
          for (const o of ownerList) {
            if (!previous.has(o)) {
              previous.add(o);
              this.exposureRevision++;
            }
          }
        }
      } else {
        if (this.privateTokens.size >= MAX_PRIVATE_IDENTIFIERS) {
          if (!this.evidenceOverflow) this.exposureRevision++;
          this.evidenceOverflow = true;
          continue;
        }
        this.privateTokens.set(token, ownerList ? new Set(ownerList) : null);
        this.exposureRevision++;
      }
    }
  }

  recordPage({ evidence }: PageContext): void {
    for (const { source, text, incomplete } of evidence) this.recordPromptSource(source, true, text, incomplete);
  }

  /** The person's own words, which they approved before. Whatever this answer still does with them ends when they change. */
  recordSkill(skill: SavedSkill): void {
    const text = skillBlock(skill);
    this.recordPromptSource("personalization", false, text);
    this.recordTurnContext(text, [{ text, source: "personalization" }]);
    this.skillRuns.set(skill.id, runOf(skill));
    noteSkillUse(this.userId, skill.id);
  }

  get skillName(): string | undefined {
    return [...this.skillRuns.values()][0]?.name;
  }

  /** The skill in front of a message, apart from what the person typed after it. */
  skillParts(prompt: string): ModelPromptPart[] | undefined {
    const block = [...this.turnContextBlocks.keys()].find(text => prompt.startsWith(`${text}\n\n`));
    return block === undefined ? undefined : [{ text: claudeCliText(block), sectionSource: this.turnContextSectionSources.get(block) }, { text: "\n\n" }, { text: claudeCliText(prompt.slice(block.length + 2)) }];
  }

  recordPromptSource(source: string, external = false, evidence?: string, opaque = false): void {
    if (opaque) this.markIncompleteEvidence();
    if (evidence) this.appendPrivateEvidence(evidence, false, source);
    this.exposureRevision++;
    this.promptSourceEvents++;
    if (this.privateSources.has(source) && (!external || this.externalUntrustedRead)) return;
    this.privateSources.add(source);
    this.chat.privateSources = [...this.privateSources];
    if (external) {
      this.externalUntrustedRead = true;
      this.chat.untrustedContentRead = true;
    }
    if (this.isLive()) this.saveEvidence();
  }

  recordUserRequest(text: string): void {
    this.exposureRevision++;
    if (this.liveDelegation) throw new Error("A Live proposal cannot supply user intent.");
    this.userText = text;
    this.userUrls = extractUrlsFromText(text);
  }

  private currentTodayScope() {
    if (!this.todayRunId || this.chat.todayRunId !== this.todayRunId) return;
    const scope = liveTodayScope(this.state, this.chat);
    if (scope && this.initialTodayAccess === todayAccessBinding(this.state, scope)) return scope;
  }

  private taskCurrent() {
    if (this.chat.scheduledTaskId !== this.taskId) return false;
    if (!this.taskId || this.todayRunId || !this.scheduled) return true;
    const live = this.state.schedules.find(task => task.id === this.taskId);
    // A scheduled chat can be detached from a task. Runner-created chats carry
    // scheduleBound evidence and must retain the exact original task.
    return live === this.task && (live ? permissionRevision(live) === this.taskRevision
      : !this.state.disclosureEvidence?.[this.chatId]?.scheduleBound);
  }

  private todayCurrent() {
    return this.todayRunId || this.chat.todayRunId ? !!this.currentTodayScope() : true;
  }

  allowsScheduledConnector(id: string): boolean {
    if (this.todayRunId || this.chat.todayRunId) {
      const scope = this.currentTodayScope();
      return !!scope && todayConnector(scope, id) && canScheduleConnector(this.state, id);
    }
    return !this.scheduled || canScheduleConnector(this.state, id);
  }

  private todayOperation(spec: ToolSpec, args: unknown) {
    if (!this.todayRunId && !this.chat.todayRunId) return spec.scheduledConnector === "today" ? undefined : "local";
    const scope = this.currentTodayScope();
    return scope && todayCall(this.state, scope, spec, args);
  }

  get chatId(): string {
    return this.chat.id;
  }

  // ---------- Messages and parts ----------

  private isLive(): boolean {
    return this.projectCurrent() && this.isStored();
  }

  private isStored(): boolean {
    return !isResetting()
      && generation(this.userId) === this.startGeneration
      && (!this.existedInStore || Boolean(findChat(this.state, this.chatId)));
  }

  get stopSignal(): AbortSignal {
    return this.stopController.signal;
  }

  setPhase(kind: RunPhaseKind, label?: string): void {
    if (this.phase.kind === kind && this.phase.label === label) return;
    this.phase = { kind, label, startedAt: Date.now() };
  }

  phaseSnapshot(): RunPhaseSnapshot {
    let stepsCompleted = 0;
    let activeToolLabel: string | undefined;
    for (const part of this.current.parts ?? []) {
      if (part.type !== "activity") continue;
      if (part.status === "done" || part.status === "error") stepsCompleted++;
      else if (part.status === "running" || part.status === "waiting") activeToolLabel = part.label;
    }
    return {
      kind: this.phase.kind,
      label: this.phase.label,
      startedAt: this.phase.startedAt,
      stepsCompleted,
      ...(activeToolLabel ? { activeToolLabel } : {}),
    };
  }

  private newMessage(): ChatMessage {
    return { id: newId("msg"), chatId: this.chat.id, role: "assistant", createdAt: Date.now(), status: "streaming", model: this.info, parts: [] };
  }

  begin(): void {
    this.setPhase("starting");
    if (!this.isLive()) return;
    this.list.push(this.current);
    emit(this.userId, { type: "message.upsert", chatId: this.chatId, message: this.current });
    touchChat(this.userId, this.chat, { running: true, waiting: null, ...this.changedAt() });
  }

  /** Whether this turn showed the person a card. */
  get asked(): boolean {
    return this.cardsShown > 0;
  }

  private changedAt(): { updatedAt?: number } {
    return this.quiet && !this.asked ? {} : { updatedAt: Date.now() };
  }

  /** Start a new answer after steering or an approved model change, preserving prior attribution. */
  nextMessage(): void {
    if (!this.isLive()) return;
    this.current.status = "done";
    emit(this.userId, { type: "message.upsert", chatId: this.chatId, message: this.current });
    this.current = this.newMessage();
    this.list.push(this.current);
    emit(this.userId, { type: "message.upsert", chatId: this.chatId, message: this.current });
    this.textPart = null;
    this.thinkingPart = null;
  }

  private addPart(message: ChatMessage, part: Part): void {
    if (!this.isLive()) return;
    // Shared chat reads, exports, message snapshots and part events must all see the
    // same minimal receipt. The real card stays with the waiter and the owning tab.
    if (this.liveDelegation && (part.type === "approval" || part.type === "connect")) {
      part = { type: "live-review", id: part.id, status: part.status };
    }
    (message.parts ??= []).push(part);
    emit(this.userId, { type: "part.upsert", chatId: this.chatId, messageId: message.id, part });
    save();
  }

  private updatePart(message: ChatMessage, part: Part): void {
    if (!this.isLive()) return;
    if (this.liveDelegation && (part.type === "approval" || part.type === "connect")) {
      const receipt = message.parts?.find(p => p.id === part.id);
      if (receipt?.type !== "live-review") return;
      receipt.status = part.status;
      part = receipt;
    }
    emit(this.userId, { type: "part.upsert", chatId: this.chatId, messageId: message.id, part });
    save();
  }

  textDelta(delta: string): void {
    if (!delta || this.stopped || !this.isLive()) return;
    this.endThinking();
    if (!this.textPart) {
      this.textPart = { type: "text", id: newId("part"), text: "" };
      (this.current.parts ??= []).push(this.textPart);
      emit(this.userId, { type: "part.upsert", chatId: this.chatId, messageId: this.current.id, part: { ...this.textPart } });
    }
    const at = this.textPart.text.length;
    this.textPart.text += delta;
    emit(this.userId, { type: "part.delta", chatId: this.chatId, messageId: this.current.id, partId: this.textPart.id, at, delta });
    saveSoon();
  }

  /** The next text starts a new block (after a tool step, or a new model message). */
  endText(): void {
    if (this.textPart && this.isLive()) save();
    this.textPart = null;
  }

  /** Streams model reasoning into a dedicated ThinkingPart (never persisted for Live delegation). */
  thinkingDelta(delta: string): void {
    if (!delta || this.stopped || !this.isLive() || this.liveDelegation) return;
    if (!this.thinkingPart) {
      if (!delta.trim()) return;
      const existing = (this.current.parts ?? []).filter((p) => p.type === "thinking").length;
      if (existing >= MAX_THINKING_PARTS_PER_MESSAGE) return;
      this.thinkingPart = { type: "thinking", id: newId("part"), text: "", createdAt: Date.now(), status: "streaming" };
      this.thinkingStartedAt = performance.now();
      (this.current.parts ??= []).push(this.thinkingPart);
      emit(this.userId, { type: "part.upsert", chatId: this.chatId, messageId: this.current.id, part: { ...this.thinkingPart } });
    }
    const at = this.thinkingPart.text.length;
    const remaining = MAX_THINKING_CHARS - at;
    if (remaining <= 0) return;
    const chunk = delta.length > remaining ? delta.slice(0, remaining) : delta;
    this.thinkingPart.text += chunk;
    emit(this.userId, { type: "part.delta", chatId: this.chatId, messageId: this.current.id, partId: this.thinkingPart.id, at, delta: chunk });
    saveSoon();
  }

  /** Finalizes the active thinking block with its elapsed duration. */
  endThinking(): void {
    const part = this.thinkingPart;
    if (!part) return;
    this.thinkingPart = null;
    part.status = "done";
    part.durationMs = Math.max(0, Math.round(performance.now() - this.thinkingStartedAt));
    if (this.isLive()) this.updatePart(this.current, part);
  }

  /** Discards an in-flight thinking block before retrying a transient stream failure. */
  discardActiveThinking(): void {
    const part = this.thinkingPart;
    if (!part) return;
    this.thinkingPart = null;
    if (this.current.parts) {
      this.current.parts = this.current.parts.filter((p) => p.id !== part.id);
    }
    if (this.isLive()) {
      emit(this.userId, { type: "message.upsert", chatId: this.chatId, message: this.current });
      save();
    }
  }

  /** Flags the current assistant reply as having hit the model's output token limit. */
  markTruncated(): void {
    if (!this.isLive()) return;
    this.current.truncated = true;
    emit(this.userId, { type: "message.upsert", chatId: this.chatId, message: this.current });
    save();
  }

  /** Accumulates token and prompt-cache usage metrics reported by the model provider on this reply. */
  recordTurnUsage(usage: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: { total?: number };
  }): void {
    if (!this.isLive()) return;
    const input = typeof usage.input === "number" && Number.isFinite(usage.input) ? Math.max(0, usage.input) : 0;
    const output = typeof usage.output === "number" && Number.isFinite(usage.output) ? Math.max(0, usage.output) : 0;
    const cacheRead = typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead) ? Math.max(0, usage.cacheRead) : 0;
    const cacheWrite = typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite) ? Math.max(0, usage.cacheWrite) : 0;
    const totalTokens =
      typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)
        ? Math.max(0, usage.totalTokens)
        : input + output + cacheRead + cacheWrite;
    const stepCost = typeof usage.cost?.total === "number" && Number.isFinite(usage.cost.total) ? Math.max(0, usage.cost.total) : 0;
    const prev = this.current.usage;
    const cost = (prev?.cost ?? 0) + stepCost;
    this.current.usage = {
      input: (prev?.input ?? 0) + input,
      output: (prev?.output ?? 0) + output,
      cacheRead: (prev?.cacheRead ?? 0) + cacheRead,
      cacheWrite: (prev?.cacheWrite ?? 0) + cacheWrite,
      totalTokens: (prev?.totalTokens ?? 0) + totalTokens,
      ...(cost > 0 ? { cost } : {}),
    };
    emit(this.userId, { type: "message.upsert", chatId: this.chatId, message: this.current });
    save();
  }

  // ---------- Tool steps ----------

  toolStarted(callId: string, toolName: string, args: unknown, labelOverride?: string): void {
    this.endThinking();
    this.endText();
    const spec = this.adapterCalls.get(callId) ?? this.specs.get(toolName);
    let label = labelOverride ?? spec?.label ?? toolName;
    if (!this.liveDelegation && !labelOverride) {
      try {
        label = spec?.running(args ?? {}) ?? label;
      } catch {
        // Keep the generic label if the arguments are not what the tool expects.
      }
    }
    // Tool labels, traces and summaries can repeat private fields before a review
    // (for example a recipient or the result awaiting model disclosure).
    const startedAt = Date.now();
    const part: ActivityPart = this.liveDelegation
      ? { type: "activity", id: newId("part"), tool: "live_delegation", label: runtimeMessage(this.state.settings.locale, "label.tool"), status: "running", startedAt }
      : { type: "activity", id: newId("part"), tool: toolName, app: spec?.app, label, status: "running", startedAt, trace: { args: summarizeTraceArgs(args) } };
    const existingActivities = (this.current.parts ?? []).filter((p) => p.type === "activity").length;
    const persisted = existingActivities < MAX_ACTIVITY_PARTS_PER_MESSAGE;
    this.activities.set(callId, { message: this.current, part, persisted });
    if (persisted) this.addPart(this.current, part);
    this.setPhase("running-tool", part.label);
  }

  private setStep(callId: string, patch: Partial<ActivityPart>): void {
    const entry = this.activities.get(callId);
    if (!entry) return;
    if (this.liveDelegation) entry.part.status = patch.status ?? entry.part.status;
    else Object.assign(entry.part, patch);
    if (entry.persisted) this.updatePart(entry.message, entry.part);
  }

  private waitFor(card: Waiter["card"], signal?: AbortSignal, expiresAt?: number): Promise<DecisionBody | null> {
    const partId = card.id;
    return new Promise((resolve) => {
      let expiryTimer: ReturnType<typeof setTimeout> | undefined;
      let added = false;
      const waitStarted = performance.now();
      const onAbort = () => done(null);
      const done = (decision: DecisionBody | null) => {
        if (expiryTimer) {
          clearTimeout(expiryTimer);
          expiryTimer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
        const existed = this.waiters.delete(partId);
        if (added && existed) {
          this.userWaitMs += Math.max(0, performance.now() - waitStarted);
        }
        if (added && existed && this.waiters.size === 0) {
          notifyPluginsUserPromptWaiting(this.chatId, false, decision?.decision === "approve");
          for (const listener of this.userWaitListeners) {
            try { listener(false); } catch { /* Listener errors must not break approval waits. */ }
          }
        }
        resolve(decision);
      };
      if (signal?.aborted || this.stopped) return done(null);
      if (expiresAt !== undefined) {
        const remaining = expiresAt - Date.now();
        if (remaining <= 0) return done(null);
        expiryTimer = setTimeout(() => done(null), remaining);
        expiryTimer.unref();
      }
      const wasEmpty = this.waiters.size === 0;
      this.waiters.set(partId, { card, resolve: done });
      added = true;
      if (wasEmpty) {
        notifyPluginsUserPromptWaiting(this.chatId, true);
        for (const listener of this.userWaitListeners) {
          try { listener(true); } catch { /* Listener errors must not break approval waits. */ }
        }
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private connection(app: SourceId | undefined): Connection | undefined {
    return app ? this.state.connections.find((c) => c.app === app) : undefined;
  }

  /**
   * True when the owning service (or every verified service in a Composio batch) is explicitly set
   * to `disclosurePolicy: "trust"`. Non-disclosure rules (disabled, read-only, action approval,
   * lasting rules, deletes, drafts, Web Policy denies, unverified tools, schedules) still apply.
   */
  private isDisclosureTrusted(spec: ToolSpec, review: Review, reviewedTarget?: string): boolean {
    if (spec.app === "web") {
      return (spec.name === "web_search" || spec.name === "web_fetch") &&
        this.state.settings.webDisclosure?.[spec.name] === "trust";
    }
    if (review.transfers) return review.transfers.every(transfer => transfer.trusted);
    if (spec.app === "composio") {
      return isComposioDisclosureTrusted(this.state, { scheduled: this.scheduled });
    }
    if (spec.app === "mcp" && spec.scheduledConnector?.startsWith("mcp:")) {
      const serverId = spec.scheduledConnector.slice(4);
      const server = this.state.mcpServers.find((s) => s.id === serverId);
      return Boolean(server && isMcpDisclosureTrusted(server, parseMcpTargetCredential(reviewedTarget)));
    }
    if (spec.pluginId) {
      if (isLookupDisclosurePlugin(spec.pluginId)) {
        const read = review.outcome === "allow" ? review.readOnly : review.outcome === "ask" &&
          (review.request.kind === "read" && review.request.pluginReadTarget?.pluginId === spec.pluginId ||
            review.request.healthReadTarget?.provider === spec.pluginId);
        return !!read && spec.app === spec.pluginId && !review.sendsContent && !spec.outboundDisclosure &&
          lookupDisclosureGranted(this.state, spec.pluginId, reviewedTarget);
      }
      return getPlugin(spec.pluginId)?.disclosure?.isTrusted(this.state, reviewedTarget) ?? false;
    }
    const targetApp = review.outcome === "ask" ? (review.request.app ?? spec.app) : spec.app;
    const conn = this.connection(targetApp);
    return Boolean(conn && conn.disclosurePolicy === "trust");
  }

  /**
   * The trusted checks before a tool runs. Returns a reason when the call must not go ahead,
   * or null when it may. The model cannot influence the outcome except through its arguments.
   */
  async gate(callId: string, toolName: string, args: unknown, signal?: AbortSignal): Promise<string | null> {
    // Parallel calls from a model must see the consent granted by the preceding card.
    if (this.dispatchedIds.has(callId) || this.dispatchedIds.size >= 4096) return "This call cannot be dispatched again.";
    if (this.reviewInProgress.has(callId) || this.callBindings.has(callId)) return "This call is already pending.";
    args = structuredClone(args ?? {});
    const spec = this.adapterCalls.get(callId) ?? this.specs.get(toolName);
    if (this.restrictedExternal && !this.adapterCalls.has(callId)) {
      if (!spec || !this.restrictedExternal.onlyTools.some((allowed) => allowed.name === spec.name)) {
        this.setStep(callId, { status: "blocked", summary: "Not permitted for this inbound request" });
        return "This tool is not available during restricted inbound lookups.";
      }
      if (this.restrictedToolCalls >= this.restrictedExternal.maxToolCalls) {
        this.setStep(callId, { status: "blocked", summary: "Lookup tool limit reached" });
        return "The tool call limit for this inbound lookup has been reached.";
      }
      this.restrictedToolCalls++;
    }
    let scheduledPolicy: string | undefined;
    try {
      if (this.scheduled && spec) {
        if (!canScheduleTool(this.state, spec, args)) return "This connector is turned off for scheduled tasks.";
        scheduledPolicy = scheduledAccessBinding(this.state, spec, args);
        signal = scheduledAccessSignal(this.state, spec, args, signal);
      }
    }
    catch { return "The scheduled connector scope could not be verified."; }
    this.reviewInProgress.add(callId);
    const result = this.reviewQueue.then(() => this.checkCall(callId, toolName, args, signal, scheduledPolicy))
      .catch((err: unknown) => {
        console.warn(`[gate] ${toolName} review failed:`, scrubLogMessage(err));
        this.setStep(callId, { status: "blocked", summary: "Could not verify this request" });
        return "This request could not be verified. Review the action again.";
      })
      .finally(() => this.reviewInProgress.delete(callId));
    this.reviewQueue = result.then(() => undefined);
    return result;
  }

  private async checkCall(callId: string, toolName: string, args: unknown, signal?: AbortSignal, scheduledPolicy?: string): Promise<string | null> {
    if (signal?.aborted || this.stopped || !this.isLive()) return "Stopped.";
    const spec = this.adapterCalls.get(callId) ?? this.specs.get(toolName);
    if (spec && !this.todayOperation(spec, args)) {
      const reason = runtimeMessage(this.state.settings.locale, "today.scope");
      this.setStep(callId, { status: "blocked", summary: reason });
      return reason;
    }
    notifyPluginsToolStart(this.chatId, toolName, spec);
    if (!spec) return `There is no tool called ${toolName}.`;
    const scheduledAccessChanged = () => !this.taskCurrent() || (this.scheduled && scheduledPolicy !== scheduledAccessBinding(this.state, spec, args));
    if (scheduledAccessChanged()) return "Scheduled connector access changed. Review the request again.";
    const { userId, chat } = this;
    const digest = this.callDigest(toolName, args);

    if (spec.pluginId && !hasActiveExtension(userId, spec.pluginId)) {
      this.setStep(callId, { status: "blocked", summary: "Plugin is turned off" });
      return "This plugin was turned off, so this tool cannot be run right now.";
    }
    if (this.scheduled && !canScheduleTool(this.state, spec, args ?? {})) {
      this.setStep(callId, { status: "blocked", summary: "Not available in scheduled runs" });
      return "This connector is turned off for scheduled tasks.";
    }

    // 1. The app must be connected. Refuse disabled/disconnected/uninstalled connectors cleanly;
    //    only offer a Connect card for apps that have not been set up yet or need reconnection.
    let conn = this.connection(spec.app);
    if (conn && connectionIsOff(conn)) {
      const disabled = conn.userDisabled || conn.state === "disabled";
      const reason = disabled
        ? `${conn.name} is turned off in Connections. The user can turn it back on there.`
        : `${conn.name} is not connected in Connections.`;
      this.setStep(callId, { status: "blocked", summary: disabled ? `${conn.name} is turned off` : `${conn.name} is not connected` });
      return `${reason} Do not retry. Tell the user what you could not do.`;
    }
    if (conn && conn.state !== "ready") {
      const t = translator(this.state.settings.locale);
      if (this.unattended) {
        const title = t("chat.connect", { name: conn.name });
        return this.stopForApproval(callId, { title, app: conn.app, account: conn.account, fields: [], connect: true });
      }
      if (++this.cardsShown > MAX_CARDS_PER_TURN) {
        this.setStep(callId, { status: "blocked", summary: t("chat.tooManyReviews") });
        return "This turn has shown too many approval or connection requests. Stop and let the user decide how to continue.";
      }
      const connName = conn.name;
      const reason =
        conn.state === "needs-setup"
          ? t("chat.access", { connName })
          : t("chat.reconnect", { connName });
      const card: ConnectPart = { type: "connect", id: newId("part"), app: conn.app, reason, status: "pending" };
      if (this.liveDelegation && !this.onPromptWaiting) return "Live Desktop review unavailable.";
      if (this.onPromptWaiting) await this.onPromptWaiting(true, { messageId: this.current.id, card });
      if (this.stopped || signal?.aborted) return "Stopped.";
      this.addPart(this.current, card);
      this.setStep(callId, { status: "waiting" });
      if (this.isLive()) touchChat(userId, chat, { waiting: "connection" });
      if (!this.liveDelegation) alertForChat(userId, chat.id);
      const decision = await this.waitFor(card, signal);
      if (this.onPromptWaiting) await this.onPromptWaiting(false);
      const latestConn = this.connection(spec.app);
      const label = latestConn?.name ?? connName;
      if (this.isLive()) touchChat(userId, chat, { waiting: null });
      if (decision?.decision === "connected" && latestConn?.state === "ready" && !connectionIsOff(latestConn)) {
        card.status = "connected";
        this.updatePart(this.current, card);
      } else {
        card.status = decision ? "dismissed" : "expired";
        this.updatePart(this.current, card);
        this.setStep(callId, { status: "blocked", summary: `${label} is not connected` });
        return `${label} is not connected, and the user chose not to connect it right now. Do not retry. Briefly say what you could not do.`;
      }
    }

    // 2. Anything that changes something is reviewed, unless the person has allowed it for this
    //    app or folder. The check itself is trusted code; if it cannot make sense of the request,
    //    the request does not run.
    let readBinding: string | undefined;
    const preflightReads = spec.targetReadsAccount === true;
    const checkAccountReads = async (): Promise<string | null> => {
      if (!spec.accountReads && !spec.recheckBeforeRun) return null;
      try {
        const plan = this.accountReadPlan(spec, args);
        readBinding = plan.binding;
        for (const read of plan.reviews) {
          const consent = read.accountConsent;
          const readSpec = { ...spec, onAlways: () => {
            const conn = consent && this.connection(consent.offer.app);
            if (!conn || !consent || this.accountReadPlan(spec, args).binding !== readBinding) {
              throw new Error("Read permissions or accounts changed.");
            }
            saveAccountConsent(conn, consent);
            // Always allow on a scheduled run replaces an earlier Ask first for schedules.
            if (this.scheduled && consent.offer.kind === "account-read-auto") setScheduledReadChoice(this.state, conn.app, "inherit", false);
            // Only the synchronous, verified opt-in can advance this call's binding.
            readBinding = this.accountReadPlan(spec, args).binding;
            emit(this.userId, { type: "connections", connections: this.state.connections });
          } };
          const blocked = await this.ask(callId, readSpec, args, read, signal);
          if (blocked) return blocked;
        }
        if (plan.reviews.length && this.accountReadPlan(spec, args).binding !== readBinding)
          throw new Error("Read permissions or accounts changed. Review the request again.");
        return null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not verify the account for this read.";
        this.setStep(callId, { status: "blocked", summary: "Could not verify account" });
        return msg;
      }
    };
    if (preflightReads) {
      const blocked = await checkAccountReads();
      if (blocked) return blocked;
    }
    const blockedSummary = (retryable?: boolean) =>
      retryable ? (spec.app === "local-files" || spec.app === "notes" ? "Could not apply edit" : "Needs different parameters") : "Not allowed here";
    let review: Review;
    let target: string | undefined;
    let context = this.ctx;
    try {
      if (spec.targetIdentity) {
        const plan = () => preflightReads ? this.accountReadPlan(spec, args).binding : readBinding;
        target = await whileWaiting({ unchanged: () => plan() === readBinding, adopt: () => { readBinding = plan(); } },
          () => this.resolveToolTarget(spec, args, signal, readBinding));
        context = withReviewedTarget(this.ctx, target);
      }
      review = spec.review ? spec.review(args ?? {}, context) : { outcome: "allow" };
    } catch (err) {
      // A local policy can explain a missing or ambiguous target without contacting the provider.
      if (!preflightReads && spec.review) {
        try {
          const refusal = spec.review(args ?? {}, this.ctx);
          if (refusal.outcome === "refuse") {
            this.setStep(callId, { status: "blocked", summary: blockedSummary(refusal.retryable) });
            return refusal.reason;
          }
        } catch { /* Fall through to the generic failure for malformed requests. */ }
      }
      console.warn(`[gate] ${toolName} could not be checked:`, scrubLogMessage(err));
      this.setStep(callId, { status: "blocked", summary: "Could not be checked, so it was not run" });
      return "This action could not be checked, so it was not run. Tell the user, and do not retry it in the same form.";
    }
    if (review.outcome === "refuse") {
      this.setStep(callId, { status: "blocked", summary: blockedSummary(review.retryable) });
      return review.retryable
        ? review.reason
        : `${review.reason} Do not retry. Tell the user what you could not do.`;
    }
    if (!preflightReads) {
      const blocked = await checkAccountReads();
      if (blocked) return blocked;
    }
    const directEffect = review.directEffect;
    const baseRequest = review.outcome === "ask" ? { ...review.request } : undefined;
    let reviewedAction = baseRequest ? JSON.stringify(baseRequest) : undefined;
    const policyAtReview = this.providerPolicyBinding(spec, args, context);
    const trustedDisclosure = this.isDisclosureTrusted(spec, review, target);
    const targetApp = review.outcome === "ask" ? (review.request.app ?? spec.app) : spec.app;
    const external = !(review.outcome === "allow" && review.localOnly) && spec.live;
    // Element references, viewport coordinates and snapshot filters stay in
    // the VM. A full private-evidence buffer must not turn them into sends.
    // An image upload names only stored files. Its own card or site choice covers the pictures.
    const browserPolicy = browserToolPolicy(spec.name, spec, targetApp);
    const browserControl = (browserPolicy === "action" || browserPolicy === "key" || browserPolicy === "control" || spec.name === "browser_upload") &&
      !review.sendsContent && !review.transfers && !review.opaqueContent;
    const isExternalConnector =
      spec.app === "composio" ||
      spec.app === "mcp" ||
      targetApp === "composio" ||
      targetApp === "mcp" ||
      Boolean(this.connection(targetApp)) ||
      Boolean(spec.pluginId && getPlugin(spec.pluginId)?.manifest.externalDestination && !spec.outboundDisclosure && !browserControl);
    const actualConnection = this.connection(spec.app);
    let content: unknown;
    if (spec.disclosurePayload) {
      try {
        content = spec.disclosurePayload(args ?? {}, context);
      } catch {
        content = args;
      }
    } else {
      content = actualConnection?.connector === "direct"
        ? Object.fromEntries(Object.entries(args ?? {}).filter(([field]) => field !== "account"))
        : args;
    }
    const destinations = this.sourcesFor(spec, spec.name, args);
    const readOwner = review.outcome === "allow" && review.readOnly && destinations.length === 1 ? destinations[0] : undefined;
    const actionNeedsInspection = review.sendsContent || review.outcome === "ask" && (
      review.request.reason === "read-disclosure" || review.request.reason === "unverified-tool" ||
      this.privateDataRead && ["send", "share", "write", "invite"].includes(review.request.kind)
    );
    // A full evidence buffer alone must not turn pagination into a data transfer.
    // Keep the read gate, matched-value checks and all explicit outbound reviews.
    const read = review.outcome === "allow" ? review.readOnly :
      (review.request.kind === "read" && review.request.pluginReadTarget) || review.request.healthReadTarget;
    const controlsOnly = read && !review.sendsContent && !review.opaqueContent && !review.transfers &&
      hasOnlyReadControls(content);
    const transfers = external && isExternalConnector ? review.transfers ?? [{
      destination: destinations.join(", ") || String(targetApp), outgoing: content, readOwner,
      inspect: !controlsOnly && !!actionNeedsInspection, trusted: trustedDisclosure,
    }] : [];
    const requiresReview = (transfer: ConnectorTransfer) => {
      if (transfer.trusted) return Boolean(credentialFinding(transfer.outgoing) || review.opaqueContent);
      const tokens = this.tokensOutsideAccount(transfer.readOwner);
      return controlsOnly ? this.matchesSensitiveData(transfer.outgoing, tokens) : this.requiresOneTimeConsent(transfer.outgoing, tokens);
    };
    const declaredEffect = spec.outboundDisclosure?.(args ?? {}, context);
    const requiresEffectReview = () =>
      Boolean(declaredEffect && (trustedDisclosure ? credentialFinding(declaredEffect.outgoing) || declaredEffect.opaque
        : this.requiresOneTimeConsent(declaredEffect.outgoing, this.trackedPrivateTokens)));
    const rawOpenUrl = args && typeof args === "object" && "url" in args ? args.url : undefined;
    const allowJwtBrowserLink =
      Boolean(declaredEffect) &&
      spec.name === "browser_open" &&
      typeof rawOpenUrl === "string" &&
      /^@(?:mail:[a-f0-9]+|prompt:[1-9]\d{0,3})$/.test(rawOpenUrl) &&
      isJwtOnlyUrlFinding(declaredEffect?.outgoing);
    if (transfers.some(transfer => credentialFinding(transfer.outgoing) === "credential") ||
        (declaredEffect && credentialFinding(declaredEffect.outgoing) === "credential" && !allowJwtBrowserLink)) {
      return runtimeMessage(this.state.settings.locale, "disclosure.credentialsBlocked");
    }
    const mandatory = transfers.filter(requiresReview);
    const mandatoryDisclosure = mandatory.length > 0 || requiresEffectReview();
    let checkedRevision = this.exposureRevision;
    const ownSources = new Set(destinations);
    const hasForeignPrivateSource = () => [...this.privateSources].some((s) => !ownSources.has(s));
    const initialForeignPrivate = hasForeignPrivateSource();
    const checkDisclosure = (external && isExternalConnector || declaredEffect) && !mandatoryDisclosure ? () => {
      if (checkedRevision === this.exposureRevision && initialForeignPrivate === hasForeignPrivateSource()) return;
      if (requiresEffectReview() || transfers.some(requiresReview)) throw new Error("The outgoing data now needs a sensitive-data review.");
      if (!initialForeignPrivate && hasForeignPrivateSource() && review.outcome === "ask" && ["send", "share", "write", "invite"].includes(review.request.kind)) {
        throw new Error("The outgoing data now needs a sensitive-data review.");
      }
      checkedRevision = this.exposureRevision;
    } : undefined;
    const inspect = transfers.filter(transfer => transfer.inspect && !transfer.trusted);
    const needsDisclosure = mandatoryDisclosure || inspect.length > 0;
    const connectorReview = review.outcome === "ask" && needsDisclosure ? review.request : undefined;
    let sensitiveCard: ApprovalRequest | ReadDisclosureRequest | undefined;
    if (needsDisclosure && review.outcome === "allow" && targetApp) {
      const accounts = spec.accountReads?.(args ?? {}, context) ?? [];
      const target = review.disclosureTarget?.();
      const app = target?.app ?? targetApp;
      const pluginOwner = !this.connection(app) && spec.pluginId ? getPlugin(spec.pluginId) : undefined;
      const targetName = target?.name ?? this.connection(app)?.name ?? (app === "composio" ? "Composio" : pluginOwner?.manifest.name ?? destinations.join(", "));
      const account = target?.account ?? (accounts.length ? [...new Set(accounts.map(a => a.label))].join(", ") : destinations.join(", "));
      const details = target?.details ?? content;
      const owner = this.connection(app);
      const singleOtherTarget = !owner ? resolveSingleUntrustedTarget(this.state, destinations) : undefined;
      const singleOther = singleOtherTarget?.kind === "other-app" ? singleOtherTarget : undefined;
      const fields = { app, targetName, account, actionLabel: spec.label, args: { outgoing: content }, details };
      const trustTarget: DisclosureTrustTarget | undefined = owner
        ? owner.disclosurePolicy === "trust" ? undefined : { kind: "connection" as const, app: owner.app, label: targetName }
        : singleOther
          ? singleOther
          : spec.app === "composio" && !review.transfers
            ? { kind: "composio" as const, label: "Composio" }
            : pluginOwner && spec.pluginId && (pluginOwner.disclosure ||
                (isLookupDisclosurePlugin(spec.pluginId) && review.readOnly && !review.sendsContent && spec.targetIdentity &&
                  context.reviewedTarget && app === spec.pluginId && !spec.outboundDisclosure))
              ? { kind: "plugin" as const, pluginId: spec.pluginId, label: pluginOwner.manifest.name }
              : undefined;
      sensitiveCard = review.readOnly
        ? {
            ...buildReadDisclosure(fields, this.state.settings.locale),
            ...(trustTarget ? { noAlways: false, disclosureTrustTarget: trustTarget } : {}),
          }
        : {
            app, account, kind: "send",
            ...(trustTarget ? { noAlways: false, disclosureTrustTarget: trustTarget } : {}),
            title: runtimeMessage(this.state.settings.locale, "disclosure.sendSensitive", { targetName }),
            fields: [{ label: runtimeMessage(this.state.settings.locale, "label.tool"), value: spec.label }], ...jsonDetails(details),
          };
    }
    const card = connectorReview ?? sensitiveCard;
    const effect = declaredEffect ?? (card ? {
      card, destination: [card.app ?? spec.app, card.account].filter(Boolean).join(" / "),
      outgoing: content,
    } : undefined);
    const provenance = effect ? this.disclosureProvenance() : undefined;
    let staged: { id: string; details: string; risk: Exposure; expires?: number } & StagedWebReview | undefined;
    if (effect) {
      const t = translator(this.state.settings.locale);
      const wasAllowedByScope = review.outcome === "allow";
      const input = { operation: spec.name, destination: effect.destination, outgoing: effect.outgoing,
        intent: this.userText, sources: [...this.privateSources], recentPrivateResult: this.recentPrivateResult };
      // Incomplete history raises review risk. Only a payload that cannot itself be inspected
      // must always be one-time, even when the destination is trusted.
      const unreadable = Boolean(effect.opaque || review.opaqueContent || this.pendingPrivateReads > 0);
      const opaque = unreadable || (!trustedDisclosure && this.incompletePrivateEvidence);
      if (spec.brokeredHttp) {
        try {
          staged = await getBrokerClient().call("web.stage", { chat: this.chatId, operation: spec.name, request: args,
            intent: input.intent, sources: input.sources, recentPrivateResult: input.recentPrivateResult,
            privateTokens: trustedDisclosure ? [] : this.trackedPrivateTokens.slice(0, 128),
            evidenceOverflow: this.evidenceOverflow,
            sensitiveOrigin: !trustedDisclosure && this.matchesSensitiveData(input.destination, this.trackedPrivateTokens),
            sensitiveMatch: !trustedDisclosure && this.matchesSensitiveData(input.outgoing, this.trackedPrivateTokens),
            opaque: unreadable, incomplete: opaque, needsReview: review.outcome === "ask" }, { signal });
        } catch { return "The web gateway could not authorize this request."; }
      }
      let risk: Exposure = mandatoryDisclosure ? "high" : "low";
      const flagged = new Set(mandatory.map(transfer => transfer.destination));
      if (staged && !mandatoryDisclosure) risk = staged.risk;
      else if (!declaredEffect && inspect.length) {
        for (const transfer of inspect) {
          if (mandatory.includes(transfer)) continue;
          const scopedRisk = await assessDisclosure({ ...input, destination: transfer.destination, outgoing: transfer.outgoing,
            recentPrivateResult: transfer.readOwner ? undefined : input.recentPrivateResult }, opaque, signal, this.tokensOutsideAccount(transfer.readOwner));
          if (scopedRisk !== "low") flagged.add(transfer.destination);
          if (scopedRisk === "high" || (scopedRisk === "uncertain" && risk !== "high") || risk === "low") risk = scopedRisk;
        }
      } else if (!mandatoryDisclosure) {
        risk = await assessDisclosure(input, opaque, signal, this.trackedPrivateTokens, false, true, trustedDisclosure);
      }
      // When a built-in web tool's destination/search is already permitted by a saved scope and
      // only the sensitive-data check paused it, offer trusting sensitive data for that web tool
      // rather than re-asking to save the already-granted scope.
      const webTrustEffect = wasAllowedByScope && !staged?.verifiedRead && !staged?.destinationOnly && (spec.name === "web_search" || spec.name === "web_fetch") && (staged ? !staged.automatic : risk !== "low")
        ? {
            ...effect,
            card: {
              ...effect.card,
              webPermission: undefined,
              webPermissionAlternatives: undefined,
              noAlways: false,
              disclosureTrustTarget: {
                kind: "web" as const,
                connector: spec.name as "web_search" | "web_fetch",
                label: spec.name === "web_search"
                  ? t("web.search")
                  : t("web.read"),
              },
            },
          }
        : effect;
      const untrustedDestinations = flagged.size
        ? [...flagged]
        : transfers.filter((t) => !t.trusted).map((t) => t.destination);
      const singleUntrustedTarget = !trustedDisclosure && risk !== "low"
        ? resolveSingleUntrustedTarget(this.state, untrustedDestinations)
        : undefined;
      const otherAppTrustTarget = singleUntrustedTarget?.kind === "other-app" ? singleUntrustedTarget : undefined;
      const mcpServer = spec.app === "mcp" && !trustedDisclosure && risk !== "low" && spec.scheduledConnector?.startsWith("mcp:")
        ? this.state.mcpServers.find((s) => s.id === spec.scheduledConnector!.slice(4))
        : undefined;
      const mcpTrustTarget: DisclosureTrustTarget | undefined = mcpServer
        ? { kind: "mcp" as const, serverId: mcpServer.id, label: mcpServer.name }
        : undefined;
      const resolvedEffectTrust = mcpTrustTarget ?? otherAppTrustTarget ?? (wasAllowedByScope ? singleUntrustedTarget : undefined);
      const effectiveEffect = resolvedEffectTrust && !webTrustEffect.card.disclosureTrustTarget
        ? { ...webTrustEffect, card: { ...webTrustEffect.card, noAlways: false, disclosureTrustTarget: resolvedEffectTrust } }
        : webTrustEffect;
      if (mcpTrustTarget && review.outcome === "ask" && !review.request.disclosureTrustTarget) {
        review = { ...review, request: { ...review.request, noAlways: false, disclosureTrustTarget: mcpTrustTarget } };
      }
      // When an unverified Other-app call with a chat-grant offer (noAlways: false) hits a medium/high
      // disclosure risk while disclosurePolicy is still "ask", switch the offer to Always trust for
      // that Other app (action/chat grants are never saved on high/medium disclosure, while clean-chat
      // high-risk delete/send/lasting calls keep noAlways: true).
      if (
        otherAppTrustTarget &&
        review.outcome === "ask" &&
        !review.request.disclosureTrustTarget &&
        !review.request.noAlways &&
        (risk === "medium" || risk === "high")
      ) {
        review = { ...review, request: { ...review.request, noAlways: false, disclosureTrustTarget: otherAppTrustTarget } };
      }
      // A verified, grantable connector action also needs a trusted destination, or the same call asks
      // again. Offer both when the data could not be verified. Flagged data (medium/high) offers trust
      // alone: action grants themselves are never saved on high/medium disclosure.
      if (
        review.outcome === "ask" &&
        !trustedDisclosure &&
        risk !== "low" &&
        !review.request.disclosureTrustTarget &&
        !review.request.noAlways &&
        review.request.reason !== "unverified-tool" &&
        Boolean(review.grant || review.sensitiveGrants?.length)
      ) {
        const destApps = new Set(untrustedDestinations.map((d) => d.split(":")[0]).filter(Boolean));
        const connOwner = this.connection(review.request.app ?? spec.app);
        const pluginOwner = !connOwner && spec.pluginId ? getPlugin(spec.pluginId) : undefined;
        const fallbackTrust: DisclosureTrustTarget | undefined =
          connOwner && connOwner.disclosurePolicy !== "trust" && destApps.size <= 1
            ? { kind: "connection" as const, app: connOwner.app, label: connOwner.name }
            : pluginOwner?.disclosure && spec.pluginId && destApps.size <= 1 && risk !== "uncertain"
              ? { kind: "plugin" as const, pluginId: spec.pluginId, label: pluginOwner.manifest.name }
              : undefined;
        if (fallbackTrust) {
          review = { ...review, request: { ...review.request, noAlways: false, disclosureTrustTarget: fallbackTrust } };
        }
      }
      review = restrictDisclosureTrust(review, flagged);
      if (staged && !staged.automatic && review.outcome === "allow") review = { outcome: "ask", request: effectiveEffect.card };
      review = applyDisclosureReview(review, effectiveEffect, risk, this.state.settings.locale, staged, this.trackedPrivateTokens);
      if (unreadable && review.outcome === "ask" && !review.request.noAlways) {
        review = { ...review, request: { ...review.request, noAlways: true, oneTimeReason: "high-risk-disclosure" } };
        delete review.request.disclosureTrustTarget;
      }
      review = restrictDisclosureTrust(review, flagged);
      if (transfers.length > 1 && flagged.size && review.outcome === "ask") {
        review.request.fields.push({ label: t("label.dataDestination"), value: [...flagged].join(", ") });
      }
    }
    if (scheduledAccessChanged() || policyAtReview !== this.providerPolicyBinding(spec, args, context)) {
      if (staged) await getBrokerClient().call("web.discard", { id: staged.id }).catch(() => {});
      return "The connector permission changed. Review the action again.";
    }
    let browserGrant: BrowserSessionGrant | undefined;
    if (review.outcome === "ask") {
      const blocked = await this.ask(callId, spec, args, review, signal, context, staged, undefined, readBinding, checkDisclosure,
        grant => { browserGrant = grant; });
      if (blocked) {
        if (staged) await getBrokerClient().call("web.discard", { id: staged.id }).catch(() => {});
        this.callBindings.delete(callId);
        return blocked;
      }
    }
    if (scheduledAccessChanged()) {
      if (staged) await getBrokerClient().call("web.discard", { id: staged.id }).catch(() => {});
      return "Scheduled connector access changed. Review the request again.";
    }
    const folder = review.outcome === "ask" ? review.request.folderPermission : undefined;
    if (baseRequest && folder && JSON.stringify(baseRequest.folderPermission) !== JSON.stringify(folder)) {
      baseRequest.folderPermission = folder;
      reviewedAction = JSON.stringify(baseRequest);
    }
    const trustTarget = review.outcome === "ask" ? review.request.disclosureTrustTarget : undefined;
    const trustActive = trustTarget && disclosureTrusted(this.state, trustTarget, target, this.scheduled);
    if (!trustedDisclosure && trustActive && spec.review) {
      const refreshed = spec.review(args ?? {}, context);
      if (refreshed.outcome === "refuse") {
        if (staged) await getBrokerClient().call("web.discard", { id: staged.id }).catch(() => {});
        return refreshed.reason;
      }
      reviewedAction = refreshed.outcome === "ask" ? JSON.stringify(refreshed.request) : undefined;
    }
    const localOnly = review.outcome === "allow" && review.localOnly === true;
    const policy = this.providerPolicyBinding(spec, args, context);
    const snapshot = wasmAssembleAuthorization(this.authorizationFacts(spec, effect !== undefined, {
      action: digest, target, accounts: readBinding, policy, disclosure: provenance, scheduleScope: scheduledPolicy,
    }));
    this.callBindings.set(callId, { snapshot, digest, browserGrant, folder, expires: Date.now() + 300_000, provenance, egressPermit: staged?.id, accounts: readBinding, action: reviewedAction, target, checkDisclosure, policy, localOnly, directEffect });

    const entry = this.activities.get(callId);
    if (entry?.part.status === "waiting") this.setStep(callId, { status: "running" });
    return null;
  }

  private providerPolicyBinding(spec: Pick<ToolSpec, "app" | "pluginId" | "scheduledConnector" | "scheduledScopes" | "dispatchPolicyKey">, args: unknown, context: ToolContext): string {
    const scopes = new Set([spec.app, ...(spec.scheduledScopes?.(args) ?? [])]);
    return JSON.stringify([spec.pluginId ? extensionEnrollment(this.userId, spec.pluginId) : undefined, this.scheduled ? scheduledAccessBinding(this.state, spec, args) : undefined, spec.app === "composio" || spec.scheduledConnector === "composio" ? composioDisclosureBinding(this.state) : undefined, spec.dispatchPolicyKey?.(context), [...scopes],
      this.state.mcpServers.filter(s => spec.scheduledConnector === "mcp:" + s.id).map(s => [s.id, permissionRevision(s), s.enabled, s.access, s.disclosurePolicy]),
      this.state.otherApps.filter(a => scopes.has("other:" + a.id)).map(a => {
        const prefix = `["other-app",${JSON.stringify(a.id)},`;
        const activeChatGrants = (this.chat.readGrants ?? []).filter(g => g.startsWith(prefix));
        const grantRevs = activeChatGrants.map(g => [g, this.chat.readGrantRevisions?.[g] ?? 0]);
        return [a.id, permissionRevision(a), a.access, a.disclosurePolicy, activeChatGrants, grantRevs];
      }),
      this.state.connections.filter(c => scopes.has(c.app)).map(connectionPolicyBinding)]);
  }

  /** Applies the same revocation and cancellation checks to discovery, execution and their child requests. */
  private async withProviderPolicy<T>(spec: ToolSpec, args: unknown, context: ToolContext, signal: AbortSignal | undefined,
    accounts: string | undefined, expires: number, work: () => T | Promise<T>, resolvingTarget = false, checkDisclosure?: () => void,
    directEffect?: Review["directEffect"]): Promise<T> {
    const binding = () => this.providerPolicyBinding(spec, args, context);
    const plan = () => spec.accountReads ? this.accountReadPlan(spec, args).binding : accounts;
    let original = binding();
    const cancelled = signal ? AbortSignal.any([signal, this.stopController.signal]) : this.stopController.signal;
    const check = () => {
      checkDisclosure?.();
      if (resolvingTarget && (!spec.targetReadsAccount || accounts === undefined))
        throw new Error("Provider access during target lookup requires a reviewed account read.");
      if (cancelled.aborted || !this.isLive() || Date.now() >= expires ||
          !this.todayCurrent() || !this.taskCurrent() ||
          (spec.pluginId && !hasActiveExtension(this.userId, spec.pluginId)) ||
          (this.scheduled && !canScheduleTool(this.state, spec, args)) || binding() !== original || accounts !== plan())
        throw new Error("The connector permission changed or expired. Review the action again.");
    };
    return whileWaiting({ unchanged: () => binding() === original && accounts === plan(), adopt: () => { original = binding(); accounts = plan(); } },
      () => withProviderDispatch(check, cancelled, work, directAuthorization(spec, args, context, resolvingTarget, directEffect), this.unattended));
  }

  private resolveToolTarget(spec: ToolSpec, args: unknown, signal: AbortSignal | undefined, accounts?: string, expires = Date.now() + 300_000, checkDisclosure?: () => void) {
    return this.withProviderPolicy(spec, args, this.ctx, signal, accounts, expires,
      () => spec.targetIdentity!(args ?? {}, this.ctx), true, checkDisclosure);
  }

  private accountReadPlan(spec: ToolSpec, args: unknown) {
    return planAccountReads(spec.accountReads?.(args ?? {}, this.ctx) ?? [], runConnections(this.state, this), this.chat, this.state.settings.locale);
  }

  /** Check exact returned fields under their original account. All other copies keep full provenance. */
  modelIdentifierMatch(outgoing: unknown, promptParts?: readonly ModelPromptPart[]): boolean {
    const match = (value: unknown, tokens: string[]) => this.requiresOneTimeConsent(value, tokens, { includeInjectionFloor: false });
    const all = this.trackedPrivateTokens;
    if (!match(outgoing, all)) return false;
    if (!outgoing || typeof outgoing !== "object") return true;
    const matchText = (text: string, tool?: string) => {
      const receipt = tool ? this.callDigest(tool, text) : undefined;
      const owners = receipt ? this.resultOwners.get(receipt) : undefined;
      if (!owners?.length) return match(text, all);
      const selfTokens = receipt ? this.resultSelfTokens.get(receipt) : undefined;
      const outside = this.tokensOutsideAccounts(owners);
      return match(text, selfTokens?.size ? outside.filter(token => !selfTokens.has(token)) : outside);
    };
    const matchSections = (sections: readonly SystemPromptSection[]) =>
      sections.some(({ text: sectionText, source }) => {
        let tokens: string[];
        if (source === "profile") {
          tokens = [...this.privateTokens.keys()];
        } else if (source === "connected-tools") {
          tokens = this.connectedAccountIds.size
            ? [...this.privateTokens.keys()].filter(token => !this.connectedAccountIds.has(token))
            : [...this.privateTokens.keys()];
        } else {
          tokens = this.tokensOutsideAccount(source);
        }
        return match(sectionText, tokens);
      });
    const matchSystemText = (text: unknown) => {
      if (typeof text !== "string" || !this.systemSections.length || this.systemSections.map(s => s.text).join("\n\n") !== text) {
        return match(text, all);
      }
      return matchSections(this.systemSections);
    };
    const isCurrentUserText = (text: string) =>
      Boolean(this.userText && (text === this.userText || text === claudeCliText(this.userText)));
    const isRecordedHistory = (role: "assistant" | "user", text: string) => {
      const trimmed = text.trim();
      return Boolean(trimmed && this.assistantMessageModels.get(this.callDigest(`history:${role}`, trimmed)) === this.modelDestination);
    };
    const inspectUserText = (text: string): boolean => {
      for (const [ctxText, sections] of this.turnContextBlocks) {
        if (text === ctxText) return matchSections(sections);
        const prefix = `${ctxText}\n\n`;
        if (text.startsWith(prefix)) {
          // A skill the person started comes between what the app adds and what they typed.
          return matchSections(sections) || inspectUserText(text.slice(prefix.length));
        }
      }
      if (isCurrentUserText(text) || isRecordedHistory("user", text)) {
        return match(text, []);
      }
      return match(text, all);
    };
    const inspectMessage = (value: unknown, standalone = false, isHistoricalTurnMessage = false) => {
      if (!value || typeof value !== "object") return match(value, all);
      // A message already reviewed and sent to this exact model earlier in this live turn does not re-prompt on subsequent steps.
      if (!standalone && isHistoricalTurnMessage && this.sentTurnMessages.get(this.callDigest("turn-sent", value)) === this.sentTurnBinding(value)) {
        return false;
      }
      const { content, ...fields } = value as Record<string, unknown>;
      // Pi's `normalizeContext` folds `systemPrompt` and `tools` into a leading `{ role: "system" }` message.
      if (!standalone && fields.role === "system" && typeof content === "string") {
        return match(fields, all) || matchSystemText(content);
      }
      // User-authored text excludes cross-source identifier self-matching while preserving SECRET_PATTERNS (`F61`).
      // Recorded `<turn-context>` prefixes retain exact section provenance before evaluating the user-authored suffix.
      if (!standalone && fields.role === "user") {
        if (typeof content === "string") {
          return match(fields, all) || inspectUserText(content);
        }
        if (Array.isArray(content)) {
          const joined = content.every((part) => part?.type === "text" && typeof part.text === "string")
            ? content.map((part) => String(part.text)).join("")
            : "";
          if (joined) {
            return match(fields, all) || inspectUserText(joined);
          }
        }
      }
      // Exact assistant messages emitted by this same selected model (thinking/toolCall/reply) replay without cross-source self-match.
      if (!standalone && fields.role === "assistant" && this.assistantMessageModels.get(this.callDigest("assistant", value)) === this.modelDestination) {
        return match(value, []);
      }
      const tool = standalone ? fields.tool : fields.role === "toolResult" ? fields.toolName : undefined;
      if (typeof tool !== "string" || !Array.isArray(content)) return match(value, all);
      return match(fields, all) || content.some(part => {
        if (part?.type !== "text" || typeof part.text !== "string") return match(part, all);
        const { text, ...other } = part;
        return match(other, all) || matchText(text, tool);
      });
    };
    const obj = outgoing as Record<string, unknown>;
    if (typeof obj.tool === "string") return inspectMessage(obj, true);
    const { messages, systemPrompt, prompt, ...fields } = obj;
    const promptMatch = promptParts && promptParts.map(part => part.text).join("") === prompt
      ? promptParts.some(part => {
          if (part.sectionSource && this.turnContextSectionSources.has(part.text) && this.turnContextSectionSources.get(part.text) === part.sectionSource) {
            return matchSections([{ text: part.text, source: part.sectionSource }]);
          }
          if (!part.tool && (isCurrentUserText(part.text) || (part.historyRole && isRecordedHistory(part.historyRole, part.text)))) {
            return match(part.text, []);
          }
          return matchText(part.text, part.tool);
        })
      : typeof prompt === "string" && isCurrentUserText(prompt)
        ? match(prompt, [])
        : match(prompt, all);
    // Only the exact section assembled by the controller can use its original source's permission.
    const systemMatch = matchSystemText(systemPrompt);
    return promptMatch || systemMatch || match(fields, all) ||
      (Array.isArray(messages) ? messages.some((m, idx) => inspectMessage(m, false, idx < messages.length - 1)) : match(messages, all));
  }

  private requiresOneTimeConsent(value: unknown, tokens: readonly string[], opts?: { includeInjectionFloor?: boolean }): boolean {
    if (this.evidenceOverflow && value != null && (typeof value !== "string" || value.length > 0)) return true;
    return this.matchesSensitiveData(value, tokens, opts);
  }

  private matchesSensitiveData(value: unknown, tokens: readonly string[], opts?: { includeInjectionFloor?: boolean }): boolean {
    return deterministicDisclosureCheck({ outgoing: value, intent: "", sources: [] }, tokens, {
      trustIntent: false,
      includeInjectionFloor: opts?.includeInjectionFloor ?? true,
    }) === "high";
  }

  /** Strips historical messages already approved & sent to this exact model earlier in this live turn from re-assessment. */
  private assessmentOutgoing(outgoing: unknown): unknown {
    if (!this.sentTurnMessages.size || !outgoing || typeof outgoing !== "object") return outgoing;
    const obj = outgoing as Record<string, unknown>;
    const messages = obj.messages;
    if (!Array.isArray(messages) || messages.length < 2) return outgoing;
    const filtered = messages.filter((m, idx) =>
      idx === messages.length - 1 || this.sentTurnMessages.get(this.callDigest("turn-sent", m)) !== this.sentTurnBinding(m),
    );
    return filtered.length === messages.length ? outgoing : { ...obj, messages: filtered };
  }

  private desktopGrant() {
    if (this.liveDelegation) return undefined;
    const selected = effectiveChatModel(this.state, this.chat);
    const key = modelSelectionKey(selected);
    if (this.boundModelSelection !== key || (selected && this.modelDestination !== key)) return undefined;
    return desktopModelConsent(this.chatId, this.modelDestination);
  }

  private isVerifiedDesktopUserMessage(obj: Record<string, unknown>): boolean {
    if (obj.role !== "user") return false;
    if ("timestamp" in obj && !Number.isFinite(obj.timestamp)) return false;
    if (Object.keys(obj).some((k) => k !== "role" && k !== "content" && k !== "timestamp")) return false;
    let text: string | null = null;
    if (typeof obj.content === "string") {
      text = obj.content;
    } else if (
      Array.isArray(obj.content) &&
      obj.content.every((part) => Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"))
    ) {
      text = obj.content.map((part) => String((part as { text: string }).text)).join("");
    }
    if (text === null) return false;
    const isCurrent = (v: string) => Boolean(this.userText && (v === this.userText || v === claudeCliText(this.userText)));
    const isHistory = (v: string) => {
      const trimmed = v.trim();
      return Boolean(trimmed && this.assistantMessageModels.get(this.callDigest("history:user", trimmed)) === this.modelDestination);
    };
    for (const [ctxText] of this.turnContextBlocks) {
      if (text === ctxText) return true;
      const prefix = `${ctxText}\n\n`;
      if (text.startsWith(prefix)) {
        const rest = text.slice(prefix.length);
        return isCurrent(rest) || isHistory(rest);
      }
    }
    return isCurrent(text) || isHistory(text);
  }

  private isVerifiedSystemPromptEnvelope(metadata: Record<string, unknown>): boolean {
    for (const k of Object.keys(metadata)) {
      if (k !== "systemPrompt" && k !== "tools") return false;
    }
    if (metadata.systemPrompt !== undefined) {
      if (typeof metadata.systemPrompt !== "string" || !this.systemSections.length) return false;
      return metadata.systemPrompt === this.systemSections.map((s) => s.text).join("\n\n");
    }
    return true;
  }

  /** Remove only the exact content returned by the host for this tool call under its live model grant. */
  private desktopProjection(outgoing: unknown, grant: string | undefined, standaloneId?: string) {
    let covered = false, uncovered = false, mandatory = false;
    const seen = new Set<string>();
    const sentBinding = this.sentTurnBinding();
    const expectedSystemText = this.systemSections.length ? this.systemSections.map((s) => s.text).join("\n\n") : undefined;
    const inspect = (message: unknown, standalone = false) => {
      if (!grant || !message || typeof message !== "object") {
        uncovered = true;
        return message;
      }
      const obj = message as Record<string, unknown>;
      const tool = standalone ? obj.tool : obj.role === "toolResult" ? obj.toolName : undefined;
      if (typeof tool !== "string" || !tool.startsWith("desktop_")) {
        const knownSent = !standalone && this.sentTurnMessages.get(this.callDigest("turn-sent", message)) === this.sentTurnBinding(message);
        const knownAssistant = !standalone && obj.role === "assistant" && this.assistantMessageModels.get(this.callDigest("assistant", message)) === this.modelDestination;
        const knownSystem = !standalone && obj.role === "system" && typeof obj.content === "string" && expectedSystemText !== undefined && obj.content === expectedSystemText;
        const knownUser = !standalone && this.isVerifiedDesktopUserMessage(obj);
        if (!knownSent && !knownAssistant && !knownSystem && !knownUser) uncovered = true;
        return message;
      }
      const id = standalone ? standaloneId : obj.toolCallId;
      const receipt = typeof id === "string" ? this.desktopResults.get(id) : undefined;
      if (typeof id !== "string" || seen.has(id) || !receipt || receipt.grant !== grant || receipt.digest !== this.callDigest(tool, [obj.content, obj.isError]) ||
          ("timestamp" in obj && !Number.isFinite(obj.timestamp)) ||
          Object.keys(obj).some(k => !(standalone ? ["tool", "content", "isError"] : ["role", "toolName", "toolCallId", "timestamp", "content", "isError"]).includes(k))) {
        uncovered = true;
        return message;
      }
      seen.add(id);
      covered = true;
      for (const block of obj.content as { type: string; text?: string }[]) {
        if (block.type === "text" && this.requiresOneTimeConsent(block.text, this.tokensOutsideAccount("desktop"), { includeInjectionFloor: false })) mandatory = true;
      }
      return { ...obj, content: [] };
    };
    const obj = outgoing as Record<string, unknown> | null;
    if (obj && Array.isArray(obj.messages)) {
      const { messages, ...metadata } = obj;
      const envelope = this.callDigest(sentBinding, metadata);
      const envelopeOk = this.reviewedModelEnvelope === envelope || this.isVerifiedSystemPromptEnvelope(metadata);
      const projected = grant && envelopeOk ? messages.map(m => inspect(m)) : undefined;
      const authorized = Boolean(projected) && covered && !uncovered;
      return { value: authorized ? { ...metadata, messages: projected } : obj, covered: authorized, mandatory, envelope };
    }
    const value = inspect(outgoing, true);
    return { value, covered: covered && !uncovered, mandatory, envelope: undefined };
  }

  async reviewModelDisclosure(
    outgoing: unknown,
    signal?: AbortSignal,
    opaque = false,
    explicitCategories?: readonly ModelDisclosureCategory[],
    promptParts?: readonly ModelPromptPart[],
    unknownCategory = false,
    toolNameOverride?: string,
    standaloneId?: string,
  ): Promise<string | null> {
    const revision = this.disclosureProvenance();
    const t = translator(this.state.settings.locale);
    const changedMessage = t("disclosure.stopped");
    const reviewedDestination = this.modelDestination;
    const contextChanged = () =>
      reviewedDestination !== this.modelDestination ||
      this.stopped || signal?.aborted || !this.isLive() || !this.promptCurrent() || this.boundModelSelection !== this.selectedModelKey() || revision !== this.disclosureProvenance();
    // Strictly offline local models never leave the device; check live context/selection only
    // while retaining privateSources & disclosureEvidence in case the chat later switches to cloud.
    if (isLocalOnlyProvider(this.info.provider)) {
      return contextChanged() ? changedMessage : null;
    }
    this.credentialPlace = undefined;
    if (credentialFinding(outgoing) === "credential") {
      this.credentialPlace = locateCredential(outgoing, {
        request: this.userText,
        sections: [...this.systemSections, ...[...this.turnContextBlocks.values()].flat()],
        contexts: this.turnContextBlocks.keys(),
        parts: promptParts,
      });
      return t("disclosure.credentialsBlocked");
    }
    const destination = this.info.provider + " / " + this.info.id;
    const obj = outgoing && typeof outgoing === "object" ? outgoing as Record<string, unknown> : undefined;
    const toolName = toolNameOverride ?? (typeof obj?.tool === "string" ? obj.tool : undefined);
    const sources = chatModelSources(this.chat);
    const grant = this.desktopGrant();
    const projection = this.desktopProjection(outgoing, grant, standaloneId);
    if (projection.covered && this.usedDesktopGrant && this.usedDesktopGrant !== grant) return changedMessage;
    const desktopScope = projection.covered && (!toolName || toolName.startsWith("desktop_"));
    const effectiveSources = desktopScope ? sources.filter(source => source !== "desktop") : sources;
    const categories = desktopScope && explicitCategories && !effectiveSources.some(s => modelCategoriesForSource(s)?.includes("tools"))
      ? explicitCategories.filter(c => c !== "tools") : explicitCategories;
    const trustedSensitive = !this.liveDelegation && modelDisclosureRules(this.state, this.info.provider).sensitive === "trust";
    let assessedOutgoing = this.assessmentOutgoing(projection.value);
    if (this.liveDelegation) {
      if (this.modelDestination !== modelSelectionKey(LIVE_DELEGATE_MODEL)) return changedMessage;
      // The dedicated Pi envelope starts empty. Start covers its one proposed task, optional
      // picture and available tool schemas. Only newly added tool data needs an exposure review.
      if (assessedOutgoing && typeof assessedOutgoing === "object" && "messages" in assessedOutgoing &&
          Array.isArray(assessedOutgoing.messages)) {
        const results = assessedOutgoing.messages.filter(entry => entry.role === "toolResult");
        if (!results.length) return contextChanged() ? changedMessage : null;
        assessedOutgoing = results;
      }
    }
    const mandatoryMatch = !trustedSensitive && (projection.mandatory || this.modelIdentifierMatch(this.liveDelegation ? assessedOutgoing : projection.value, promptParts));
    // Tool images (such as page screenshots) can't be read by the checks. Trust for this
    // provider's sensitive data covers them, and the card offers that trust when they are the only gap.
    const images = !desktopScope && opaque;
    const uninspectable = (images && !trustedSensitive) || this.pendingPrivateReads > 0;
    const onlyImages = images && this.pendingPrivateReads === 0;
    const incomplete = (this.incompletePrivateEvidence || this.evidenceOverflow) && !(desktopScope && this.incompleteDesktopGrant === grant);
    const decision = await modelTransferDecision(this.state, toolName ? "tool-result" : "chat",
      { operation: "model_input", destination, outgoing: assessedOutgoing, intent: this.userText, sources: effectiveSources },
      { provider: this.info.provider, opaque: uninspectable || (!trustedSensitive && incomplete), signal, categories, unknown: unknownCategory, mandatoryMatch, liveDelegation: Boolean(this.liveDelegation) });
    if (projection.covered && grant !== this.desktopGrant()) return changedMessage;
    const policyChanged = () => modelDisclosureBinding(this.state) !== decision.policy;
    if (decision.changed || policyChanged() || this.boundModelSelection !== this.selectedModelKey()) return changedMessage;
    const { risk, missing } = decision;
    if (decision.needsReview) {
      const sourceLabels = formatPrivateSources(new Set(effectiveSources), this.state.settings.locale);
      // Each button changes exactly one kind of permission. A category grant never
      // changes the independent sensitive-data preference.
      const remember: ModelDisclosureCategory[] | "sensitive" | undefined =
        decision.unknown || (uninspectable && !onlyImages) || this.liveDelegation || credentialFinding(assessedOutgoing) ? undefined : missing.length ? missing : "sensitive";
      const card: ApprovalRequest = {
        kind: "send",
        app: "model-provider",
        noAlways: true,
        oneTimeReason: decision.unknown ? "unknown-model-source" : "high-risk-disclosure",
        account: destination,
        title: t("disclosure.sendPrivate"),
        fields: [
          { label: t("label.destination"), value: destination },
          ...(toolName ? [{ label: t("label.tool"), value: toolName }] : []),
          ...(sourceLabels ? [{ label: t("label.includes"), value: sourceLabels }] : []),
        ],
        details: reviewJson(outgoing),
      };
      const review = applyDisclosureReview({ outcome: "ask", request: card }, { card, destination, outgoing }, risk, this.state.settings.locale);
      if (review.outcome !== "ask") return "Could not review the model input.";
      const rememberLabel = t("disclosure.remember");
      if (remember === "sensitive") {
        review.request.fields.push({ label: rememberLabel, value: t("disclosure.rememberTrust") });
      } else if (remember) {
        const scope = formatDisclosureCategories(remember, this.state.settings.locale);
        review.request.fields.push({ label: rememberLabel, value: t("disclosure.rememberAllow", { scope }) });
      } else if (decision.unknown) {
        review.request.fields.push({ label: t("disclosure.once"), value: t("disclosure.noCategory") });
      }
      const blocked = await this.ask(newId("model"), { name: "model_input", app: "model-provider",
        onAlways: () => {
          if (!remember || policyChanged() || this.boundModelSelection !== this.selectedModelKey() || !this.isLive() || this.stopped || signal?.aborted || revision !== this.disclosureProvenance()) return;
          if (remember === "sensitive") setModelDisclosureSensitive(this.userId, "trust", this.info.provider);
          else setModelDisclosureCategories(this.userId, remember, "allow", this.info.provider);
        } }, {}, review, signal, this.ctx, undefined, remember);
      if (blocked) return blocked;
      // The explicit decision covers this exact transfer under any stricter settings adopted while the card was open.
    }
    if (contextChanged() || (projection.covered && grant !== this.desktopGrant())) return changedMessage;
    if (projection.covered) this.usedDesktopGrant ??= grant;
    if (projection.envelope) this.reviewedModelEnvelope = projection.envelope;
    return null;
  }

  /** The browser is already open. Declining or losing the offer must leave that tool result intact. */
  async offerBrowserModelSwitch<T>(
    sessionActive: () => Promise<boolean>,
    signal: AbortSignal,
    prepare: (target: ModelInfo) => Promise<T>,
  ): Promise<T | undefined> {
    const eligible = () => !this.stopped && !signal.aborted && this.isLive() && this.promptCurrent() &&
      !this.scheduled && !this.unattended && !this.liveDelegation && !this.externalChat && !this.todayRunId &&
      !this.usedDesktopGrant && !hasDesktopFullControlConsent(this.chatId) && this.boundModelSelection === this.selectedModelKey();
    if (!eligible() || this.cardsShown >= MAX_CARDS_PER_TURN) return;
    const target = await hostedBrowserModel(this.info);
    if (!target || !eligible()) return;
    const checkDestination = this.modelDestinationCheck();
    const t = translator(this.state.settings.locale);
    const provider = target.provider === "google" ? "Google" : "OpenRouter";
    let prepared: T | undefined;
    const blocked = await this.ask(newId("model"), {
      name: "browser_model_switch", app: "model-provider",
      onApprove: async () => {
        // Bind the decision to exactly the displayed provider, even if the preferred route has changed.
        checkDestination();
        if (!eligible()) throw new Error("The browser session changed.");
        const ready = await hostedBrowserModel(this.info);
        if (!eligible() || modelSelectionKey(ready) !== modelSelectionKey(target)) throw new Error("The offered model is unavailable.");
        prepared = await prepare(target);
        if (!await sessionActive() || !eligible()) throw new Error("The browser session changed.");
        checkDestination();
        this.activeModel = target;
        this.boundModelSelection = modelSelectionKey(target);
        touchChat(this.userId, this.chat, { model: { provider: target.provider, id: target.id } });
      },
    }, {}, {
      outcome: "ask",
      request: {
        app: "model-provider", kind: "send", noAlways: true, oneTimeReason: "browser-model-switch",
        account: provider, title: t("plugin.browser.modelSwitch.title"),
        body: t("plugin.browser.modelSwitch.body", { provider }), fields: [],
      },
    }, signal);
    if (blocked) return;
    this.nextMessage();
    return prepared;
  }

  private stopForApproval(callId: string, approval: ScheduleStop): string {
    const message = runtimeMessage(this.state.settings.locale, "schedule.stopped", { title: approval.title });
    this.stoppedFor = approval;
    this.current.stoppedFor = approval;
    this.setStep(callId, { status: "blocked", summary: message });
    this.endText();
    this.textDelta(message);
    this.stop();
    return message;
  }

  private async ask(callId: string, spec: Pick<ToolSpec, "app" | "name" | "pluginId" | "onAlways" | "onApprove" | "targetIdentity">, args: unknown, review: Extract<Review, { outcome: "ask" }> | ReadReview, signal?: AbortSignal, context = this.ctx, staged?: StagedWebReview & { id: string; details: string; expires?: number }, modelGrant?: ModelDisclosureScope, approvedReads?: string, checkDisclosure?: () => void, acceptBrowserGrant?: (grant: BrowserSessionGrant) => void, onDesktopSessionApproved?: () => void, expiresAt?: number): Promise<string | null> {
    if (this.stopped || signal?.aborted) return "Stopped.";
    const { userId, chat } = this;
    const { request } = review;
    const grant = review.grant;
    const sensitiveGrants = "sensitiveGrants" in review ? review.sensitiveGrants : undefined;
    const readDuration = "readDuration" in request ? request.readDuration : undefined;
    const shown = grant ? this.connection(grant.app) : this.connection(request.app ?? spec.app);
    // Built-in web tools can remember only the disclosure scope shown on their card.
    const highRiskKind = request.kind === "delete" || request.kind === "share" || request.kind === "send";
    const builtIn = spec.app === "web" && isBuiltInConnector(spec.name) ? spec.name : undefined;
    const webPermission = builtIn && request.webPermission && ownsWebPermission(builtIn, request.webPermission.kind) ? request.webPermission : undefined;
    const alternatives = builtIn && webPermission ? request.webPermissionAlternatives?.filter(p => ownsWebPermission(builtIn, p.kind)) : undefined;
    const disclosureTrustTarget = !request.noAlways ? request.disclosureTrustTarget : undefined;
    const chatGrantTarget = !request.noAlways ? request.chatGrantTarget : undefined;
    const healthReadTarget = !request.noAlways && "healthReadTarget" in request ? request.healthReadTarget : undefined;
    const actionGrants = sensitiveGrants?.length ? sensitiveGrants : grant ? [grant] : [];
    const canRememberAction = request.kind !== "read" && !highRiskKind && Boolean(grant || request.folderPermission);
    const task = this.scheduled && Boolean(chat.scheduledTaskId && !chat.todayRunId);
    const changes = !this.scheduled || task ? changeAccess(actionGrants, task) : undefined;
    // The vault reviews every file transfer. A task's card must not offer a choice that would stop the next run again.
    const unsavable = task && "fileTransfer" in review && review.fileTransfer === true;
    const resolvedApp = request.app ?? spec.app ?? "local-files";
    const browserPolicy = browserToolPolicy(spec.name, spec, resolvedApp);
    const rememberOffer = ((): RememberOffer | undefined => {
      if (modelGrant) return { kind: "model-disclosure", scope: modelGrant };
      if (request.noAlways || unsavable) return undefined;
      if ("accountConsent" in review && review.accountConsent && spec.onAlways && resolvedApp === review.accountConsent.offer.app) {
        return review.accountConsent.offer;
      }
      const trust = disclosureTrustTarget?.kind === "connection" ? disclosureTrustTarget : undefined;
      const pairs = trust && actionGrants.every(g => g.app === trust.app) && (sensitiveGrants?.length || (canRememberAction && grant));
      if (disclosureTrustTarget && !pairs) {
        if (disclosureTrustTarget.kind === "plugin" && (
          disclosureTrustTarget.pluginId !== spec.pluginId || resolvedApp !== spec.pluginId ||
          !Object.hasOwn(DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints, spec.pluginId) ||
          (isLookupDisclosurePlugin(spec.pluginId)
            ? request.reason !== "read-disclosure" || !spec.targetIdentity || !context.reviewedTarget
            : !getPlugin(spec.pluginId)?.disclosure)
        )) return undefined;
        const target: DisclosureTrustTarget =
          disclosureTrustTarget.kind === "composio" && this.scheduled
            ? { ...disclosureTrustTarget, scheduled: true }
            : disclosureTrustTarget;
        return { kind: "disclosure-trust", target };
      }
      if (request.browserSite && browserPolicy && !this.scheduled && acceptBrowserGrant) {
        return { kind: "browser-site", site: request.browserSite };
      }
      if (webPermission) {
        return { kind: "web-scope", primary: webPermission, alternatives: alternatives ?? [] };
      }
      if (chatGrantTarget) return { kind: "other-app-chat", target: chatGrantTarget };
      if (request.kind === "read" && "pluginReadTarget" in request && request.pluginReadTarget &&
          (!this.scheduled || canScheduleConnector(this.state, request.pluginReadTarget.pluginId)) && spec.targetIdentity && context.reviewedTarget &&
          spec.pluginId === request.pluginReadTarget.pluginId && spec.app === spec.pluginId && resolvedApp === spec.app) {
        return { kind: "plugin-read-auto", target: request.pluginReadTarget };
      }
      if (healthReadTarget) {
        const target = this.scheduled ? { ...healthReadTarget, scheduled: true } : healthReadTarget;
        return { kind: "health-read-auto", target };
      }
      if (sensitiveGrants?.length) {
        return { kind: "sensitive", app: resolvedApp, scopes: sensitiveGrants.map(g => g.sensitive), ...(trust ? { trust } : {}) };
      }
      if (canRememberAction && request.folderPermission && request.folderScope) {
        return { kind: "folder-write", path: request.folderScope, scheduled: Boolean(this.scheduled) };
      }
      if (canRememberAction && grant) {
        return { kind: "standing", app: resolvedApp, ...(trust ? { trust } : {}) };
      }
      return undefined;
    })();
    // Resolve after all disclosure, identity and scheduling restrictions. An
    // unclassified request must never reach a live card or a schedule receipt.
    const oneTimeReason = !modelGrant && request.noAlways ? request.oneTimeReason
      : unsavable ? "ungrantable-action" : undefined;
    const consent = resolveCardConsent(rememberOffer, oneTimeReason, {
      app: resolvedApp, kind: request.kind, reason: request.reason, tool: spec.name,
      destinationOnly: staged?.destinationOnly, privateOrigin: staged?.privateOrigin,
      unverifiedLookup: spec.app === "composio" && "transfers" in review &&
        Boolean(review.transfers?.some(t => t.unverifiedLookup)),
      multipleDestinations: "transfers" in review && new Set(review.transfers?.map(t => t.destination)).size > 1,
      verifiedRead: Boolean("accountConsent" in review && review.accountConsent || request.healthReadTarget ||
        (request.kind === "read" && request.pluginReadTarget)),
      hasReusableTarget: !unsavable && Boolean(request.disclosureTrustTarget || request.webPermission || request.chatGrantTarget || grant || sensitiveGrants?.length),
    });
    const browserSession = !this.scheduled && acceptBrowserGrant &&
      (browserPolicy === "open" || isBrowserPageAction(browserPolicy)) ? request.browserSession : undefined;
    const desktopSession = !this.scheduled && resolvedApp === "desktop" ? request.desktopSession : undefined;
    const offerChatTyping = browserPolicy === "typing" &&
      canAllowBrowserChatTyping(resolvedApp, rememberOffer, browserSession);
    const rawAccount = request.account ?? shown?.account;
    const signed = !staged ? request.signedReview : undefined;
    const stopInvalidConfirmation = () => {
      const message = runtimeMessage(this.state.settings.locale, "approval.invalidConfirmation");
      this.setStep(callId, { status: "blocked", summary: message });
      return message;
    };
    if (!consent) return stopInvalidConfirmation();
    let signedHash: string | undefined;
    if (signed) {
      // A broker-issued ID gets one decision, even if the first card was denied.
      if (!spec.pluginId || spec.pluginId !== resolvedApp || !request.noAlways || request.detailsFormat !== "json" ||
          !request.details || !signed.id || !(signed.expires > Date.now()) || this.signedReviewIds.has(signed.id)) {
        return stopInvalidConfirmation();
      }
      signedHash = createHash("sha256").update(request.details).digest("hex");
      this.signedReviewIds.add(signed.id);
    }
    const readGrant = rememberOffer?.kind === "account-read-auto" && "accountConsent" in review
      ? review.accountConsent?.grant : undefined;
    const card: ApprovalPart = {
      type: "approval",
      ...(changes && (rememberOffer?.kind === "sensitive" || rememberOffer?.kind === "standing") ? { changeAccess: changes } : {}),
      ...(readGrant && readDuration && rememberOffer?.kind === "account-read-auto" ? {
        readAccess: {
          app: rememberOffer.app, duration: readDuration, connectedAt: readGrant.connectedAt,
          fingerprint: createHash("sha256").update(JSON.stringify(readGrant.accountId)).digest("hex"),
          ...(readGrant.providerScope ? { providerScope: readGrant.providerScope } : {}),
        },
      } : {}),
      id: staged?.id ?? signed?.id ?? newId("part"),
      ...(staged || signed ? { verifyDisplayedRequest: true } : {}),
      app: resolvedApp,
      kind: request.kind,
      reason: request.reason,
      actionCount: request.actionCount,
      title: showInvisible(request.title),
      account: rawAccount !== undefined ? showInvisible(rawAccount) : undefined,
      fields: request.fields.map((f) => ({
        label: reviewLabel(f.label),
        value: showInvisible(f.value),
        ...(f.source ? { source: f.source } : {}),
      })),
      body: request.body !== undefined ? showInvisible(request.body) : undefined,
      ...(modelGrant === "images" && request.ocrPreview
        ? { previews: [{ ...request.ocrPreview, label: showInvisible(request.ocrPreview.label) }] } : {}),
      details: staged?.details ?? (request.detailsFormat === "json" || request.app === "model-provider" ? request.details : request.details !== undefined ? showInvisible(request.details) : undefined),
      partial: request.partial || undefined,
      readDuration,
      ...(request.temporaryStorage ? { temporaryStorage: true } : {}),
      ...(request.actionScopes?.length ? { actionScopes: request.actionScopes } : {}),
      ...(rememberOffer?.kind === "web-scope"
        ? { webPermission: rememberOffer.primary, webPermissionAlternatives: rememberOffer.alternatives }
        : {}),
      ...(rememberOffer?.kind === "folder-write"
        ? { folderScope: rememberOffer.path, ...(rememberOffer.scheduled ? { folderScopeScheduled: true } : {}) }
        : {}),
      ...(browserSession ? { browserSession } : {}),
      ...(desktopSession ? { desktopSession } : {}),
      ...(offerChatTyping ? { browserChatTyping: true } : {}),
      ...(this.scheduled ? { scheduled: true } : {}),
      ...consent,
      ...(rememberOffer?.kind === "sensitive" ? { sensitiveScopes: rememberOffer.scopes } : {}),
      ...(spec.name === "model_input" || modelGrant === "images" ? { modelDisclosureProvider: this.info.provider } : {}),
      ...(rememberOffer?.kind === "model-disclosure" ? (rememberOffer.scope === "images" ? {} : rememberOffer.scope === "sensitive" ? { modelDisclosureSensitive: true as const } : { modelDisclosureCategories: rememberOffer.scope })
        : {}),
      ...(rememberOffer?.kind === "disclosure-trust" ? { disclosureTrustTarget: rememberOffer.target } : {}),
      ...(rememberOffer?.kind === "other-app-chat" ? { chatGrantTarget: rememberOffer.target } : {}),
      ...(rememberOffer?.kind === "health-read-auto" ? { healthReadTarget: rememberOffer.target } : {}),
      status: "pending",
    };
    if (this.unattended) {
      const t = translator(this.state.settings.locale);
      const stopReason =
        card.reason === "read-disclosure"
          ? t("approval.lookup")
          : card.reason === "unverified-tool"
            ? t("approval.unverified")
            : card.app === "model-provider"
              ? t("approval.model")
              : card.kind === "read"
                ? t("approval.read")
                : card.kind === "send" || card.kind === "invite"
                  ? t("approval.send")
                  : card.kind === "share"
                    ? t("approval.share")
                    : card.kind === "delete"
                      ? t("approval.delete")
                      : t("approval.write");
      const stop: ScheduleStop = {
        title: card.title,
        app: card.app,
        account: card.account,
        kind: card.kind,
        reason: stopReason,
        ...(consent.canAlways ? { remember: consent.remember } : { oneTimeReason: consent.oneTimeReason }),
        ...(card.readAccess ? { readAccess: card.readAccess } : {}),
        ...(card.changeAccess ? { changeAccess: card.changeAccess } : {}),
        ...(card.readDuration ? { readDuration: card.readDuration } : {}),
        ...(card.temporaryStorage ? { temporaryStorage: true } : {}),
        fields: card.fields.map(({ label, value }) => ({ label, value })),
      };
      if (card.remember && chat.scheduledTaskId && !chat.todayRunId) {
        offerSchedulePermission(userId, chat, stop, spec, args, review, context.reviewedTarget);
      }
      return this.stopForApproval(callId, stop);
    }
    if (++this.cardsShown > MAX_CARDS_PER_TURN) {
      this.setStep(callId, { status: "blocked", summary: "Too many approval requests" });
      return "This turn has shown too many approval requests. Stop and let the user decide how to continue.";
    }
    const cardPolicy = this.providerPolicyBinding(spec, args, context);
    if (this.liveDelegation && !this.onPromptWaiting) return "Live Desktop review unavailable.";
    if (this.onPromptWaiting) await this.onPromptWaiting(true, { messageId: this.current.id, card });
    if (this.stopped || signal?.aborted) return "Stopped.";
    this.addPart(this.current, card);
    this.setStep(callId, { status: "waiting" });
    if (this.isLive()) touchChat(userId, chat, { waiting: "approval" });
    if (!this.liveDelegation) alertForChat(userId, chat.id);
    const decision = await this.waitFor(card, signal, staged?.expires ?? signed?.expires ?? expiresAt);
    clearReviewPayload(card);
    if (this.onPromptWaiting) await this.onPromptWaiting(false);
    if (this.isLive()) touchChat(userId, chat, { waiting: null });
    if (decision?.decision === "approve") {
      // The broker checks the same commitment independently before dispatch.
      // Never record a mismatched or stale confirmation as an approved action.
      if (signed && (!signedHash || decision.displayedHash !== signedHash || signed.expires <= Date.now() ||
          decision.always || decision.webPermissionKind || decision.browserSession || decision.browserChatTyping || decision.desktopSession)) {
        card.status = "expired";
        this.updatePart(this.current, card);
        return stopInvalidConfirmation();
      }
      const remember = decision.always === true && consent.canAlways && decision.via === "click";
      const rememberTyping = offerChatTyping && decision.browserChatTyping === true && decision.via === "click";
      const rememberDesktopSession = Boolean(desktopSession && decision.desktopSession === true && decision.via === "click");
      let savedConsent = false;
      try {
        checkDisclosure?.();
        if ((isBrowserPageAction(browserPolicy) || browserPolicy === "payload") && (remember || rememberTyping || decision.browserSession)) {
          const tool = this.specs.get(spec.name);
          if (!tool?.targetIdentity || !context.reviewedTarget ||
              await this.resolveToolTarget(tool, args, signal, approvedReads) !== context.reviewedTarget) {
            throw new Error("The browser target changed.");
          }
          checkDisclosure?.();
        }
        if (rememberOffer?.kind === "disclosure-trust" && rememberOffer.target.kind === "plugin" &&
            isLookupDisclosurePlugin(rememberOffer.target.pluginId)) {
          const tool = this.adapterCalls.get(callId) ?? this.specs.get(spec.name);
          if (!tool?.targetIdentity || tool.pluginId !== rememberOffer.target.pluginId ||
              await this.resolveToolTarget(tool, args, signal, approvedReads) !== context.reviewedTarget ||
              !hasActiveExtension(userId, tool.pluginId)) throw new Error("The linked account changed.");
          const current = tool.review?.(args ?? {}, context);
          if (current?.outcome !== "allow" || !current.readOnly || current.sendsContent || tool.outboundDisclosure) {
            throw new Error("The read permission changed.");
          }
        }
        if (rememberOffer?.kind === "plugin-read-auto") {
          const tool = this.adapterCalls.get(callId) ?? this.specs.get(spec.name);
          const { pluginId } = rememberOffer.target;
          if (!tool?.targetIdentity || tool.pluginId !== pluginId ||
              (await this.resolveToolTarget(tool, args, signal, approvedReads)) !== context.reviewedTarget ||
              !hasActiveExtension(userId, pluginId)) throw new Error("The linked account changed.");
          const current = tool.review?.(args ?? {}, context);
          if (current?.outcome !== "ask" || current.request.kind !== "read" ||
              JSON.stringify(current.request.pluginReadTarget) !== JSON.stringify(rememberOffer.target) ||
              current.chatGrant !== ("chatGrant" in review ? review.chatGrant : undefined)) {
            throw new Error("The read permission changed.");
          }
        }
        if (request.folderPermission) {
          const tool = this.adapterCalls.get(callId) ?? this.specs.get(spec.name);
          if (!tool || (tool.targetIdentity && (await this.resolveToolTarget(tool, args, signal, approvedReads)) !== context.reviewedTarget)) {
            throw new Error("The reviewed file changed.");
          }
          const current = tool.review?.(args ?? {}, context);
          if (current?.outcome !== "ask" || JSON.stringify(current.request.folderPermission) !== JSON.stringify(request.folderPermission)) {
            throw new Error("The shared folder changed.");
          }
        }
        if (!this.isLive() || this.stopped || signal?.aborted || !this.taskCurrent() || cardPolicy !== this.providerPolicyBinding(spec, args, context)) throw new Error("Connector permission changed.");
        const upgradingRead = remember && (rememberOffer?.kind === "plugin-read-auto" ||
          rememberOffer?.kind === "account-read-auto" || rememberOffer?.kind === "health-read-auto");
        if (!upgradingRead && "chatGrant" in review && review.chatGrant && (!("chatGrantRevision" in review) || (chat.readGrantRevisions?.[review.chatGrant] ?? 0) === review.chatGrantRevision)) {
          const grants = chat.readGrants ?? [];
          if (!grants.includes(review.chatGrant)) commitPermission(chat, { readGrants: [...grants, review.chatGrant] });
          card.readDuration = "chat";
        }
        if (browserSession && decision.browserSession && decision.via === "click") {
          const { scopeId, origin, revision } = browserSession;
          card.requestedBrowserSession = decision.browserSession;
          acceptBrowserGrant?.({ scopeId, origin, revision, choice: decision.browserSession,
            ...(decision.rememberBrowserResources && decision.browserSession.resources && canRememberBrowserResources(card) ?
              { rememberResources: true } : {}) });
        }
        if (rememberDesktopSession) {
          card.savedDesktopSession = true;
          onDesktopSessionApproved?.();
        }
        const approveCtx = rememberDesktopSession
          ? (Object.defineProperties({}, {
              ...Object.getOwnPropertyDescriptors(context),
              desktopSessionApproved: { value: true, enumerable: true, configurable: true },
            }) as ToolContext)
          : context;
        const approval = spec.onApprove?.(args ?? {}, approveCtx);
        if (approval) await approval;
        // The box is honoured only where it was offered, whatever the browser sent.
        // Permanent grants require an explicit on-screen click (`via: "click"`), never voice or omitted `via`.
        if ((remember || rememberTyping) && rememberOffer) {
          const displayedOk =
            !staged ||
            (typeof decision.displayedHash === "string" &&
              decision.displayedHash.toLowerCase() === createHash("sha256").update(staged.details).digest("hex"));
          if (rememberOffer.kind === "browser-site") {
            const tool = this.specs.get(spec.name);
            const current = tool?.review?.(args ?? {}, context);
            // Private links and short fields can get their offer from the
            // disclosure card even when ordinary site access was approved.
            const link = browserPolicy === "open" && rememberOffer.site.permission === "links";
            const useDisclosureCard = (link && current && current.outcome !== "refuse") ||
              (current?.outcome === "allow" && browserPolicy === "typing");
            const requestNow = useDisclosureCard
              ? tool?.outboundDisclosure?.(args ?? {}, context)?.card
              : current?.outcome === "ask" ? current.request : undefined;
            if (requestNow?.browserSite?.origin !== rememberOffer.site.origin ||
                requestNow.browserSite.permission !== rememberOffer.site.permission ||
                (link && requestNow.details !== request.details) ||
                (rememberTyping && requestNow.browserSession?.scopeId !== browserSession?.scopeId)) {
              throw new Error("Browser destination changed.");
            }
            if (rememberTyping) {
              changeBrowserChatTyping(userId, chat.id, true);
              card.savedBrowserChatTyping = true;
            }
          }
          // Broker-reviewed requests must match the text on screen before their choice is kept.
          const staleDisplay = !displayedOk && (rememberOffer.kind === "disclosure-trust" || rememberOffer.kind === "web-scope");
          if (remember && !staleDisplay) {
            const web = rememberOffer.kind === "web-scope"
              ? [rememberOffer.primary, ...rememberOffer.alternatives].find(p => p.kind === decision.webPermissionKind) : undefined;
            const optionalGrant = "optionalChatGrant" in review ? review.optionalChatGrant : undefined;
            const evidence: ConsentEvidence = {
              scheduled: this.scheduled, target: context.reviewedTarget, modelProvider: this.info.provider, web,
              grants: actionGrants,
              account: "accountConsent" in review ? review.accountConsent : undefined,
              folder: request.folderPermission,
              chatGrant: optionalGrant && { ...optionalGrant, chatId: chat.id },
              ...(spec.onAlways ? { save: () => spec.onAlways?.(args ?? {}, context) } : {}),
            };
            savedConsent = await commitConsent(userId, rememberOffer.kind, rememberOffer, evidence);
            if (evidence.folder) request.folderPermission = evidence.folder;
            if (savedConsent && web) card.remember = { kind: "web-scope", primary: web, alternatives: [] };
          }
        }
      } catch (error) {
        card.status = "expired";
        this.updatePart(this.current, card);
        if (error instanceof PermissionSaveError) {
          const message = runtimeMessage(this.state.settings.locale, "approval.saveFailed");
          this.setStep(callId, { status: "blocked", summary: message });
          return message;
        }
        this.setStep(callId, { status: "blocked", summary: "Connector permission changed" });
        if (request.folderPermission) return error instanceof Error && error.message === "The reviewed file changed."
          ? "The target changed. Review the file again." : "The shared folder permission changed. Review the action again.";
        return "The connector permission or request changed while the review was open. Review the action again.";
      }
      // Browser resource access is committed separately after the broker confirms the origin.
      if (savedConsent || !decision.rememberBrowserResources) card.savedConsent = savedConsent;
      card.status = "approved";
      this.updatePart(this.current, card);
    } else {
      card.status = decision ? "denied" : "expired";
      this.updatePart(this.current, card);
      if (!decision) {
        const t = translator(this.state.settings.locale);
        const message = this.stopped
          ? t("approval.stopped")
          : t("approval.expired");
        this.setStep(callId, { status: "blocked", summary: message });
        return message;
      }
      this.setStep(callId, { status: "blocked", summary: "Not approved" });
      return "The user reviewed this and declined it. Do not retry or ask again. Ask what they would like changed instead.";
    }
    return null;
  }

  toolFinished(callId: string, toolName: string, result: ToolResultInfo): void {
    if (!this.isLive()) return;
    const entry = this.activities.get(callId);
    if (!entry) return;
    const { message, part } = entry;
    const spec = this.adapterCalls.get(callId) ?? this.specs.get(toolName);
    if (!this.liveDelegation) part.trace = { args: part.trace?.args, result: result.text.slice(0, 4000), durationMs: result.durationMs };
    part.completedAt = Date.now();
    if (result.isError) {
      if (part.status !== "blocked") {
        part.status = "error";
        const line = unwrapUntrustedForDisplay(result.text).split("\n")[0] ?? "";
        if (!this.liveDelegation) part.summary = (line.length > 220 ? line.slice(0, 219).trimEnd() + "…" : line) || "This step failed";
      }
    } else {
      part.status = "done";
      if (!this.liveDelegation) part.summary = result.details?.summary;
      if (result.details?.notePaths?.length) part.notePaths = result.details.notePaths;
      if (result.details?.dockId) part.dockId = result.details.dockId;
      if (result.details?.tileId) part.tileId = result.details.tileId;
      if (result.details?.skillReview) part.skillReview = true;
      if (spec?.app) {
        const conn = this.connection(spec.app);
        if (conn) conn.lastUsedAt = Date.now();
      }
    }
    this.updatePart(message, part);

    const details = result.details;
    if (details?.artifactId) {
      const artifact = this.state.artifacts.find((a) => a.id === details.artifactId);
      if (artifact) {
        const subtitle =
          artifact.kind === "spreadsheet"
            ? `Spreadsheet · ${artifact.rows?.length ?? 0} rows`
            : artifact.kind === "presentation"
              ? `Presentation · ${artifact.slides?.length ?? 0} slides`
              : artifact.kind === "audio"
                ? `Audio · ${formatDuration(artifact.audio?.seconds ?? 0)}`
                : artifact.kind === "visual"
                  ? artifact.visual?.subtitle || "Visual"
                  : "Document";
        this.addPart(message, { type: "artifact", id: newId("part"), artifactId: artifact.id, kind: artifact.kind, title: artifact.title, subtitle,
          ...(details.panel ? { panel: details.panel } : {}) });
      }
    }
    for (const link of details?.links ?? []) {
      this.addPart(message, {
        type: "link",
        id: newId("part"),
        app: link.app,
        title: link.title,
        note: link.note,
        url: link.url,
        ...(link.otherApp ? { otherApp: link.otherApp } : {}),
        ...(link.actionLabel ? { actionLabel: link.actionLabel } : {}),
      });
    }
    if (details?.unsent) this.addPart(message, { type: "unsent", id: newId("part"), ...details.unsent });
    if (details?.memoryId) {
      const memory = this.state.memories.find((m) => m.id === details.memoryId);
      if (memory) this.addPart(message, { type: "memory", id: newId("part"), memoryId: memory.id, text: memory.text, scope: memory.scope, projectId: memory.projectId, kind: memory.kind, always: memory.always, status: "saved" });
    }
    if (details?.suggestionId) {
      const suggestion = this.state.memorySuggestions.find((s) => s.id === details.suggestionId);
      if (suggestion) this.noteSuggested(suggestion, message);
    }
    const stillRunning = (message.parts ?? []).find(
      (p): p is ActivityPart => p.type === "activity" && (p.status === "running" || p.status === "waiting"),
    );
    if (stillRunning) this.setPhase("running-tool", stillRunning.label);
    else if (!this.stopped) this.setPhase("waiting-for-model", this.info.name);
  }

  recordSharedToolText(callId: string) {
    const trace = this.activities.get(callId)?.part.trace;
    if (trace) { trace.sharedWithModel = true; save(); }
  }

  /** Preserves original tool account ownership across archived previews and Tier-1 masked stubs. */
  recordDerivedToolText(toolName: string, originalText: string, derivedText: string): void {
    const origReceipt = this.callDigest(toolName, originalText);
    const origins = this.resultOwners.get(origReceipt);
    if (!origins?.length) return;
    const selfTokens = this.resultSelfTokens.get(origReceipt);
    let changed = false;
    for (const variant of new Set([derivedText, claudeCliText(derivedText)])) {
      const derivedReceipt = this.callDigest(toolName, variant);
      if (!this.resultOwners.has(derivedReceipt) && this.resultOwners.size < MAX_PRIVATE_IDENTIFIERS) {
        this.resultOwners.set(derivedReceipt, [...origins]);
        changed = true;
      }
      if (selfTokens?.size && !this.resultSelfTokens.has(derivedReceipt) && this.resultSelfTokens.size < MAX_PRIVATE_IDENTIFIERS) {
        this.resultSelfTokens.set(derivedReceipt, new Set(selfTokens));
        changed = true;
      }
    }
    if (changed) this.persistEvidence();
  }

  private callDigest(tool: string, args: unknown) {
    return createHash("sha256").update(JSON.stringify([tool, args ?? {}])).digest("hex");
  }

  private get modelDestination() { return modelSelectionKey(this.info); }

  private selectedModelKey() {
    return modelSelectionKey(effectiveChatModel(this.state, this.chat));
  }

  /** A subscription turn can gain new, reviewed tool results while its provider connection stays open. */
  modelDestinationCheck() {
    const destination = this.modelDestination;
    const revision = permissionRevision(this.state.settings);
    return () => {
      if (!this.isLive() || this.stopped || !this.promptCurrent() || (this.usedDesktopGrant && this.usedDesktopGrant !== this.desktopGrant()) || revision !== permissionRevision(this.state.settings) ||
          destination !== this.modelDestination || this.boundModelSelection !== this.selectedModelKey()) throw new Error("The model or sharing permissions changed. Review the request again.");
    };
  }

  modelTransferBinding(outgoing: unknown) {
    return this.callDigest(this.disclosureProvenance(), [this.info.provider, this.info.id, this.selectedModelKey(), this.desktopGrant(), modelDisclosureBinding(this.state), [...this.modelMetadataSources], outgoing]);
  }

  // Keep raw arguments, account IDs and private evidence out of the WASM contract.
  // The kernel decides which of these a call must bind, and refuses a missing or unexpected one.
  private authorizationFacts(spec: ToolSpec, effect: boolean, observed: {
    action: string; policy: string; target?: string; accounts?: string; disclosure?: string; scheduleScope?: string;
  }): AuthorizationFacts {
    const digest = (dimension: string, value: string | number | undefined) =>
      value === undefined ? null : this.callDigest(dimension, value);
    return {
      action: observed.action,
      policy: this.callDigest("policy", observed.policy),
      requires_target: Boolean(spec.targetIdentity),
      target: digest("target", observed.target),
      requires_accounts: Boolean(spec.accountReads || spec.recheckBeforeRun),
      accounts: digest("accounts", observed.accounts),
      requires_disclosure: effect,
      disclosure: digest("disclosure", observed.disclosure),
      scheduled: this.scheduled,
      unattended: this.unattended,
      schedule_scope: digest("schedule", observed.scheduleScope),
      // A later message in a task's chat acts for the person, so it binds no task.
      task: digest("task", this.scheduled ? this.chat.scheduledTaskId : undefined),
      task_revision: digest("task-revision", this.task && permissionRevision(this.task)),
    };
  }

  private disclosureProvenance() {
    return this.callDigest(this.userText, [this.exposureRevision, this.externalUntrustedRead, [...this.privateSources].sort()]);
  }

  /** Forgets the approval of a call that will not run after all. */
  private async dropReview(callId: string): Promise<void> {
    const permit = this.callBindings.get(callId)?.egressPermit;
    this.callBindings.delete(callId);
    if (permit) await getBrokerClient().call("web.discard", { id: permit }).catch(() => {});
  }

  /** Runs the tool itself (after the checks). */
  async execute(callId: string, toolName: string, args: unknown, signal?: AbortSignal): Promise<ToolResultInfo> {
    const spec = this.adapterCalls.get(callId) ?? this.specs.get(toolName);
    if (!spec) return { isError: true, localRefusal: true, text: `There is no tool called ${toolName}.` };
    const started = performance.now();
    const reviewed = this.callBindings.get(callId);
    this.callBindings.delete(callId);
    let dispatched = false;
    try {
      // Detach from the caller before awaiting a target lookup or running an adapter.
      args = structuredClone(args ?? {});
      if (!this.taskCurrent() || !reviewed || reviewed.expires <= Date.now() || reviewed.digest !== this.callDigest(toolName, args))
        throw new Error("This exact tool request needs a fresh review.");
      if (reviewed.provenance !== undefined && reviewed.provenance !== this.disclosureProvenance())
        throw new Error("The chat context changed. Review the outgoing request again.");
      if (spec.pluginId && !hasActiveExtension(this.userId, spec.pluginId)) {
        throw new Error("This plugin was turned off, so the action was stopped.");
      }
      if (this.stopped || signal?.aborted || !this.isLive()) throw new Error("Stopped.");
      if (!this.todayOperation(spec, args)) throw new Error(runtimeMessage(this.state.settings.locale, "today.scope"));
      if (this.scheduled) {
        if (!canScheduleTool(this.state, spec, args)) throw new Error("This connector is turned off for scheduled tasks.");
        signal = scheduledAccessSignal(this.state, spec, args, signal);
      }
      const conn = this.connection(spec.app);
      if (conn && (connectionIsOff(conn) || conn.state !== "ready")) {
        throw new Error(`${conn.name} is no longer connected or enabled. Check Connections and try again.`);
      }
      let liveAccounts: string | undefined;
      if (spec.accountReads || spec.recheckBeforeRun) {
        const current = this.accountReadPlan(spec, args);
        liveAccounts = current.binding;
        const firstReview = current.reviews[0];
        if (this.unattended && firstReview) throw new Error(await this.ask(callId, spec, args, firstReview, signal) ?? "Stopped.");
        if (reviewed.accounts !== current.binding) throw new Error("Read permissions or accounts changed. Review the request again.");
      }
      let liveTarget: string | undefined;
      let context = reviewed.target === undefined ? this.ctx : withReviewedTarget(this.ctx, reviewed.target);
      reviewed.checkDisclosure?.();
      if (reviewed.policy !== this.providerPolicyBinding(spec, args, context)) throw new Error("Connector permission or account changed. Review the action again.");
      if (spec.targetIdentity) {
        const plan = () => spec.accountReads || spec.recheckBeforeRun ? this.accountReadPlan(spec, args).binding : reviewed.accounts;
        const target = await whileWaiting({
          unchanged: () => reviewed.policy === this.providerPolicyBinding(spec, args, context) && reviewed.accounts === plan(),
          adopt: () => {
            reviewed.policy = this.providerPolicyBinding(spec, args, context);
            reviewed.accounts = liveAccounts = plan();
            const { policy, accounts } = this.authorizationFacts(spec, false, { action: reviewed.digest, policy: reviewed.policy, accounts: reviewed.accounts });
            reviewed.snapshot = { ...reviewed.snapshot, policy, accounts };
          },
        }, () => this.resolveToolTarget(spec, args, signal, reviewed.accounts, reviewed.expires, reviewed.checkDisclosure));
        if (spec.accountReads && reviewed.accounts !== this.accountReadPlan(spec, args).binding)
          throw new Error("Read permissions or accounts changed. Review the request again.");
        liveTarget = target;
        if (reviewed.target !== target) throw new Error("The target changed. Review the request again.");
        context = withReviewedTarget(this.ctx, target);
      }
      if (reviewed.policy !== this.providerPolicyBinding(spec, args, context)) throw new Error("Connector permission or account changed. Review the action again.");
      if (reviewed.browserGrant) context = { ...context, browserGrant: reviewed.browserGrant };
      if (reviewed.egressPermit) context = { ...context, egressPermit: reviewed.egressPermit };
      if (spec.app === "desktop") {
        const stepCtx = context;
        context = Object.defineProperties({}, {
          ...Object.getOwnPropertyDescriptors(context),
          requestDesktopCommitApproval: {
            value: async (input: DesktopCommitApprovalInput, reqSignal?: AbortSignal) => {
              const askSignal = reqSignal ?? signal;
              let allowSession = false;
              const blocked = await this.ask(
                callId,
                spec,
                args,
                {
                  outcome: "ask",
                  request: {
                    app: "desktop",
                    kind: input.kind,
                    title: input.title,
                    fields: input.fields,
                    ...(input.body !== undefined ? { body: input.body } : {}),
                    ...(input.details !== undefined ? { details: input.details } : {}),
                    ...(input.desktopSession ? { desktopSession: input.desktopSession } : {}),
                    noAlways: true,
                    oneTimeReason: "desktop-commit-action",
                  },
                },
                askSignal,
                stepCtx,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                () => {
                  allowSession = true;
                },
                input.expiresAt,
              );
              if (blocked) return { approved: false as const, reason: blocked };
              this.setStep(callId, { status: "running" });
              return { approved: true as const, ...(allowSession ? { allowSession: true } : {}) };
            },
            enumerable: true,
            configurable: true,
          },
        }) as ToolContext;
      }
      if (reviewed.folder) reviewedFolder(this.userId, reviewed.folder, this.scheduled);
      if (spec.review) {
        const action = spec.review(args ?? {}, context);
        if (action.outcome === "refuse") throw new Error(action.reason);
        if (action.outcome === "ask" && reviewed.action !== JSON.stringify(action.request)) {
          if (this.unattended) throw new Error(await this.ask(callId, spec, args, action, signal, context) ?? "Stopped.");
          throw new Error("The action now needs a different approval. Review the request again.");
        }
      }
      if (reviewed.provenance !== undefined && reviewed.provenance !== this.disclosureProvenance())
        throw new Error("The chat context changed. Review the outgoing request again.");
      const live = this.authorizationFacts(spec, reviewed.provenance !== undefined, {
        action: this.callDigest(toolName, args), target: liveTarget, accounts: liveAccounts,
        policy: this.providerPolicyBinding(spec, args, context),
        disclosure: reviewed.provenance === undefined ? undefined : this.disclosureProvenance(),
        scheduleScope: this.scheduled ? scheduledAccessBinding(this.state, spec, args) : undefined,
      });
      if (!this.taskCurrent() || !wasmCurrentAuthorization(reviewed.snapshot, live, Date.now(), reviewed.expires))
        throw new Error("This exact tool request needs a fresh review.");
      if (toolReadsPrivateData(spec, toolName)) this.notePrivateSources(spec, toolName, args);
      if (!reviewed.localOnly && toolReadsUntrustedExternal(spec, toolName, args) && !this.externalUntrustedRead) {
        this.externalUntrustedRead = true;
        this.chat.untrustedContentRead = true;
        if (this.isLive()) save();
      }
      if (this.stopped || signal?.aborted || !this.isLive()) throw new Error("Stopped.");
      const operation = this.todayOperation(spec, args);
      if (!operation) throw new Error(runtimeMessage(this.state.settings.locale, "today.scope"));
      // Persist before dispatch, including when two model requests passed review in parallel.
      const delivery = operation === "action" ? prepareDelivery(this.userId, this.chat, args) : undefined;
      if (operation === "action") beginTodayAction(this.state, this.chat);
      this.dispatchedIds.add(callId);
      const privateRead = toolReadsPrivateData(spec, toolName);
      const desktopGrant = spec.app === "desktop" && spec.pluginId && getPlugin(spec.pluginId)?.manifest.desktopModelGrant ? this.desktopGrant() : undefined;
      const promptSourceEventsBefore = this.promptSourceEvents;
      if (privateRead) { this.pendingPrivateReads++; this.exposureRevision++; }
      let out;
      let didReadPrivate = privateRead;
      dispatched = true;
      try {
        try {
          // This tool's own read reservation advances the revision. Bind subsequent
          // broker requests after that reservation, before giving control to the adapter.
          const outgoing = reviewed.provenance === undefined ? undefined : this.disclosureProvenance();
          const checkOutgoing = () => {
            reviewed.checkDisclosure?.();
            if (outgoing !== undefined && outgoing !== this.disclosureProvenance())
              throw new Error("The chat context changed. Review the outgoing request again.");
          };
          const dispatchContext = delivery ? { ...context, deliveryEffectId: delivery.effectId } : context;
          out = await this.withProviderPolicy(spec, args, dispatchContext, signal, reviewed.accounts, reviewed.expires,
            () => spec.run(args ?? {}, dispatchContext, signal), false, checkOutgoing, reviewed.directEffect);
        } finally {
          if (operation === "action") {
            const accepted = out?.confirmedAction === true && !out.isError;
            settleTodayAction(this.state, this.chat, accepted);
            if (delivery) finishDelivery(this.userId, delivery.effectId, accepted);
          }
        }
        if (!this.isLive() || this.stopped || !this.todayCurrent()) throw new Error("The conversation changed during this action.");
        if (!out.isError && !this.chat.temporary && !this.externalChat && out.observations?.length) {
          observeProviderChanges(this.userId, out.observations);
        }
        if (spec.app === "notes" && !out.isError) {
          for (const p of out.notePaths ?? []) if (validNotePath(p)) this.readNotePaths.add(p);
          if (out.noteCitations) {
            for (const c of out.noteCitations.values()) if (validNotePath(c.path)) this.readNotePaths.add(c.path);
          }
        }
        if (operation === "read" && !out.isError) {
          const source = recordTodaySource(this, spec, args, out);
          if (source) out = { ...out, text: source + "\n" + out.text };
        }
        if (out.copiedEvidence) {
          this.retainTokens(out.copiedEvidence.tokens);
          if (out.copiedEvidence.incomplete) {
            this.evidenceOverflow = true;
            this.markIncompleteEvidence();
          }
          this.persistEvidence();
        }
        const dynamicPrivate =
          this.promptSourceEvents > promptSourceEventsBefore ||
          (toolName === "run_code" && this.privateSources.has("local-files"));
        didReadPrivate = privateRead || dynamicPrivate;
        if (didReadPrivate) {
          const origins = this.sourcesFor(spec, toolName, args);
          const receipts: string[] = [];
          if (origins.length && !out.images?.length) {
            // Register canonical replay projections (full, 4000-char trace slice, and Claude cliText-escaped forms)
            // so exact replayed results match their originating account(s) under both engines (`F199`).
            const clipped = out.text.slice(0, 4000);
            const variants = new Set([out.text, clipped, claudeCliText(out.text), claudeCliText(clipped)]);
            for (const variant of variants) {
              const receipt = this.callDigest(toolName, variant);
              receipts.push(receipt);
              const prev = this.resultOwners.get(receipt);
              if (this.resultOwners.has(receipt)) {
                if (prev !== null && prev !== undefined) {
                  this.resultOwners.set(receipt, [...new Set([...prev, ...origins])]);
                }
              } else if (this.resultOwners.size < MAX_PRIVATE_IDENTIFIERS) {
                this.resultOwners.set(receipt, [...origins]);
              }
            }
          }
          let introduced: string[] = [];
          if (out.accountEvidence?.length) {
            const attributed = new Set<string>();
            for (const slice of out.accountEvidence) {
              this.appendPrivateEvidence(slice.text, Boolean(out.images?.length), slice.source);
              for (const token of extractHighSignalTokens(slice.text, MAX_PRIVATE_IDENTIFIERS + 1)) attributed.add(token);
            }
            // Provider diagnostics and other envelope fields still reach the model.
            const unattributed = extractHighSignalTokens(out.text, MAX_PRIVATE_IDENTIFIERS + 1).filter(token => !attributed.has(token));
            introduced = unattributed.filter(token => !this.privateTokens.has(token) && !this.metadataTokens.has(token));
            this.retainTokens(unattributed);
            this.persistEvidence();
          } else {
            if (origins.length > 1) {
              const unattributed = extractHighSignalTokens(out.privateEvidence ?? out.text, MAX_PRIVATE_IDENTIFIERS + 1);
              introduced = unattributed.filter(token => !this.privateTokens.has(token) && !this.metadataTokens.has(token));
            }
            this.appendPrivateEvidence(
              out.privateEvidence ?? out.text,
              Boolean(out.images?.length),
              origins.length === 1 ? origins[0] : undefined,
              desktopGrant === this.desktopGrant() ? desktopGrant : undefined,
            );
          }
          if (receipts.length && introduced.length && !this.evidenceOverflow) {
            for (const receipt of receipts) {
              let set = this.resultSelfTokens.get(receipt);
              if (!set) {
                if (this.resultSelfTokens.size >= MAX_PRIVATE_IDENTIFIERS) continue;
                set = new Set<string>();
                this.resultSelfTokens.set(receipt, set);
              }
              for (const token of introduced) set.add(token);
            }
            this.persistEvidence();
          }
        }
      } catch (error) {
        const dynamicPrivate =
          this.promptSourceEvents > promptSourceEventsBefore ||
          (toolName === "run_code" && this.privateSources.has("local-files"));
        if (privateRead || dynamicPrivate) {
          this.notePrivateSources(spec, toolName, args);
          this.appendPrivateEvidence(error instanceof Error ? error.message : String(error));
          this.exposureRevision++;
        }
        throw error;
      } finally {
        if (privateRead) { this.pendingPrivateReads--; this.exposureRevision++; }
        else if (didReadPrivate) { this.exposureRevision++; }
      }
      return {
        ...(out.newBrowserSessionActive && !out.isError && browserToolPolicy(toolName, spec, spec.app) === "open"
          ? { newBrowserSessionActive: out.newBrowserSessionActive } : {}),
        isError: out.isError === true,
        text: out.text,
        ...(out.paged ? { paged: true } : {}),
        httpResponse: out.httpResponse,
        images: out.images,
        ...(didReadPrivate ? { didReadPrivate: true } : {}),
        details: {
          summary: out.summary,
          artifactId: out.artifactId,
          memoryId: out.memoryId,
          suggestionId: out.suggestionId,
          ...(out.notePaths?.length ? { notePaths: out.notePaths.filter(validNotePath).slice(0, 12) } : {}),
          ...(out.dockId ? { dockId: out.dockId } : {}),
          ...(out.tileId ? { tileId: out.tileId } : {}),
          ...(out.skillReview ? { skillReview: true } : {}),
          ...(out.panel ? { panel: out.panel } : {}),
          links: out.links,
          ...(out.unsent ? { unsent: out.unsent } : {}),
        },
        durationMs: performance.now() - started,
      };
    } catch (err) {
      return { isError: true, ...(dispatched ? {} : { localRefusal: true }), text: err instanceof Error ? err.message : String(err), durationMs: performance.now() - started };
    } finally {
      if (reviewed?.egressPermit) await getBrokerClient().call("web.discard", { id: reviewed.egressPermit }).catch(() => {});
    }
  }

  /** A native proxy adapter executes a fixed tool through this run's normal review queue. */
  async callAdapter(spec: ToolSpec, args: unknown, signal: AbortSignal) {
    const id = newId("adapter");
    this.adapterCalls.set(id, spec);
    try { return await this.callTool(id, spec.name, args, signal); }
    finally { this.adapterCalls.delete(id); }
  }

  /** The whole cycle for one call: show the step, run the checks, run the tool, record the result. */
  /** An automatic run stops at the first permission the broker cannot find for this task. */
  private async stopIfRefused<T>(callId: string, { title, app, kind, access }: { title: string; app: string | undefined; kind: "read" | "send"; access?: () => AbortSignal }, work: () => Promise<T>) {
    if (!this.unattended) return { value: await work() };
    const { result, refused } = await trackTaskRefusal(work);
    if (refused && !this.stopped) {
      const t = translator(this.state.settings.locale);
      const permission = refused.by === "permission" ? refused.permission : undefined;
      if (!permission) {
        return { stopped: this.stopForApproval(callId, { title, app, reason: t("approval.person"), fields: [],
          oneTimeReason: refused.by === "person" ? "ungrantable-action" : "unverified-scope" }) };
      }
      const account = permissionAccountName(this.userId, permission);
      const stop: ScheduleStop = { title, app, kind: permission.changes?.list[0]?.kind ?? kind, ...(account ? { account } : {}), reason: t("approval.taskPermission"), fields: [], refused: permission };
      offerRefusedPermission(this.userId, this.chat, stop, access?.());
      return { stopped: this.stopForApproval(callId, stop) };
    }
    if (result.status === "rejected") throw result.reason;
    return { value: result.value };
  }

  /** Runs the model turn. A missing task permission for the model stops the run for review. */
  async runModel<T>(work: () => Promise<T>): Promise<T | undefined> {
    return (await this.stopIfRefused("", { title: this.info.name, app: "model-provider", kind: "send" }, work)).value;
  }

  async callTool(...call: Parameters<RunSession["performTool"]>): Promise<ToolResultInfo> {
    const [callId, toolName, args] = call;
    const spec = this.adapterCalls.get(callId) ?? this.specs.get(toolName);
    const title = this.connection(spec?.app)?.name ?? spec?.label ?? toolName;
    const access = spec && (() => scheduledAccessSignal(this.state, spec, args));
    const { value, stopped } = await this.stopIfRefused(callId, { title, app: spec?.app, kind: "read", access }, () => this.performTool(...call));
    return value ?? { isError: true, localRefusal: true, text: stopped ?? "Stopped." };
  }

  private async performTool(
    callId: string,
    toolName: string,
    args: unknown,
    signal?: AbortSignal,
    modelCallId = callId,
  ): Promise<ToolResultInfo> {
    if (this.stopped || signal?.aborted) return { isError: true, localRefusal: true, text: "Stopped." };
    this.toolStarted(callId, toolName, args);
    const spec = this.adapterCalls.get(callId) ?? this.specs.get(toolName);
    const isDesktop = spec?.app === "desktop" || toolName.startsWith("desktop_");
    const reviewWaitBefore = this.userWaitMs;
    const reviewStart = isDesktop ? performance.now() : 0;
    const staleSkill = () => [...this.skillRuns.values()].some(run => !skillToRun(this.state, run));
    const skillStopped = "The person changed this skill or turned it off while you followed it. Stop here and tell them how far you got.";
    let blocked = staleSkill() ? skillStopped : await this.gate(callId, toolName, args, signal);
    if (!blocked && staleSkill()) {
      blocked = skillStopped;
      await this.dropReview(callId);
    }
    const reviewMs = isDesktop ? Math.max(0, performance.now() - reviewStart - (this.userWaitMs - reviewWaitBefore)) : undefined;
    const grant = spec?.app === "desktop" && spec.pluginId && getPlugin(spec.pluginId)?.manifest.desktopModelGrant ? this.desktopGrant() : undefined;
    const execWaitBefore = this.userWaitMs;
    const execStart = isDesktop ? performance.now() : 0;
    const result: ToolResultInfo = blocked ? { isError: true, localRefusal: true, text: blocked } : await this.execute(callId, toolName, args, signal);
    if (!blocked) this.toolCatalog?.used(toolName);
    if (isDesktop) {
      const dispatchMs = blocked ? 0 : Math.max(0, performance.now() - execStart - (this.userWaitMs - execWaitBefore));
      recordDesktopStepTiming({
        tool: toolName,
        outcome: blocked ? "refused" : result.isError ? "error" : "ok",
        screenshotAttached: Boolean(result.images?.length),
        durations: {
          reviewMs,
          dispatchMs,
          totalMs: (reviewMs ?? 0) + dispatchMs,
        },
      });
    }
    if (grant && grant === this.desktopGrant() && this.desktopResults.size < MAX_PRIVATE_IDENTIFIERS) {
      this.desktopResults.set(modelCallId, { digest: this.callDigest(toolName, [modelResultContent(result), result.isError]), grant });
      this.syncDesktopGrantReceiptCache(grant);
    }
    this.toolFinished(callId, toolName, result);
    return {
      text: result.text,
      ...(grant ? { modelCallId } : {}),
      ...(result.newBrowserSessionActive ? { newBrowserSessionActive: result.newBrowserSessionActive } : {}),
      images: result.images,
      isError: result.isError,
      ...(result.localRefusal ? { localRefusal: true } : {}),
      ...(result.didReadPrivate ? { didReadPrivate: true } : {}),
      ...(result.paged ? { paged: true } : {}),
      ...(result.httpResponse ? { httpResponse: result.httpResponse } : {}),
    };
  }

  // ---------- Decisions, stopping, finishing ----------

  canDecide(body: DecisionBody): boolean {
    if (this.stopped) return false;
    const waiter = this.waiters.get(body.partId);
    if (!waiter || waiter.reserved) return false;
    if (this.liveDelegation && waiter.card.type === "approval" && body.via !== "click") return false;
    if ((body.always === true || body.webPermissionKind !== undefined) && body.via !== "click") return false;
    const card = this.liveDelegation ? waiter.card : this.current.parts?.find(p => p.id === body.partId);
    if (!validBrowserDecision(card?.type === "approval" ? card : undefined, body)) return false;
    if (body.changeAccess !== undefined && (body.decision !== "approve" || body.always !== true || card?.type !== "approval" ||
        !isDeepStrictEqual(body.changeAccess, card.changeAccess))) return false;
    if (body.desktopSession !== undefined && (body.desktopSession !== true || body.decision !== "approve" ||
        body.via !== "click" || card?.type !== "approval" || !card.desktopSession)) return false;
    if (body.modelConsent && (body.decision !== "approve" || (body.always !== true && body.modelConsent.scope !== "images") || card?.type !== "approval" ||
        card.app !== "model-provider" || card.scheduled || card.remember?.kind !== "model-disclosure" ||
        card.modelDisclosureProvider !== body.modelConsent.provider ||
        JSON.stringify(card.remember.scope) !== JSON.stringify(body.modelConsent.scope))) return false;
    if (waiter.card.app === "model-provider" && body.always) {
      if (body.decision !== "approve" || card?.type !== "approval" || !card.canAlways || card.remember?.kind !== "model-disclosure") return false;
    }
    if (body.decision === "approve" && (body.webPermissionKind !== undefined ||
        (body.always === true && card?.type === "approval" && card.remember?.kind === "web-scope"))) {
      if (body.always !== true || card?.type !== "approval" || !card.canAlways || !card.webPermission ||
          ![card.webPermission, ...(card.webPermissionAlternatives ?? [])].some(p => p.kind === body.webPermissionKind)) return false;
    }
    return true;
  }

  /**
   * Synchronously claims an open approval waiter before committing a broker-signed web decision so
   * concurrent deny/duplicate requests cannot race across the async broker IPC round-trip.
   */
  reserveDecision(body: DecisionBody): { commit: () => boolean; release: () => void } | null {
    if (!this.canDecide(body)) return null;
    const waiter = this.waiters.get(body.partId);
    if (!waiter) return null;
    waiter.reserved = true;
    let settled = false;
    return {
      commit: () => {
        if (settled) return false;
        settled = true;
        if (this.waiters.get(body.partId) !== waiter || this.stopped) {
          waiter.reserved = false;
          return false;
        }
        waiter.reserved = false;
        waiter.resolve(body);
        return true;
      },
      release: () => {
        if (settled) return;
        settled = true;
        waiter.reserved = false;
      },
    };
  }

  decide(body: DecisionBody): boolean {
    if (!this.canDecide(body)) return false;
    const waiter = this.waiters.get(body.partId);
    if (!waiter) return false;
    waiter.resolve(body);
    return true;
  }

  /** A connection became ready: continue any step in this run that was waiting for it. */
  connectionChanged(app: SourceId): void {
    for (const [partId, waiter] of this.waiters) {
      if (waiter.card.type === "connect" && waiter.card.app === app) waiter.resolve({ partId, decision: "connected" });
    }
  }

  /** Tracks newly ready connections during an active run and notifies callers once per app. */
  syncReadyApps(readyApps: Set<string>, onReady: (app: Connection["app"]) => void): boolean {
    const added = this.state.connections.filter((c) => c.state === "ready" && !readyApps.has(c.app));
    for (const connection of added) {
      readyApps.add(connection.app);
      onReady(connection.app);
    }
    return added.length > 0;
  }

  onStop(handler: () => void): void {
    if (this.stopped) handler();
    else this.stopHandlers.push(handler);
  }

  stop(error?: ChatMessage["error"]): void {
    if (this.stopped) return;
    this.stopped = true;
    if (error) this.stopError = error;
    this.stopController.abort();
    for (const handler of this.stopHandlers) {
      try {
        handler();
      } catch {
        // Stopping must not throw.
      }
    }
    for (const waiter of this.waiters.values()) waiter.resolve(null);
  }

  finish(status: ChatMessage["status"], error?: ChatMessage["error"]): void {
    if (!this.isStored()) return;
    const { current } = this;
    current.status = status;
    if (error) current.error = error;
    this.thinkingPart = null;
    for (const message of this.list) {
      if (message.role !== "assistant") continue;
      for (const part of message.parts ?? []) {
        if (part.type === "thinking" && part.status === "streaming") part.status = "done";
        if (part.type === "activity" && (part.status === "running" || part.status === "waiting")) part.status = "blocked";
        if ((part.type === "approval" || part.type === "connect" || part.type === "live-review") && part.status === "pending") {
          part.status = "expired";
          clearReviewPayload(part);
        }
      }
    }
    emit(this.userId, { type: "message.upsert", chatId: this.chatId, message: current });
    const lastText = [...(current.parts ?? [])].reverse().find((p): p is TextPart => p.type === "text" && Boolean(p.text.trim()));
    touchChat(this.userId, this.chat, {
      running: false,
      waiting: null,
      ...this.changedAt(),
      preview: (lastText?.text ?? this.chat.preview).replace(/[#*_`>|-]/g, "").replace(/\s+/g, " ").trim().slice(0, 120),
    });
  }

  /** Shows a note that was saved from this exchange, under the answer it came from. */
  noteSaved(memory: { id: string; text: string; scope: "personal" | "project"; projectId?: string; kind?: MemoryPart["kind"]; always?: boolean }, status: "saved" | "updated" = "saved"): void {
    this.addPart(this.current, { type: "memory", id: newId("part"), memoryId: memory.id, text: memory.text, scope: memory.scope, projectId: memory.projectId, kind: memory.kind, always: memory.always, status });
  }

  /** Shows a non-blocking memory suggestion under the answer it came from. */
  noteSuggested(
    suggestion: { id: string; text: string; scope: "personal" | "project"; projectId?: string; kind: MemoryPart["kind"]; always?: boolean; fromExternalContext?: boolean; sourceNotePath?: string },
    targetMessage: ChatMessage = this.current,
  ): void {
    this.addPart(targetMessage, {
      type: "memory",
      id: newId("part"),
      memoryId: "",
      suggestionId: suggestion.id,
      text: suggestion.text,
      scope: suggestion.scope,
      projectId: suggestion.projectId,
      kind: suggestion.kind,
      always: suggestion.always,
      fromExternalContext: suggestion.fromExternalContext,
      ...(suggestion.sourceNotePath ? { sourceNotePath: suggestion.sourceNotePath } : {}),
      status: "suggested",
    });
  }

  /** Plain text of everything said in this run so far, for engines that keep their own transcript. */
  spokenText(): string {
    return (this.current.parts ?? [])
      .filter((p): p is TextPart => p.type === "text")
      .map((p) => p.text)
      .join("\n\n");
  }
}

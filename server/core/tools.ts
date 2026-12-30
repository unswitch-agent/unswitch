// Core tool specification types, artifact helper, and ToolProvider registry.
// Every tool—built-in, plugin-provided, local-file, Composio, or custom MCP—uses ToolSpec
// so every call flows through RunSession.gate().

import type { OneTimeOnlyReason, PluginReadTarget } from "../../shared/consent-registry.ts";
import type { SensitiveScope } from "../../shared/sensitive-changes.ts";
import type { ApprovalPreview, ArtifactPart, GmailMessageCitation, NoteSourceCitation } from "../../shared/types.ts";
import type { ActionKind, AppId, Artifact, ChatGrantTarget, DisclosureTrustTarget, HealthReadTarget, SensitiveGrant, StandingGrant, SourceId, WebPermission } from "../../shared/types.ts";
import { emit, newId, save, user } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";

export interface DesktopCommitApprovalInput {
  kind: "send" | "delete" | "write";
  title: string;
  fields: { label: string; value: string; source?: "server" | "argument" }[];
  body?: string;
  details?: string;
  expiresAt?: number;
  desktopSession?: { app: string; scope: "commit-gate" };
}

export interface ToolContext {
  readonly deliveryEffectId?: string;
  /** Stable across reviewed-target views of this run. */
  readonly runIdentity?: object;
  readonly model?: { provider: string; id: string };
  /** The largest result the selected model should receive from one file read. */
  readonly maxReadChars?: number;
  /** One image or scanned page, reviewed interactively before model dispatch. */
  readonly onlineOcr?: (input: {
    name: string; bytes: Buffer; page?: number; current?: () => boolean;
  }, signal?: AbortSignal) => Promise<{ text: string } | { notice: string; duplicate?: boolean }>;
  readonly egressPermit?: string;
  userId: string;
  chatId: string;
  chatTitle: string;
  projectId: string | null;
  /** Read at call time so pausing memory mid-answer takes effect immediately. */
  readonly memoryAllowed: boolean;
  /** True once this chat has read private local or connected data. Outbound requests are reviewed from then on. */
  readonly privateDataRead?: boolean;
  /** True once this chat has read anything written by someone else: a web page, a search result, mail, a file, a connected app. */
  readonly externalUntrustedRead?: boolean;
  /** Where that private data came from ("gmail", "local-files", "mcp:<server id>", "other:<toolkit>", ...). */
  readonly privateSources?: ReadonlySet<string>;
  /** Relative POSIX paths of Markdown notes read or written during this run. */
  readonly readNotePaths?: ReadonlySet<string>;
  /** Normalized http(s) URLs that appeared verbatim in the user's own prompt for this turn. */
  readonly liveDelegation?: boolean;
  readonly userPromptUrls?: readonly string[];
  readonly userRequestText?: string;
  /** Server-observed operation target captured before approval. */
  readonly reviewedTarget?: string;
  /** Granted by the signed approval for this exact call only. */
  readonly browserGrant?: import("../../shared/browser-navigation.ts").BrowserSessionGrant;
  /** True when the run is executing under scheduled-task connector eligibility rules. */
  readonly scheduled?: boolean;
  /** Looks up a skill the person made and follows it from here on. Absent where they are not there to answer it. */
  readonly loadSkill?: (id: string) => import("../../shared/saved-skills.ts").SavedSkill | undefined;
  /** Records a dynamic private source (e.g. user-authored custom skill instructions under "personalization"). */
  readonly recordPrivate?: (source: string, evidence?: string) => void;
  /** Appends text to one note through notes_write, with its own review. Absent when this run cannot change notes. */
  readonly appendToNote?: (note: import("../docks/note-append.ts").NoteAppend, signal?: AbortSignal) => Promise<{ isError: boolean; text: string }>;
  /** True on `onApprove` only when the user explicitly clicked the desktop session auto-approve checkbox. */
  readonly desktopSessionApproved?: boolean;
  /** Host-supplied approval prompt for broker commit-gate pauses during Full Control desktop steps. */
  readonly requestDesktopCommitApproval?: (
    input: DesktopCommitApprovalInput,
    signal?: AbortSignal,
  ) => Promise<{ approved: true; allowSession?: boolean } | { approved: false; reason: string }>;
}

export interface ApprovalRequest {
  /** RAM-only preview of the image being sent for OCR. */
  ocrPreview?: ApprovalPreview;
  /** A single broker-issued plugin preview, bound to the signed card contents. */
  signedReview?: { id: string; expires: number };
  temporaryStorage?: boolean;
  actionScopes?: SensitiveScope[];
  /** Default grant for clients that send only the original "always" flag. */
  browserSession?: import("../../shared/browser-navigation.ts").BrowserSessionOffer;
  browserSite?: import("../../shared/browser-navigation.ts").BrowserSitePermission;
  /** Optional click-only session auto-approve offer on Computer Use approval cards. */
  desktopSession?: { app: string; scope: "commit-gate" | "actions" };
  webPermission?: WebPermission;
  webPermissionAlternatives?: WebPermission[];
  /** Reviewed display text for the exact page or query, kept only when that scope is explicitly saved. */
  exactWebTargetLabel?: string;
  reason?: "unverified-tool";
  /** Number of operations covered by a batch review. */
  actionCount?: number;
  kind: ActionKind;
  /** The source the action touches, when the tool itself is not tied to one app. */
  app?: SourceId;
  /** Specific connected account this action targets, when the app has one or more accounts. */
  account?: string;
  title: string;
  fields: { label: string; value: string; source?: "server" | "argument" }[];
  body?: string;
  /** Everything that would be sent, complete, for the "show everything" view on the card. */
  details?: string;
  detailsFormat?: "json";
  /** True when summary fields truncate data, so the full payload must remain accessible in both modes. */
  partial?: boolean;
  /** True when "Don't ask again" must NOT be offered for this specific action (e.g. executable scripts). */
  noAlways?: boolean;
  /** Canonical justification when `noAlways: true` (enforced by static AST consistency checks). */
  oneTimeReason?: OneTimeOnlyReason;
  /** Server-supplied target for an on-card "Always trust sending data to <service>" opt-in. */
  disclosureTrustTarget?: DisclosureTrustTarget;
  /** Server-supplied target for an opt-in per-conversation grant on unverified Composio Other apps. */
  chatGrantTarget?: ChatGrantTarget;
  /** Server-supplied target for an opt-in permanent health read grant on Garmin/Oura consent cards. */
  healthReadTarget?: HealthReadTarget;
  pluginReadTarget?: PluginReadTarget;
  folderScope?: string;
  folderPermission?: { id: string; path: string; revision: number; targets: string[] };
}

export type ReadDisclosureRequest = Omit<ApprovalRequest, "kind" | "reason"> & (
  | { kind: "read"; reason: "read-disclosure" }
  | { kind: "read"; reason?: undefined; readDuration: "once" | "chat" }
);

export interface ConnectorTransfer {
  destination: string;
  outgoing: unknown;
  /** An ordinary read can reuse identifiers issued by this account. */
  readOwner?: string;
  /** The hosted catalog could not verify this lookup's parameter structure. */
  unverifiedLookup?: boolean;
  inspect: boolean;
  trusted: boolean;
}

export type Review = (
  | { outcome: "allow"; browserTypingGranted?: boolean; browserSessionGranted?: boolean; browserSiteRootGranted?: boolean; browserSiteActionsGranted?: boolean; browserUploadsGranted?: boolean; browserLinksGranted?: string; readOnly?: boolean; localOnly?: boolean; disclosureTarget?: () => { app: SourceId; name: string; account?: string; details: unknown } }
  | { outcome: "refuse"; reason: string; retryable?: boolean }
  | {
      outcome: "ask";
      request: ApprovalRequest | ReadDisclosureRequest;
      chatGrant?: string;
      /** Opt-in per-conversation grant persisted only when the user checks "allow for this conversation" via click. */
      optionalChatGrant?: { key: string; revision: number };
      sensitiveGrants?: (SensitiveGrant & { app: AppId })[];
      grant?: StandingGrant & { app: AppId };
      /** The vault reviews every transfer, so a choice saved for a scheduled task could not cover the next one. */
      fileTransfer?: true;
    }
) & { transfers?: ConnectorTransfer[]; sendsContent?: boolean; opaqueContent?: boolean; directEffect?: ActionKind | "read" };

export interface ToolImageBlock {
  data: string;
  mimeType: "image/jpeg" | "image/png";
}

export interface InspectedResponse {
  status: number;
  contentType: string;
  body: string;
  encoding?: "base64";
}

export interface ToolOutcome {
  /** Only a newly opened Hosted Browser can offer a switch. Recheck the same VM when the person agrees. */
  newBrowserSessionActive?: () => Promise<boolean>;
  /** Stable record keys from structured, successful reads. Internal to this run and never exposed as model-supplied links. */
  observations?: import("../../shared/types/triggers.ts").ProviderObservation[];
  citationKeys?: string[];
  /** Gmail metadata keyed by the original row index, including holes in citationKeys. */
  gmailCitations?: ReadonlyMap<number, GmailMessageCitation>;
  /** Verified Markdown note citations keyed by the original row index. */
  noteCitations?: ReadonlyMap<number, NoteSourceCitation>;
  /** Verified Markdown note paths touched by this tool call (for clickable chips). */
  notePaths?: string[];
  /** A Canvas dock the person can open from the reply. */
  dockId?: string;
  /** A saved tile the person can open from the reply. */
  tileId?: import("../../shared/tiles.ts").TileId;
  /** The window opens the review of a skill made from this chat once the answer is finished. */
  skillReview?: true;
  /** The dock panel that now shows `artifactId`. The chat then gives it one line. */
  panel?: ArtifactPart["panel"];
  /** Set only by adapters that positively verified the requested side effect. */
  confirmedAction?: boolean;
  isError?: boolean;
  /** Inspected HTTP adapter response for the run-local transport. */
  httpResponse?: InspectedResponse;
  /** Text returned to the model. */
  text: string;
  /** The text already fits `maxReadChars` and says where to continue, so it reaches the model whole. */
  paged?: boolean;
  /** Optional base64-encoded image blocks (e.g. redacted screenshots) returned to vision-capable models. */
  images?: ToolImageBlock[];
  /** Private fields supplied by the provider when a locally formatted receipt also repeats caller input. */
  privateEvidence?: string;
  /** Per-account evidence slices when a single read spans multiple connected accounts. */
  accountEvidence?: { source: string; text: string }[];
  /** Server-derived provenance of the excerpts actually returned by a history or schedule read. */
  copiedEvidence?: { tokens: string[]; incomplete: boolean };
  /** Short plain-language summary shown on the activity row. */
  summary: string;
  artifactId?: string;
  memoryId?: string;
  suggestionId?: string;
  /** An email that did not clearly go out. The chat shows a card for it. */
  unsent?: import("../../shared/types/chat.ts").UnsentMail;
  /** Consent pages the person needs to open. */
  links?: {
    title: string;
    url: string;
    note?: string;
    app?: SourceId;
    otherApp?: { id: string; name: string; connected?: boolean };
    actionLabel?: string;
  }[];
}

export interface AccountRead {
  /** Only passed for broker-mediated file reads. File labels come from confirmed provider metadata. */
  files?: { name: string; bytes?: number }[];
  temporaryStorage?: boolean;
  /** True when the temporary download saves an encrypted local copy in this chat's Files library. */
  savesCopy?: boolean;
  app: AppId;
  /** Absent when the provider cannot identify the account. Only one-time review is possible. */
  accountId?: string;
  connectedAt?: number;
  providerScope?: string;
  label: string;
  operation: string;
  args: Record<string, unknown>;
}

export interface OutboundDisclosure {
  destination: string;
  outgoing: unknown;
  opaque?: boolean;
  card: ApprovalRequest | ReadDisclosureRequest;
}

export interface ToolSpec {
  name: string;
  label: string;
  description: string;
  /** Connected app or source ("local-files", "mcp", "memory") for icons and connection checks. */
  app?: SourceId;
  /** Plugin ID when contributed by a HarnessPlugin; re-checked at execution time so mid-run disables take effect. */
  pluginId?: string;
  /** Connector owning the scheduled-task switch when it differs from the UI source. */
  scheduledConnector?: string;
  /** All additional connectors reached by this call. Checked again immediately before dispatch. */
  scheduledScopes?: (args: any) => string[];
  parameters: object;
  /** True for tools that reach external services, local files, or recording backends. */
  live?: boolean;
  /** Explicit taint declaration: whether tool results can contain private user data (defaults to true for non-built-in/non-read-free tools). */
  readsPrivateData?: boolean;
  /** Explicit taint declaration: whether tool results can contain untrusted external content (defaults to true for live tools). */
  readsUntrustedExternal?: boolean | ((args: any) => boolean);
  /** True when starting this tool supersedes any active Computer Use desktop session. */
  dismissesDesktopSession?: boolean;
  /** Reads or writes long-term memory; omitted when memory is off or paused. */
  memory?: boolean;
  /** Plain-language label shown while running. */
  running: (args: any) => string;
  /** Judges the request directly before execution. */
  review?: (args: any, ctx: ToolContext) => Review;
  /**
   * Where the private data this call reads comes from, when the tool name or app does not say it
   * (one MCP server among several, the apps inside a batch). An empty list means it reads none.
   */
  sources?: (args: any, ctx: ToolContext) => string[];
  /** Concrete account reads performed by this call, including each read inside a batch. */
  accountReads?: (args: any, ctx: ToolContext) => AccountRead[];
  /** Repeat a context-dependent disclosure review immediately before execution. */
  recheckBeforeRun?: boolean;
  brokeredHttp?: boolean;
  /** Data the adapter sends after resolving local account selectors and dropping planning metadata. */
  disclosurePayload?: (args: any, ctx: ToolContext) => unknown;
  outboundDisclosure?: (args: any, ctx: ToolContext) => OutboundDisclosure | undefined;
  /** Resolving this target performs an account read which needs authorization first. */
  targetReadsAccount?: boolean;
  /** Local permission state that must still match immediately before each provider request. */
  dispatchPolicyKey?: (ctx: ToolContext) => string;
  targetIdentity?: (args: any, ctx: ToolContext) => string | Promise<string>;
  /** Called immediately when the user approves a review card, before queued parallel calls are reviewed. */
  onApprove?: (args: any, ctx: ToolContext) => void | Promise<void>;
  /** Called when the user checks "don't ask again" on a non-app tool review. */
  onAlways?: (args: any, ctx: ToolContext) => void;
  run: (args: any, ctx: ToolContext, signal?: AbortSignal) => ToolOutcome | Promise<ToolOutcome>;
}

/** Persists a newly created artifact and notifies connected browser tabs. */
export function saveArtifact(
  ctx: ToolContext,
  artifact: Omit<Artifact, "id" | "chatId" | "projectId" | "createdAt">,
  id = newId("art"),
): Artifact {
  const state = user(ctx.userId);
  const chat = state.chats.find(c => c.id === ctx.chatId);
  const full: Artifact = { id, chatId: ctx.chatId, projectId: chat ? chat.projectId : ctx.projectId, createdAt: Date.now(), ...artifact };
  state.artifacts.unshift(full);
  emit(ctx.userId, { type: "artifact", artifact: full });
  save();
  return full;
}

export interface ToolProviderContext {
  /** Applied before remote discovery as well as to the final tool list. */
  connectorAllowed?: (id: string) => boolean;
  connectorSignal?: (id: string) => AbortSignal;
  userId: string;
  memoryOn: boolean;
  scheduled?: boolean;
}

export interface ToolProvider {
  id: string;
  tools: (ctx: ToolProviderContext) => ToolSpec[] | Promise<ToolSpec[]>;
}

const providers = new Map<string, ToolProvider>();

/** Registers a tool source (built-ins, plugins, local files, Composio, custom MCP). */
export function registerToolProvider(provider: ToolProvider): void {
  providers.set(provider.id, provider);
}

/** Collects all available tools for a run across every registered ToolProvider. */
export async function collectTools(ctx: ToolProviderContext): Promise<ToolSpec[]> {
  const results: ToolSpec[] = [];
  const seen = new Set<string>();
  for (const provider of providers.values()) {
    try {
      const list = await provider.tools(ctx);
      for (const spec of list) {
        if (seen.has(spec.name)) continue;
        seen.add(spec.name);
        results.push(spec);
      }
    } catch (err) {
      console.warn(`[tools] provider "${provider.id}" failed to load:`, scrubLogMessage(err));
    }
  }
  return results;
}

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BROWSER_SITE_PERMISSIONS,
  BROWSER_TOOL_POLICIES,
  browserAddress,
  browserToolPolicy,
  isBrowserOpenPermission,
} from "../shared/browser-navigation.ts";
import {
  approvalConsent,
  isLookupDisclosurePlugin,
  LOOKUP_DISCLOSURE_PLUGINS,
  ONE_TIME_ONLY_REASONS,
  PLUGIN_READ_POLICIES,
  validPluginReadScope,
  type OneTimeOnlyReason,
  type RememberOffer,
} from "../shared/consent-registry.ts";
import type { SourceId } from "../shared/types/connections.ts";
import { BUILT_IN_CONNECTOR_IDS, BUILT_IN_CONNECTORS, isBuiltInConnector, type WebPermission } from "../shared/types/settings.ts";
import { resolveCardConsent } from "../server/security/card-consent.ts";
import {
  wasmEvaluateBrowserReview,
  wasmEvaluateDesktopCommit,
  type WasmBrowserReviewDecision,
  type WasmBrowserReviewInput,
  type WasmBrowserSessionFacts,
  type WasmBrowserSessionOfferFlags,
  type WasmDesktopCommitDecision,
  type WasmDesktopCommitInput,
  type WasmPhraseKind,
} from "../server/security/policy-kernel.mjs";

const ALL_REASONS = Object.keys(ONE_TIME_ONLY_REASONS) as OneTimeOnlyReason[];
const BOOLS = [false, true] as const;
type Axes<T> = { [K in keyof T]-?: readonly T[K][] };

/** Every combination of the listed values. */
function* product<T extends object>(axes: Axes<T>): Generator<T> {
  const keys = Object.keys(axes) as (keyof T)[];
  const row: Partial<T> = {};
  function* fill(i: number): Generator<T> {
    const key = keys[i];
    if (key === undefined) { yield { ...row } as T; return; }
    for (const value of axes[key]) { row[key] = value; yield* fill(i + 1); }
  }
  yield* fill(0);
}

/** Compares every input, and says how many, so a shrunken domain is visible. */
function compareAll<T>(inputs: Iterable<T>, actual: (input: T) => unknown, expected: (input: T) => unknown): number {
  let count = 0;
  for (const input of inputs) {
    const [got, want] = [JSON.stringify(sorted(actual(input))), JSON.stringify(sorted(expected(input)))];
    if (got !== want) assert.fail(`${JSON.stringify(input)}: kernel ${got}, reference ${want}`);
    count++;
  }
  return count;
}
function sorted(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  return Object.entries(value).map(([k, v]) => [k, sorted(v)] as const).sort(([a], [b]) => (a < b ? -1 : 1));
}

function refResolveCardConsent(
  offer: RememberOffer | undefined,
  reason: OneTimeOnlyReason | undefined,
  card: {
    app: SourceId;
    kind: string;
    reason?: string;
    tool: string;
    multipleDestinations: boolean;
    verifiedRead: boolean;
    hasReusableTarget: boolean;
    unverifiedLookup?: boolean;
    destinationOnly?: "domain" | "searches";
    privateOrigin?: boolean;
  },
) {
  const consent = approvalConsent(offer, reason);
  if (!consent) return undefined;
  // Images for the chat model are their own card, with their own choice.
  const imageCard = card.app === "model-provider" && card.tool === "online_ocr";
  if (offer?.kind === "model-disclosure" && (offer.scope === "images") !== imageCard) return undefined;
  const lookup = card.reason === "read-disclosure";
  if (lookup && card.kind !== "read") return undefined;
  if (card.app === "web" && isBuiltInConnector(card.tool)) {
    if (offer?.kind === "disclosure-trust" && offer.target.kind === "web" && offer.target.connector === card.tool) return consent;
    if (card.privateOrigin) return card.tool === "web_fetch" && !offer && reason === "high-risk-disclosure" ? consent : undefined;
    if (offer?.kind !== "web-scope") return undefined;
    const [destination, exact] = BUILT_IN_CONNECTORS[card.tool];
    if (card.destinationOnly) {
      return card.destinationOnly === destination && offer.primary.kind === destination && !offer.alternatives.length ? consent : undefined;
    }
    return offer.primary.kind === exact && offer.alternatives.length === 1 && offer.alternatives[0]?.kind === destination ? consent : undefined;
  }
  if (offer) {
    if (offer.kind === "web-scope") return undefined;
    if (offer.kind === "browser-site") {
      const policy = browserToolPolicy(card.tool);
      const { permission, origin } = offer.site;
      if (card.app !== "browser" || card.kind !== "send" || browserAddress(origin)?.origin !== origin) return undefined;
      if (isBrowserOpenPermission(permission) && policy === "open" && !card.multipleDestinations) return consent;
      if (permission === "typing" && policy === "typing") return consent;
      if (permission === "uploads" && card.tool === "browser_upload") return consent;
      if (permission === "actions" && (policy === "action" || policy === "typing")) return consent;
      return undefined;
    }
    if (offer.kind === "plugin-read-auto" && (offer.target.pluginId !== card.app || !validPluginReadScope(offer.target.pluginId, offer.target.policyKey))) return undefined;
    if (offer.kind === "health-read-auto" && offer.target.provider !== card.app) return undefined;
    if ((offer.kind === "account-read-auto" || offer.kind === "attachment-storage") && offer.app !== card.app) return undefined;
    if (offer.kind === "other-app-chat" && card.app !== "composio") return undefined;
    if (lookup && offer.kind !== "disclosure-trust" && offer.kind !== "other-app-chat") return undefined;
    if (card.kind === "read" && !lookup && !["plugin-read-auto", "account-read-auto", "attachment-storage", "health-read-auto"].includes(offer.kind)) return undefined;
    if (offer.kind === "disclosure-trust") {
      const target = offer.target;
      if (target.kind === "plugin" && (target.pluginId !== card.app || (isLookupDisclosurePlugin(target.pluginId) && !lookup))) return undefined;
      if (target.kind === "connection" && card.app !== target.app && card.app !== "composio") return undefined;
      if ((target.kind === "composio" || target.kind === "other-app") && card.app !== "composio") return undefined;
      if (target.kind === "mcp" && card.app !== "mcp") return undefined;
      if (target.kind === "web") return undefined;
    }
    return consent;
  }
  if (card.hasReusableTarget || card.verifiedRead) return undefined;
  if (lookup) {
    if (reason === "unverified-tool") return card.unverifiedLookup ? consent : undefined;
    if (!card.multipleDestinations) return undefined;
    return reason === "read-disclosure" || reason === "high-risk-disclosure" || reason === "ungrantable-action" ? consent : undefined;
  }
  if (card.kind === "read") return reason === "unverified-scope" ? consent : undefined;
  switch (reason) {
    case "desktop-action":
    case "desktop-commit-action":
    case "desktop-live-stream": return card.app === "desktop" ? consent : undefined;
    case "destructive-delete": return card.kind === "delete" ? consent : undefined;
    case "sensitive-file-write":
    case "guest-host-write":
    case "unverified-scope": return card.app === "notes" || card.app === "local-files" ? consent : undefined;
    case "memory-mutation": return card.app === "memory" ? consent : undefined;
    case "schedule-mutation": return card.app === "schedules" ? consent : undefined;
    case "today-goal": return card.app === "today" ? consent : undefined;
    case "custom-http-request": return card.app === "web" && card.tool === "web_request" ? consent : undefined;
    case "unknown-model-source": return card.app === "model-provider" ? consent : undefined;
    case "browser-model-switch": return card.app === "model-provider" && card.kind === "send" && card.tool === "browser_model_switch" && !card.multipleDestinations ? consent : undefined;
    case "browser-origin-navigation": return card.app === "browser" && card.tool === "browser_open" ? consent : undefined;
    case "browser-upload": return card.app === "browser" && card.tool === "browser_upload" ? consent : undefined;
    case "browser-key": return card.app === "browser" && browserToolPolicy(card.tool) === "key" ? consent : undefined;
    case "browser-committing-action": {
      const policy = browserToolPolicy(card.tool);
      return card.app === "browser" && (policy === "action" || policy === "typing") ? consent : undefined;
    }
    case "browser-takeover": return card.app === "browser" && card.tool === "browser_request_takeover" ? consent : undefined;
    case "account-read-policy":
    case "read-disclosure":
    case undefined: return undefined;
    case "unverified-tool":
    case "one-time-upload":
    case "ungrantable-action":
    case "high-risk-disclosure": return consent;
    default: return reason satisfies never;
  }
}

function refSessionOffer(s: WasmBrowserSessionFacts, opening: boolean): WasmBrowserSessionOfferFlags | undefined {
  const snapApproved = s.has_snapshot && s.origin_in_approved_origins;
  const snapActions = s.has_snapshot && s.snapshot_session_actions;
  const snapResources = s.has_snapshot && s.origin_in_resource_origins;
  if (s.scheduled || (s.has_snapshot && !s.snapshot_chat_matches) || (!opening && !snapApproved)) return undefined;
  const resources = opening && !(snapResources || s.site_resources_granted);
  if (snapActions && !resources) return undefined;
  return { actions: !snapActions, resources };
}

function refApprovedPage(s: WasmBrowserSessionFacts): boolean {
  return !s.scheduled && s.has_snapshot && s.snapshot_chat_matches && s.snapshot_is_agent_mode &&
    s.origin_in_approved_origins && s.current_url_origin_matches;
}

function refBrowserReview(input: WasmBrowserReviewInput): WasmBrowserReviewDecision {
  const actionGrant = (s: WasmBrowserSessionFacts, siteActions: boolean) => {
    if (!refApprovedPage(s)) return undefined;
    if (s.snapshot_session_actions) return "session" as const;
    if (siteActions) return "site-actions" as const;
    return undefined;
  };
  const actionOffer = (s: WasmBrowserSessionFacts, eligible: boolean): WasmBrowserReviewDecision => {
    const so = eligible && refApprovedPage(s) ? refSessionOffer(s, false) : undefined;
    return so
      ? { outcome: "ask", offer: "site-actions", session_offer: so }
      : { outcome: "ask", offer: "one-time-committing" };
  };
  switch (input.op) {
    case "open": {
      if (!input.url_valid) return { outcome: "refuse", code: "invalid-url" };
      if (input.web_rule_denied) return { outcome: "refuse", code: "web-rule-denied" };
      if (input.site_links_granted && input.can_remember_link && !input.session.scheduled) return { outcome: "allow", grant: "links" };
      if (!input.session.scheduled && input.session.has_snapshot && input.session.snapshot_chat_matches &&
          input.session.snapshot_is_agent_mode && input.session.snapshot_session_actions && input.session.origin_in_approved_origins) {
        return { outcome: "allow", grant: "session" };
      }
      if (input.site_access_granted) return { outcome: "allow", grant: input.is_origin_root ? "site-root" : "plain" };
      if (input.session.has_snapshot && input.session.origin_in_approved_origins) return { outcome: "allow", grant: "plain" };
      const so = refSessionOffer(input.session, true);
      return so ? { outcome: "ask", offer: "open-site", session_offer: so } : { outcome: "ask", offer: "open-site" };
    }
    case "click": {
      if (!input.ref_format_valid) return { outcome: "refuse", code: "invalid-ref" };
      if (!input.has_ref_meta) return { outcome: "refuse", code: "missing-ref" };
      if (input.disabled) return { outcome: "refuse", code: "disabled" };
      if (input.is_file_input) return { outcome: "refuse", code: "file-input" };
      if (input.is_download_link) return { outcome: "refuse", code: "download-disabled" };
      if (input.is_password) return { outcome: "refuse", code: "password-field" };
      const needs = input.has_destructive || input.has_consent || input.is_submit || input.cross_origin_form || input.cross_origin_href;
      const eligible = (!input.has_destructive || (input.is_submit && input.routine_submit)) && !input.cross_origin_form && !input.cross_origin_href;
      const grant = eligible ? actionGrant(input.session, input.site_actions_granted) : undefined;
      if (grant) return { outcome: "allow", grant };
      if (!needs) return { outcome: "allow", grant: "plain" };
      return actionOffer(input.session, eligible);
    }
    case "type": {
      if (!input.ref_format_valid) return { outcome: "refuse", code: "invalid-ref" };
      if (!input.has_ref_meta) return { outcome: "refuse", code: "missing-ref" };
      if (input.is_password) return { outcome: "refuse", code: "password-field" };
      if (input.is_file_input) return { outcome: "refuse", code: "file-input" };
      if (input.disabled_or_readonly) return { outcome: "refuse", code: "readonly-or-disabled" };
      if (input.text_empty) return { outcome: "refuse", code: "empty-text" };
      if (input.text_too_long) return { outcome: "refuse", code: "text-too-long" };
      if (!input.url_valid) return { outcome: "refuse", code: "invalid-url" };
      const eligible = !input.is_submit && !input.has_risky_text && !input.cross_origin_form;
      const canRemember = eligible && !input.press_enter;
      const grant = eligible ? actionGrant(input.session, input.site_actions_granted) : undefined;
      if (grant) return { outcome: "allow", grant };
      const typingOk = canRemember && !input.session.scheduled && (!input.session.has_snapshot || refApprovedPage(input.session));
      if (typingOk && (input.site_typing_granted || (input.session.has_snapshot && input.session.current_url_exact_matches_snapshot && input.chat_typing_allowed))) {
        return { outcome: "allow", grant: "typing" };
      }
      if (canRemember && !input.private_data_read && !input.text_over_200) return { outcome: "allow", grant: "plain" };
      if (typingOk) {
        const so = refSessionOffer(input.session, false);
        return so ? { outcome: "ask", offer: "site-typing", session_offer: so } : { outcome: "ask", offer: "site-typing" };
      }
      return actionOffer(input.session, eligible);
    }
    case "press": {
      if (input.key_empty) return { outcome: "refuse", code: "empty-key" };
      if (input.key_invalid) return { outcome: "refuse", code: "invalid-key" };
      if (input.key_blocked) return { outcome: "refuse", code: "blocked-key" };
      if (!input.key_risky && !input.key_submits) return { outcome: "allow", grant: "plain" };
      if (refApprovedPage(input.session) && input.session.snapshot_session_actions) return { outcome: "allow", grant: "session" };
      const so = refApprovedPage(input.session) ? refSessionOffer(input.session, false) : undefined;
      return so ? { outcome: "ask", offer: "one-time-key", session_offer: so } : { outcome: "ask", offer: "one-time-key" };
    }
    case "upload":
      if (!refApprovedPage(input.session) || !input.images_only || input.cross_origin_form) return { outcome: "ask", offer: "one-time-upload" };
      return input.site_uploads_granted ? { outcome: "allow", grant: "site-uploads" } : { outcome: "ask", offer: "site-uploads" };
    case "pointer": {
      if (!input.action_valid) return { outcome: "refuse", code: "invalid-pointer-action" };
      if (!input.session.has_snapshot) return { outcome: "refuse", code: "no-session" };
      if (!input.url_valid) return { outcome: "refuse", code: "invalid-url" };
      if (!input.session.origin_in_approved_origins) return { outcome: "refuse", code: "origin-not-approved" };
      if (!input.steps_valid) return { outcome: "refuse", code: "invalid-steps" };
      if (input.click_has_ref) return { outcome: "refuse", code: "click-uses-ref" };
      if (input.drag_ref_mode) {
        if (input.drag_has_coords) return { outcome: "refuse", code: "drag-both-ref-and-coords" };
        if (!input.refs_format_valid) return { outcome: "refuse", code: "invalid-drag-refs" };
        if (!input.refs_present) return { outcome: "refuse", code: "missing-ref" };
        if (input.ref_disabled) return { outcome: "refuse", code: "disabled" };
        if (input.ref_password) return { outcome: "refuse", code: "password-field" };
        if (input.ref_file_input) return { outcome: "refuse", code: "file-input" };
        if (input.ref_download) return { outcome: "refuse", code: "download-disabled" };
        if (input.ref_cross_origin_form) return { outcome: "refuse", code: "cross-origin-form" };
        if (input.ref_cross_origin_href) return { outcome: "refuse", code: "cross-origin-link" };
        if (input.ref_destructive) return { outcome: "refuse", code: "destructive-drag" };
      } else if (!input.coords_in_bounds) {
        return { outcome: "refuse", code: "coords-out-of-bounds" };
      }
      const grant = actionGrant(input.session, input.site_actions_granted);
      return grant ? { outcome: "allow", grant } : actionOffer(input.session, true);
    }
  }
}

const phraseToAction = (p: WasmPhraseKind) => (p === "none" ? undefined : p);

function refDesktopCommit(input: WasmDesktopCommitInput): WasmDesktopCommitDecision {
  switch (input.kind) {
    case "tab-switch-only":
    case "other":
      return { outcome: "allow" };
    case "ref-activation": {
      if (input.blocked) return { outcome: "refuse", code: "blocked-menu" };
      const act = phraseToAction(input.phrase_kind);
      if (act) return { outcome: "confirm", action_kind: act, reason_code: "destructive_label", target_source: "ref" };
      if (input.button_like && input.label_empty) return { outcome: "confirm", action_kind: "write", reason_code: "unlabeled_button", target_source: "ref" };
      return { outcome: "allow" };
    }
    case "coordinate-click": {
      if (input.host_platform !== "darwin" && !(input.host_platform === "win32" && input.has_inspection)) {
        return { outcome: "confirm", action_kind: "write", reason_code: "coordinate_uninspected", target_source: "coord-nonmac" };
      }
      if (!input.has_inspection || !input.inspection_ok) {
        return { outcome: "confirm", action_kind: "write", reason_code: "inspection_failed", target_source: "coord-failed" };
      }
      if (input.is_secure) return { outcome: "refuse", code: "secure-field-click" };
      if (input.blocked) return { outcome: "refuse", code: "blocked-menu" };
      const act = phraseToAction(input.phrase_kind);
      if (act) return { outcome: "confirm", action_kind: act, reason_code: "destructive_label", target_source: "coord-ax" };
      if (input.button_like && input.label_empty) return { outcome: "confirm", action_kind: "write", reason_code: "unlabeled_button", target_source: "coord-ax" };
      return { outcome: "allow" };
    }
    case "drag-to-ref": {
      const act = phraseToAction(input.phrase_kind);
      return act
        ? { outcome: "confirm", action_kind: act, reason_code: "destructive_label", target_source: "drag-to" }
        : { outcome: "allow" };
    }
    case "press-commit-chord":
      return { outcome: "confirm", action_kind: "send", reason_code: "commit_key", target_source: "chord" };
    case "return-or-newline": {
      const reason_code = input.is_newline ? "commit_newline" : "commit_key";
      if (input.inspection_ok) {
        if (input.is_secure) return { outcome: "refuse", code: "secure-field-submit" };
        if (input.blocked_focused) return { outcome: "refuse", code: "blocked-menu" };
        const fa = phraseToAction(input.focused_phrase);
        if (fa) return { outcome: "confirm", action_kind: fa, reason_code, target_source: "focused" };
        const da = phraseToAction(input.default_btn_phrase);
        if (da) return { outcome: "confirm", action_kind: da, reason_code, target_source: "default-button" };
        if (input.focused_button_like && input.focused_label_empty) {
          return { outcome: "confirm", action_kind: "write", reason_code: "unlabeled_button", target_source: "focused-unlabeled" };
        }
      }
      if (input.is_messaging_or_mail) return { outcome: "confirm", action_kind: "send", reason_code, target_source: "messaging-app" };
      if (input.is_browser_commit_web) return { outcome: "confirm", action_kind: "send", reason_code, target_source: "commit-web" };
      return { outcome: "allow" };
    }
    case "press-space": {
      if (input.inspection_ok) {
        if (input.blocked_focused) return { outcome: "refuse", code: "blocked-menu" };
        if (input.focused_button_like) {
          const fa = phraseToAction(input.focused_phrase);
          if (fa) return { outcome: "confirm", action_kind: fa, reason_code: "commit_key", target_source: "space-focused" };
          if (input.focused_label_empty) return { outcome: "confirm", action_kind: "write", reason_code: "unlabeled_button", target_source: "space-unlabeled" };
        }
      }
      return { outcome: "allow" };
    }
  }
}

const WEB_PERMISSIONS: WebPermission[] = [
  { kind: "searches" },
  { kind: "domain", value: "example.test" },
  { kind: "page", value: "digest-1" },
  { kind: "query", value: "digest-2" },
];
const PLUGIN_READ_KEYS = [...new Set(Object.values(PLUGIN_READ_POLICIES).flat())];
const PLUGIN_READERS = ["telegram", "openbudget", "clawcall"] as const satisfies readonly (keyof typeof PLUGIN_READ_POLICIES)[];

const OFFERS: RememberOffer[] = [
  { kind: "standing", app: "gmail" },
  { kind: "sensitive", app: "gmail", scopes: [] },
  { kind: "folder-write", path: "/Users/alice/docs", scheduled: false },
  { kind: "model-disclosure", scope: "sensitive" },
  { kind: "model-disclosure", scope: "images" },
  { kind: "other-app-chat", target: { kind: "other-app", id: "notion", label: "Notion" } },
  ...WEB_PERMISSIONS.flatMap((primary): RememberOffer[] =>
    [[], ...WEB_PERMISSIONS.map(p => [p]), WEB_PERMISSIONS.slice(0, 2)].map(alternatives => ({ kind: "web-scope", primary, alternatives }))),
  ...BROWSER_SITE_PERMISSIONS.flatMap((permission): RememberOffer[] =>
    ["https://example.test", "https://example.test:8443"].map(origin => ({ kind: "browser-site", site: { origin, permission } }))),
  ...PLUGIN_READERS.flatMap((pluginId): RememberOffer[] =>
    PLUGIN_READ_KEYS.map(policyKey => ({ kind: "plugin-read-auto", target: { pluginId, policyKey, label: "Reads" } }))),
  ...(["garmin", "oura"] as const).map((provider): RememberOffer => ({ kind: "health-read-auto", target: { provider, label: provider } })),
  { kind: "account-read-auto", app: "gmail" },
  { kind: "attachment-storage", app: "gmail" },
  { kind: "disclosure-trust", target: { kind: "connection", app: "gmail", label: "Gmail" } },
  { kind: "disclosure-trust", target: { kind: "other-app", id: "slack", label: "Slack" } },
  { kind: "disclosure-trust", target: { kind: "mcp", serverId: "srv", label: "MCP" } },
  { kind: "disclosure-trust", target: { kind: "composio", label: "Composio" } },
  ...BUILT_IN_CONNECTOR_IDS.map((connector): RememberOffer => ({ kind: "disclosure-trust", target: { kind: "web", connector, label: connector } })),
  ...[...LOOKUP_DISCLOSURE_PLUGINS, "podcast" as const].map((pluginId): RememberOffer => ({ kind: "disclosure-trust", target: { kind: "plugin", pluginId, label: pluginId } })),
];

const tools = (app: SourceId, names: readonly string[]) => names.map(tool => ({ app, tool }));
const CARD_CONTEXTS = [
  ...tools("web", [...BUILT_IN_CONNECTOR_IDS, "web_request", "other_tool"]),
  ...tools("browser", [...Object.keys(BROWSER_TOOL_POLICIES), "other_tool"]),
  ...tools("model-provider", ["online_ocr", "browser_model_switch", "other_tool"]),
  ...(["gmail", "outlook", "desktop", "notes", "local-files", "memory", "schedules", "today", "composio", "mcp",
    "telegram", "openbudget", "garmin", "oura", "podcast"] as const).flatMap(app => tools(app, ["other_tool"])),
];

const SESSION_FACTS = ["scheduled", "has_snapshot", "snapshot_chat_matches", "snapshot_is_agent_mode", "snapshot_session_actions",
  "origin_in_approved_origins", "current_url_origin_matches", "current_url_exact_matches_snapshot", "origin_in_resource_origins",
  "site_resources_granted"] as const satisfies readonly (keyof WasmBrowserSessionFacts)[];
const session = (on: (fact: typeof SESSION_FACTS[number]) => readonly boolean[]) => [...product<WasmBrowserSessionFacts>({
  scheduled: on("scheduled"), has_snapshot: on("has_snapshot"), snapshot_chat_matches: on("snapshot_chat_matches"),
  snapshot_is_agent_mode: on("snapshot_is_agent_mode"), snapshot_session_actions: on("snapshot_session_actions"),
  origin_in_approved_origins: on("origin_in_approved_origins"), current_url_origin_matches: on("current_url_origin_matches"),
  current_url_exact_matches_snapshot: on("current_url_exact_matches_snapshot"), origin_in_resource_origins: on("origin_in_resource_origins"),
  site_resources_granted: on("site_resources_granted"),
})];
const ALL_SESSIONS = session(() => BOOLS);
const PAGE_SESSIONS = session(fact => ["current_url_exact_matches_snapshot", "origin_in_resource_origins", "site_resources_granted"].includes(fact) ? [false] : BOOLS);
const TYPING_SESSIONS = session(fact => ["origin_in_resource_origins", "site_resources_granted"].includes(fact) ? [false] : BOOLS);
/** Only these two facts can refuse a browser action outright. */
const REFUSAL_SESSIONS = session(fact => fact === "has_snapshot" || fact === "origin_in_approved_origins" ? BOOLS : [false]);

type BrowserInput<Op extends WasmBrowserReviewInput["op"]> = Extract<WasmBrowserReviewInput, { op: Op }>;
const ON = [true] as const;
const OFF = [false] as const;

/** For each action: every order of failing checks, then every fact that matters once they all pass. */
function* browserInputs(): Generator<WasmBrowserReviewInput> {
  yield* product<BrowserInput<"open">>({ op: ["open"], url_valid: BOOLS, web_rule_denied: BOOLS, site_links_granted: BOOLS,
    can_remember_link: BOOLS, site_access_granted: BOOLS, is_origin_root: BOOLS, session: ALL_SESSIONS });

  const clickFacts = { has_destructive: BOOLS, has_consent: BOOLS, is_submit: BOOLS, routine_submit: BOOLS,
    cross_origin_form: BOOLS, cross_origin_href: BOOLS, site_actions_granted: BOOLS } as const;
  yield* product<BrowserInput<"click">>({ op: ["click"], ref_format_valid: BOOLS, has_ref_meta: BOOLS, disabled: BOOLS,
    is_file_input: BOOLS, is_download_link: BOOLS, is_password: BOOLS, ...clickFacts, session: REFUSAL_SESSIONS });
  yield* product<BrowserInput<"click">>({ op: ["click"], ref_format_valid: ON, has_ref_meta: ON, disabled: OFF,
    is_file_input: OFF, is_download_link: OFF, is_password: OFF, ...clickFacts, session: PAGE_SESSIONS });

  yield* product<BrowserInput<"type">>({ op: ["type"], ref_format_valid: BOOLS, has_ref_meta: BOOLS, is_password: BOOLS,
    is_file_input: BOOLS, disabled_or_readonly: BOOLS, text_empty: BOOLS, text_too_long: BOOLS, url_valid: BOOLS, is_submit: OFF,
    has_risky_text: BOOLS, cross_origin_form: OFF, press_enter: OFF, private_data_read: OFF, text_over_200: OFF,
    site_actions_granted: BOOLS, site_typing_granted: BOOLS, chat_typing_allowed: OFF, session: REFUSAL_SESSIONS });
  yield* product<BrowserInput<"type">>({ op: ["type"], ref_format_valid: ON, has_ref_meta: ON, is_password: OFF,
    is_file_input: OFF, disabled_or_readonly: OFF, text_empty: OFF, text_too_long: OFF, url_valid: ON, is_submit: BOOLS,
    has_risky_text: BOOLS, cross_origin_form: BOOLS, press_enter: BOOLS, private_data_read: BOOLS, text_over_200: BOOLS,
    site_actions_granted: BOOLS, site_typing_granted: BOOLS, chat_typing_allowed: BOOLS, session: TYPING_SESSIONS });

  yield* product<BrowserInput<"press">>({ op: ["press"], key_empty: BOOLS, key_invalid: BOOLS, key_blocked: BOOLS,
    key_risky: BOOLS, key_submits: BOOLS, session: PAGE_SESSIONS });

  yield* product<BrowserInput<"upload">>({ op: ["upload"], images_only: BOOLS, cross_origin_form: BOOLS, site_uploads_granted: BOOLS,
    session: PAGE_SESSIONS });

  yield* product<BrowserInput<"pointer">>({ op: ["pointer"], action_valid: BOOLS, url_valid: BOOLS, steps_valid: BOOLS,
    click_has_ref: BOOLS, drag_ref_mode: BOOLS, drag_has_coords: BOOLS, refs_format_valid: BOOLS, refs_present: BOOLS,
    ref_disabled: BOOLS, ref_password: BOOLS, ref_file_input: BOOLS, ref_download: BOOLS, ref_cross_origin_form: BOOLS,
    ref_cross_origin_href: BOOLS, ref_destructive: BOOLS, coords_in_bounds: BOOLS, site_actions_granted: OFF, session: REFUSAL_SESSIONS });
  yield* product<BrowserInput<"pointer">>({ op: ["pointer"], action_valid: ON, url_valid: ON, steps_valid: ON,
    click_has_ref: OFF, drag_ref_mode: BOOLS, drag_has_coords: OFF, refs_format_valid: ON, refs_present: ON,
    ref_disabled: OFF, ref_password: OFF, ref_file_input: OFF, ref_download: OFF, ref_cross_origin_form: OFF,
    ref_cross_origin_href: OFF, ref_destructive: OFF, coords_in_bounds: ON, site_actions_granted: BOOLS, session: PAGE_SESSIONS });
}

type DesktopInput<Kind extends WasmDesktopCommitInput["kind"]> = Extract<WasmDesktopCommitInput, { kind: Kind }>;
const PHRASES: readonly WasmPhraseKind[] = ["none", "send", "delete"];
function* desktopInputs(): Generator<WasmDesktopCommitInput> {
  yield { kind: "tab-switch-only" };
  yield { kind: "press-commit-chord" };
  yield { kind: "other" };
  yield* product<DesktopInput<"ref-activation">>({ kind: ["ref-activation"], blocked: BOOLS, phrase_kind: PHRASES, button_like: BOOLS, label_empty: BOOLS });
  yield* product<DesktopInput<"coordinate-click">>({ kind: ["coordinate-click"], host_platform: ["darwin", "win32", "linux"],
    has_inspection: BOOLS, inspection_ok: BOOLS, is_secure: BOOLS, blocked: BOOLS, phrase_kind: PHRASES, button_like: BOOLS, label_empty: BOOLS });
  yield* product<DesktopInput<"drag-to-ref">>({ kind: ["drag-to-ref"], phrase_kind: PHRASES });
  yield* product<DesktopInput<"return-or-newline">>({ kind: ["return-or-newline"], is_newline: BOOLS, inspection_ok: BOOLS,
    is_secure: BOOLS, blocked_focused: BOOLS, focused_phrase: PHRASES, default_btn_phrase: PHRASES, focused_button_like: BOOLS,
    focused_label_empty: BOOLS, is_messaging_or_mail: BOOLS, is_browser_commit_web: BOOLS });
  yield* product<DesktopInput<"press-space">>({ kind: ["press-space"], inspection_ok: BOOLS, blocked_focused: BOOLS,
    focused_button_like: BOOLS, focused_phrase: PHRASES, focused_label_empty: BOOLS });
}

describe("Step 5 policy kernel differential tests", () => {
  it("resolveCardConsent matches the independent reference for every offer, reason and card context", () => {
    const proposals: { offer?: RememberOffer; reason?: OneTimeOnlyReason }[] = [
      {}, ...OFFERS.map(offer => ({ offer })), ...ALL_REASONS.map(reason => ({ reason })),
      ...OFFERS.map((offer, i) => ({ offer, reason: ALL_REASONS[i % ALL_REASONS.length] })),
    ];
    type Card = Parameters<typeof resolveCardConsent>[2];
    const cards = CARD_CONTEXTS.flatMap(context => [...product<Required<Omit<Card, "app" | "tool" | "reason" | "destinationOnly">> & Pick<Card, "reason" | "destinationOnly">>({
      kind: ["read", "send", "delete", "write"], reason: [undefined, "read-disclosure"], multipleDestinations: BOOLS,
      verifiedRead: BOOLS, hasReusableTarget: BOOLS, unverifiedLookup: BOOLS, privateOrigin: BOOLS,
      destinationOnly: [undefined, "domain", "searches"],
    })].map(card => ({ ...context, ...card })));
    let remembered = 0;
    let once = 0;
    for (const { offer, reason } of proposals) {
      for (const card of cards) {
        // Both sides return the same approvalConsent(offer, reason) value or nothing.
        const allowed = resolveCardConsent(offer, reason, card) !== undefined;
        if (allowed !== (refResolveCardConsent(offer, reason, card) !== undefined)) {
          assert.fail(`kernel ${allowed ? "accepts" : "rejects"} ${JSON.stringify({ offer, reason, card })}`);
        }
        if (allowed && offer) remembered++;
        else if (allowed) once++;
      }
    }
    assert.ok(remembered > 0 && once > 0);
  });

  it("wasmEvaluateBrowserReview matches the independent reference for every deciding fact", () => {
    assert.equal(compareAll(browserInputs(), wasmEvaluateBrowserReview, refBrowserReview),
      65_536 + (32_768 + 16_384) + (8_192 + 131_072) + 4_096 + 1_024 + (262_144 + 512));
  });

  it("wasmEvaluateDesktopCommit matches the independent reference for every input", () => {
    assert.equal(compareAll(desktopInputs(), wasmEvaluateDesktopCommit, refDesktopCommit), 3 + 24 + 576 + 3 + 2304 + 48);
  });
});

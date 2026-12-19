import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
  CALENDAR_INVITE_SENSITIVE_ONLY_APPS,
  CATALOG_ACTIONS,
  CATALOG_READ_TOOLS,
  CLASSIFIER_VERBS,
  DYNAMIC_CATALOG_SLUGS,
  SENSITIVE_CHANGES,
  STANDING_GRANT_KINDS,
  VERIFIED_SEARCH_READS_LIST,
} from "../shared/connector-policy-tables.mjs";
import {
  wasmEvaluateBuiltinConnector,
  wasmEvaluateOtherApp,
  wasmIntersectHostPermissions,
  wasmResolveActionEffect,
  type WasmActionKind,
  type WasmHostPermissionsValue,
} from "../server/security/policy-kernel.mjs";
import { inside } from "../server/files/rules.mjs";

const NUM_RUNS = 320;

// --- Reference JS implementations for differential testing against Rust/WASM ---

const ALL_VERBS = new Set([
  ...CLASSIFIER_VERBS.DELETE,
  ...CLASSIFIER_VERBS.SEND,
  ...CLASSIFIER_VERBS.SHARE,
  ...CLASSIFIER_VERBS.INVITE,
  ...CLASSIFIER_VERBS.READ,
  ...CLASSIFIER_VERBS.CHANGE,
]);
const VERIFIED_SEARCH_READS = new Set(VERIFIED_SEARCH_READS_LIST);
function refCatalogKind(group: string): WasmActionKind {
  if (group === "change") return "write";
  if (group === "send" || group === "share" || group === "invite" || group === "delete" || group === "write") return group;
  throw new Error("Unknown catalog action group: " + group);
}
const REF_CATALOG = new Map<string, WasmActionKind | null>([
  ...Object.values(CATALOG_ACTIONS).flatMap(actions => Object.entries(actions).flatMap(([kind, slugs]) =>
    slugs.map(slug => [slug, refCatalogKind(kind)] as const))),
  ...Object.values(CATALOG_READ_TOOLS).flat().map(slug => [slug, null] as const),
]);

function refWordsOf(slug: string): string[] {
  const split = slug.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
  return split.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
}

function refBaseVerb(word: string): string | undefined {
  for (const cand of [word, word.replace(/IES$/, "Y"), word.replace(/ES$/, ""), word.replace(/S$/, "")]) {
    if (ALL_VERBS.has(cand)) return cand;
  }
  return undefined;
}

function refClassify(
  slug: string,
  knownApp: boolean | null,
  prefix: number,
  argsMentionGuests: boolean,
): WasmActionKind | null {
  if (prefix === 2 && VERIFIED_SEARCH_READS.has(slug.toUpperCase())) return null;
  const raw = knownApp === null ? slug : slug.toUpperCase();
  const list = refWordsOf(raw);
  const words = new Set(list.filter((w, i) => !(w === "SEND" && list[i + 1] === "AS")));
  const lead = list[prefix] ? refBaseVerb(list[prefix]!) : undefined;
  const wordSnapshot = Array.from(words);
  for (const w of wordSnapshot) {
    const base = refBaseVerb(w);
    if (base) words.add(base);
  }
  const has = (verbs: readonly string[]) =>
    verbs.some((v) => words.has(v)) || (lead !== undefined && lead !== "SEND" && verbs.includes(lead));
  const changes = has(CLASSIFIER_VERBS.CHANGE);
  if (has(CLASSIFIER_VERBS.DELETE)) return "delete";
  if (has(CLASSIFIER_VERBS.SEND)) return "send";
  if (has(CLASSIFIER_VERBS.SHARE) || (has(CLASSIFIER_VERBS.SHARE_THING) && changes)) return "share";
  if (has(CLASSIFIER_VERBS.INVITE) || (has(CLASSIFIER_VERBS.INVITE_THING) && changes)) return "invite";
  if ((words.has("EVENT") || words.has("EVENTS") || words.has("MEETING")) && changes && argsMentionGuests) return "invite";
  const reads = lead !== undefined && CLASSIFIER_VERBS.READ.includes(lead);
  const paired = list.some((w, i) => w === "CHECK" && (list[i + 1] === "OUT" || list[i + 1] === "IN"));
  const joined = list.some((w) => CLASSIFIER_VERBS.JOINERS.includes(w));
  if (knownApp !== true && reads && !changes && !paired && !joined) return null;
  return "write";
}

/** Undefined when a listed app's action needs evidence from its arguments. */
function refEffectKind(slug: string, knownApp: boolean | null, prefix: number, guests: boolean): WasmActionKind | null | undefined {
  const upper = slug.toUpperCase();
  const search = VERIFIED_SEARCH_READS.has(upper);
  if (knownApp === false && search) return null;
  if (knownApp !== true) return refClassify(slug, knownApp, prefix, guests);
  if (search || Object.hasOwn(DYNAMIC_CATALOG_SLUGS, upper)) return undefined;
  return REF_CATALOG.has(upper) ? REF_CATALOG.get(upper) : refClassify(slug, knownApp, prefix, guests);
}

function refIsLasting(slug: string, knownApp: boolean | null, resolvedKindIsRead: boolean): boolean {
  const raw = knownApp === null ? slug : slug.toUpperCase();
  const list = refWordsOf(raw);
  const sendAs = list.some((w, i) => w === "SEND" && list[i + 1] === "AS");
  return (sendAs || CLASSIFIER_VERBS.LASTING.some((w) => list.includes(w))) && !resolvedKindIsRead;
}

function refIntersectHostPermissions(
  previous: WasmHostPermissionsValue,
  next: WasmHostPermissionsValue,
  caseInsensitiveFs: boolean,
): WasmHostPermissionsValue {
  const samePin = (a: WasmHostPermissionsValue["folders"][number], b: WasmHostPermissionsValue["folders"][number]) =>
    a.dev === b.dev && a.ino === b.ino && a.volume_uuid === b.volume_uuid;
  const folders: WasmHostPermissionsValue["folders"] = [];
  for (const old of previous.folders) {
    const match = next.folders.find((g) => g.source === old.source && g.path === old.path && samePin(g, old));
    if (match) {
      const inactive = old.inactive || match.inactive;
      const merged: WasmHostPermissionsValue["folders"][number] = {
        path: old.path,
        mode: old.mode === "read" ? "read" : match.mode,
        dev: old.dev,
        ino: old.ino,
        ...(old.volume_uuid !== undefined ? { volume_uuid: old.volume_uuid } : {}),
        ...(inactive !== undefined ? { inactive } : {}),
        source: old.source,
      };
      folders.push(merged);
    }
  }
  for (const g of [...previous.folders, ...next.folders]) {
    if (
      !g.inactive &&
      g.mode === "read" &&
      folders.some((p) => !p.inactive && p.mode === "write" && inside(p.path, g.path, caseInsensitiveFs)) &&
      !folders.some((p) => !p.inactive && p.mode === "read" && p.path === g.path && samePin(p, g))
    ) {
      folders.push(g);
    }
  }
  const oldObs = previous.observer ?? { prompt: false, typed: false, ghost: false, endpoint: "" };
  const newObs = next.observer ?? { prompt: false, typed: false, ghost: false, endpoint: "" };
  const readOnly = Boolean(previous.read_only || next.read_only);
  return {
    folders,
    paused: Boolean(previous.paused || next.paused),
    desktop: previous.desktop && next.desktop,
    read_only: readOnly,
    full_control: !readOnly && previous.full_control !== false && next.full_control !== false,
    commit_gate: previous.commit_gate !== false || next.commit_gate !== false,
    physical: !readOnly && Boolean(previous.physical && next.physical),
    live_streaming:
      !readOnly &&
      previous.full_control === true &&
      next.full_control === true &&
      previous.live_streaming === true &&
      next.live_streaming === true &&
      previous.live_consent_version === 2 &&
      next.live_consent_version === 2,
    live_consent_version: 2,
    blocked: [...new Set([...(previous.blocked ?? []), ...(next.blocked ?? [])])],
    observer: {
      prompt: oldObs.prompt && newObs.prompt,
      typed: oldObs.typed && newObs.typed,
      ghost: oldObs.ghost && newObs.ghost,
      endpoint: oldObs.endpoint === newObs.endpoint ? oldObs.endpoint : "",
    },
  };
}

describe("Rust/WASM connector verdicts and host permissions differential tests", () => {
  it("matches the reference action effect across casings, SEND_AS, CHECK IN/OUT, and joiners", () => {
    const effect = (slug: string, known_app: boolean | null, prefix = 0, args_mention_guests = false) =>
      wasmResolveActionEffect({ slug, known_app, prefix, args_mention_guests, arg_effect: null });
    assert.equal(effect("ſend_message", null).kind, "send");
    assert.equal(effect("set_ſettings", null).lasting, true);
    const tokens = [
      "GMAIL", "SLACK", "get", "list", "send", "SEND_AS", "delete", "deletes", "archives", "copies",
      "share", "permission", "invite", "attendees", "check", "out", "in", "and", "then",
      "event", "meeting", "filter", "webhook", "page", "thread", "create", "update", "rEPLY", "ThREAD",
    ];
    const slugArb = fc.oneof(
      fc.array(fc.constantFrom(...tokens), { minLength: 1, maxLength: 4 }).map((xs) => xs.join("_")),
      fc.constantFrom(
        "getPage", "listFiles", "check_out_branch", "check_in_guest", "find_and_kill",
        "GMAIL_LIST_SEND_AS", "GMAIL_UPDATE_SEND_AS", "GMAIL_CREATE_FILTER",
        "COMPOSIO_SEARCH_WEB", "COMPOSIO_SEARCH_FETCH_URL_CONTENT", "GMAIL_rEPLY_TO_ThREAD",
      ),
    );
    fc.assert(
      fc.property(
        slugArb,
        fc.constantFrom<boolean | null>(null, false, true),
        fc.integer({ min: 0, max: 2 }),
        fc.boolean(),
        (slug, knownApp, prefix, argsMentionGuests) => {
          const actual = effect(slug, knownApp, prefix, argsMentionGuests);
          const label = `${slug} known=${knownApp} prefix=${prefix} guests=${argsMentionGuests}`;
          const kind = refEffectKind(slug, knownApp, prefix, argsMentionGuests);
          // A catalog action whose arguments decide its effect is a lasting change without them.
          const expected = kind === undefined ? { kind: "write", lasting: true } : { kind, lasting: refIsLasting(slug, knownApp, kind === null) };
          assert.deepEqual(actual, expected, label);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("enforces built-in connector verdicts including UnknownField, standing grants, dynamic slugs, lasting sensitive grants, and sendMail targets", () => {
    const slugChoices = [
      { app: "gmail", slug: "GMAIL_FETCH_EMAILS", arg_effect: null, declared: true, kind: null as WasmActionKind | null, lasting: false },
      { app: "gmail", slug: "GMAIL_SEND_EMAIL", arg_effect: null, declared: true, kind: "send" as WasmActionKind | null, lasting: false },
      { app: "gmail", slug: "GMAIL_CREATE_FILTER", arg_effect: null, declared: true, kind: "write" as WasmActionKind | null, lasting: true },
      { app: "gmail", slug: "GMAIL_BATCH_MODIFY_MESSAGES", arg_effect: { declared: "delete" as const }, declared: true, kind: "delete" as WasmActionKind | null, lasting: false },
      { app: "gmail", slug: "GMAIL_BATCH_MODIFY_MESSAGES", arg_effect: { unverified: "write" as const }, declared: false, kind: "write" as WasmActionKind | null, lasting: false },
      { app: "gmail", slug: "GMAIL_UNKNOWN_OP", arg_effect: null, declared: false, kind: "write" as WasmActionKind | null, lasting: false },
      { app: "google-calendar", slug: "GOOGLECALENDAR_CREATE_EVENT", arg_effect: { declared: "invite" as const }, declared: true, kind: "invite" as WasmActionKind | null, lasting: false },
      { app: "google-drive", slug: "GOOGLEDRIVE_CREATE_PERMISSION", arg_effect: null, declared: true, kind: "share" as WasmActionKind | null, lasting: false },
      { app: "notion", slug: "NOTION_UPDATE_PAGE", arg_effect: { declared: "write" as const }, declared: true, kind: "write" as WasmActionKind | null, lasting: false },
    ] as const;
    fc.assert(
      fc.property(
        fc.constantFrom(...slugChoices),
        fc.constantFrom<"not-installed" | "disabled" | "disconnected" | "ready">("not-installed", "disabled", "disconnected", "ready"),
        fc.constantFrom<"read" | "ask" | "write">("read", "ask", "write"),
        fc.boolean(),
        fc.constantFrom<"verified" | "unknown-field" | "unknown-content" | "other">("verified", "unknown-field", "unknown-content", "other"),
        fc.constantFrom<"none" | "same-source-only" | "cross-source">("none", "same-source-only", "cross-source"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (
          choice, connStatus, access, trustedDisclosure,
          coverage, privateContext, hasAltAccount, policyHardDeny, hasStanding,
        ) => {
          const { app, slug, arg_effect, declared, kind, lasting } = choice;
          const res = wasmEvaluateBuiltinConnector({
            app,
            connector: "composio",
            slug,
            prefix: 1,
            args_mention_guests: false,
            arg_effect,
            conn_status: connStatus,
            access,
            trusted_disclosure: trustedDisclosure,
            review_actions: ["send", "share", "invite", "delete", "write"],
            accounts: [{ id: "ca_fixture", composio_id: "ca_fixture", status: "active", connected_at: 1000 }],
            saved_standing: hasStanding && kind
              ? [{ kind, account_id: "ca_fixture", connected_at: 1000, sensitive_effect: null, sensitive_target: null }]
              : [],
            account_selector: "ca_fixture",
            coverage,
            policy_hard_deny: policyHardDeny,
            policy_mention_warning: false,
            reviews_search_text: false,
            private_context: privateContext,
            sensitive_scopes: null,
            has_alternate_account: hasAltAccount,
          });
          assert.equal(res.resolved_kind, kind);
          assert.equal(res.lasting, lasting);
          if (connStatus === "not-installed") return assert.equal(res.outcome, "refuse-not-installed");
          if (connStatus === "disabled") return assert.equal(res.outcome, "refuse-disabled");
          if (connStatus === "disconnected") return assert.equal(res.outcome, "refuse-disconnected");
          if (!declared || coverage !== "verified") {
            if (policyHardDeny) return assert.equal(res.outcome, "refuse-policy-deny");
            if (kind === null && coverage === "unknown-field") {
              return assert.equal(res.outcome, "refuse-unknown-field");
            }
            if (kind === null && coverage === "unknown-content") return assert.equal(res.outcome, "ask-unverified-unknown-content");
            if (access === "read") return assert.equal(res.outcome, "refuse-read-only-unverified");
            return assert.deepEqual(res.outcome, { "ask-unverified": { outbound: false } });
          }
          if (kind === null) return assert.equal(res.outcome, "allow");
          if (access === "read") return assert.equal(res.outcome, "refuse-read-only");
          const hasAnySeen = privateContext !== "none";
          const hasCrossSource = privateContext === "cross-source";
          const discloses = hasAnySeen && (kind === "send" || kind === "share" || ((kind === "invite" || kind === "write") && hasCrossSource));
          if (discloses && !trustedDisclosure) return assert.equal(res.outcome, "ask-outbound");
          if (lasting || hasAltAccount) return assert.equal(res.outcome, "ask");
          const standingKindOk = STANDING_GRANT_KINDS.includes(kind);
          const calInviteOnly = kind === "invite" && CALENDAR_INVITE_SENSITIVE_ONLY_APPS.includes(app);
          const allowed = standingKindOk && ((kind === "write" && access === "write") || (hasStanding && access === "ask" && !calInviteOnly));
          assert.equal(res.outcome, allowed ? "allow" : "ask");
        },
      ),
      { numRuns: NUM_RUNS },
    );

    // Whole-account grant works for deleteMail (targetRequired absent), never for sendMail.
    for (const [slug, effect, target, expectedAllowed] of [
      ["GMAIL_SEND_EMAIL", "sendMail", "alice@example.test", false],
      ["GMAIL_DELETE_MESSAGE", "deleteMail", null, true],
    ] as const) {
      const meta = SENSITIVE_CHANGES[effect];
      const out = wasmEvaluateBuiltinConnector({
        app: "gmail",
        connector: "composio",
        slug,
        prefix: 1,
        args_mention_guests: false,
        arg_effect: null,
        conn_status: "ready",
        access: "ask",
        trusted_disclosure: true,
        review_actions: ["send", "delete", "write"],
        accounts: [{ id: "ca_fixture", composio_id: "ca_fixture", status: "active", connected_at: 1000 }],
        saved_standing: [{ kind: meta.kind, account_id: "ca_fixture", connected_at: 1000, sensitive_effect: effect, sensitive_target: null }],
        account_selector: "ca_fixture",
        coverage: "verified",
        policy_hard_deny: false,
        policy_mention_warning: false,
        reviews_search_text: false,
        private_context: "none",
        sensitive_scopes: [{ effect, target }],
        has_alternate_account: false,
      });
      assert.equal(out.sensitive_allowed, expectedAllowed, effect);
    }

    // Lasting labelFilter auto-allows only with an exact sensitive grant and without alternate account.
    const baseFilter = {
      app: "gmail",
      connector: "composio" as const,
      slug: "GMAIL_CREATE_FILTER",
      prefix: 1,
      args_mention_guests: false,
      arg_effect: null,
      conn_status: "ready" as const,
      access: "write" as const,
      trusted_disclosure: false,
      review_actions: ["write" as const],
      accounts: [{ id: "ca_fixture", composio_id: "ca_fixture", status: "active" as const, connected_at: 1000 }],
      saved_standing: [{ kind: "write" as const, account_id: "ca_fixture", connected_at: 1000, sensitive_effect: "labelFilter", sensitive_target: null }],
      account_selector: "ca_fixture",
      coverage: "verified" as const,
      policy_hard_deny: false,
      policy_mention_warning: false,
      reviews_search_text: false,
      private_context: "none" as const,
      sensitive_scopes: [{ effect: "labelFilter", target: null }],
      has_alternate_account: false,
    };
    assert.equal(wasmEvaluateBuiltinConnector(baseFilter).outcome, "sensitive-allow");
    assert.deepEqual(wasmEvaluateBuiltinConnector({ ...baseFilter, has_alternate_account: true }).outcome, { "sensitive-ask": { outbound: false } });
  });

  it("enforces Other-app verdict guards consistently", () => {
    const slugChoices = [
      { slug: "COMPOSIO_SEARCH_WEB", prefix: 2, explicitRead: true, lasting: false, kind: null as WasmActionKind | null },
      { slug: "CUSTOM_UPDATE_ITEM", prefix: 1, explicitRead: false, lasting: false, kind: "write" as WasmActionKind | null },
      { slug: "CUSTOM_CREATE_WEBHOOK", prefix: 1, explicitRead: false, lasting: true, kind: "write" as WasmActionKind | null },
      { slug: "CUSTOM_GET_ITEM", prefix: 1, explicitRead: false, lasting: false, kind: null as WasmActionKind | null },
    ] as const;
    fc.assert(
      fc.property(
        fc.constantFrom(...slugChoices),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom<"none" | "off" | "read">("none", "off", "read"),
        fc.constantFrom<"unknown" | "unsaved-ok" | "unsaved-full" | "saved-app" | "saved-search">("unknown", "unsaved-ok", "unsaved-full", "saved-app", "saved-search"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (
          choice, hasAccountSelector, webHardDeny, restrictiveAccess, toolkitKind,
          trusted, unpromptedAddr, crossSource, hasChatGrant,
        ) => {
          const toolkit = toolkitKind === "unknown"
            ? "unknown" as const
            : toolkitKind === "unsaved-ok"
              ? { unsaved: { other_apps_full: false } }
              : toolkitKind === "unsaved-full"
                ? { unsaved: { other_apps_full: true } }
                : { saved: { is_ask: true, seen_positive: true, is_composio_search: toolkitKind === "saved-search" } };
          const res = wasmEvaluateOtherApp({
            slug: choice.slug,
            prefix: choice.prefix,
            args_mention_guests: false,
            has_account_selector: hasAccountSelector,
            web_hard_deny: webHardDeny,
            web_mention_warning: false,
            restrictive_access: restrictiveAccess,
            toolkit,
            trusted_disclosure: trusted,
            unprompted_addr: unpromptedAddr,
            cross_source: crossSource,
            carries_private_data: crossSource,
            live_delegation: false,
            has_chat_grant: hasChatGrant,
            reviews_search_text: false,
          });
          assert.equal(res.resolved_kind, choice.kind);
          assert.equal(res.lasting, choice.lasting);
          const out = res.outcome;
          if (choice.explicitRead && hasAccountSelector) return assert.equal(out, "refuse-search-account-selector");
          if (webHardDeny) return assert.equal(out, "refuse-web-deny");
          if (restrictiveAccess === "off") return assert.equal(out, "refuse-other-off");
          if (restrictiveAccess === "read") return assert.equal(out, "refuse-other-read-only");
          if (toolkitKind === "unknown") return assert.deepEqual(out, { "ask-unknown-toolkit": { outbound: false } });
          if (toolkitKind === "unsaved-full") return assert.equal(out, "refuse-other-apps-full");
          if (!choice.explicitRead) {
            const outbound = !trusted && (unpromptedAddr || crossSource);
            if (toolkitKind === "saved-app" && !choice.lasting && !outbound && hasChatGrant) return assert.equal(out, "allow-other-chat");
            return assert.deepEqual(out, { "ask-unverified-other": { outbound } });
          }
          if (!trusted && (unpromptedAddr || crossSource)) return assert.equal(out, "ask-search-outbound");
          assert.deepEqual(out, { "allow-search": { inspect_read: false } });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("matches restrictedHostPolicy reference including inactive tri-state and nested RO fences", () => {
    const folderArb = fc.record({
      path: fc.constantFrom("/Users/alice/work", "/Users/alice/work/private", "/Users/alice/docs"),
      mode: fc.constantFrom<"read" | "write">("read", "write"),
      dev: fc.constant("1"),
      ino: fc.constantFrom("10", "11"),
      volume_uuid: fc.option(fc.constant("vol-1"), { nil: undefined }),
      inactive: fc.option(fc.boolean(), { nil: undefined }),
      source: fc.constantFrom<"shared" | "icloud">("shared", "icloud"),
    });
    const policyArb: fc.Arbitrary<WasmHostPermissionsValue> = fc.record({
      live_consent_version: fc.option(fc.constantFrom(1, 2), { nil: undefined }),
      paused: fc.option(fc.boolean(), { nil: undefined }),
      observer: fc.option(
        fc.record({
          prompt: fc.boolean(),
          typed: fc.boolean(),
          ghost: fc.boolean(),
          endpoint: fc.constantFrom("", "https://a.example.test", "https://b.example.test"),
        }),
        { nil: undefined },
      ),
      folders: fc.array(folderArb, { maxLength: 4 }),
      desktop: fc.boolean(),
      read_only: fc.option(fc.boolean(), { nil: undefined }),
      full_control: fc.option(fc.boolean(), { nil: undefined }),
      commit_gate: fc.option(fc.boolean(), { nil: undefined }),
      physical: fc.option(fc.boolean(), { nil: undefined }),
      live_streaming: fc.option(fc.boolean(), { nil: undefined }),
      blocked: fc.option(fc.array(fc.constantFrom("app.a", "app.b", "app.c"), { maxLength: 3 }), { nil: undefined }),
    });

    fc.assert(
      fc.property(policyArb, policyArb, fc.boolean(), (prev, next, insensitive) => {
        const clean = (p: WasmHostPermissionsValue): WasmHostPermissionsValue => ({
          ...p,
          folders: p.folders.map((f) => ({
            path: f.path,
            mode: f.mode,
            dev: f.dev,
            ino: f.ino,
            ...(f.volume_uuid !== undefined ? { volume_uuid: f.volume_uuid } : {}),
            ...(f.inactive !== undefined ? { inactive: f.inactive } : {}),
            source: f.source,
          })),
        });
        const a = clean(prev);
        const b = clean(next);
        const actual = wasmIntersectHostPermissions({
          previous: a,
          next: b,
          is_win32: false,
          case_insensitive_fs: insensitive,
        });
        const expected = refIntersectHostPermissions(a, b, insensitive);
        assert.deepEqual(actual, expected);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

it("keeps nested Windows read fences across case and Unicode normalization and rejects changed pins", () => {
  const parent = { path: "C:/Café", dev: "1", ino: "2", source: "shared", mode: "write" } as const;
  const nested = { ...parent, path: "c:\\CAFE\u0301\\Private", ino: "3", mode: "read" } as const;
  const previous = { desktop: false, folders: [parent, nested], blocked: ["a"] };
  const next = { desktop: false, folders: [parent], blocked: ["b"] };
  const input = { previous, next, is_win32: true, case_insensitive_fs: true };
  const result = wasmIntersectHostPermissions(input);
  assert.deepEqual(result.folders, [parent, nested]);
  assert.deepEqual(result.blocked, ["a", "b"]);
  assert.deepEqual(wasmIntersectHostPermissions({ ...input,
    next: { ...next, folders: [{ ...parent, ino: "4" }] } }).folders, []);
});

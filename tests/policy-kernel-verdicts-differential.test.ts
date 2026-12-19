import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
  CALENDAR_INVITE_SENSITIVE_ONLY_APPS,
  CLASSIFIER_VERBS,
  SENSITIVE_CHANGES,
  STANDING_GRANT_KINDS,
  VERIFIED_SEARCH_READS_LIST,
} from "../shared/connector-policy-tables.mjs";
import {
  wasmClassifyActionName,
  wasmEvaluateBuiltinConnector,
  wasmEvaluateOtherApp,
  wasmIntersectHostPermissions,
  wasmIsLastingAction,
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
  it("matches reference reviewKind and isLasting across casings, SEND_AS, CHECK IN/OUT, and joiners", () => {
    assert.equal(wasmClassifyActionName({ slug: "ſend_message", known_app: null, prefix: 0, args_mention_guests: false }), "send");
    assert.equal(wasmIsLastingAction({ slug: "set_ſettings", known_app: null, resolved_kind_is_read: false }), true);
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
          const actual = wasmClassifyActionName({ slug, known_app: knownApp, prefix, args_mention_guests: argsMentionGuests });
          const expected = refClassify(slug, knownApp, prefix, argsMentionGuests);
          assert.equal(actual, expected, `${slug} known=${knownApp} prefix=${prefix} guests=${argsMentionGuests}`);
          const actualLasting = wasmIsLastingAction({ slug, known_app: knownApp, resolved_kind_is_read: actual === null });
          const expectedLasting = refIsLasting(slug, knownApp, expected === null);
          assert.equal(actualLasting, expectedLasting, `lasting ${slug}`);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("enforces built-in connector verdicts including UnknownField, standing grants, and sendMail targets", () => {
    const kindArb = fc.constantFrom<WasmActionKind | null>(null, "send", "share", "delete", "invite", "write");
    const appArb = fc.constantFrom("gmail", "google-calendar", "google-drive", "notion");
    fc.assert(
      fc.property(
        appArb,
        fc.constantFrom<"not-installed" | "disabled" | "disconnected" | "ready">("not-installed", "disabled", "disconnected", "ready"),
        fc.constantFrom<"read" | "ask" | "write">("read", "ask", "write"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom<"verified" | "unknown-field" | "unknown-content" | "other">("verified", "unknown-field", "unknown-content", "other"),
        kindArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (
          app, connStatus, access, trustedDisclosure, declaredKnown, declaredIsRead,
          coverage, kind, hasAnySeen, hasCrossSource, lasting, hasAltAccount, policyHardDeny, hasStanding,
        ) => {
          const effectiveDeclaredIsRead = declaredKnown && declaredIsRead;
          const res = wasmEvaluateBuiltinConnector({
            app,
            connector: "composio",
            conn_status: connStatus,
            access,
            trusted_disclosure: trustedDisclosure,
            review_actions: ["send", "share", "invite", "delete", "write"],
            accounts: [{ id: "ca_fixture", composio_id: "ca_fixture", status: "active", connected_at: 1000 }],
            saved_standing: hasStanding && kind
              ? [{ kind, account_id: "ca_fixture", connected_at: 1000, sensitive_effect: null, sensitive_target: null }]
              : [],
            account_selector: "ca_fixture",
            declared_known: declaredKnown,
            declared_is_read: effectiveDeclaredIsRead,
            coverage,
            policy_hard_deny: policyHardDeny,
            policy_mention_warning: false,
            kind,
            reviews_search_text: false,
            has_any_seen: hasAnySeen,
            has_cross_source_seen: hasCrossSource,
            sensitive_scopes: null,
            lasting,
            has_alternate_account: hasAltAccount,
          });
          if (connStatus === "not-installed") return assert.equal(res.outcome, "refuse-not-installed");
          if (connStatus === "disabled") return assert.equal(res.outcome, "refuse-disabled");
          if (connStatus === "disconnected") return assert.equal(res.outcome, "refuse-disconnected");
          if (!declaredKnown || coverage !== "verified") {
            if (policyHardDeny) return assert.equal(res.outcome, "refuse-policy-deny");
            if (kind === null && effectiveDeclaredIsRead && coverage === "unknown-field") {
              return assert.equal(res.outcome, "refuse-unknown-field");
            }
            if (kind === null && coverage === "unknown-content") return assert.equal(res.outcome, "ask-unverified-unknown-content");
            if (access === "read") return assert.equal(res.outcome, "refuse-read-only-unverified");
            return assert.deepEqual(res.outcome, { "ask-unverified": { outbound: false } });
          }
          if (kind === null) return assert.equal(res.outcome, "allow");
          if (access === "read") return assert.equal(res.outcome, "refuse-read-only");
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
    for (const [effect, target, expectedAllowed] of [
      ["sendMail", "alice@example.test", false],
      ["deleteMail", null, true],
    ] as const) {
      const meta = SENSITIVE_CHANGES[effect];
      const out = wasmEvaluateBuiltinConnector({
        app: "gmail",
        connector: "composio",
        conn_status: "ready",
        access: "ask",
        trusted_disclosure: true,
        review_actions: ["send", "delete", "write"],
        accounts: [{ id: "ca_fixture", composio_id: "ca_fixture", status: "active", connected_at: 1000 }],
        saved_standing: [{ kind: meta.kind, account_id: "ca_fixture", connected_at: 1000, sensitive_effect: effect, sensitive_target: null }],
        account_selector: "ca_fixture",
        declared_known: true,
        declared_is_read: false,
        coverage: "verified",
        policy_hard_deny: false,
        policy_mention_warning: false,
        kind: meta.kind,
        reviews_search_text: false,
        has_any_seen: false,
        has_cross_source_seen: false,
        sensitive_scopes: [{ effect, target }],
        lasting: false,
        has_alternate_account: false,
      });
      assert.equal(out.sensitive_allowed, expectedAllowed, effect);
    }
  });

  it("enforces Other-app verdict guards consistently", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom<"none" | "off" | "read">("none", "off", "read"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (
          explicitRead, hasAccountSelector, webHardDeny, restrictiveAccess, hasToolkit,
          isSearch, lasting, trusted, unpromptedAddr, crossSource, hasChatGrant,
        ) => {
          const out = wasmEvaluateOtherApp({
            explicit_read: explicitRead,
            has_account_selector: hasAccountSelector,
            web_hard_deny: webHardDeny,
            web_mention_warning: false,
            restrictive_access: restrictiveAccess,
            has_toolkit: hasToolkit,
            other_apps_full: false,
            saved_exists: true,
            saved_is_ask: true,
            saved_seen_positive: true,
            is_composio_search: isSearch,
            lasting,
            kind: explicitRead ? null : "write",
            trusted_disclosure: trusted,
            unprompted_addr: unpromptedAddr,
            cross_source: crossSource,
            carries_private_data: crossSource,
            live_delegation: false,
            has_chat_grant: hasChatGrant,
            reviews_search_text: false,
          });
          if (explicitRead && hasAccountSelector) return assert.equal(out, "refuse-search-account-selector");
          if (webHardDeny) return assert.equal(out, "refuse-web-deny");
          if (restrictiveAccess === "off") return assert.equal(out, "refuse-other-off");
          if (restrictiveAccess === "read") return assert.equal(out, "refuse-other-read-only");
          if (!hasToolkit) return assert.deepEqual(out, { "ask-unknown-toolkit": { outbound: false } });
          if (!explicitRead) {
            const outbound = !trusted && (unpromptedAddr || crossSource);
            if (!isSearch && !lasting && !outbound && hasChatGrant) return assert.equal(out, "allow-other-chat");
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

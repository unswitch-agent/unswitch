// Pure Telebee operation allowlist, request/sleeve/group validators, error mapping, and untrusted formatters.
// Contains zero network or filesystem I/O so both the runtime plugin and the Vault Broker enforce identical rules.
// `connect_webhook` / `PUT /me/webhook` is intentionally excluded so prompts cannot redirect Telebee webhooks.

import {
  TELEBEE_LANGUAGES,
  TELEBEE_SLEEVES,
  TELEBEE_VOICES,
  type TelebeeSleeve,
} from "../../shared/telebee.ts";
import { asRecord, isRecord } from "../../shared/record.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";

export const TELEBEE_READ_OPERATIONS = [
  "get_balance",
  "get_call_settings",
  "list_calls",
  "get_call",
  "get_call_transcript",
  "get_recording",
  "list_groups",
  "find_contact",
  "get_contact",
  "track_call",
] as const;

export const TELEBEE_WRITE_OPERATIONS = [
  "place_call",
  "reply_live_call",
  "hangup_call",
  "update_call_settings",
  "save_group",
  "delete_group",
  "save_contact",
  "delete_contact",
] as const;

export const TELEBEE_OPERATIONS = [...TELEBEE_READ_OPERATIONS, ...TELEBEE_WRITE_OPERATIONS] as const;

export type TelebeeReadOperation = (typeof TELEBEE_READ_OPERATIONS)[number];
export type TelebeeWriteOperation = (typeof TELEBEE_WRITE_OPERATIONS)[number];
export type TelebeeOperation = (typeof TELEBEE_OPERATIONS)[number];

export const TELEBEE_DEFAULT_GUIDE_REVISION =
  "6bc07c1a25915ae037a4d730ac5ccc7f0da42f4e210105c077845b685cc78ae4";

const READ_SET = new Set<string>(TELEBEE_READ_OPERATIONS);
const WRITE_SET = new Set<string>(TELEBEE_WRITE_OPERATIONS);
const VOICE_SET = new Set<string>(TELEBEE_VOICES);
const LANG_SET = new Set<string>(TELEBEE_LANGUAGES);
const SLEEVE_SET = new Set<string>(TELEBEE_SLEEVES);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_REQUEST_BYTES = 96 * 1024;
const MAX_OUTPUT_CHARS = 150_000;

const E164_RE = /^\+[1-9]\d{6,14}$/;
const CALL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SECRET_LABEL_RE =
  /(?:^|[\s_-])(?:password|passcode|otp|one[-_\s]?time[-_\s]?code|verification[-_\s]?code|cvv|cvc|security[-_\s]?code|card[-_\s]?number|credit[-_\s]?card|ssn|social[-_\s]?security)(?:$|[\s_-])/i;
const SSN_VALUE_RE = /\b\d{3}-\d{2}-\d{4}\b/;
const CARD_CANDIDATE_RE = /\b(?:\d[ -]*?){13,19}\b/g;

export function isTelebeeReadOperation(name: string): name is TelebeeReadOperation {
  return READ_SET.has(name);
}

export function isTelebeeWriteOperation(name: string): name is TelebeeWriteOperation {
  return WRITE_SET.has(name);
}

const ACTION_LABELS: Record<TelebeeOperation, string> = {
  get_balance: "Check balance",
  get_call_settings: "Read call settings",
  list_calls: "List calls",
  get_call: "Get call details",
  get_call_transcript: "Read call transcript",
  get_recording: "Get recording link",
  list_groups: "List contact groups",
  find_contact: "Find contact",
  get_contact: "Get contact",
  track_call: "Check live call status",
  place_call: "Place phone call",
  reply_live_call: "Reply to live call",
  hangup_call: "Hang up call",
  update_call_settings: "Update call preferences",
  save_group: "Save contact group",
  delete_group: "Delete contact group",
  save_contact: "Save contact",
  delete_contact: "Delete contact",
};

export function telebeeActionLabel(name: TelebeeOperation): string {
  return ACTION_LABELS[name];
}

function rejectForbiddenKeys(value: unknown, depth = 0): void {
  if (depth > 8 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) rejectForbiddenKeys(item, depth + 1);
    return;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) throw new Error("Invalid field name in Telebee request.");
    rejectForbiddenKeys((value as Record<string, unknown>)[key], depth + 1);
  }
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], context: string): void {
  const allow = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allow.has(key)) throw new Error(`Unsupported ${context} field: ${key}.`);
  }
}

function reqNonEmptyString(value: unknown, field: string, maxLen = 4000): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required.`);
  if (value.length > maxLen) throw new Error(`${field} is too long.`);
  return value.trim();
}

function optNonEmptyString(value: unknown, field: string, maxLen = 4000): string | undefined {
  if (value === undefined) return undefined;
  return reqNonEmptyString(value, field, maxLen);
}

function optNullableString(value: unknown, field: string, maxLen = 4000): string | null | undefined {
  if (value === undefined || value === null) return value;
  return reqNonEmptyString(value, field, maxLen);
}

function optStringList(
  value: unknown,
  field: string,
  opts: { allowEmpty?: boolean; maxItems?: number; maxItemLen?: number } = {},
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${field} must be a list of strings.`);
  if (!opts.allowEmpty && value.length === 0) throw new Error(`${field} must contain at least one item when provided.`);
  if (opts.maxItems !== undefined && value.length > opts.maxItems) {
    throw new Error(`${field} supports at most ${opts.maxItems} items.`);
  }
  const maxItemLen = opts.maxItemLen ?? 4000;
  return value.map((item, idx) => reqNonEmptyString(item, `${field}[${idx}]`, maxItemLen));
}

function luhnPasses(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum > 0 && sum % 10 === 0;
}

export function containsSensitiveCallSecret(label: string, value: string): string | null {
  if (SECRET_LABEL_RE.test(label)) {
    return `Do not include "${label}" in stored call facts. Enable live handoff so you can speak sensitive codes or card numbers privately.`;
  }
  if (SSN_VALUE_RE.test(value)) {
    return "Do not include an SSN in stored call facts. Enable live handoff to verify privately on the call.";
  }
  const matches = value.match(CARD_CANDIDATE_RE) ?? [];
  for (const raw of matches) {
    const digits = raw.replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhnPasses(digits)) {
      return "Do not include a payment card number in stored call facts. Enable live handoff so you can provide it privately.";
    }
  }
  return null;
}

function validatePhone(value: unknown, field = "to"): string {
  const phone = reqNonEmptyString(value, field, 24);
  if (!E164_RE.test(phone)) throw new Error(`${field} must be an E.164 phone number (for example +14155550123).`);
  return phone;
}

interface SleeveRule {
  required: readonly string[];
  forbidden: readonly string[];
  infoOnly?: boolean;
  requiresHandoff?: boolean;
  noLeaveMessage?: boolean;
  requireVoicemail?: boolean;
}

const SLEEVE_RULES: Record<TelebeeSleeve, SleeveRule> = {
  bill_negotiation: {
    required: ["current_price"],
    forbidden: ["accept_offer", "cancel_service", "cancellation_authorization"],
    infoOnly: true,
    noLeaveMessage: true,
  },
  price_quote: {
    required: ["item_or_service"],
    forbidden: ["authorize_work", "purchase_authorization", "order_now"],
    infoOnly: true,
    noLeaveMessage: true,
  },
  booking: {
    required: ["service", "preferred_times"],
    forbidden: ["booking_authorization", "deposit_authorization", "payment_authorization"],
  },
  status_check: {
    required: ["subject"],
    forbidden: ["cancel_order", "reschedule_to", "change_address"],
    infoOnly: true,
    noLeaveMessage: true,
  },
  stock_check: {
    required: ["item"],
    forbidden: ["hold_until", "reserve_for", "order_now"],
    infoOnly: true,
    noLeaveMessage: true,
  },
  get_human: {
    required: ["department"],
    forbidden: ["accept_offer", "authorize_payment", "place_order"],
    infoOnly: true,
    requiresHandoff: true,
    noLeaveMessage: true,
  },
  pharmacy: {
    required: ["item", "purpose"],
    forbidden: ["authorize_refill", "transfer_prescription", "change_dose", "order_now"],
    infoOnly: true,
    requireVoicemail: true,
  },
  reschedule: {
    required: ["current_appointment", "preferred_times"],
    forbidden: ["cancel_only", "cancellation_authorization", "deposit_authorization"],
  },
  refund: {
    required: ["purchase", "issue", "preferred_remedy"],
    forbidden: ["payment_authorization", "new_order", "accept_credit"],
  },
};

function validateTimeZone(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  const tz = reqNonEmptyString(value, "time_zone", 80);
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
  } catch {
    throw new Error(`Invalid IANA time zone: ${tz}.`);
  }
  return tz;
}

function validatePlaceCall(raw: Record<string, unknown>): Record<string, unknown> {
  assertAllowedKeys(
    raw,
    [
      "to", "recipient", "on_behalf_of", "goal", "sleeve", "authority", "facts",
      "questions", "handoff", "voicemail", "assistant_name", "voice", "language",
      "time_zone", "delegation", "idempotency_key",
    ],
    "call",
  );
  const to = validatePhone(raw.to, "to");
  const recipient = reqNonEmptyString(raw.recipient, "recipient", 400);
  const on_behalf_of = reqNonEmptyString(raw.on_behalf_of, "on_behalf_of", 400);
  const goal = reqNonEmptyString(raw.goal, "goal", 6000);

  if (!isRecord(raw.authority)) throw new Error("authority is required with an allow list.");
  assertAllowedKeys(raw.authority, ["allow", "limits"], "authority");
  const allow = optStringList(raw.authority.allow, "authority.allow", { allowEmpty: true });
  if (!allow) throw new Error("authority.allow is required (use [] for information-only calls).");
  const limits = optStringList(raw.authority.limits, "authority.limits");
  const authority: Record<string, unknown> = { allow, ...(limits ? { limits } : {}) };

  let facts: { label: string; value: string }[] | undefined;
  const factLabels = new Set<string>();
  if (raw.facts !== undefined) {
    if (!Array.isArray(raw.facts) || raw.facts.length === 0) throw new Error("facts must be a non-empty list when provided.");
    facts = raw.facts.map((item, idx) => {
      if (!isRecord(item)) throw new Error(`facts[${idx}] must be an object with label and value.`);
      assertAllowedKeys(item, ["label", "value"], `facts[${idx}]`);
      const label = reqNonEmptyString(item.label, `facts[${idx}].label`, 200);
      const value = reqNonEmptyString(item.value, `facts[${idx}].value`, 4000);
      const secretWarning = containsSensitiveCallSecret(label, value);
      if (secretWarning) throw new Error(secretWarning);
      factLabels.add(label.trim().toLowerCase());
      return { label, value };
    });
  }

  const questions = optStringList(raw.questions, "questions");

  let handoff: Record<string, unknown> | undefined;
  if (raw.handoff !== undefined) {
    if (!isRecord(raw.handoff)) throw new Error("handoff must be an object.");
    assertAllowedKeys(raw.handoff, ["enabled", "mode", "warm_greeting", "when", "contacts"], "handoff");
    if (typeof raw.handoff.enabled !== "boolean") throw new Error("handoff.enabled must be a boolean.");
    const enabled = raw.handoff.enabled;
    if (!enabled && (raw.handoff.when !== undefined || raw.handoff.warm_greeting !== undefined || raw.handoff.contacts !== undefined || raw.handoff.mode !== undefined)) {
      throw new Error("handoff options cannot be set when handoff.enabled is false.");
    }
    if (raw.handoff.mode !== undefined && raw.handoff.warm_greeting !== undefined) {
      throw new Error("Send either handoff.mode or handoff.warm_greeting, not both.");
    }
    handoff = { enabled };
    if (raw.handoff.mode !== undefined) {
      if (raw.handoff.mode !== "warm" && raw.handoff.mode !== "direct" && raw.handoff.mode !== "three_way") {
        throw new Error("handoff.mode must be warm, direct, or three_way.");
      }
      handoff.mode = raw.handoff.mode;
    }
    if (raw.handoff.warm_greeting !== undefined) {
      if (typeof raw.handoff.warm_greeting !== "boolean") throw new Error("handoff.warm_greeting must be a boolean.");
      handoff.warm_greeting = raw.handoff.warm_greeting;
    }
    const when = optNonEmptyString(raw.handoff.when, "handoff.when", 1000);
    if (when) handoff.when = when;
    if (raw.handoff.contacts !== undefined) {
      if (!Array.isArray(raw.handoff.contacts) || raw.handoff.contacts.length < 1 || raw.handoff.contacts.length > 10) {
        throw new Error("handoff.contacts must contain 1 to 10 contacts.");
      }
      handoff.contacts = raw.handoff.contacts.map((c, idx) => {
        if (!isRecord(c)) throw new Error(`handoff.contacts[${idx}] must be an object.`);
        assertAllowedKeys(c, ["name", "phone", "ring_seconds", "warm_greeting"], `handoff.contacts[${idx}]`);
        const name = reqNonEmptyString(c.name, `handoff.contacts[${idx}].name`, 80);
        const phone = validatePhone(c.phone, `handoff.contacts[${idx}].phone`);
        const ringSeconds = c.ring_seconds === undefined ? undefined : Number(c.ring_seconds);
        if (ringSeconds !== undefined && (!Number.isInteger(ringSeconds) || ringSeconds < 5 || ringSeconds > 45)) {
          throw new Error(`handoff.contacts[${idx}].ring_seconds must be an integer from 5 to 45.`);
        }
        if (c.warm_greeting !== undefined && typeof c.warm_greeting !== "boolean") {
          throw new Error(`handoff.contacts[${idx}].warm_greeting must be a boolean.`);
        }
        return {
          name,
          phone,
          ...(ringSeconds !== undefined ? { ring_seconds: ringSeconds } : {}),
          ...(c.warm_greeting !== undefined ? { warm_greeting: c.warm_greeting } : {}),
        };
      });
    }
  }

  let voicemail: Record<string, unknown> | undefined;
  if (raw.voicemail !== undefined) {
    if (!isRecord(raw.voicemail)) throw new Error("voicemail must be an object.");
    if (raw.voicemail.kind === "end") {
      assertAllowedKeys(raw.voicemail, ["kind"], "voicemail");
      voicemail = { kind: "end" };
    } else if (raw.voicemail.kind === "leave_message") {
      assertAllowedKeys(raw.voicemail, ["kind", "message"], "voicemail");
      voicemail = { kind: "leave_message", message: reqNonEmptyString(raw.voicemail.message, "voicemail.message", 2000) };
    } else {
      throw new Error("voicemail.kind must be end or leave_message.");
    }
  }

  const sleeveRaw = optNonEmptyString(raw.sleeve, "sleeve", 40);
  let sleeve: TelebeeSleeve | undefined;
  if (sleeveRaw) {
    if (!SLEEVE_SET.has(sleeveRaw)) throw new Error(`Unsupported call sleeve: ${sleeveRaw}.`);
    sleeve = sleeveRaw as TelebeeSleeve;
    const rule = SLEEVE_RULES[sleeve];
    for (const reqLabel of rule.required) {
      if (!factLabels.has(reqLabel)) {
        throw new Error(`Sleeve "${sleeve}" requires a fact labeled "${reqLabel}".`);
      }
    }
    for (const badLabel of rule.forbidden) {
      if (factLabels.has(badLabel)) {
        throw new Error(`Sleeve "${sleeve}" forbids the fact "${badLabel}".`);
      }
    }
    if (rule.infoOnly && allow.length > 0) {
      throw new Error(`Sleeve "${sleeve}" is information-only; set authority.allow to [].`);
    }
    if (rule.requiresHandoff && handoff?.enabled !== true) {
      throw new Error(`Sleeve "${sleeve}" requires handoff.enabled: true.`);
    }
    if (rule.noLeaveMessage && voicemail?.kind === "leave_message") {
      throw new Error(`Sleeve "${sleeve}" does not allow leaving a voicemail message; use kind: "end" or omit voicemail.`);
    }
    if (rule.requireVoicemail && !voicemail) {
      throw new Error(`Sleeve "${sleeve}" requires an explicit voicemail setting (end or leave_message).`);
    }
  }

  const voice = optNonEmptyString(raw.voice, "voice", 20);
  if (voice && !VOICE_SET.has(voice)) throw new Error("voice must be eric, jessica, sarah, or chris.");
  const language = optNonEmptyString(raw.language, "language", 8);
  if (language && !LANG_SET.has(language)) throw new Error(`Unsupported language code: ${language}.`);
  const time_zone = validateTimeZone(raw.time_zone);
  if (raw.delegation !== undefined && typeof raw.delegation !== "boolean") {
    throw new Error("delegation must be a boolean.");
  }
  const assistant_name = optNonEmptyString(raw.assistant_name, "assistant_name", 60);
  const idempotency_key = optNonEmptyString(raw.idempotency_key, "idempotency_key", 255);

  return {
    to,
    recipient,
    on_behalf_of,
    goal,
    authority,
    ...(sleeve ? { sleeve } : {}),
    ...(facts ? { facts } : {}),
    ...(questions ? { questions } : {}),
    ...(handoff ? { handoff } : {}),
    ...(voicemail ? { voicemail } : {}),
    ...(assistant_name ? { assistant_name } : {}),
    ...(voice ? { voice } : {}),
    ...(language ? { language } : {}),
    ...(typeof time_zone === "string" ? { time_zone } : {}),
    ...(raw.delegation !== undefined ? { delegation: raw.delegation } : {}),
    ...(idempotency_key ? { idempotency_key } : {}),
  };
}

function validateSaveGroup(raw: Record<string, unknown>): Record<string, unknown> {
  assertAllowedKeys(
    raw,
    [
      "id", "group_id", "name", "is_passthrough", "is_owner",
      "assistant_name", "greeting", "task", "allow", "limits", "loop_in",
      "knowledge_base", "voice", "language", "lookups",
      "ring_first_seconds", "ring_first_contacts", "instructions", "personality",
    ],
    "group",
  );
  const id = optNonEmptyString(raw.id ?? raw.group_id, "id", 128);
  const name = optNonEmptyString(raw.name, "name", 120);
  const lowerName = name?.toLowerCase();
  const isPassthrough = raw.is_passthrough === true || lowerName === "passthrough";
  const isOwner = raw.is_owner === true || lowerName === "owner";

  const structuredFields = [
    raw.assistant_name, raw.greeting, raw.task, raw.allow, raw.limits,
    raw.loop_in, raw.knowledge_base, raw.voice, raw.language, raw.lookups,
  ];
  const hasStructured = structuredFields.some((v) => v !== undefined);
  const hasLegacy = raw.instructions !== undefined || raw.personality !== undefined;
  if (isPassthrough && (hasStructured || hasLegacy)) {
    throw new Error("Passthrough contact group bypasses the AI and rejects assistant fields.");
  }
  if (hasStructured && hasLegacy) {
    throw new Error("Do not mix structured group fields (task/greeting/allow/limits) with legacy instructions or personality.");
  }

  const out: Record<string, unknown> = {};
  if (id) out.id = id;
  if (name) out.name = name;
  if (raw.assistant_name !== undefined) out.assistant_name = reqNonEmptyString(raw.assistant_name, "assistant_name", 60);
  if (raw.greeting !== undefined) out.greeting = reqNonEmptyString(raw.greeting, "greeting", 500);
  if (raw.task !== undefined) out.task = reqNonEmptyString(raw.task, "task", 4000);
  if (raw.allow !== undefined) out.allow = optStringList(raw.allow, "allow", { allowEmpty: true, maxItems: 8, maxItemLen: 160 });
  if (raw.limits !== undefined) out.limits = optStringList(raw.limits, "limits", { allowEmpty: true, maxItems: 8, maxItemLen: 160 });
  if (raw.knowledge_base !== undefined) {
    out.knowledge_base = optNullableString(raw.knowledge_base, "knowledge_base", 20_000);
  }
  if (raw.voice !== undefined) {
    const voice = reqNonEmptyString(raw.voice, "voice", 20);
    if (!VOICE_SET.has(voice)) throw new Error("voice must be eric, jessica, sarah, or chris.");
    out.voice = voice;
  }
  if (raw.language !== undefined) {
    const lang = reqNonEmptyString(raw.language, "language", 8);
    if (!LANG_SET.has(lang)) throw new Error(`Unsupported language code: ${lang}.`);
    out.language = lang;
  }
  if (raw.lookups !== undefined) {
    if (typeof raw.lookups !== "boolean") throw new Error("lookups must be a boolean.");
    out.lookups = raw.lookups;
  }
  if (raw.loop_in !== undefined) {
    if (!isRecord(raw.loop_in)) throw new Error("loop_in must be an object.");
    assertAllowedKeys(raw.loop_in, ["incoming_calls", "when"], "loop_in");
    if (typeof raw.loop_in.incoming_calls !== "boolean") throw new Error("loop_in.incoming_calls must be a boolean.");
    if (isOwner && (raw.loop_in.incoming_calls || raw.loop_in.when !== undefined)) {
      throw new Error("The Owner contact group cannot enable loop_in.");
    }
    const when = optStringList(raw.loop_in.when, "loop_in.when", { allowEmpty: !raw.loop_in.incoming_calls, maxItems: 8, maxItemLen: 160 });
    if (raw.loop_in.incoming_calls && (!when || when.length === 0)) {
      throw new Error("Provide at least one loop_in.when trigger when incoming_calls is true.");
    }
    out.loop_in = { incoming_calls: raw.loop_in.incoming_calls, ...(when ? { when } : {}) };
  }
  if (raw.ring_first_seconds !== undefined) {
    if (raw.ring_first_seconds === null) {
      out.ring_first_seconds = null;
    } else {
      const sec = Number(raw.ring_first_seconds);
      if (!Number.isInteger(sec) || sec < 5 || sec > 45) {
        throw new Error("ring_first_seconds must be an integer from 5 to 45, or null.");
      }
      out.ring_first_seconds = sec;
    }
  }
  if (raw.ring_first_contacts !== undefined) {
    if (raw.ring_first_contacts === null) {
      out.ring_first_contacts = null;
    } else {
      if (!Array.isArray(raw.ring_first_contacts) || raw.ring_first_contacts.length > 5) {
        throw new Error("ring_first_contacts must be a list of at most 5 contacts, or null.");
      }
      out.ring_first_contacts = raw.ring_first_contacts.map((c, idx) => {
        if (!isRecord(c)) throw new Error(`ring_first_contacts[${idx}] must be an object with phone and optional name.`);
        assertAllowedKeys(c, ["name", "phone"], `ring_first_contacts[${idx}]`);
        const phone = validatePhone(c.phone, `ring_first_contacts[${idx}].phone`);
        const name = optNonEmptyString(c.name, `ring_first_contacts[${idx}].name`, 80);
        return { ...(name ? { name } : {}), phone };
      });
    }
  }
  if (raw.instructions !== undefined) out.instructions = optNullableString(raw.instructions, "instructions", 4000);
  if (raw.personality !== undefined) out.personality = optNullableString(raw.personality, "personality", 2000);
  return out;
}

function requireCallId(value: unknown): string {
  const id = reqNonEmptyString(value, "call_id", 128);
  if (!CALL_ID_RE.test(id)) throw new Error("Invalid call_id format.");
  return id;
}

export function validateTelebeeRequest(
  name: unknown,
  args: unknown,
): { name: TelebeeOperation; args: Record<string, unknown> } {
  if (typeof name !== "string" || (!READ_SET.has(name) && !WRITE_SET.has(name))) {
    throw new Error("Unsupported Telebee operation.");
  }
  if (!isRecord(args)) throw new Error("Telebee arguments must be a JSON object.");
  rejectForbiddenKeys(args);
  if (Buffer.byteLength(JSON.stringify(args), "utf8") > MAX_REQUEST_BYTES) {
    throw new Error("Telebee request exceeds the 96 KB limit.");
  }
  const op = name as TelebeeOperation;
  switch (op) {
    case "get_balance":
    case "get_call_settings":
    case "list_groups":
      assertAllowedKeys(args, [], op);
      return { name: op, args: {} };
    case "list_calls": {
      assertAllowedKeys(args, ["direction", "limit", "q", "group", "since", "live"], op);
      const out: Record<string, unknown> = {};
      if (args.direction !== undefined) {
        if (args.direction !== "inbound" && args.direction !== "outbound") throw new Error("direction must be inbound or outbound.");
        out.direction = args.direction;
      }
      if (args.limit !== undefined) {
        const limit = Number(args.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be an integer from 1 to 100.");
        out.limit = limit;
      }
      if (args.q !== undefined) out.q = reqNonEmptyString(args.q, "q", 200);
      if (args.group !== undefined) out.group = reqNonEmptyString(args.group, "group", 128);
      if (args.since !== undefined) out.since = reqNonEmptyString(args.since, "since", 64);
      if (args.live !== undefined) {
        if (typeof args.live !== "boolean") throw new Error("live must be a boolean.");
        out.live = args.live;
      }
      return { name: op, args: out };
    }
    case "get_call":
    case "get_call_transcript":
    case "get_recording":
    case "hangup_call":
      assertAllowedKeys(args, ["call_id"], op);
      return { name: op, args: { call_id: requireCallId(args.call_id) } };
    case "track_call": {
      assertAllowedKeys(args, ["call_id"], op);
      return { name: op, args: { call_id: requireCallId(args.call_id) } };
    }
    case "reply_live_call": {
      assertAllowedKeys(args, ["call_id", "request_id", "text"], op);
      return {
        name: op,
        args: {
          call_id: requireCallId(args.call_id),
          request_id: reqNonEmptyString(args.request_id, "request_id", 128),
          text: reqNonEmptyString(args.text, "text", 2000),
        },
      };
    }
    case "place_call":
      return { name: op, args: validatePlaceCall(args) };
    case "update_call_settings": {
      if (Object.hasOwn(args, "inbound")) {
        throw new Error("Configure inbound answering per contact group using telebee_save_group, not update_call_settings.");
      }
      assertAllowedKeys(args, ["voice", "handoff_mode", "warm_greeting", "post_bridge_capture", "time_zone"], op);
      if (args.handoff_mode !== undefined && args.warm_greeting !== undefined) {
        throw new Error("Send either handoff_mode or warm_greeting, not both.");
      }
      const out: Record<string, unknown> = {};
      if (args.voice !== undefined) {
        const voice = reqNonEmptyString(args.voice, "voice", 20);
        if (!VOICE_SET.has(voice)) throw new Error("voice must be eric, jessica, sarah, or chris.");
        out.voice = voice;
      }
      if (args.handoff_mode !== undefined) {
        if (args.handoff_mode !== "warm" && args.handoff_mode !== "direct" && args.handoff_mode !== "three_way") {
          throw new Error("handoff_mode must be warm, direct, or three_way.");
        }
        out.handoff_mode = args.handoff_mode;
      }
      if (args.warm_greeting !== undefined) {
        if (typeof args.warm_greeting !== "boolean") throw new Error("warm_greeting must be a boolean.");
        out.warm_greeting = args.warm_greeting;
      }
      if (args.post_bridge_capture !== undefined) {
        if (typeof args.post_bridge_capture !== "boolean") throw new Error("post_bridge_capture must be a boolean.");
        out.post_bridge_capture = args.post_bridge_capture;
      }
      if (args.time_zone !== undefined) out.time_zone = validateTimeZone(args.time_zone);
      return { name: op, args: out };
    }
    case "save_group":
      return { name: op, args: validateSaveGroup(args) };
    case "delete_group":
      assertAllowedKeys(args, ["group_id", "id"], op);
      return { name: op, args: { group_id: reqNonEmptyString(args.group_id ?? args.id, "group_id", 128) } };
    case "find_contact":
      assertAllowedKeys(args, ["q", "phone", "group_id", "limit"], op);
      return {
        name: op,
        args: {
          ...(args.q !== undefined ? { q: reqNonEmptyString(args.q, "q", 200) } : {}),
          ...(args.phone !== undefined ? { phone: reqNonEmptyString(args.phone, "phone", 32) } : {}),
          ...(args.group_id !== undefined ? { group_id: reqNonEmptyString(args.group_id, "group_id", 128) } : {}),
          ...(args.limit !== undefined ? { limit: Math.max(1, Math.min(100, Math.round(Number(args.limit) || 25))) } : {}),
        },
      };
    case "get_contact":
    case "delete_contact":
      assertAllowedKeys(args, ["contact_id", "id"], op);
      return { name: op, args: { contact_id: reqNonEmptyString(args.contact_id ?? args.id, "contact_id", 128) } };
    case "save_contact": {
      assertAllowedKeys(args, ["id", "contact_id", "name", "phone", "group_id", "notes", "expected_notes"], op);
      const out: Record<string, unknown> = {};
      if (args.id !== undefined || args.contact_id !== undefined) {
        out.id = reqNonEmptyString(args.id ?? args.contact_id, "id", 128);
      }
      if (args.name !== undefined) out.name = reqNonEmptyString(args.name, "name", 160);
      if (args.phone !== undefined) out.phone = validatePhone(args.phone, "phone");
      if (args.group_id !== undefined) out.group_id = optNullableString(args.group_id, "group_id", 128);
      if (args.notes !== undefined) out.notes = optNullableString(args.notes, "notes", 4000);
      if (args.expected_notes !== undefined) out.expected_notes = optNullableString(args.expected_notes, "expected_notes", 4000);
      return { name: op, args: out };
    }
  }
}

function safeTelebeeUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return undefined;
    if (parsed.hostname === "telebee.ai" || parsed.hostname.endsWith(".telebee.ai") || parsed.hostname === "clawcall.dev" || parsed.hostname.endsWith(".clawcall.dev")) {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  invalid_phone: "Use a valid US or Canadian +1XXXXXXXXXX phone number.",
  unsupported_destination: "Telebee currently supports US and Canadian phone numbers by default.",
  missing_fields: "Supply to, recipient, on_behalf_of, goal, and authority.allow for a structured call.",
  invalid_call_request: "The call request fields were rejected by Telebee. Check the reported field.",
  auth_required: "Telebee sign-in is required. Connect your account in Skills & Plugins.",
  invalid_api_key: "Your Telebee API key was rejected. Reconnect in Skills & Plugins.",
  quota_exceeded: "Your Telebee calling quota has been reached.",
  trial_exhausted: "Your Telebee trial allowance has been used.",
  plan_required: "A Telebee plan is required for this operation.",
  balance_depleted: "Your Telebee balance is depleted.",
  balance_empty: "Your prepaid Telebee balance is empty.",
  reserved_number_required: "Inbound answering requires Unlimited Reserve Plus with an active reserved number.",
  inbound_plan_required: "Inbound answering requires Unlimited Reserve Plus or a connected Twilio number.",
  inbound_contact_groups_required: "Configure inbound answering per contact group, not in global call preferences.",
  invalid_contact_group: "Contact group fields were rejected. Check Passthrough, Owner, and loop_in rules.",
  notes_conflict: "Contact notes changed since you last read them. Fetch the latest contact and retry.",
  concurrent_call_limit: "Another Telebee call is still active. Wait for it to finalize before placing the next call.",
  reserved_number_busy: "Your reserved number is already handling a call. Wait until it finishes.",
  call_rate_limited: "Telebee fair-use rate limit reached. Wait before placing another call.",
  idempotency_key_reused: "That idempotency_key was already used for a different call.",
  leg_stop_pending: "Carrier hang-up is still finishing. Retry hang-up for the same call ID shortly.",
  delegation_unavailable: "Live delegation requires OAuth sign-in to Telebee MCP. Place the call without delegation or switch to OAuth.",
  guide_revision_mismatch: "Telebee updated its API contract before this request started. Retry after refreshing.",
  account_phone_unavailable: "Verify your primary phone in Telebee before enabling handoff, or set handoff.enabled to false.",
};

export function formatTelebeeError(code: string | undefined, status: number, body: unknown): string {
  const rec = asRecord(body);
  const errObj = asRecord(rec?.error);
  const resolvedCode = code ?? (typeof errObj?.code === "string" ? errObj.code : typeof rec?.code === "string" ? rec.code : undefined);
  const actionObj = asRecord(rec?.action) ?? asRecord(errObj?.action);
  const link = safeTelebeeUrl(actionObj?.sign_in_url) ?? safeTelebeeUrl(actionObj?.url);
  const base = (resolvedCode && ERROR_MESSAGES[resolvedCode]) ||
    (typeof errObj?.message === "string" && errObj.message.trim() ? errObj.message.trim().slice(0, 300) : `Telebee request failed (HTTP ${status}).`);
  return link ? `${base} (${link})` : base;
}

const UNTRUSTED_OPS = new Set<TelebeeOperation>([
  "list_calls",
  "get_call",
  "get_call_transcript",
  "track_call",
  "find_contact",
  "get_contact",
  "list_groups",
]);

export function formatTelebeeResult(name: TelebeeOperation, result: unknown): string {
  let serialized: string;
  if (typeof result === "string") {
    serialized = result;
  } else {
    serialized = JSON.stringify(result, null, 2) ?? "null";
  }
  if (serialized.length > MAX_OUTPUT_CHARS) {
    serialized = serialized.slice(0, MAX_OUTPUT_CHARS) + "\n… [truncated]";
  }
  if (UNTRUSTED_OPS.has(name)) {
    return wrapUntrusted("telebee", serialized, "Telebee");
  }
  return serialized;
}

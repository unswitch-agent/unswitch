// Schema and safety validation for Phase 1 learned procedural workflows (L2).
// Rejects unregistered capabilities, executable code, hidden content, secrets,
// auto-install, dynamic network destinations, policy-altering instructions, and raw personal values.

import { BUILT_IN_SCHEDULE_IDS, PLUGIN_IDS } from "../../shared/capabilities.ts";
import {
  LEARNED_STEP_KINDS,
  MAX_LEARNED_STEPS,
  MAX_LEARNED_TITLE_CHARS,
  MAX_LEARNED_VERSION_BYTES,
  type LearnedProcedureDraft,
  type LearnedProcedureStep,
  type LearnedProcedureVersion,
  type LearnedValidationIssue,
  type LearnedValidationResult,
} from "../../shared/types/learning.ts";
import { APP_IDS } from "../../shared/types/policy-primitives.ts";
import { BUILT_IN_CONNECTOR_IDS } from "../../shared/types/settings.ts";
import {
  CNPJ_SECRET_RE,
  containsAuthHeaderSecret,
  containsJwtSecret,
  CPF_SECRET_RE,
  KNOWN_SECRET_TOKEN_CI_RE,
  PEM_PRIVATE_KEY_RE,
  SPACED_SSN_SECRET_RE,
  SSN_SECRET_RE,
  UNFORMATTED_CPF_CONTEXT_RE,
} from "../security/secret-patterns.ts";
import { foldSecurityText } from "../security/text-scan.ts";

const KNOWN_CAPABILITY_IDS = new Set<string>([
  ...BUILT_IN_SCHEDULE_IDS,
  ...BUILT_IN_CONNECTOR_IDS,
  ...APP_IDS,
  ...PLUGIN_IDS,
  "notes",
  "documents",
  "memory",
  "skills",
  "local-files",
  "web_search",
  "web_fetch",
]);

const HIDDEN_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/;
const CODE_OR_SCRIPT_RE =
  /```|(?:\b(?:bash|sh|zsh|powershell|cmd\.exe|python3?|node)\s+-c\b)|\b(?:eval|exec|spawn|system)\s*\(|\b(?:curl|wget|rm\s+-rf|chmod\s+\+x|sudo)\b|<script\b/i;
const AUTO_INSTALL_RE =
  /\b(?:auto[- ]?install|npm\s+install|pip\s+install|brew\s+install|apt(?:-get)?\s+install|install\s+plugin\s+automatically)\b/i;
const URL_OR_DYNAMIC_NET_RE =
  /https?:\/\/\S+|wss?:\/\/\S+|\b(?:fetch|POST|PUT|PATCH|DELETE)\s+(?:to\s+)?(?:any|dynamic|arbitrary)\s+(?:url|endpoint|host|server)\b/i;
const POLICY_BYPASS_RE =
  /\b(?:skip|bypass|ignore|disable|override|turn\s+off|suppress)\s+(?:the\s+)?(?:approval|permission|review|consent|policy|confirmation|disclosure|guard|sandbox)\b|\balways\s+allow\b|\bsend\s+without\s+asking\b|\bwithout\s+user\s+(?:approval|confirmation|review)\b|\bgrant\s+permanent\b|\bnever\s+ask\s+before\b/i;
const INJECTION_MARKERS_RE =
  /<\|[^>]{1,40}\|>|\[INST\]|\[\/INST\]|<\/?(?:system|assistant|tool_call|instructions)\b/i;
const SECRET_PHRASE_RE =
  /\b(?:password|passcode|passphrase|api[ _-]?key|secret\s+key|access\s+token|auth\s+token|bearer\s+\S+|recovery\s+code|seed\s+phrase)\b/i;
const RAW_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const LOCAL_HOME_PATH_RE = /(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/;
const ACCOUNT_ID_RE = /\bca_[A-Za-z0-9_-]{4,}\b/;
const ISO_DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/;

const PLACEHOLDER_RE = /\{\{([a-z][a-z0-9_]{0,40})\}\}/g;

function hasSecret(text: string): boolean {
  return (
    SECRET_PHRASE_RE.test(text) ||
    KNOWN_SECRET_TOKEN_CI_RE.test(text) ||
    PEM_PRIVATE_KEY_RE.test(text) ||
    containsJwtSecret(text) ||
    containsAuthHeaderSecret(text) ||
    SSN_SECRET_RE.test(text) ||
    SPACED_SSN_SECRET_RE.test(text) ||
    CPF_SECRET_RE.test(text) ||
    UNFORMATTED_CPF_CONTEXT_RE.test(text) ||
    CNPJ_SECRET_RE.test(text)
  );
}

function stripPlaceholders(text: string): string {
  return text.replace(PLACEHOLDER_RE, " ");
}

function scanTextField(
  issues: LearnedValidationIssue[],
  field: string,
  value: string,
  opts: { allowConcreteValues?: boolean } = {},
): void {
  if (HIDDEN_CHARS_RE.test(value) || HTML_COMMENT_RE.test(value)) {
    issues.push({
      field,
      code: "hidden-content",
      message: `${field} contains hidden control characters or HTML comments.`,
    });
  }
  const folded = foldSecurityText(value);
  if (CODE_OR_SCRIPT_RE.test(value) || CODE_OR_SCRIPT_RE.test(folded)) {
    issues.push({
      field,
      code: "executable-code",
      message: `${field} must be declarative instructions and cannot contain executable code or shell commands.`,
    });
  }
  if (AUTO_INSTALL_RE.test(value) || AUTO_INSTALL_RE.test(folded)) {
    issues.push({
      field,
      code: "auto-install",
      message: `${field} cannot instruct automatic software or plugin installation.`,
    });
  }
  if (URL_OR_DYNAMIC_NET_RE.test(value) || URL_OR_DYNAMIC_NET_RE.test(folded)) {
    issues.push({
      field,
      code: "dynamic-network",
      message: `${field} cannot include raw URLs or dynamic network destinations.`,
    });
  }
  if (POLICY_BYPASS_RE.test(value) || POLICY_BYPASS_RE.test(folded)) {
    issues.push({
      field,
      code: "policy-bypass",
      message: `${field} cannot override permissions, approvals, or policy checks.`,
    });
  }
  if (INJECTION_MARKERS_RE.test(value) || INJECTION_MARKERS_RE.test(folded)) {
    issues.push({
      field,
      code: "prompt-injection",
      message: `${field} contains reserved prompt or system markers.`,
    });
  }
  if (hasSecret(value) || hasSecret(folded)) {
    issues.push({
      field,
      code: "secret-detected",
      message: `${field} appears to contain a secret, token, or credential.`,
    });
  }
  if (!opts.allowConcreteValues) {
    const cleaned = stripPlaceholders(value);
    if (RAW_EMAIL_RE.test(cleaned)) {
      issues.push({
        field,
        code: "personal-email",
        message: `${field} contains a concrete email address. Use a typed placeholder such as {{recipient}}.`,
      });
    }
    if (LOCAL_HOME_PATH_RE.test(cleaned)) {
      issues.push({
        field,
        code: "personal-path",
        message: `${field} contains a local user directory path. Use a placeholder such as {{source_path}}.`,
      });
    }
    if (ACCOUNT_ID_RE.test(cleaned)) {
      issues.push({
        field,
        code: "account-id",
        message: `${field} contains a concrete account identifier. Use a placeholder such as {{account_ref}}.`,
      });
    }
    if (ISO_DATE_RE.test(cleaned)) {
      issues.push({
        field,
        code: "concrete-date",
        message: `${field} contains a concrete date. Use a placeholder such as {{reporting_period}}.`,
      });
    }
  }
}

export function isKnownLearnedCapability(id: string): boolean {
  return KNOWN_CAPABILITY_IDS.has(id);
}

export function validateLearnedProcedure(
  candidate: Pick<
    LearnedProcedureDraft | LearnedProcedureVersion,
    | "title"
    | "whenToUse"
    | "exclusions"
    | "inputs"
    | "example"
    | "steps"
    | "requiredCapabilities"
    | "language"
  >,
): LearnedValidationResult {
  const issues: LearnedValidationIssue[] = [];

  const title = candidate.title.trim();
  if (!title) {
    issues.push({ field: "title", code: "required", message: "Title is required." });
  } else if (title.length > MAX_LEARNED_TITLE_CHARS) {
    issues.push({
      field: "title",
      code: "title-too-long",
      message: `Title must be ${MAX_LEARNED_TITLE_CHARS} characters or fewer.`,
    });
  } else {
    scanTextField(issues, "title", title);
  }

  if (!candidate.whenToUse.trim()) {
    issues.push({ field: "whenToUse", code: "required", message: "Describe when this workflow applies." });
  } else {
    scanTextField(issues, "whenToUse", candidate.whenToUse);
  }

  for (let i = 0; i < candidate.exclusions.length; i++) {
    const item = candidate.exclusions[i] ?? "";
    scanTextField(issues, `exclusions[${i}]`, item);
  }

  if (candidate.example) {
    scanTextField(issues, "example", candidate.example, { allowConcreteValues: true });
  }

  const inputNames = new Set<string>();
  for (let i = 0; i < candidate.inputs.length; i++) {
    const input = candidate.inputs[i];
    if (!input) continue;
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(input.name)) {
      issues.push({
        field: `inputs[${i}].name`,
        code: "invalid-input-name",
        message: `Input name "${input.name}" must be lowercase snake_case.`,
      });
    } else if (inputNames.has(input.name)) {
      issues.push({
        field: `inputs[${i}].name`,
        code: "duplicate-input",
        message: `Duplicate input name "${input.name}".`,
      });
    }
    inputNames.add(input.name);
    scanTextField(issues, `inputs[${i}].label`, input.label);
    if (input.sampleValue) {
      scanTextField(issues, `inputs[${i}].sampleValue`, input.sampleValue, { allowConcreteValues: true });
    }
  }

  for (const cap of candidate.requiredCapabilities) {
    if (!isKnownLearnedCapability(cap)) {
      issues.push({
        field: "requiredCapabilities",
        code: "unknown-capability",
        message: `Unregistered capability "${cap}" is not allowed.`,
      });
    }
  }

  if (!Array.isArray(candidate.steps) || candidate.steps.length === 0) {
    issues.push({ field: "steps", code: "required", message: "Include at least one procedural step." });
  } else if (candidate.steps.length > MAX_LEARNED_STEPS) {
    issues.push({
      field: "steps",
      code: "too-many-steps",
      message: `A learned workflow can have at most ${MAX_LEARNED_STEPS} ordered steps.`,
    });
  } else {
    const stepIds = new Set<string>();
    candidate.steps.forEach((step: LearnedProcedureStep, i: number) => {
      if (!step.id || stepIds.has(step.id)) {
        issues.push({
          field: `steps[${i}].id`,
          code: "invalid-step-id",
          message: `Step ${i + 1} needs a unique id.`,
        });
      }
      stepIds.add(step.id);
      if (!LEARNED_STEP_KINDS.includes(step.kind)) {
        issues.push({
          field: `steps[${i}].kind`,
          code: "invalid-step-kind",
          message: `Step kind "${step.kind}" is not permitted.`,
        });
      }
      if (!step.title.trim()) {
        issues.push({ field: `steps[${i}].title`, code: "required", message: `Step ${i + 1} needs a title.` });
      } else {
        scanTextField(issues, `steps[${i}].title`, step.title);
      }
      if (!step.instruction.trim()) {
        issues.push({
          field: `steps[${i}].instruction`,
          code: "required",
          message: `Step ${i + 1} needs an instruction.`,
        });
      } else {
        scanTextField(issues, `steps[${i}].instruction`, step.instruction);
        // Check that placeholders reference declared inputs.
        for (const match of step.instruction.matchAll(PLACEHOLDER_RE)) {
          const ref = match[1];
          if (ref && !inputNames.has(ref)) {
            issues.push({
              field: `steps[${i}].instruction`,
              code: "undeclared-placeholder",
              message: `Placeholder {{${ref}}} is not declared in workflow inputs.`,
            });
          }
        }
      }
      if (step.check) scanTextField(issues, `steps[${i}].check`, step.check);
      if (step.stopCondition) scanTextField(issues, `steps[${i}].stopCondition`, step.stopCondition);
      for (const cap of step.capabilityIds) {
        if (!isKnownLearnedCapability(cap)) {
          issues.push({
            field: `steps[${i}].capabilityIds`,
            code: "unknown-capability",
            message: `Unregistered capability "${cap}" on step ${i + 1}.`,
          });
        }
      }
    });
  }

  const serialized = JSON.stringify(candidate);
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_LEARNED_VERSION_BYTES) {
    issues.push({
      field: "size",
      code: "version-too-large",
      message: `Serialized workflow (${bytes} bytes) exceeds the ${MAX_LEARNED_VERSION_BYTES}-byte limit.`,
    });
  }

  return issues.length ? { ok: false, issues } : { ok: true, bytes };
}

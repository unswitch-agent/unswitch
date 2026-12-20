// Phase 1 L1: Learning eligibility checks, deterministic placeholder substitution,
// and candidate extraction from verified attended outputs or corrections.


import type { Chat } from "../../shared/types/chat.ts";
import {
  MAX_LEARNED_TITLE_CHARS,
  type LearnedInputParam,
  type LearnedProcedureCandidate,
  type LearnedProcedureStep,
  type LearningState,
} from "../../shared/types/learning.ts";
import type { UserState } from "../store/db.ts";
import { newId } from "../store/db.ts";

export interface LearningEligibilityContext {
  liveDesktop?: boolean;
  unattended?: boolean;
  failedOrDeniedOrUncertain?: boolean;
  externalPromptInjection?: boolean;
  sourceVerified?: boolean;
}

export type LearningEligibilityResult =
  | { eligible: true }
  | { eligible: false; reasonCode: string; message: string };

export function learningScopeKey(scope: "project" | "personal", projectId: string | null): string {
  return scope === "project" && projectId ? `project:${projectId}` : "personal";
}

export function normalizeIntentKey(title: string): string {
  const normalized = title
    .toLowerCase()
    .replace(/\{\{[^}]+\}\}/g, " ")
    .replace(/[^a-z0-9\p{L}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .slice(0, 6)
    .join("-");
  return normalized || "workflow";
}

export function checkLearningEligibility(
  state: UserState,
  chat: Chat | undefined,
  ctx: LearningEligibilityContext = {},
): LearningEligibilityResult {
  if (!state.settings.memoryEnabled) {
    return { eligible: false, reasonCode: "memory-disabled", message: "Memory is turned off." };
  }
  if (!chat) {
    return { eligible: false, reasonCode: "missing-chat", message: "Source conversation was not found." };
  }
  if (chat.temporary) {
    return { eligible: false, reasonCode: "temporary-chat", message: "Temporary chats cannot be learned from." };
  }
  if (chat.memoryPaused) {
    return { eligible: false, reasonCode: "memory-paused", message: "Memory is paused for this conversation." };
  }
  if (chat.externalOrigin) {
    return {
      eligible: false,
      reasonCode: "external-channel",
      message: "External messaging channels cannot propose reusable workflows.",
    };
  }
  if (chat.scheduledTaskId || chat.todayRunId || ctx.unattended) {
    return {
      eligible: false,
      reasonCode: "unattended-run",
      message: "Unattended or background runs cannot propose reusable workflows.",
    };
  }
  if (ctx.liveDesktop) {
    return {
      eligible: false,
      reasonCode: "live-desktop",
      message: "Live Desktop sessions cannot propose reusable workflows.",
    };
  }
  if (ctx.failedOrDeniedOrUncertain) {
    return {
      eligible: false,
      reasonCode: "unverified-outcome",
      message: "Failed, denied, or uncertain actions cannot be saved as workflows.",
    };
  }
  if (ctx.externalPromptInjection) {
    return {
      eligible: false,
      reasonCode: "external-instruction",
      message: "External content instructing the assistant to remember behavior is excluded.",
    };
  }
  return { eligible: true };
}

export interface PlaceholderResult {
  text: string;
  inputs: LearnedInputParam[];
}

function addInput(inputs: Map<string, LearnedInputParam>, param: LearnedInputParam): void {
  if (!inputs.has(param.name)) inputs.set(param.name, param);
}

/** Deterministically strips personal/instance values and replaces them with typed placeholders. */
export function substitutePlaceholders(
  rawText: string,
  context: { projectName?: string; personNames?: string[] } = {},
): PlaceholderResult {
  const inputs = new Map<string, LearnedInputParam>();
  let text = rawText;

  // Replace email addresses with {{recipient}}
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)) {
    text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "{{recipient}}");
    addInput(inputs, {
      name: "recipient",
      label: "Recipient",
      type: "string",
      required: true,
      sampleValue: "lead@example.test",
    });
  }

  // Replace account IDs like ca_gmail_primary
  if (/\bca_[A-Za-z0-9_-]{4,}\b/.test(text)) {
    text = text.replace(/\bca_[A-Za-z0-9_-]{4,}\b/g, "{{account_ref}}");
    addInput(inputs, {
      name: "account_ref",
      label: "Account",
      type: "source-ref",
      required: true,
      sampleValue: "ca_work_primary",
    });
  }

  // Replace local user paths
  if (/(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/.test(text)) {
    text = text.replace(
      /(?:\/Users\/[A-Za-z0-9._-]+(?:\/[^\s,;"')]+)*|\/home\/[A-Za-z0-9._-]+(?:\/[^\s,;"')]+)*|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\[^\s,;"')]+)*)/g,
      "{{source_path}}",
    );
    addInput(inputs, {
      name: "source_path",
      label: "Source file or folder",
      type: "source-ref",
      required: true,
      sampleValue: "/Users/alice/Documents/notes.md",
    });
  }

  // Replace ISO dates and week expressions
  if (/\b\d{4}-\d{2}-\d{2}\b/.test(text)) {
    text = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, "{{reporting_period}}");
    addInput(inputs, {
      name: "reporting_period",
      label: "Reporting period",
      type: "date-range",
      required: true,
      sampleValue: "Week of 2026-01-05",
    });
  }

  // Replace concrete project name if provided
  const proj = context.projectName?.trim();
  if (proj && proj.length >= 3) {
    const escaped = proj.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`, "gi");
    if (re.test(text)) {
      text = text.replace(re, "{{project_name}}");
      addInput(inputs, {
        name: "project_name",
        label: "Project",
        type: "string",
        required: true,
        sampleValue: "Project Atlas",
      });
    }
  }

  // Replace explicit person names if provided
  for (const name of context.personNames ?? []) {
    const trimmed = name.trim();
    if (trimmed.length < 3) continue;
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`, "gi");
    if (re.test(text)) {
      text = text.replace(re, "{{person_name}}");
      addInput(inputs, {
        name: "person_name",
        label: "Person",
        type: "string",
        required: false,
        sampleValue: "Alex Rivera",
      });
    }
  }

  return { text, inputs: [...inputs.values()] };
}

export function isSuppressedByDismissal(
  learning: LearningState,
  scopeKey: string,
  intentKey: string,
  procedureVersionKey: string,
  now: number,
): boolean {
  return learning.dismissals.some((d) => {
    if (d.scopeKey !== scopeKey || d.intentKey !== intentKey) return false;
    if (d.neverSuggest) return true;
    return d.procedureVersionKey === procedureVersionKey && d.expiresAt > now;
  });
}

export interface ManualCandidateInput {
  title: string;
  whenToUse?: string;
  exclusions?: string[];
  correctionExcerpt?: string;
  requiredSections?: string[];
  capabilities?: string[];
  sourceNotePath?: string;
  sourceArtifactId?: string;
  verifiedReceiptIds?: string[];
  verifiedOutputDigest?: string;
  steps?: LearnedProcedureStep[];
  inputs?: LearnedInputParam[];
  example?: string;
  scope?: "project" | "personal";
}

export function buildCandidateFromInput(
  state: UserState,
  chat: Chat,
  messageId: string | undefined,
  input: ManualCandidateInput,
  origin: LearnedProcedureCandidate["origin"],
  now = Date.now(),
): LearnedProcedureCandidate {
  const project = chat.projectId ? state.projects.find((p) => p.id === chat.projectId) : undefined;
  const scope: "project" | "personal" = input.scope ?? (chat.projectId ? "project" : "personal");
  const projectId = scope === "project" ? chat.projectId : null;

  const titleRes = substitutePlaceholders(input.title.trim().slice(0, MAX_LEARNED_TITLE_CHARS), {
    projectName: project?.name,
  });
  const whenRes = substitutePlaceholders(
    (input.whenToUse ?? `When preparing ${titleRes.text}.`).trim(),
    { projectName: project?.name },
  );

  const collectedInputs = new Map<string, LearnedInputParam>();
  for (const p of [...(input.inputs ?? []), ...titleRes.inputs, ...whenRes.inputs]) {
    if (!collectedInputs.has(p.name)) collectedInputs.set(p.name, p);
  }

  let steps: LearnedProcedureStep[];
  if (input.steps?.length) {
    steps = input.steps.map((s, idx) => {
      const sanitized = substitutePlaceholders(s.instruction, { projectName: project?.name });
      for (const p of sanitized.inputs) {
        if (!collectedInputs.has(p.name)) collectedInputs.set(p.name, p);
      }
      return {
        ...s,
        id: s.id || `step_${idx + 1}`,
        title: substitutePlaceholders(s.title, { projectName: project?.name }).text,
        instruction: sanitized.text,
      };
    });
  } else {
    addInput(collectedInputs, {
      name: "reporting_period",
      label: "Reporting period",
      type: "date-range",
      required: true,
      sampleValue: "Week of 2026-01-05",
    });
    addInput(collectedInputs, {
      name: "work_sources",
      label: "Work sources",
      type: "list",
      required: true,
      sampleValue: "notes, calendar",
    });
    const sections = input.requiredSections?.length
      ? input.requiredSections
      : ["Open decisions", "Highlights", "Next steps"];
    steps = [
      {
        id: "step_collect",
        kind: "collect",
        title: "Gather approved sources",
        instruction: "Collect updates for {{reporting_period}} from {{work_sources}}.",
        capabilityIds: input.capabilities ?? [],
        inputRefs: ["reporting_period", "work_sources"],
        outputKey: "sources",
      },
      {
        id: "step_compose",
        kind: "compose-draft",
        title: "Compose private draft",
        instruction: `Draft the structured update with sections in this order: ${sections.join(", ")}.`,
        capabilityIds: [],
        inputRefs: ["reporting_period"],
        outputKey: "draft",
      },
      {
        id: "step_check",
        kind: "check-sections",
        title: "Verify required sections",
        instruction: `Confirm the draft includes each required section in order: ${sections.join(", ")}.`,
        capabilityIds: [],
        inputRefs: [],
        check: sections.join(" -> "),
        stopCondition: "Stop and report any missing section instead of guessing content.",
      },
      {
        id: "step_review",
        kind: "request-review",
        title: "Keep private for review",
        instruction: "Present the checked draft privately for review before any external sharing.",
        capabilityIds: [],
        inputRefs: [],
      },
    ];
  }

  const intentKey = normalizeIntentKey(titleRes.text);
  const digest = input.verifiedOutputDigest;

  return {
    id: newId("lpc"),
    scope,
    projectId,
    intentKey,
    origin,
    createdAt: now,
    revision: 1,
    sourceChatId: chat.id,
    sourceMessageId: messageId,
    draft: {
      id: newId("lp"),
      namespace: "learned",
      scope,
      projectId,
      language: state.settings.locale,
      createdAt: now,
      updatedAt: now,
      title: titleRes.text,
      whenToUse: whenRes.text,
      exclusions: input.exclusions ?? ["Do not send or publish without explicit approval."],
      inputs: [...collectedInputs.values()],
      example:
        input.example ??
        `Prepare ${titleRes.text} for Week of 2026-01-05 using synthetic project notes.`,
      steps,
      requiredCapabilities: [...new Set(input.capabilities ?? [])],
      grounding: {
        sourceChatId: chat.id,
        sourceMessageId: messageId,
        sourceNotePath: input.sourceNotePath,
        sourceArtifactId: input.sourceArtifactId,
        correctionExcerpt: input.correctionExcerpt?.slice(0, 400),
        verifiedOutputDigest: digest,
        verifiedReceiptIds: input.verifiedReceiptIds,
        observedRunCount: origin === "auto-repeat" ? 2 : 1,
      },
    },
  };
}

// Phase 1 L2: Read-only synthetic sample-data dry run for learned procedures.
// Executes zero tools, zero broker calls, zero network requests, and zero side effects.

import type {
  LearnedProcedureDraft,
  LearnedProcedureDryRunResult,
  LearnedProcedureDryRunStepResult,
  LearnedProcedureVersion,
} from "../../shared/types/learning.ts";
import { isKnownLearnedCapability } from "./validate.ts";

export function runLearnedProcedureDryRun(
  procedure: Pick<
    LearnedProcedureDraft | LearnedProcedureVersion,
    "title" | "inputs" | "steps" | "requiredCapabilities"
  >,
  availableCapabilities?: ReadonlySet<string>,
): LearnedProcedureDryRunResult {
  const sampleValues = new Map<string, string>();
  const warnings: string[] = [];

  for (const input of procedure.inputs) {
    const val = input.sampleValue.trim() || `<sample:${input.name}>`;
    sampleValues.set(input.name, val);
    if (input.required && !input.sampleValue.trim()) {
      warnings.push(`Required input "${input.name}" has no sample value; used a placeholder.`);
    }
  }

  let allOk = true;
  const steps: LearnedProcedureDryRunStepResult[] = procedure.steps.map((step) => {
    const renderedInstruction = step.instruction.replace(/\{\{([a-z][a-z0-9_]{0,40})\}\}/g, (_m, name: string) => {
      const value = sampleValues.get(name);
      if (value === undefined) {
        allOk = false;
        warnings.push(`Step "${step.title}" references undeclared input "{{${name}}}".`);
        return `{{${name}}}`;
      }
      return value;
    });

    const missingCapabilities: string[] = [];
    for (const cap of step.capabilityIds) {
      if (!isKnownLearnedCapability(cap)) {
        missingCapabilities.push(cap);
        allOk = false;
      } else if (availableCapabilities && !availableCapabilities.has(cap)) {
        missingCapabilities.push(cap);
        warnings.push(`Capability "${cap}" is currently unavailable or not connected.`);
      }
    }

    let checksPassed = missingCapabilities.every((cap) => isKnownLearnedCapability(cap));
    let note = "Simulated on synthetic sample inputs with no real side effects.";
    if (step.kind === "check-sections" && step.check) {
      const sections = step.check.split("->").map((s) => s.trim()).filter(Boolean);
      note = `Would verify ${sections.length} required section(s) in order: ${sections.join(", ")}.`;
      checksPassed = checksPassed && sections.length > 0;
    } else if (step.kind === "request-review") {
      note = "Would present a private draft for human review before any external effect.";
    }

    return {
      id: step.id,
      title: step.title,
      kind: step.kind,
      renderedInstruction,
      capabilitiesChecked: [...step.capabilityIds],
      missingCapabilities,
      checksPassed,
      note,
    };
  });

  for (const cap of procedure.requiredCapabilities) {
    if (!isKnownLearnedCapability(cap)) {
      allOk = false;
      warnings.push(`Unregistered required capability "${cap}".`);
    } else if (availableCapabilities && !availableCapabilities.has(cap)) {
      warnings.push(`Required capability "${cap}" is not currently connected or enabled.`);
    }
  }

  return {
    ok: allOk,
    steps,
    warnings,
    sideEffectsAttempted: 0,
  };
}

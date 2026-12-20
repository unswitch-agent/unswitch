// Phase 4 R1: Structured per-turn context & execution telemetry (no private prompt text stored).

export interface PromptByteBreakdown {
  profile: number;
  instructions: number;
  connections: number;
  skills: number;
  memory: number;
  turnContext: number;
  total: number;
}

export interface TurnTelemetry {
  promptBytes: PromptByteBreakdown;
  schemaBytes: number;
  estimatedInputTokens: number;
  reportedInputTokens?: number;
  reportedOutputTokens?: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  discoveryCalls: number;
  toolErrors: number;
  ttftMs?: number;
  durationMs?: number;
  costBreakdown: {
    measuredCostMicros: number;
    estimatedCostMicros: number;
    unknownCostCalls: number;
  };
}

export function measurePromptBytes(sections: readonly { text: string; source?: string }[]): PromptByteBreakdown {
  const breakdown: PromptByteBreakdown = {
    profile: 0,
    instructions: 0,
    connections: 0,
    skills: 0,
    memory: 0,
    turnContext: 0,
    total: 0,
  };
  for (const s of sections) {
    const bytes = Buffer.byteLength(s.text, "utf8");
    breakdown.total += bytes;
    if (s.source === "profile") breakdown.profile += bytes;
    else if (s.source === "connected-tools") breakdown.connections += bytes;
    else if (s.source === "memory") breakdown.memory += bytes;
    else if (s.source === "personalization") breakdown.skills += bytes;
    else breakdown.instructions += bytes;
  }
  return breakdown;
}

export function createTurnTelemetry(opts: {
  promptBytes: PromptByteBreakdown;
  schemaBytes: number;
  estimatedInputTokens: number;
}): TurnTelemetry {
  return {
    promptBytes: opts.promptBytes,
    schemaBytes: opts.schemaBytes,
    estimatedInputTokens: opts.estimatedInputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    discoveryCalls: 0,
    toolErrors: 0,
    costBreakdown: {
      measuredCostMicros: 0,
      estimatedCostMicros: 0,
      unknownCostCalls: 0,
    },
  };
}

// Phase 4 R3: Unified integer-microdollar job budget, conservative spend reservation,
// measured/estimated/unknown separation, atomic child budget slicing, no-progress loop detection,
// and daily automation cap enforcement.

import { commitPermission } from "../store/permission-commit.ts";
import type { Settings } from "../../shared/types/settings.ts";
import { emptyJobBudgetUsage, type JobBudgetLimits, type JobBudgetUsage } from "../../shared/types/jobs.ts";
import type { DailyAutomationBudget } from "../../shared/types/settings.ts";

export type CostPrecision = "measured" | "estimated" | "unknown";

export interface Reservation {
  id: string;
  costMicros: number | null;
  requests: number;
  effects: number;
}

export type ReserveResult =
  | { ok: true; reservation: Reservation; warning?: string }
  | { ok: false; code: "unknown-price-under-hard-cap" | "cost-cap-exceeded" | "request-cap-exceeded" | "effect-cap-exceeded" | "active-time-exceeded" | "wall-time-exceeded"; reason: string };

const NO_PROGRESS_REPEAT_LIMIT = 3;

export function usdToMicros(usd: number): number {
  return Math.round(usd * 1_000_000);
}

export class BudgetTracker {
  readonly usage: JobBudgetUsage;
  private readonly reservations = new Map<string, Reservation>();
  private readonly childSlices = new Map<string, { reservedMicros: number; requests: number; effects: number }>();
  private readonly startedAt: number;
  private lastCallSignature = "";
  private identicalNoProgressCount = 0;
  private seq = 0;

  constructor(
    readonly limits: JobBudgetLimits,
    initialUsage?: JobBudgetUsage,
    now = Date.now(),
  ) {
    this.usage = initialUsage ? { ...initialUsage } : emptyJobBudgetUsage();
    this.startedAt = now;
  }

  private totalCommittedMicros(): number {
    return this.usage.measuredCostMicros + this.usage.estimatedCostMicros + this.usage.reservedCostMicros;
  }

  /**
   * Reserves conservative upper-bound spend before dispatching a model or tool call.
   * Under `hardCap` with a `maxCostMicros` ceiling, unknown-price billable calls are blocked.
   */
  reserveForCall(
    estimate: { maxCostMicros: number | null; requests?: number; effects?: number },
    now = Date.now(),
  ): ReserveResult {
    const requests = Math.max(0, Math.floor(estimate.requests ?? 1));
    const effects = Math.max(0, Math.floor(estimate.effects ?? 0));

    if (this.limits.maxWallMs !== undefined && now - this.startedAt >= this.limits.maxWallMs && this.limits.hardCap) {
      return { ok: false, code: "wall-time-exceeded", reason: "Job wall-clock deadline reached." };
    }
    if (this.limits.maxActiveMs !== undefined && this.usage.activeMs >= this.limits.maxActiveMs && this.limits.hardCap) {
      return { ok: false, code: "active-time-exceeded", reason: "Job active time limit reached." };
    }
    const pending = [...this.childSlices.values(), ...this.reservations.values()];
    const heldRequests = pending.reduce((sum, entry) => sum + entry.requests, 0);
    const heldEffects = pending.reduce((sum, entry) => sum + entry.effects, 0);
    if (this.limits.maxRequests !== undefined && this.usage.requests + heldRequests + requests > this.limits.maxRequests && this.limits.hardCap) {
      return { ok: false, code: "request-cap-exceeded", reason: "Job request budget exhausted." };
    }
    if (this.limits.maxEffects !== undefined && this.usage.effects + heldEffects + effects > this.limits.maxEffects && this.limits.hardCap) {
      return { ok: false, code: "effect-cap-exceeded", reason: "Job effect budget exhausted." };
    }

    if (estimate.maxCostMicros === null) {
      if (this.limits.hardCap && this.limits.maxCostMicros !== undefined) {
        return {
          ok: false,
          code: "unknown-price-under-hard-cap",
          reason: "Blocked billable call because price is unknown under a hard spend cap.",
        };
      }
    } else {
      const upper = Math.max(0, Math.round(estimate.maxCostMicros));
      const projected = this.totalCommittedMicros() + upper;
      if (this.limits.maxCostMicros !== undefined && projected > this.limits.maxCostMicros && this.limits.hardCap) {
        return {
          ok: false,
          code: "cost-cap-exceeded",
          reason: "Call would exceed the job's hard spend ceiling.",
        };
      }
      this.usage.reservedCostMicros += upper;
    }

    const reservation: Reservation = {
      id: `res_${++this.seq}`,
      costMicros: estimate.maxCostMicros === null ? null : Math.max(0, Math.round(estimate.maxCostMicros)),
      requests,
      effects,
    };
    this.reservations.set(reservation.id, reservation);

    const warning =
      this.limits.warningCostMicros !== undefined && this.totalCommittedMicros() >= this.limits.warningCostMicros
        ? "Approaching configured spend warning threshold."
        : undefined;
    return { ok: true, reservation, ...(warning ? { warning } : {}) };
  }

  settleCall(
    reservationId: string,
    actual: { costMicros: number | null; precision: CostPrecision; inputTokens: number; outputTokens: number },
  ): void {
    const res = this.reservations.get(reservationId);
    if (!res) return;
    this.reservations.delete(reservationId);
    if (res.costMicros !== null) {
      this.usage.reservedCostMicros = Math.max(0, this.usage.reservedCostMicros - res.costMicros);
    }
    this.usage.requests += res.requests;
    this.usage.effects += res.effects;
    this.usage.inputTokens += Math.max(0, Math.floor(actual.inputTokens));
    this.usage.outputTokens += Math.max(0, Math.floor(actual.outputTokens));

    if (actual.precision === "unknown" || actual.costMicros === null) {
      this.usage.unknownCostCalls++;
    } else if (actual.precision === "measured") {
      this.usage.measuredCostMicros += Math.max(0, Math.round(actual.costMicros));
    } else {
      this.usage.estimatedCostMicros += Math.max(0, Math.round(actual.costMicros));
    }
  }

  /** Atomically carves a child budget slice out of the parent tracker. */
  reserveChildBudget(childId: string, slice: JobBudgetLimits): { ok: true; child: BudgetTracker } | { ok: false; reason: string } {
    if (this.childSlices.has(childId)) {
      return {ok:false,reason:"A child with this ID is already running."};
    }
    const reqCost = slice.maxCostMicros ?? 0;
    const res = this.reserveForCall({
      maxCostMicros: slice.maxCostMicros !== undefined ? reqCost : null,
      requests: slice.maxRequests ?? 0,
      effects: slice.maxEffects ?? 0,
    });
    if (!res.ok) return { ok: false, reason: res.reason };
    this.reservations.delete(res.reservation.id);
    this.childSlices.set(childId, {
      reservedMicros: res.reservation.costMicros ?? 0,
      requests: res.reservation.requests,
      effects: res.reservation.effects,
    });
    return { ok: true, child: new BudgetTracker(slice) };
  }

  /** Settles actual child usage into parent and returns unused reservation immediately. */
  releaseChildBudget(childId: string, childUsage: JobBudgetUsage): void {
    const slice = this.childSlices.get(childId);
    if (!slice) return;
    this.childSlices.delete(childId);
    this.usage.reservedCostMicros = Math.max(0, this.usage.reservedCostMicros - slice.reservedMicros);
    this.usage.measuredCostMicros += childUsage.measuredCostMicros;
    this.usage.estimatedCostMicros += childUsage.estimatedCostMicros;
    this.usage.unknownCostCalls += childUsage.unknownCostCalls;
    this.usage.requests += childUsage.requests;
    this.usage.inputTokens += childUsage.inputTokens;
    this.usage.outputTokens += childUsage.outputTokens;
    this.usage.effects += childUsage.effects;
    this.usage.activeMs += childUsage.activeMs;
    this.usage.waitingMs += childUsage.waitingMs;
  }

  /** Stops repeated identical no-progress tool loops before they exhaust budget. */
  checkNoProgressLoop(toolName: string, argsDigest: string, resultDigest: string): boolean {
    const sig = `${toolName}::${argsDigest}::${resultDigest}`;
    if (sig === this.lastCallSignature) {
      this.identicalNoProgressCount++;
    } else {
      this.lastCallSignature = sig;
      this.identicalNoProgressCount = 1;
    }
    return this.identicalNoProgressCount >= NO_PROGRESS_REPEAT_LIMIT;
  }

  recordActiveMs(ms: number): void {
    this.usage.activeMs += Math.max(0, Math.round(ms));
  }

  recordWaitingMs(ms: number): void {
    this.usage.waitingMs += Math.max(0, Math.round(ms));
  }

  snapshot(): JobBudgetUsage {
    return { ...this.usage };
  }
}

export function currentBudgetDayKey(budget: Pick<DailyAutomationBudget, "resetHour" | "timezone">, now = Date.now()): string {
  const shifted = new Date(now - budget.resetHour * 3_600_000);
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: budget.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(shifted);
  } catch {
    return shifted.toISOString().slice(0, 10);
  }
}

export function checkDailyAutomationCap(
  budget: DailyAutomationBudget | undefined,
  projectedCostMicros = 0,
  now = Date.now(),
): { ok: true; dayKey: string } | { ok: false; reason: string; dayKey: string } {
  if (!budget) return { ok: true, dayKey: new Date(now).toISOString().slice(0, 10) };
  const dayKey = currentBudgetDayKey(budget, now);
  const usedRuns = budget.dayKey === dayKey ? budget.usedTodayRuns : 0;
  const usedCost = budget.dayKey === dayKey ? budget.usedTodayCostMicros : 0;

  if (budget.maxRunsPerDay !== undefined && usedRuns >= budget.maxRunsPerDay) {
    return { ok: false, dayKey, reason: "Daily automation run limit reached." };
  }
  if (budget.maxCostMicros !== undefined && usedCost + Math.max(0, Math.round(projectedCostMicros)) > budget.maxCostMicros) {
    return { ok: false, dayKey, reason: "Daily automation spend ceiling reached." };
  }
  return { ok: true, dayKey };
}

// Reserve a run synchronously before dispatch. A failed or interrupted attempt still counts.
export function admitAutomation(settings: Settings, local: boolean, now = Date.now()) {
  const b = settings.automationBudget;
  if (!b) return;
  const check = checkDailyAutomationCap(b,0,now);
  if (!check.ok) throw new Error(check.reason);
  if (!local && b.maxCostMicros !== undefined) {
    throw new Error("Unknown model cost under a hard daily spend cap. Choose a local model.");
  }
  const same = check.dayKey === b.dayKey;
  commitPermission(settings,{automationBudget:{...b,dayKey:check.dayKey,
    usedTodayRuns:(same ? b.usedTodayRuns : 0)+1,usedTodayCostMicros:same ? b.usedTodayCostMicros : 0}});
}

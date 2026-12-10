// Single canonical owner for Composio discovery lookup & sensitive-data trust policies
// (`Settings.composioDisclosure`), covering both interactive chats and scheduled-task overrides.

import type {
  ComposioDisclosureSettings,
  DisclosurePolicy,
  ScheduledDisclosurePolicy,
} from "../../../shared/types.ts";
import { invalidatePendingSends, permissionRevision } from "../../security/permission-revision.ts";
import { emit, flushIfDirty, user, type UserState } from "../../store/db.ts";
import { commitPermission } from "../../store/permission-commit.ts";

export interface ResolvedComposioDisclosurePolicy {
  policy: DisclosurePolicy;
  scheduledPolicy: ScheduledDisclosurePolicy;
}

function resolveState(stateOrUserId: string | UserState): UserState {
  return typeof stateOrUserId === "string" ? user(stateOrUserId) : stateOrUserId;
}

export function composioDisclosurePolicy(stateOrUserId: string | UserState): DisclosurePolicy {
  return resolveState(stateOrUserId).settings.composioDisclosure?.policy === "trust" ? "trust" : "ask";
}

export function scheduledComposioDisclosurePolicy(stateOrUserId: string | UserState): ScheduledDisclosurePolicy {
  const raw = resolveState(stateOrUserId).settings.composioDisclosure?.scheduledPolicy;
  return raw === "trust" || raw === "ask" ? raw : "inherit";
}

export function composioDisclosureSettings(stateOrUserId: string | UserState): ResolvedComposioDisclosurePolicy {
  return {
    policy: composioDisclosurePolicy(stateOrUserId),
    scheduledPolicy: scheduledComposioDisclosurePolicy(stateOrUserId),
  };
}

export function effectiveComposioDisclosurePolicy(
  stateOrUserId: string | UserState,
  { scheduled = false }: { scheduled?: boolean } = {},
): DisclosurePolicy {
  if (scheduled) {
    const override = scheduledComposioDisclosurePolicy(stateOrUserId);
    if (override !== "inherit") return override;
  }
  return composioDisclosurePolicy(stateOrUserId);
}

export function isComposioDisclosureTrusted(
  stateOrUserId: string | UserState,
  { scheduled = false }: { scheduled?: boolean } = {},
): boolean {
  return effectiveComposioDisclosurePolicy(stateOrUserId, { scheduled }) === "trust";
}

export function composioDisclosureBinding(state: UserState): string {
  return JSON.stringify([permissionRevision(state.settings), composioDisclosureSettings(state)]);
}

function scheduledTrustRank(policy: DisclosurePolicy, scheduledPolicy: ScheduledDisclosurePolicy): number {
  if (scheduledPolicy === "ask") return 0;
  if (scheduledPolicy === "inherit") return policy === "trust" ? 1 : 0;
  return 2;
}

export function isComposioDisclosureIncrease(
  userId: string,
  patch: { policy?: DisclosurePolicy; scheduledPolicy?: ScheduledDisclosurePolicy },
): boolean {
  const prevPolicy = composioDisclosurePolicy(userId);
  const prevScheduled = scheduledComposioDisclosurePolicy(userId);
  const nextPolicy = patch.policy ?? prevPolicy;
  const nextScheduled = patch.scheduledPolicy ?? prevScheduled;
  if (prevPolicy !== "trust" && nextPolicy === "trust") return true;
  if (scheduledTrustRank(nextPolicy, nextScheduled) > scheduledTrustRank(prevPolicy, prevScheduled)) return true;
  return false;
}

function compactComposioDisclosure(
  policy: DisclosurePolicy,
  scheduledPolicy: ScheduledDisclosurePolicy,
): ComposioDisclosureSettings | undefined {
  const next: ComposioDisclosureSettings = {};
  if (policy === "trust") next.policy = "trust";
  if (scheduledPolicy !== "inherit") next.scheduledPolicy = scheduledPolicy;
  return Object.keys(next).length > 0 ? next : undefined;
}

export function setComposioDisclosurePolicies(
  userId: string,
  patch: { policy?: DisclosurePolicy; scheduledPolicy?: ScheduledDisclosurePolicy },
): ResolvedComposioDisclosurePolicy {
  const state = user(userId);
  const prevPolicy = composioDisclosurePolicy(state);
  const prevScheduled = scheduledComposioDisclosurePolicy(state);
  const nextPolicy = patch.policy ?? prevPolicy;
  const nextScheduled = patch.scheduledPolicy ?? prevScheduled;
  if (nextPolicy === prevPolicy && nextScheduled === prevScheduled) {
    flushIfDirty();
    return { policy: prevPolicy, scheduledPolicy: prevScheduled };
  }
  const nextValue = compactComposioDisclosure(nextPolicy, nextScheduled);
  const prevRank = scheduledTrustRank(prevPolicy, prevScheduled);
  const nextRank = scheduledTrustRank(nextPolicy, nextScheduled);
  const restrictedPolicy: DisclosurePolicy = nextPolicy === "ask" ? "ask" : prevPolicy;
  const restrictedScheduled: ScheduledDisclosurePolicy = nextRank < prevRank ? nextScheduled : prevScheduled;
  const restrictionsValue = compactComposioDisclosure(restrictedPolicy, restrictedScheduled);
  invalidatePendingSends(state.settings);
  commitPermission(
    state.settings,
    { composioDisclosure: nextValue },
    { composioDisclosure: restrictionsValue },
  );
  emit(userId, { type: "settings", settings: state.settings });
  return composioDisclosureSettings(state);
}

/** Fail-closed reset called on Composio sign-out so saved discovery trust never survives credential withdrawal. */
export function resetComposioDisclosurePolicy(userId: string): void {
  const state = user(userId);
  if (state.settings.composioDisclosure === undefined) return;
  invalidatePendingSends(state.settings);
  commitPermission(state.settings, { composioDisclosure: undefined }, { composioDisclosure: undefined });
  emit(userId, { type: "settings", settings: state.settings });
}

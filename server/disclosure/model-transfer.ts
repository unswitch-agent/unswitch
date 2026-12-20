import { permissionRevision } from "../security/permission-revision.ts";
import type { DisclosureInput } from "../../shared/disclosure.ts";
import { MODEL_DISCLOSURE_CATEGORIES, type ModelDisclosureCategory, type Chat, type ModelRef } from "../../shared/types.ts";
import type { UserState } from "../store/db.ts";
import { modelCategoriesForSource, modelDisclosureBinding, modelDisclosureRules } from "../store/model-context.ts";
import { matchingPrivateTokens } from "./precheck.ts";
import { assessDisclosure } from "./policy.ts";

type ModelPurpose = "chat" | "tool-result" | "memory" | "schedule-draft" | "compaction";

export function bindChatProject(chat: Chat) {
  const project = chat.projectId;
  const revision = permissionRevision(chat);
  return () => chat.projectId === project && revision === permissionRevision(chat);
}

export function chatModelSources(chat: Chat | undefined): string[] {
  return [...(chat?.privateSources ?? []), ...(chat?.modelMetadataSources ?? [])];
}

export function incompleteChatEvidence(state: UserState, chat: Chat): boolean {
  const retained = state.disclosureEvidence?.[chat.id];
  if (retained?.incomplete !== undefined) return retained.incomplete;
  const history = retained || state.transcripts[chat.id]?.length || state.messages[chat.id]?.some(message => message.role === "assistant");
  return Boolean(history && (chat.privateSources === undefined || chatModelSources(chat).length));
}

export function effectiveChatModel(state: UserState, chat?: Chat, newChatModel?: ModelRef) {
  return (chat ? chat.pinnedRoute ?? chat.model : newChatModel) ?? state.settings.defaultModel;
}

export function modelSelectionKey(selected: ModelRef | null | undefined) {
  return JSON.stringify([selected?.provider, selected?.id]);
}

type ChatEvidence = NonNullable<UserState["disclosureEvidence"]>[string];

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function sameTokenOwner(a: string | string[] | null, b: string | string[] | null): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function sameDisclosureEvidence(a: ChatEvidence | undefined, b: ChatEvidence | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.overflow !== b.overflow || a.incomplete !== b.incomplete || a.tokens.length !== b.tokens.length) return false;
  return a.tokens.every(([token, owner], index) => {
    const other = b.tokens[index];
    return Boolean(other && token === other[0] && sameTokenOwner(owner, other[1]));
  });
}

function hasUnknownLegacySourcesFor(state: UserState, chat: Chat | undefined): boolean {
  return Boolean(
    chat &&
    chat.privateSources === undefined &&
    (state.disclosureEvidence?.[chat.id] || state.transcripts[chat.id]?.length || state.messages[chat.id]?.some((message) => message.role === "assistant")),
  );
}

/** Noninteractive senders must check the same evidence again at provider dispatch. */
export function chatDisclosureEvidence(state: UserState, chat: Chat | undefined, allowRunning = false, trustSensitive = false) {
  const sources = chatModelSources(chat);
  const retained = chat ? state.disclosureEvidence?.[chat.id] : undefined;
  const projectCurrent = chat ? bindChatProject(chat) : () => true;
  const sameSources = chat?.privateSources;
  const sameMetadata = chat?.modelMetadataSources;
  const hasUnknownLegacySources = hasUnknownLegacySourcesFor(state, chat);
  const complete = trustSensitive
    ? !hasUnknownLegacySources
    : !retained?.overflow && !(sources.length && !retained) && !(chat && incompleteChatEvidence(state, chat));
  const current = () => !chat || (
    projectCurrent() &&
    state.chats.includes(chat) &&
    (allowRunning || !chat.running) &&
    (trustSensitive
      ? !hasUnknownLegacySourcesFor(state, chat)
      : (
          sameDisclosureEvidence(retained, state.disclosureEvidence?.[chat.id]) &&
          sameStringList(sameSources, chat.privateSources) &&
          sameStringList(sameMetadata, chat.modelMetadataSources)
        ))
  );
  return { sources, privateTokens: retained?.tokens.map(([token]) => token), allowed: () => complete && current() };
}

export function copiedEvidence(parts: { text: string; tokens?: readonly string[]; incomplete: boolean }[]) {
  const tokens = new Set(parts.flatMap(p => matchingPrivateTokens(p.text, p.tokens ?? [])));
  return { tokens: [...tokens], incomplete: parts.some(p => p.incomplete) };
}

export function chatExcerpt(state: UserState, chat: Chat, text: string) {
  const evidence = chatDisclosureEvidence(state, chat);
  return { text, tokens: evidence.privateTokens, incomplete: !evidence.allowed() };
}

export async function modelTransferDecision(
  state: UserState, purpose: ModelPurpose, input: DisclosureInput,
  options: { opaque?: boolean; signal?: AbortSignal; categories?: readonly ModelDisclosureCategory[]; unknown?: boolean; privateTokens?: readonly string[]; mandatoryMatch?: boolean; liveDelegation?: boolean } = {},
) {
  const scopes = options.categories ? [options.categories] : input.sources.map(modelCategoriesForSource);
  const categories = MODEL_DISCLOSURE_CATEGORIES.filter(category => scopes.some(scope => scope?.includes(category)));
  const unknown = options.unknown === true || scopes.includes(undefined);
  const rules = modelDisclosureRules(state);
  const binding = modelDisclosureBinding(state);
  const privateContext = Boolean(input.sources.length || categories.length || options.opaque);
  const trustedSensitive = !options.liveDelegation && rules.sensitive === "trust";
  const skipClassifier = !privateContext;
  const risk = trustedSensitive
    ? "low"
    : options.mandatoryMatch
      ? "high"
      : await assessDisclosure(
          { ...input, operation: purpose },
          Boolean(options.opaque),
          options.signal,
          options.privateTokens ?? [],
          skipClassifier,
          !skipClassifier,
          false,
        );
  // A setting can change while the offline classifier runs. A caller may only dispatch under the checked policy.
  const current = modelDisclosureRules(state);
  const policy = modelDisclosureBinding(state);
  const changed = policy !== binding;
  // Explicit delegation consent covers app/file results for this turn only.
  // It neither inherits nor changes the chat provider's permissions.
  const missing = categories.filter(category => options.liveDelegation ? category === "memory" : current[category] !== "allow");
  return { risk, missing, unknown, changed, needsReview: changed || unknown || missing.length > 0 || risk !== "low",
    policy };
}

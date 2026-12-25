import { commitPermission } from "./permission-commit.ts";
import { RETIRED_PLUGIN_IDS } from "./retired-plugins.ts";
import { invalidatePendingSends, permissionRevision } from "../security/permission-revision.ts";
// Single shared permission store for sending private data categories to the selected chat model:
//   - "memory": saved memory & personal/project instructions
//   - "tools":  connected apps & MCP tools (Composio, direct mail/calendar, custom MCP, health, desktop)
//   - "files":  local files, Notes, and attachments
// The broker independently checks the enrolled credential and scheduled task before dispatch.

import { PLUGIN_CAPABILITY_META, PLUGIN_IDS } from "../../shared/capabilities.ts";
import {
  APP_IDS,
  normalizeModelDisclosure,
  providerDisclosure,
  MODEL_DISCLOSURE_CATEGORIES,
  type DisclosurePolicy,
  type ModelDisclosureCategory,
  type ModelDisclosurePolicy,
  type ModelDisclosureRules,
} from "../../shared/types.ts";
import { emit, flushIfDirty, user, type UserState } from "./db.ts";

const pluginToolSources = PLUGIN_IDS.flatMap((id) => {
  const meta = PLUGIN_CAPABILITY_META[id];
  return meta.modelDisclosureCategory === "tools" ? [id, meta.scheduledId] : [];
});

const toolSources = new Set<string>([
  ...APP_IDS,
  ...pluginToolSources,
  ...RETIRED_PLUGIN_IDS,
  "composio",
  "connector_catalog",
  "mcp",
  "other",
  "connected-tools",
  "web",
]);

export function modelCategoriesForSource(source: string): readonly ModelDisclosureCategory[] | undefined {
  const key = source.trim();
  if (["older-chat", "scheduled-task", "schedules", "today", "tiles", "search_chats", "search_saved_files", "search_tool_output"].includes(key)) return MODEL_DISCLOSURE_CATEGORIES;
  if (["memory", "personalization", "project", "recall", "inspect_memory_map"].includes(key)) return ["memory"];
  if (["local-files", "notes", "canvas", "attachment", "read_chat_file"].includes(key)) return ["files"];
  return toolSources.has(key.split(/[:/]/)[0] ?? "") ? ["tools"] : undefined;
}

export function modelDisclosureRules(state: UserState, provider?: string): ModelDisclosureRules {
  return normalizeModelDisclosure(providerDisclosure(state.settings, provider));
}

export function modelDisclosureBinding(state: UserState): string {
  const settings = state.settings;
  return JSON.stringify([permissionRevision(settings), settings.modelDisclosureProvider, settings.modelDisclosure, settings.otherModelPermissions]);
}

function compactModelDisclosure(entry: Partial<ModelDisclosureRules>): Partial<ModelDisclosureRules> | undefined {
  const next: Partial<ModelDisclosureRules> = {};
  for (const c of MODEL_DISCLOSURE_CATEGORIES) {
    if (entry[c] === "allow") next[c] = "allow";
  }
  if (entry.sensitive === "trust") next.sensitive = "trust";
  if (entry.images === "allow") next.images = "allow";
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Keep the existing single-provider record readable across upgrades. Move the previous
 * owner's choices atomically so a failed save can never reassign another provider's rules. */
function changeRules(uid: string, provider: string | undefined, patch: Partial<ModelDisclosureRules>, revoke: boolean) {
  const state = user(uid);
  const { settings } = state;
  const target = provider ?? settings.defaultModel?.provider ?? settings.modelDisclosureProvider ?? "__unselected__";
  const previous = providerDisclosure(settings, target);
  const modelDisclosure = compactModelDisclosure({ ...previous, ...patch });
  if (JSON.stringify(modelDisclosure) === JSON.stringify(compactModelDisclosure(previous ?? {}))) {
    flushIfDirty();
    return modelDisclosureRules(state, target);
  }
  const others = new Map(Object.entries(settings.otherModelPermissions ?? {}));
  if (settings.modelDisclosureProvider && settings.modelDisclosure) others.set(settings.modelDisclosureProvider, settings.modelDisclosure);
  others.delete(target);
  const next = {
    modelDisclosure,
    modelDisclosureProvider: modelDisclosure ? target : undefined,
    otherModelPermissions: others.size ? Object.fromEntries(others) : undefined,
  };
  if (revoke) invalidatePendingSends(settings);
  commitPermission(settings, next, revoke ? next : {});
  emit(uid, { type: "settings", settings });
  return modelDisclosureRules(state, target);
}

export function setModelDisclosureCategories(
  uid: string,
  categories: readonly ModelDisclosureCategory[],
  policy: ModelDisclosurePolicy,
  provider?: string,
): ModelDisclosureRules {
  return changeRules(uid, provider, Object.fromEntries(categories.map(category => [category, policy])), policy === "ask");
}

export function setModelDisclosureSensitive(
  uid: string,
  policy: DisclosurePolicy,
  provider?: string,
): ModelDisclosureRules {
  return changeRules(uid, provider, { sensitive: policy }, policy === "ask");
}

export function setModelDisclosureImages(uid: string, policy: ModelDisclosurePolicy, provider?: string): ModelDisclosureRules {
  return changeRules(uid, provider, { images: policy }, policy === "ask");
}

export function setModelDisclosureRule(
  uid: string,
  category: ModelDisclosureCategory,
  policy: ModelDisclosurePolicy,
  provider?: string,
): ModelDisclosureRules {
  return setModelDisclosureCategories(uid, [category], policy, provider);
}

export function clearModelDisclosureRules(uid: string, provider?: string): ModelDisclosureRules {
  return changeRules(uid, provider, normalizeModelDisclosure(), true);
}

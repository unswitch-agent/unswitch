import { commitPermission } from "./permission-commit.ts";
import { RETIRED_PLUGIN_IDS } from "./retired-plugins.ts";
import { invalidatePendingSends, permissionRevision } from "../security/permission-revision.ts";
// Single shared permission store for sending private data categories to the selected chat model:
//   - "memory": saved memory & personal/project instructions
//   - "tools":  connected apps & MCP tools (Composio, direct mail/calendar, custom MCP, health, desktop)
//   - "files":  local files, Notes, and attachments
// Applies to whichever chat model provider the user chooses, across chat, voice, both engines, and schedules.

import { PLUGIN_CAPABILITY_META, PLUGIN_IDS } from "../../shared/capabilities.ts";
import {
  APP_IDS,
  normalizeModelDisclosure,
  MODEL_DISCLOSURE_CATEGORIES,
  type DisclosurePolicy,
  type ModelDisclosureCategory,
  type ModelDisclosurePolicy,
  type ModelDisclosureRules,
} from "../../shared/types.ts";
import { emit, flushIfDirty, user, type UserState } from "./db.ts";

export function isModelDisclosureCategory(value: unknown): value is ModelDisclosureCategory {
  return typeof value === "string" && (MODEL_DISCLOSURE_CATEGORIES as readonly string[]).includes(value);
}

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
  if (["older-chat", "scheduled-task", "schedules", "today", "search_chats", "search_saved_files", "search_tool_output"].includes(key)) return MODEL_DISCLOSURE_CATEGORIES;
  if (["memory", "personalization", "project", "recall", "inspect_memory_map"].includes(key)) return ["memory"];
  if (["local-files", "notes", "attachment", "read_chat_file"].includes(key)) return ["files"];
  return toolSources.has(key.split(/[:/]/)[0] ?? "") ? ["tools"] : undefined;
}

export function modelDisclosureRules(state: UserState): ModelDisclosureRules {
  return normalizeModelDisclosure(state.settings.modelDisclosure);
}

export function modelDisclosureBinding(state: UserState): string {
  return JSON.stringify([permissionRevision(state.settings), modelDisclosureRules(state)]);
}

function compactModelDisclosure(entry: Partial<ModelDisclosureRules>): Partial<ModelDisclosureRules> | undefined {
  const next: Partial<ModelDisclosureRules> = {};
  for (const c of MODEL_DISCLOSURE_CATEGORIES) {
    if (entry[c] === "allow") next[c] = "allow";
  }
  if (entry.sensitive === "trust") next.sensitive = "trust";
  return Object.keys(next).length > 0 ? next : undefined;
}

export function setModelDisclosureCategories(
  uid: string,
  categories: readonly ModelDisclosureCategory[],
  policy: ModelDisclosurePolicy,
): ModelDisclosureRules {
  const state = user(uid);
  const entry: Partial<ModelDisclosureRules> = { ...state.settings.modelDisclosure };
  let changed = false;

  for (const category of categories) {
    if (policy === "allow") {
      if (entry[category] !== "allow") {
        entry[category] = "allow";
        changed = true;
      }
    } else if (category in entry) {
      delete entry[category];
      changed = true;
    }
  }
  if (changed) {
    if (policy === "ask") invalidatePendingSends(state.settings);
    const next = { modelDisclosure: compactModelDisclosure(entry) };
    commitPermission(state.settings, next, policy === "ask" ? next : {});
    emit(uid, { type: "settings", settings: state.settings });
  } else flushIfDirty();
  return modelDisclosureRules(state);
}

export function setModelDisclosureSensitive(
  uid: string,
  policy: DisclosurePolicy,
): ModelDisclosureRules {
  const state = user(uid);
  const entry: Partial<ModelDisclosureRules> = { ...state.settings.modelDisclosure };
  const current: DisclosurePolicy = entry.sensitive === "trust" ? "trust" : "ask";
  if (current !== policy) {
    if (policy === "ask") invalidatePendingSends(state.settings);
    if (policy === "trust") entry.sensitive = "trust";
    else delete entry.sensitive;
    const next = { modelDisclosure: compactModelDisclosure(entry) };
    commitPermission(state.settings, next, policy === "ask" ? next : {});
    emit(uid, { type: "settings", settings: state.settings });
  } else flushIfDirty();
  return modelDisclosureRules(state);
}

export function setModelDisclosureRule(
  uid: string,
  category: ModelDisclosureCategory,
  policy: ModelDisclosurePolicy,
): ModelDisclosureRules {
  return setModelDisclosureCategories(uid, [category], policy);
}

export function clearModelDisclosureRules(uid: string): ModelDisclosureRules {
  const state = user(uid);
  if (state.settings.modelDisclosure !== undefined) {
    invalidatePendingSends(state.settings);
    commitPermission(state.settings, { modelDisclosure: undefined }, { modelDisclosure: undefined });
    emit(uid, { type: "settings", settings: state.settings });
  } else flushIfDirty();
  return modelDisclosureRules(state);
}

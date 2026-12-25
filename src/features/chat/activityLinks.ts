// Resolves contextual deep links from Agent Activity thoughts and tool calls
// to other parts of Unswitch (Today, Projects, Files/Artifacts, Notes, Memory,
// Scheduled tasks, Connections, Skills & Plugins, and related Chats).

import { isRecord } from "@shared/record";
import { validNotePath } from "@shared/today-source";
import type { Artifact, Chat, Project } from "@shared/types";
import type { ActivityItem } from "./activityModel";

export type SystemLinkKind =
  | "today"
  | "project"
  | "files"
  | "artifact"
  | "notes"
  | "memory"
  | "memory-map"
  | "schedules"
  | "tile"
  | "connections"
  | "skills"
  | "chat";

export interface SystemLink {
  id: string;
  kind: SystemLinkKind;
  label: string;
  to?: string;
  artifactId?: string;
  notePath?: string;
}

export interface ActivityLinkContext {
  chat?: Chat;
  projects: readonly Project[];
  artifacts: readonly Artifact[];
  chats: readonly Chat[];
  todayEnabled: boolean;
  siblingTools: ReadonlySet<string>;
}

export interface ActivityLinkLabels {
  today: string;
  files: string;
  notes: string;
  memory: string;
  memoryMap: string;
  schedules: string;
  tile: string;
  start: string;
  connections: string;
  skills: string;
}

const ARTIFACT_ID_RE = /\bart_[a-f0-9]{16}\b/g;
const MAX_LINKS_PER_ITEM = 3;

const PLUGIN_BY_APP: Record<string, { id: string; label: string }> = {
  openbudget: { id: "openbudget", label: "OpenBudget" },
  garmin: { id: "garmin", label: "Garmin" },
  oura: { id: "oura", label: "Oura" },
  browser: { id: "browser", label: "Hosted Browser" },
  desktop: { id: "fastforward", label: "Computer Use" },
  podcast: { id: "podcast", label: "Podcast" },
  music: { id: "music", label: "Music" },
  standup: { id: "standup", label: "Standup" },
  visuals: { id: "visuals", label: "Visuals" },
  telegram: { id: "telegram", label: "Telegram" },
  telebee: { id: "telebee", label: "Telebee" },
  shop: { id: "shop", label: "Shop" },
};

const ARTIFACT_TOOLS = new Set([
  "create_document",
  "create_spreadsheet",
  "create_presentation",
  "show_visual",
  "create_podcast",
  "create_music",
  "create_standup",
  "read_chat_file",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasWordMatch(haystack: string, needle: string): boolean {
  if (needle.length < 3) return false;
  const re = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(needle)}(?:$|[^\\p{L}\\p{N}])`, "iu");
  return re.test(haystack);
}

function pushUnique(out: SystemLink[], seen: Set<string>, link: SystemLink): void {
  if (out.length >= MAX_LINKS_PER_ITEM) return;
  const key = `${link.kind}:${link.to ?? ""}:${link.artifactId ?? ""}:${link.notePath ?? ""}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push(link);
}

function filesRoute(projectId: string | null | undefined): string {
  return projectId ? `/files?scope=${encodeURIComponent(projectId)}` : "/files";
}

function extractArtifactIds(raw: string): string[] {
  return Array.from(new Set(raw.match(ARTIFACT_ID_RE) ?? []));
}

function resolveToolLinks(
  item: Extract<ActivityItem, { kind: "tool" | "goal" }>,
  ctx: ActivityLinkContext,
  labels: ActivityLinkLabels,
): SystemLink[] {
  const out: SystemLink[] = [];
  const seen = new Set<string>();
  const { part } = item;
  const tool = part.tool;
  const args = isRecord(part.trace?.args) ? part.trace.args : {};
  const resultText = part.trace?.result ?? "";
  const combined = `${JSON.stringify(args)}\n${resultText}`;

  if (tool.startsWith("today_") || part.app === "today") {
    pushUnique(out, seen, { id: "today", kind: "today", label: labels.today, to: "/today" });
  }
  if (part.tileId) pushUnique(out, seen, { id: `tile:${part.tileId}`, kind: "tile", label: labels.tile, to: `/tile/${part.tileId}` });
  if (tool === "tile_arrange") pushUnique(out, seen, { id: "start", kind: "tile", label: labels.start, to: "/start" });
  if (tool.startsWith("schedules_") || part.app === "schedules") {
    pushUnique(out, seen, { id: "schedules", kind: "schedules", label: labels.schedules, to: "/schedules" });
  }
  if (tool.startsWith("notes_") || part.app === "notes") {
    const firstNote =
      (tool === "notes_read" || tool === "notes_write")
        ? (part.notePaths?.find(validNotePath) ?? (validNotePath(args.path) ? args.path : undefined))
        : undefined;
    if (firstNote) {
      pushUnique(out, seen, { id: `note:${firstNote}`, kind: "notes", label: firstNote, notePath: firstNote });
    } else {
      pushUnique(out, seen, { id: "notes", kind: "notes", label: labels.notes, to: "/notes" });
    }
  }
  if (tool === "inspect_memory_map" || tool === "update_memory_map") {
    pushUnique(out, seen, { id: "memory-map", kind: "memory-map", label: labels.memoryMap, to: "/memory?tab=map" });
  } else if (
    tool === "remember" || tool === "suggest_memory" || tool === "recall" || tool === "forget" || part.app === "memory"
  ) {
    pushUnique(out, seen, { id: "memory", kind: "memory", label: labels.memory, to: "/memory" });
  }

  if (ARTIFACT_TOOLS.has(tool)) {
    for (const artId of extractArtifactIds(combined)) {
      const artifact = ctx.artifacts.find((a) => a.id === artId);
      if (artifact) {
        pushUnique(out, seen, { id: `art:${artifact.id}`, kind: "artifact", label: artifact.title, artifactId: artifact.id });
      }
    }
    pushUnique(out, seen, { id: "files", kind: "files", label: labels.files, to: filesRoute(ctx.chat?.projectId) });
  } else if (part.app === "local-files") {
    pushUnique(out, seen, { id: "files", kind: "files", label: labels.files, to: filesRoute(ctx.chat?.projectId) });
  }

  if (tool === "search_skills" || tool === "load_skill") {
    pushUnique(out, seen, { id: "skills", kind: "skills", label: labels.skills, to: "/skills" });
  } else if (part.app && part.app in PLUGIN_BY_APP) {
    const plugin = PLUGIN_BY_APP[part.app];
    if (plugin) {
      pushUnique(out, seen, {
        id: `plugin:${plugin.id}`,
        kind: "skills",
        label: plugin.label,
        to: `/skills?plugin=${encodeURIComponent(plugin.id)}`,
      });
    }
  }

  if (tool === "search_chats" && resultText) {
    for (const other of ctx.chats) {
      if (other.id === ctx.chat?.id) continue;
      if (resultText.includes(other.id)) {
        pushUnique(out, seen, { id: `chat:${other.id}`, kind: "chat", label: other.title, to: `/chat/${other.id}` });
      }
    }
  }

  if ((part.status === "error" || part.status === "blocked") && part.app && !(part.app in PLUGIN_BY_APP) && part.app !== "today" && part.app !== "schedules" && part.app !== "notes" && part.app !== "memory" && part.app !== "local-files") {
    pushUnique(out, seen, { id: "connections", kind: "connections", label: labels.connections, to: "/connections" });
  }

  const argProjectId = typeof args.projectId === "string" ? args.projectId : undefined;
  const project =
    (argProjectId ? ctx.projects.find((p) => p.id === argProjectId) : undefined) ??
    (tool.startsWith("today_") && ctx.chat?.projectId ? ctx.projects.find((p) => p.id === ctx.chat?.projectId) : undefined);
  if (project) {
    pushUnique(out, seen, { id: `project:${project.id}`, kind: "project", label: project.name, to: `/projects/${project.id}` });
  }

  return out;
}

function resolveThoughtLinks(
  item: Extract<ActivityItem, { kind: "thought" }>,
  ctx: ActivityLinkContext,
  labels: ActivityLinkLabels,
): SystemLink[] {
  const out: SystemLink[] = [];
  const seen = new Set<string>();
  const text = `${item.title ?? ""}\n${item.text}`;
  const siblingList = Array.from(ctx.siblingTools);

  // Match explicit project names or references to the current project.
  for (const project of ctx.projects) {
    if (project.name.trim().length >= 3 && hasWordMatch(text, project.name.trim())) {
      pushUnique(out, seen, { id: `project:${project.id}`, kind: "project", label: project.name, to: `/projects/${project.id}` });
    }
  }
  if (ctx.chat?.projectId && /\b(this project|project files|project instructions)\b/i.test(text)) {
    const current = ctx.projects.find((p) => p.id === ctx.chat?.projectId);
    if (current) {
      pushUnique(out, seen, { id: `project:${current.id}`, kind: "project", label: current.name, to: `/projects/${current.id}` });
    }
  }

  // Match artifacts referenced by ID or title.
  const chatArtifacts = ctx.chat ? ctx.artifacts.filter((a) => a.chatId === ctx.chat?.id) : [];
  for (const artId of extractArtifactIds(text)) {
    const artifact = ctx.artifacts.find((a) => a.id === artId);
    if (artifact) {
      pushUnique(out, seen, { id: `art:${artifact.id}`, kind: "artifact", label: artifact.title, artifactId: artifact.id });
    }
  }
  for (const artifact of chatArtifacts) {
    if (artifact.title.trim().length >= 4 && hasWordMatch(text, artifact.title.trim())) {
      pushUnique(out, seen, { id: `art:${artifact.id}`, kind: "artifact", label: artifact.title, artifactId: artifact.id });
    }
  }
  if (chatArtifacts.length > 0 && /\b(files?|documents?|spreadsheets?|presentations?|deck|slides)\b/i.test(text)) {
    pushUnique(out, seen, { id: "files", kind: "files", label: labels.files, to: filesRoute(ctx.chat?.projectId) });
  }

  const hasTodayTool = siblingList.some((name) => name.startsWith("today_"));
  if ((ctx.todayEnabled || hasTodayTool) && /\b(today view|daily brief|background goal|monitoring goal|today goal|check today)\b/i.test(text)) {
    pushUnique(out, seen, { id: "today", kind: "today", label: labels.today, to: "/today" });
  }

  const hasScheduleTool = siblingList.some((name) => name.startsWith("schedules_"));
  if (hasScheduleTool || /\b(scheduled task|recurring schedule|hourly schedule|daily schedule)\b/i.test(text)) {
    pushUnique(out, seen, { id: "schedules", kind: "schedules", label: labels.schedules, to: "/schedules" });
  }

  const hasNotesTool = siblingList.some((name) => name.startsWith("notes_"));
  if (hasNotesTool && /\b(notes?|to-?dos?)\b/i.test(text) || /\b[\w/-]+\.md\b/i.test(text)) {
    pushUnique(out, seen, { id: "notes", kind: "notes", label: labels.notes, to: "/notes" });
  }

  const hasMemoryMapTool = ctx.siblingTools.has("inspect_memory_map") || ctx.siblingTools.has("update_memory_map");
  const hasMemoryTool = siblingList.some((name) => name === "remember" || name === "recall" || name === "suggest_memory" || name === "forget");
  if (hasMemoryMapTool && /\bmemory map\b/i.test(text)) {
    pushUnique(out, seen, { id: "memory-map", kind: "memory-map", label: labels.memoryMap, to: "/memory?tab=map" });
  } else if (hasMemoryTool && /\b(memor(y|ies)|saved preference)\b/i.test(text)) {
    pushUnique(out, seen, { id: "memory", kind: "memory", label: labels.memory, to: "/memory" });
  }

  for (const [appKey, plugin] of Object.entries(PLUGIN_BY_APP)) {
    const used = siblingList.some((name) => name.startsWith(`${appKey}_`));
    if (used && hasWordMatch(text, plugin.label)) {
      pushUnique(out, seen, {
        id: `plugin:${plugin.id}`,
        kind: "skills",
        label: plugin.label,
        to: `/skills?plugin=${encodeURIComponent(plugin.id)}`,
      });
    }
  }

  return out;
}

export function resolveActivityLinks(
  item: ActivityItem,
  ctx: ActivityLinkContext,
  labels: ActivityLinkLabels,
): SystemLink[] {
  return item.kind === "thought" ? resolveThoughtLinks(item, ctx, labels) : resolveToolLinks(item, ctx, labels);
}

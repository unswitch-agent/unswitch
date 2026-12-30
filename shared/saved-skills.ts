// The skills a person made: a name and one text, which they read and approved on the screen. A skill is started by name and
// brings no permission with it. See server/saved-skills/.
import { isRecord } from "./record.ts";
import { foldSearchText } from "./skill-categories.ts";

export const MAX_SKILL_NAME = 80;
export const MAX_SKILL_TEXT = 8_000;
export const MAX_SAVED_SKILLS = 200;
/** How many of a skill's earlier versions stay available. */
export const MAX_EARLIER = 10;
/** The assistant names a skill this way when it loads one by itself. */
export const SAVED_SKILL_PREFIX = "saved:";

export interface SkillText { name: string; text: string }

export interface SavedSkill extends SkillText {
  id: string;
  /** Goes up with each change of the name or the text. A message says which version it was started with. */
  version: number;
  /** `review` came from a file, a backup or an older release, and starts only after the person approved it here. */
  state: "on" | "off" | "review";
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  /** The chat it was made from, for as long as that exists. */
  chatId?: string;
  /** What it said before, the latest first. */
  earlier?: (SkillText & { version: number; savedAt: number })[];
}

/** A skill as a window gets it. What it said before is read when someone looks for it. */
export type ShownSkill = Omit<SavedSkill, "earlier"> & { changed?: true };

/** Which skill a message was started with, or an answer followed. */
export interface SkillRun { id: string; version: number; name: string }

export type SkillStart = Pick<SkillRun, "id" | "version">;

export type SkillProblemCode = "name" | "text" | "taken" | "long" | "secret" | "hidden" | "approvals";
export interface SkillProblem {
  code: SkillProblemCode;
  /** The same text without the part that is not allowed, when leaving it out is enough. */
  without?: string;
}

export interface SkillDraft extends SkillText {
  /** Whether a model wrote it. Otherwise these are the person's own messages. */
  generated: boolean;
  /** Why no model wrote it. */
  reason?: "no-model" | "privacy" | "failed";
  problem?: SkillProblem;
}

export interface ExportedSkill { format: "unswitch-skill"; schemaVersion: 1; exportedAt: number; skill: SkillText }

/** The name that a message of an export keeps, so a message that only started a skill still says which one. */
export function readSkillRun(value: unknown): SkillRun | undefined {
  const start = readSkillStart(value), name = start && isRecord(value) && typeof value.name === "string" ? value.name.replace(/\s+/g, " ").trim().slice(0, MAX_SKILL_NAME) : "";
  return start && name ? { ...start, name } : undefined;
}

export const isSkillId = (value: unknown): value is string => typeof value === "string" && /^(?:skl|lp)_[a-f0-9]{16}$/.test(value);

/** What the window sends along with a message. The app looks the text up by itself. */
export function readSkillStart(value: unknown): SkillStart | undefined {
  if (!isRecord(value) || !isSkillId(value.id) || !Number.isSafeInteger(value.version)) return;
  return { id: value.id, version: Number(value.version) };
}

/** Another app may write in some chats, and a temporary one promises to leave nothing behind. */
export const canBecomeSkill = (chat: { temporary?: boolean; externalOrigin?: string; todayRunId?: string }): boolean =>
  !chat.temporary && !chat.externalOrigin && !chat.todayRunId;

export const sameSkillName = (a: string, b: string): boolean => foldSearchText(a).trim() === foldSearchText(b).trim();

/** The ones that can be started, last used first, narrowed down to what was typed. Names with a word that begins like that lead. */
export function skillsToStart<T extends ShownSkill>(skills: readonly T[], typed = ""): T[] {
  const words = foldSearchText(typed).split(/\s+/).filter(Boolean);
  const used = (skill: ShownSkill) => skill.lastUsedAt ?? skill.updatedAt;
  return skills
    .filter(skill => skill.state === "on")
    .map(skill => ({ skill, name: foldSearchText(skill.name).split(/[^\p{L}\p{N}]+/u) }))
    .filter(({ name }) => words.every(word => name.some(part => part.includes(word))))
    .map(({ skill, name }) => ({ skill, leads: words.every(word => name.some(part => part.startsWith(word))) }))
    .sort((a, b) => Number(b.leads) - Number(a.leads) || used(b.skill) - used(a.skill))
    .map(({ skill }) => skill);
}

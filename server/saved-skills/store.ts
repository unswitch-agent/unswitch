// The skills a person made, the only place that writes UserState.savedSkills. A skill comes into use when the person approves
// it on the screen. A change, a switch or a deletion also ends what an answer was still about to do with the old version.
import {
  MAX_EARLIER, MAX_SAVED_SKILLS, SAVED_SKILL_PREFIX, type SavedSkill, sameSkillName, type ShownSkill, type SkillProblem, type SkillRun, type SkillStart, type SkillText,
} from "../../shared/saved-skills.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { emit, newId, save, user, type UserState } from "../store/db.ts";
import { commitPermission } from "../store/permission-commit.ts";
import { cleanSkill, skillProblem } from "./check.ts";
import { readSkillFile } from "./transfer.ts";

export const listSkills = (userId: string): SavedSkill[] => user(userId).savedSkills ?? [];

export const shownSkills = (userId: string): ShownSkill[] => listSkills(userId).map(({ earlier, ...skill }) => ({ ...skill, ...(earlier?.length ? { changed: true } : {}) }));

export function publishSkills(userId: string): void {
  emit(userId, { type: "saved-skills", savedSkills: shownSkills(userId) });
}

/** Saves the whole list at once. Whatever an answer is still about to do with a skill that changed is stopped. */
function commit(userId: string, next: SavedSkill[], invalidate: boolean): void {
  const state = user(userId);
  commitPermission(state, { savedSkills: next });
  if (invalidate) invalidatePendingSends(state);
  publishSkills(userId);
}

export type SkillResult = { ok: true; skill: SavedSkill } | { ok: false; status: 404 | 409 | 413 | 422; problem?: SkillProblem; reason?: "gone" | "changed" | "full" };

/** The person approved this name and text. With `id` it is the next version of a skill they already have. */
export function saveSkill(userId: string, input: SkillText & { id?: string; version?: number; chatId?: string }, now = Date.now()): SkillResult {
  const skills = listSkills(userId), before = input.id === undefined ? undefined : skills.find(skill => skill.id === input.id);
  if (input.id !== undefined && !before) return { ok: false, status: 404, reason: "gone" };
  // Someone else's window, or an import, changed it after it was opened here.
  if (before && before.version !== input.version) return { ok: false, status: 409, reason: "changed" };
  const words = cleanSkill(input), others = skills.filter(skill => skill !== before);
  const problem = skillProblem(words) ?? (others.some(skill => sameSkillName(skill.name, words.name)) ? { code: "taken" as const } : undefined);
  if (problem) return { ok: false, status: 422, problem };
  if (!before && skills.length >= MAX_SAVED_SKILLS) return { ok: false, status: 413, reason: "full" };
  if (before) {
    const same = before.name === words.name && before.text === words.text;
    if (same && before.state === "on") return { ok: true, skill: before };
    const skill: SavedSkill = same ? { ...before, state: "on", updatedAt: now } : {
      ...before, ...words, state: "on", version: before.version + 1, updatedAt: now,
      earlier: [{ name: before.name, text: before.text, version: before.version, savedAt: before.updatedAt }, ...before.earlier ?? []].slice(0, MAX_EARLIER),
    };
    commit(userId, skills.map(item => item === before ? skill : item), !same);
    return { ok: true, skill };
  }
  const chat = user(userId).chats.find(({ id }) => id === input.chatId);
  const skill: SavedSkill = { id: newId("skl"), version: 1, ...words, state: "on", createdAt: now, updatedAt: now, ...(chat ? { chatId: chat.id } : {}) };
  commit(userId, [...skills, skill], false);
  return { ok: true, skill };
}

/** Turns a skill off, or on again. One that still waits for a review is turned on by saving it. */
export function switchSkill(userId: string, id: string, on: boolean): SkillResult {
  const skills = listSkills(userId), before = skills.find(skill => skill.id === id);
  if (!before) return { ok: false, status: 404, reason: "gone" };
  if (before.state === "review") return on ? { ok: false, status: 409, reason: "changed" } : { ok: true, skill: before };
  const skill: SavedSkill = { ...before, state: on ? "on" : "off" };
  if (skill.state !== before.state) commit(userId, skills.map(item => item === before ? skill : item), !on);
  return { ok: true, skill };
}

export function deleteSkill(userId: string, id: string): boolean {
  const skills = listSkills(userId), left = skills.filter(skill => skill.id !== id);
  if (left.length === skills.length) return false;
  commit(userId, left, true);
  return true;
}

/** Adds the skill of a file. It waits for the person, who may not have written it. */
export function importSkill(userId: string, raw: unknown, now = Date.now()): SkillResult | undefined {
  const read = readSkillFile(raw);
  if (!read) return;
  const skills = listSkills(userId), words = cleanSkill(read), problem = skillProblem(words);
  if (problem) return { ok: false, status: 422, problem };
  if (skills.length >= MAX_SAVED_SKILLS) return { ok: false, status: 413, reason: "full" };
  const skill: SavedSkill = { id: newId("skl"), version: 1, ...words, state: "review", createdAt: now, updatedAt: now };
  commit(userId, [...skills, skill], false);
  return { ok: true, skill };
}

/** A skill outlives the chat it was made from. Only the link to the chat goes. */
export function unlinkSkills(userId: string, chatId: string): void {
  const skills = listSkills(userId);
  if (!skills.some(skill => skill.chatId === chatId)) return;
  commit(userId, skills.map(skill => {
    if (skill.chatId !== chatId) return skill;
    const { chatId: _gone, ...rest } = skill;
    return rest;
  }), false);
}

/** The skill as it is now, if that is still the one that was picked. */
export function skillToRun(state: UserState, start: SkillStart): SavedSkill | undefined {
  return state.savedSkills?.find(skill => skill.id === start.id && skill.version === start.version && skill.state === "on");
}

/** For a skill the assistant loads by the ID it was given. */
export function skillById(state: UserState, id: string): SavedSkill | undefined {
  return state.savedSkills?.find(skill => `${SAVED_SKILL_PREFIX}${skill.id}` === id && skill.state === "on");
}

export const runOf = ({ id, version, name }: SavedSkill): SkillRun => ({ id, version, name });

/** Keeps the skills in the order in which they were last used. */
export function noteSkillUse(userId: string, id: string, now = Date.now()): void {
  const skill = listSkills(userId).find(item => item.id === id);
  if (!skill) return;
  skill.lastUsedAt = now;
  save();
  publishSkills(userId);
}

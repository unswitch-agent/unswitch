// Skills on their way out and in: a file with one skill, the ZIP export, and the workflows of releases before skills had a text.
import { MAX_SAVED_SKILLS, MAX_SKILL_NAME, MAX_SKILL_TEXT, type ExportedSkill, isSkillId, type SavedSkill, type SkillText } from "../../shared/saved-skills.ts";
import { asRecord, isRecord } from "../../shared/record.ts";

const words = (value: unknown) => typeof value === "string" ? value.trim() : "";
const time = (value: unknown, fallback: number) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;

export const exportSkill = ({ name, text }: SkillText, now = Date.now()): ExportedSkill =>
  ({ format: "unswitch-skill", schemaVersion: 1, exportedAt: now, skill: { name, text } });

/** An older workflow had a title, a line on when to use it and a list of steps. All of that fits in one text. */
function readWorkflow(raw: unknown): SkillText | undefined {
  const from = asRecord(raw), name = words(from?.title).slice(0, MAX_SKILL_NAME);
  const steps = Array.isArray(from?.steps) ? from.steps.map(step => words(asRecord(step)?.instruction) || words(asRecord(step)?.title)).filter(Boolean) : [];
  const text = [words(from?.whenToUse), steps.map((step, index) => `${index + 1}. ${step}`).join("\n")].filter(Boolean).join("\n\n");
  return name && text ? { name, text: text.slice(0, MAX_SKILL_TEXT) } : undefined;
}

/** What a file holds, in the form of this release or the one before. Nothing else in it is read. */
export function readSkillFile(raw: unknown): SkillText | undefined {
  const from = asRecord(raw);
  if (from?.schemaVersion !== 1) return;
  if (from.format === "unswitch-learned-procedure") return readWorkflow(from.procedure);
  const skill = from.format === "unswitch-skill" ? asRecord(from.skill) : undefined;
  return skill && typeof skill.name === "string" && typeof skill.text === "string" ? { name: skill.name, text: skill.text } : undefined;
}

/** Turns the workflows of an older profile into skills. Each one waits until the person has read it in its new form. */
export function skillsFromWorkflows(learning: unknown, now = Date.now()): SavedSkill[] {
  const saved = asRecord(learning)?.procedures, latest = new Map<string, Record<string, unknown>>();
  for (const item of Array.isArray(saved) ? saved : []) {
    if (!isRecord(item) || !isSkillId(item.id) || item.status === "rejected") continue;
    if (Number(item.version) >= Number(latest.get(item.id)?.version ?? 0)) latest.set(item.id, item);
  }
  return [...latest.values()].slice(0, MAX_SAVED_SKILLS).flatMap(item => {
    const skill = readWorkflow(item), createdAt = time(item.createdAt, now);
    return skill ? [{ id: String(item.id), version: 1, ...skill, state: "review" as const, createdAt, updatedAt: time(item.updatedAt, createdAt) }] : [];
  });
}

export const skillsForArchive = (skills: readonly SavedSkill[] = []) =>
  skills.map(({ id, name, text, createdAt, updatedAt }) => ({ id, name, text, createdAt, updatedAt }));

/** One skill of a ZIP export, which waits for the person like everything else that comes from a file. */
export function skillFromArchive(raw: unknown, now: number): SavedSkill | undefined {
  const from = asRecord(raw), skill = from?.workflow === undefined ? from : readSkillFile(from.workflow);
  if (!from || !isSkillId(from.id) || typeof skill?.name !== "string" || typeof skill.text !== "string") return;
  const name = skill.name.trim(), text = skill.text.trim(), createdAt = time(from.createdAt, now);
  if (!name || !text || name.length > MAX_SKILL_NAME || text.length > MAX_SKILL_TEXT) return;
  return { id: from.id, version: 1, name, text, state: "review", createdAt, updatedAt: time(from.updatedAt, createdAt) };
}

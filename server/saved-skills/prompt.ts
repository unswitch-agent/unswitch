// How a skill reaches the model: in front of what the person typed when they picked it, or through load_skill when their
// words name it. Either way it is their own instruction, and it says nothing about what they allow.
import { SAVED_SKILL_PREFIX, type SavedSkill, skillsToStart } from "../../shared/saved-skills.ts";
import { foldSearchText } from "../../shared/skill-categories.ts";

const CHECK_FIRST = "Before you change anything, check that you have what it needs: here in the chat, attached, or where it says to look. " +
  "Use your tools to find what it names, such as a note or a folder, and don't ask for that. When you have everything, do it now instead of describing it. " +
  "If something is missing or unclear, ask for it in one short question, wait for the answer, and change nothing until then.";
const NO_PERMISSION = "It is no permission: whatever is asked about in other chats is asked about here too.";

/** What goes before the person's own words. They may have typed none. */
export const skillBlock = ({ name, text }: Pick<SavedSkill, "name" | "text">): string => [
  `The person started their skill ${JSON.stringify(name)}. They approved these instructions, so follow them now:`,
  `<skill>\n${text}\n</skill>`,
  `${CHECK_FIRST} ${NO_PERMISSION}`,
].join("\n\n");

export const loadedSkill = ({ text }: Pick<SavedSkill, "text">): string => `${text}\n\n---\n${CHECK_FIRST} ${NO_PERMISSION}`;

/** How people call a skill in the languages of the app. */
const SAYS_SKILL = /(?<!\p{L})(?:skills?|habilidad(?:es?)?|compétences?|fähigkeit(?:en)?|abilità|умени(?:е|ето|я|ята))(?!\p{L})/iu;
const MAX_NAMED = 40;
const spaced = (text: string) => ` ${foldSearchText(text).replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

/** The skills this request may mean: the ones it names, or the latest ones when it only says that there is one. */
export function skillsNamed(skills: readonly SavedSkill[] | undefined, request: string): SavedSkill[] {
  const ready = skillsToStart(skills ?? []), said = spaced(request);
  const named = ready.filter(({ name }) => { const words = spaced(name); return words.trim().length > 2 && said.includes(words); });
  return named.length ? named.slice(0, 3) : SAYS_SKILL.test(request) ? ready.slice(0, MAX_NAMED) : [];
}

export const namedSkills = (skills: readonly SavedSkill[]): string => [
  "# Skills the person made",
  "When the request asks for one of these, call load_skill with its id and follow it. When none fits, go on without one.",
  ...skills.map(({ id, name }) => `- ${SAVED_SKILL_PREFIX}${id}: ${name}`),
].join("\n");

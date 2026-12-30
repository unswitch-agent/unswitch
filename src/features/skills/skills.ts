import type { ShownSkill } from "@shared/saved-skills";
import { useApp } from "@/lib/store";

/** Shows a skill as it was just saved, without waiting for the event that tells every window. */
export function putSkill(skill: ShownSkill): void {
  useApp.setState(({ savedSkills }) => ({ savedSkills: savedSkills.some(({ id }) => id === skill.id) ? savedSkills.map(item => item.id === skill.id ? skill : item) : [skill, ...savedSkills] }));
}

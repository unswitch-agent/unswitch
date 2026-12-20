import { CONNECTION_GROUPS, isConnectionGroup, isConnectionRequirement } from "../shared/connection-requirements.ts";
import { seedConnections } from "../server/store/seed.ts";

/** Check the raw frontmatter before the runtime loader can discard an unrecognized requirement. */
export function auditSkillRequirements(requires: unknown): string[] {
  if (requires === undefined) return [];
  if (!Array.isArray(requires)) return ["requires must be an indented list or []"];
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const id of requires) {
    if (typeof id !== "string" || !isConnectionRequirement(id)) {
      issues.push(`unknown connection requirement "${id}"`);
      continue;
    }
    if (seen.has(id)) issues.push(`duplicate connection requirement "${id}"`);
    seen.add(id);
    const groups = Object.entries(CONNECTION_GROUPS)
      .filter(([, apps]) => apps.some(app => app === id))
      .map(([group]) => group);
    if (groups.length) issues.push(`use ${groups.join(" or ")} instead of pinning "${id}" in a built-in skill`);
  }
  return issues;
}

const providers = seedConnections();
const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const mailNames = providers.filter(c => CONNECTION_GROUPS.email.some(app => app === c.app)).map(c => c.name);
const mailChoice = `(?:${[...mailNames, "Microsoft 365"].map(normalize).join("|")})`;
const limitedMailChoice = new RegExp(` ${mailChoice} (?:or|ou|или|and on) ${mailChoice} `, "u");

/** Provider names for generic skills come from the live picker and search index, including in translations. */
export function auditSkillConnectionCopy(skill: string, requires: unknown, copy: string): string[] {
  const issues: string[] = [];
  if (/\bbuild-connector\b/i.test(copy)) issues.push("unknown build-connector tool, direct users to Connections");
  const text = ` ${normalize(copy)} `;
  // Setup instructions in the product guide describe provider-specific authentication choices.
  if (skill !== "unswitch-guide" && limitedMailChoice.test(text)) {
    issues.push("use the selected mailbox instead of limiting the choice of email providers");
  }
  if (!Array.isArray(requires)) return issues;
  for (const { app, name } of providers) {
    if (!requires.some(group => isConnectionGroup(group) && CONNECTION_GROUPS[group].some(id => id === app))) continue;
    if (text.includes(` ${normalize(app)} `) || text.includes(` ${normalize(name)} `)) {
      issues.push(`keep the connection generic, remove "${name}" from the skill copy or tags`);
    }
  }
  return issues;
}

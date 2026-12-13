#!/usr/bin/env -S npx tsx
/**
 * Scaffolds a new declarative, zero-code skill and a starter overlay for each translation.
 *
 * Usage:
 *   npm run new-skill -- release-notes           Creates skills/release-notes/
 *   npm run new-skill -- release-notes --user    Creates <DATA_DIR>/skills/release-notes/
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "../server/env.ts";
import { BRAND, SUPPORTED_LOCALES, type Locale } from "../shared/brand.ts";
import { labelsForLocale } from "../shared/messages.ts";
import { parseFrontmatter } from "../server/core/frontmatter.ts";
import { USER_SKILLS_DIR } from "../server/core/skills.ts";

function usage(): void {
  console.log(`Usage: npm run new-skill -- <skill-id> [--user]

Scaffolds a zero-code Markdown skill with frontmatter and starter locale overlays.

Arguments:
  <skill-id>   Lowercase slug (letters, digits, hyphens, e.g. release-notes)
  --user       Create in your personal <DATA_DIR>/skills/ folder instead of repo skills/`);
}

const args = process.argv.slice(2);
if (!args.length || args.includes("-h") || args.includes("--help")) {
  usage();
  process.exit(0);
}

const isUser = args.includes("--user");
const rawId = args.find((a) => !a.startsWith("-")) ?? "";
const id = rawId.trim().toLowerCase();

if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
  console.error(`Invalid skill id "${rawId}". Use lowercase letters, digits, hyphens, or underscores (e.g. release-notes).`);
  process.exit(2);
}

const baseDir = isUser ? USER_SKILLS_DIR() : join(process.cwd(), "skills");
const targetDir = join(baseDir, id);

if (existsSync(targetDir)) {
  console.error(`Skill folder already exists: ${targetDir}`);
  process.exit(1);
}

const title = id
  .split(/[-_]+/)
  .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
  .join(" ");

const skillMd = `---
id: ${id}
name: ${title}
description: One-line summary of what ${title} helps the user do.
category: general
tags:
  - ${id}
version: 1.0.0
publisher: ${isUser ? "local" : "unswitch"}
requires: []
about: >
  Plain-language overview shown in the skill's details dialog explaining
  how this skill works and when to use it.
does:
  - First concrete step this skill performs
  - Second concrete step this skill performs
examples:
  - Example prompt the user can click to start a chat
---
When the user asks for help with ${title.toLowerCase()}:

1. Gather only the context needed from the user's message or enabled connections.
2. Keep the output clear, concise, and easy to review.
3. Ask before taking any action that sends, shares, or modifies external data.
`;

const ptBrJson = {
  description: `Resumo em uma linha do que ${title} faz.`,
  about: "Descrição em linguagem simples exibida nos detalhes desta habilidade.",
  does: ["Primeiro passo concreto desta habilidade", "Segundo passo concreto desta habilidade"],
  examples: ["Exemplo de pedido para iniciar uma conversa"],
};
const templates: Partial<Record<Locale, typeof ptBrJson>> = { "pt-BR": ptBrJson };

mkdirSync(join(targetDir, "locales"), { recursive: true });
writeFileSync(join(targetDir, "SKILL.md"), skillMd, "utf8");

console.log(`Created skill at ${targetDir}:`);
console.log(`  - ${join(targetDir, "SKILL.md")}`);
const { name, description, tags, about, does, examples } = parseFrontmatter(skillMd).data;
for (const { code } of SUPPORTED_LOCALES) {
  if (code === BRAND.defaultLocale) continue;
  const overlay = { name, description, category: labelsForLocale(code)["category.general"], tags, about, does, examples, ...templates[code] };
  const file = join(targetDir, "locales", `${code}.json`);
  writeFileSync(file, `${JSON.stringify(overlay, null, 2)}\n`, "utf8");
  console.log(`  - ${file} (translate the starter text)`);
}

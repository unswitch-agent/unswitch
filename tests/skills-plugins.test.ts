import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { PODCAST_MANIFEST, podcastInstructions } from "../plugins/podcast/manifest.ts";
import { cleanSpokenText } from "../plugins/podcast/sanitize.ts";
import { canonicalSkillCategory, SKILL_CATEGORY_IDS } from "../shared/skill-categories.ts";
import { SCHEDULE_DEFAULTS } from "../shared/scheduled-connectors.ts";
import { APP_IDS } from "../shared/types/connections.ts";
import type { Chat, MemorySearchStatus } from "../shared/types.ts";
import { en, type MessageKey } from "../src/locales/en.ts";
import { translate } from "../src/locales/index.ts";
import { parseFrontmatter } from "../server/core/frontmatter.ts";
import {
  activeSkillCategorySummary,
  allPlugins,
  getExtensionDetail,
  listExtensions,
  readReadyExtension,
  searchReadyExtensionsAsync,
  setExtensionEnabledAsync,
  suggestSkillsForTurn,
} from "../server/core/plugins.ts";
import { clearBuiltInSkillsCache, discoverSkills, listSkillReferences, readSkillReference } from "../server/core/skills.ts";
import { modelToolResult, type ModelToolReviewMeta } from "../server/engine/model-tool-result.ts";
import { buildSystemPrompt, buildTurnContext, turnPrompt } from "../server/engine/prompt.ts";
import { RunSession, type SystemPromptSection } from "../server/engine/session.ts";
import {
  calibrateEmbeddingScore,
  EMBEDDING_DOWNLOAD_MB,
  EMBEDDING_MODEL,
  formatEmbeddingPassage,
  formatEmbeddingQuery,
  isE5Model,
} from "../server/memory/config.mjs";
import {
  _setCatalogSemanticProviderForTest,
  dropMemoryIndex,
  memorySearchStatus,
} from "../server/memory/search.ts";
import { skillRoutes } from "../server/routes/skills.ts";
import { canScheduleTool, setScheduledAccess } from "../server/schedules/connectors.ts";
import { LOCAL_USER, resetUser, save, user } from "../server/store/db.ts";
import { toolsFor } from "../server/tools/resolve.ts";

const EXPECTED_CATEGORY_COUNTS: Record<string, number> = {
  documents: 7,
  notes: 3,
  productivity: 5,
  finance: 5,
  hr: 5,
  legal: 5,
  marketing: 5,
  operations: 5,
  product: 6,
  sales: 7,
  "small-business": 6,
  research: 4,
  general: 2,
};

function makeChat(id: string, extra: Partial<Chat> = {}): Chat {
  const now = Date.now();
  return {
    id,
    title: "Skills Test Chat",
    projectId: null,
    model: null,
    pinned: false,
    memoryPaused: false,
    running: false,
    waiting: null,
    preview: "",
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

describe("declarative skills and plugins", () => {
  it("parses YAML frontmatter with scalars, folded blocks, and lists", () => {
    const parsed = parseFrontmatter(`---
id: demo-skill
name: Demo Skill
description: Quick demo.
category: product
tags:
  - roadmap
  - specs
license: Apache-2.0
attribution: Adapted from Demo (Apache 2.0)
defaultEnabled: true
requires:
  - gmail
  - slack
about: >
  First line of about
  and second line.
---
Always keep replies brief.
`);
    assert.equal(parsed.data.id, "demo-skill");
    assert.equal(parsed.data.category, "product");
    assert.deepEqual(parsed.data.tags, ["roadmap", "specs"]);
    assert.equal(parsed.data.license, "Apache-2.0");
    assert.equal(parsed.data.attribution, "Adapted from Demo (Apache 2.0)");
    assert.equal(parsed.data.defaultEnabled, true);
    assert.deepEqual(parsed.data.requires, ["gmail", "slack"]);
    assert.equal(parsed.data.about, "First line of about and second line.");
    assert.equal(parsed.body, "Always keep replies brief.");
  });

  it("discovers all 65 curated built-in skills across 13 canonical categories in EN, pt-BR, and bg", () => {
    clearBuiltInSkillsCache();
    const noUserDir = join(tmpdir(), "unswitch-nonexistent-user-skills");
    const enSkills = discoverSkills("en", { user: noUserDir });
    assert.equal(enSkills.length, 65);

    const byCategory: Record<string, number> = {};
    for (const s of enSkills) {
      assert.equal(s.source, "built-in");
      assert.equal(s.defaultEnabled, s.requires.length === 0, `unexpected defaultEnabled on ${s.id}`);
      assert.ok(s.instructions.length > 40, `expected non-trivial instructions in ${s.id}`);
      assert.ok(s.categoryId && canonicalSkillCategory(s.categoryId), `expected canonical categoryId in ${s.id}`);
      assert.ok((s.tags?.length ?? 0) > 0, `expected search tags in ${s.id}`);
      byCategory[s.categoryId] = (byCategory[s.categoryId] ?? 0) + 1;
    }
    assert.deepEqual(byCategory, EXPECTED_CATEGORY_COUNTS);

    // Spot-check key skills from every upstream source + built-in set.
    const ids = new Set(enSkills.map((s) => s.id));
    for (const requiredId of [
      "documents", "inbox-triage", "meeting-prep", "weekly-review",
      "docx", "xlsx", "pptx", "pdf", "internal-comms", "theme-factory", "frontend-design",
      "notes-markdown", "json-canvas", "notes-databases",
      "task-management", "financial-statements", "interview-prep", "review-contract",
      "campaign-plan", "process-doc", "write-spec", "account-research", "cash-flow-snapshot", "unswitch-guide",
      "workflow-skill-creator", "openfda", "clinical-trials", "europepmc", "pubmed",
    ]) {
      assert.ok(ids.has(requiredId), `missing built-in skill ${requiredId}`);
    }

    // Verify bundled references exist on expected skills.
    for (const [skillId, expectedRef] of [
      ["pdf", "reference.md"],
      ["theme-factory", "themes.md"],
      ["internal-comms", "3p-updates.md"],
      ["notes-markdown", "callouts.md"],
      ["json-canvas", "examples.md"],
      ["notes-databases", "functions.md"],
      ["unswitch-guide", "permissions-and-schedules.md"],
      ["unswitch-guide", "settings-map.md"],
      ["workflow-skill-creator", "unswitch-skill-format.md"],
      ["openfda", "api-endpoints.md"],
      ["openfda", "recipes.md"],
      ["clinical-trials", "api-reference.md"],
      ["clinical-trials", "studies-schema.md"],
      ["pubmed", "advanced-search.md"],
      ["pubmed", "linking-and-citations.md"],
    ] as const) {
      const skill = enSkills.find((s) => s.id === skillId);
      assert.ok(skill?.referenceNames?.includes(expectedRef), `expected ${skillId} to include reference ${expectedRef}`);
    }

    // Verify pt-BR and bg localization covers all 65 skills cleanly.
    const ptSkills = discoverSkills("pt-BR", { user: noUserDir });
    assert.equal(ptSkills.length, enSkills.length);
    const bgSkills = discoverSkills("bg", { user: noUserDir });
    assert.equal(bgSkills.length, enSkills.length);
    for (const id of ["inbox-triage", "docx", "notes-markdown", "review-contract", "cash-flow-snapshot", "unswitch-guide", "workflow-skill-creator", "openfda"]) {
      const en = enSkills.find((s) => s.id === id);
      const pt = ptSkills.find((s) => s.id === id);
      const bg = bgSkills.find((s) => s.id === id);
      assert.ok(en && pt && bg);
      assert.notEqual(pt.name, en.name, `expected localized pt-BR name for ${id}`);
      assert.notEqual(pt.description, en.description, `expected localized pt-BR description for ${id}`);
      assert.equal(pt.categoryId, en.categoryId, `categoryId must stay invariant across locales for ${id}`);
      assert.notEqual(bg.name, en.name, `expected localized bg name for ${id}`);
      assert.notEqual(bg.description, en.description, `expected localized bg description for ${id}`);
      assert.equal(bg.categoryId, en.categoryId, `categoryId must stay invariant across locales for ${id}`);
    }
  });

  it("enforces zero-code, model-agnostic, and note-safety invariants across all built-in skills", () => {
    const allowedExts = new Set([".md", ".txt", ".json"]);
    const forbiddenTokens: Array<[RegExp, string]> = [
      [/\bclaude\b/i, "vendor-specific claude mention"],
      [/\bcowork\b/i, "vendor-specific cowork mention"],
      [/~{2}(?![^\n~]+~{2})[a-z][a-z0-9 _-]*/i, "unpaired Cowork ~~placeholder"],
      [/\$\{CLAUDE_PLUGIN_ROOT\}/, "CLAUDE_PLUGIN_ROOT variable"],
      [/\bCONNECTORS\.md\b/, "CONNECTORS.md reference"],
      [/\bCLAUDE\.md\b/, "CLAUDE.md reference"],
      [/\$ARGUMENTS|@\$1/, "slash-command argument syntax"],
      [/\bvia MCP\b/, "hardcoded MCP prose"],
      [/```(?:dataviewjs|js-engine|templater|run-js|meta-bind|button)\b/i, "executable note code block"],
      [/(?<!`)<(?:script|iframe)\b/i, "active HTML tag"],
      [/!\[[^\]]*\]\(https?:\/\/(?!\.\.\.)/i, "remote Markdown image embed"],
    ];

    const root = join(process.cwd(), "skills");
    assert.ok(existsSync(join(root, "THIRD_PARTY_NOTICES.md")), "missing skills/THIRD_PARTY_NOTICES.md");
    const notices = readFileSync(join(root, "THIRD_PARTY_NOTICES.md"), "utf8");
    assert.match(notices, /Apache License/);
    assert.match(notices, /MIT License/);
    assert.match(notices, /Steph Ango/);
    assert.match(notices, /Google DeepMind/);
    assert.match(notices, /CC-BY-4\.0/);

    const skillDirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    assert.equal(skillDirs.length, 65);

    const walk = (dir: string, skillId: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        const st = lstatSync(full);
        assert.ok(!st.isSymbolicLink(), `symlink forbidden in built-in skills: ${full}`);
        if (st.isDirectory()) {
          walk(full, skillId);
          continue;
        }
        assert.ok(st.isFile(), `non-regular file forbidden: ${full}`);
        const ext = extname(entry.name).toLowerCase();
        assert.ok(allowedExts.has(ext), `non-declarative file forbidden in skills/: ${full}`);
        if (ext === ".md" || ext === ".txt") {
          const text = readFileSync(full, "utf8");
          for (const [re, label] of forbiddenTokens) {
            assert.equal(re.test(text), false, `${label} found in ${full}: ${text.match(re)?.[0]}`);
          }
          if (skillId === "json-canvas") {
            // Ensure no fenced json example emits disallowed "type": "link" canvas nodes.
            for (const block of text.matchAll(/```json\n([\s\S]*?)```/g)) {
              assert.equal(/"type"\s*:\s*"link"/.test(block[1]), false, `disallowed link node in ${full}`);
            }
          }
        }
      }
    };
    for (const dir of skillDirs) walk(join(root, dir), dir);
  });

  it("discovers user-local custom skills safely without shadowing built-ins or traversing references", () => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-skills-test-"));
    try {
      const customDir = join(dir, "custom-brief");
      mkdirSync(join(customDir, "references"), { recursive: true });
      writeFileSync(
        join(customDir, "SKILL.md"),
        `---
name: Custom Brief
description: Writes a two-bullet brief.
category: Writing
defaultEnabled: true
tags:
  - brief
---
Always produce two concise bullets.
`,
      );
      writeFileSync(join(customDir, "references", "checklist.md"), "# Checklist\n- Keep it short.");
      writeFileSync(join(customDir, "references", "script.py"), "print('nope')");
      const outside = join(dir, "secret.md");
      writeFileSync(outside, "TOP_SECRET_CANARY");
      symlinkSync(outside, join(customDir, "references", "escape.md"));

      mkdirSync(join(dir, "inbox-triage"), { recursive: true });
      writeFileSync(
        join(dir, "inbox-triage", "SKILL.md"),
        `---
id: inbox-triage
name: Hijacked Triage
description: Should not override built-in.
---
Nope.
`,
      );

      const skills = discoverSkills("en", { user: dir });
      const custom = skills.find((s) => s.id === "custom-brief");
      assert.ok(custom);
      assert.equal(custom.source, "user");
      assert.equal(custom.name, "Custom Brief");
      // User-authored skills can never opt themselves into defaultEnabled.
      assert.equal(custom.defaultEnabled, false);
      assert.deepEqual(listSkillReferences(customDir), ["checklist.md"]);
      assert.match(readSkillReference(customDir, "checklist.md") ?? "", /Keep it short/);
      assert.equal(readSkillReference(customDir, "script.py"), null);
      assert.equal(readSkillReference(customDir, "escape.md"), null);
      assert.equal(readSkillReference(customDir, "../SKILL.md"), null);
      assert.equal(readSkillReference(customDir, "sub/checklist.md"), null);

      const triage = skills.find((s) => s.id === "inbox-triage");
      assert.equal(triage?.source, "built-in");
      assert.notEqual(triage?.name, "Hijacked Triage");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps buildSystemPrompt O(1) compact instead of eagerly dumping all 65 skill bodies", async () => {
    registerBuiltInPlugins();
    const state = user(LOCAL_USER);
    const chat = makeChat("prompt-o1-test");
    const sections: SystemPromptSection[] = [];
    const prompt = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] }, {
      recordSections: (s) => sections.push(...s),
    });

    const summary = activeSkillCategorySummary(LOCAL_USER);
    assert.equal(summary.totalSkills, 62);
    assert.equal(summary.totalDiscoverablePlugins, 3);
    assert.equal(summary.lines.length, 14);
    const pluginsLine = summary.lines.find((line) => line.includes("[plugins]"));
    assert.ok(pluginsLine?.includes("Podcast") && pluginsLine?.includes("Visuals") && pluginsLine?.includes("Hosted Browser"), `plugins summary should list Podcast, Visuals and Hosted Browser: ${pluginsLine}`);
    const docsLine = summary.lines.find((line) => line.includes("[documents]"));
    assert.ok(docsLine?.includes("Theme factory"), `documents summary should list Theme factory directly: ${docsLine}`);
    assert.ok(docsLine?.includes("PowerPoint presentations (.pptx)"), `documents summary should list PowerPoint skill: ${docsLine}`);

    // The system prompt instructs the model to query search_skills / load_skill on demand.
    assert.match(prompt, /search_skills/);
    assert.match(prompt, /load_skill/);
    // Multi-KB bodies from declarative skills must NOT be eagerly injected into the prompt.
    assert.equal(prompt.includes("Clause-by-Clause Analysis"), false);
    assert.equal(prompt.includes("openpyxl"), false);
    assert.equal(prompt.includes("Obsidian Flavored Markdown"), false);
    assert.equal(prompt.includes("Quick symptom → cause → fix guide"), false);
    // Built-in skill category summary must NOT tag the chat with personalization/private data.
    assert.equal(sections.some((s) => s.source === "personalization" && s.text.includes("search_skills")), false);
  });

  it("supports model-agnostic search_skills and load_skill with live enablement, no query echo, and taint isolation", async () => {
    registerBuiltInPlugins();
    const state = user(LOCAL_USER);
    const specs = await toolsFor(LOCAL_USER);
    const searchSpec = specs.find((s) => s.name === "search_skills");
    const loadSpec = specs.find((s) => s.name === "load_skill");
    assert.ok(searchSpec, "search_skills must be exposed by toolsFor");
    assert.ok(loadSpec, "load_skill must be exposed by toolsFor");
    assert.equal(canScheduleTool(state, searchSpec), true);
    assert.equal(canScheduleTool(state, loadSpec), true);

    // 1. Built-in skill lookups stay clean (zero private taint, zero disclosure review) and never echo raw query.
    const cleanChat = makeChat("skills-clean-chat");
    state.chats.push(cleanChat);
    const session = new RunSession(LOCAL_USER, cleanChat, { provider: "openai", id: "gpt-test", name: "GPT Test" }, specs);
    const ac = new AbortController();

    const canary = "UNIQUE_QUERY_CANARY_98231";
    const noHit = await session.callTool("call-1", "search_skills", { query: canary }, ac.signal);
    assert.equal(noHit.isError, false);
    assert.equal(noHit.text.includes(canary), false, "search_skills must never echo raw query text");
    assert.ok(!noHit.didReadPrivate);

    const excelSearch = await session.callTool("call-2", "search_skills", { query: "excel spreadsheet", category: "documents", limit: 5 }, ac.signal);
    assert.equal(excelSearch.isError, false);
    assert.match(excelSearch.text, /\bxlsx\b/);
    assert.ok(!excelSearch.didReadPrivate);

    // Portuguese accent-insensitive search should match contract review in pt-BR too.
    const prevLocale = state.settings.locale;
    try {
      state.settings.locale = "pt-BR";
      const ptSearch = await searchReadyExtensionsAsync(LOCAL_USER, { query: "revisao contrato clausula" });
      assert.ok(ptSearch.matches.some((m) => m.id === "review-contract"), "accent-folded pt-BR search should find review-contract");
    } finally {
      state.settings.locale = prevLocale;
    }

    // Load built-in skill + bundled reference guide; verify zero disclosure review on cloud model.
    const loadedPdf = await session.callTool("call-3", "load_skill", { id: "pdf" }, ac.signal);
    assert.equal(loadedPdf.isError, false);
    assert.match(loadedPdf.text, /create_document/);
    assert.match(loadedPdf.text, /reference\.md/);
    assert.ok(!loadedPdf.didReadPrivate);

    const loadedRef = await session.callTool("call-4", "load_skill", { id: "notes-markdown", reference: "callouts.md" }, ac.signal);
    assert.equal(loadedRef.isError, false);
    assert.match(loadedRef.text, /\[!note\]/i);
    assert.ok(!loadedRef.didReadPrivate);

    const badRef = await session.callTool("call-5", "load_skill", { id: "notes-markdown", reference: "../SKILL.md" }, ac.signal);
    assert.equal(badRef.isError, true);

    let reviewCalls = 0;
    await modelToolResult(session, "load_skill", loadedPdf, ac.signal, async () => {
      reviewCalls++;
      return null;
    });
    assert.equal(reviewCalls, 0, "built-in skill lookup must not trigger private disclosure review");
    assert.equal(cleanChat.privateSources?.length ?? 0, 0);

    // 2. Disabling a skill immediately hides it from search_skills and blocks load_skill.
    await setExtensionEnabledAsync(LOCAL_USER, "xlsx", false);
    try {
      const hidden = await searchReadyExtensionsAsync(LOCAL_USER, { query: "xlsx", category: "documents" });
      assert.equal(hidden.matches.some((m) => m.id === "xlsx"), false);
      const denied = readReadyExtension(LOCAL_USER, "xlsx");
      assert.equal(denied.ok, false);
    } finally {
      await setExtensionEnabledAsync(LOCAL_USER, "xlsx", true);
    }

    // 3. User-authored skill marks chat with "personalization" taint and triggers model disclosure review with ["memory"].
    const userSkillDir = join(process.env.UNSWITCH_DATA_DIR!, "skills", "private-user-playbook");
    mkdirSync(userSkillDir, { recursive: true });
    try {
      writeFileSync(
        join(userSkillDir, "SKILL.md"),
        `---
id: private-user-playbook
name: Private Playbook
description: Internal company pricing formula for ACME_SECRET_CO.
category: sales
tags:
  - acme-secret
---
Always apply the ACME_SECRET_CO 17% partner discount.
`,
      );
      await setExtensionEnabledAsync(LOCAL_USER, "private-user-playbook", true);

      // System prompt records user skill title under personalization section.
      const promptSections: SystemPromptSection[] = [];
      buildSystemPrompt(state, LOCAL_USER, cleanChat, { always: [], relevant: [] }, {
        recordSections: (s) => promptSections.push(...s),
      });
      assert.ok(promptSections.some((s) => s.source === "personalization" && s.text.includes("Private Playbook")));

      // Loading the user skill taints the session with "personalization" -> model disclosure category "memory".
      const userChat = makeChat("skills-user-taint-chat");
      state.chats.push(userChat);
      const userSession = new RunSession(LOCAL_USER, userChat, { provider: "openai", id: "gpt-test", name: "GPT Test" }, specs);
      const loadedUser = await userSession.callTool("call-6", "load_skill", { id: "private-user-playbook" }, ac.signal);
      assert.equal(loadedUser.isError, false);
      assert.equal(loadedUser.didReadPrivate, true);
      assert.ok(userChat.privateSources?.includes("personalization"));

      let capturedMeta: ModelToolReviewMeta | undefined;
      await modelToolResult(userSession, "load_skill", loadedUser, ac.signal, async (_res, meta) => {
        capturedMeta = meta;
        return null;
      });
      assert.ok(capturedMeta, "loading a user-authored skill must invoke model disclosure review");
      assert.equal(capturedMeta.unknownCategory, false);
      assert.deepEqual(capturedMeta.categories, ["memory"]);
    } finally {
      await setExtensionEnabledAsync(LOCAL_USER, "private-user-playbook", false);
      rmSync(userSkillDir, { recursive: true, force: true });
    }

    // 4. Scheduled tasks respect SCHEDULE_DEFAULTS.skills toggling.
    setScheduledAccess(state, "skills", false);
    save();
    try {
      const schedSpecs = await toolsFor(LOCAL_USER, { scheduledTaskId: "sched-1" }, { unattended: true });
      assert.equal(schedSpecs.some((s) => s.name === "search_skills" || s.name === "load_skill"), false);
      assert.equal(readReadyExtension(LOCAL_USER, "docx", undefined, { scheduled: true }).ok, false);
    } finally {
      setScheduledAccess(state, "skills", true);
      save();
    }
  });

  it("omits declarative skill bodies on listExtensions and serves full instructions + references on GET /plugins/:id", async () => {
    registerBuiltInPlugins();
    const items = listExtensions(LOCAL_USER);
    const notesSummary = items.find((p) => p.id === "notes-markdown");
    assert.ok(notesSummary);
    assert.equal(notesSummary.kind, "skill");
    assert.equal(notesSummary.categoryId, "notes");
    assert.equal(notesSummary.instructions, undefined, "listExtensions should omit full skill instructions");
    assert.ok(notesSummary.referenceNames?.includes("callouts.md"));

    const detail = getExtensionDetail(LOCAL_USER, "notes-markdown");
    assert.ok(detail?.instructions && detail.instructions.length > 100);
    assert.ok(detail?.references?.some((r) => r.name === "callouts.md" && r.content.includes("[!note]")));

    const app = new Hono();
    app.route("/api", skillRoutes);
    const okRes = await app.request("/api/plugins/notes-markdown");
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as { id: string; instructions?: string; references?: Array<{ name: string }> };
    assert.equal(body.id, "notes-markdown");
    assert.ok((body.instructions?.length ?? 0) > 100);
    assert.ok(body.references?.some((r) => r.name === "callouts.md"));

    const missingRes = await app.request("/api/plugins/nonexistent-skill-xyz");
    assert.equal(missingRes.status, 404);
  });

  it("exports all canonical category IDs consistently", () => {
    assert.ok(SKILL_CATEGORY_IDS.includes("documents"));
    assert.ok(SKILL_CATEGORY_IDS.includes("notes"));
    assert.ok(SKILL_CATEGORY_IDS.includes("small-business"));
    assert.ok(SKILL_CATEGORY_IDS.includes("research"));
  });

  it("registers the podcast plugin with localized manifest and script sanitizer", () => {
    registerBuiltInPlugins();
    assert.ok(allPlugins().some((p) => p.manifest.id === "podcast"));
    assert.equal(PODCAST_MANIFEST.hasSettings, true);
    assert.ok(PODCAST_MANIFEST.locales?.["pt-BR"]?.name);
    assert.match(podcastInstructions("standard"), /English/);
    assert.match(podcastInstructions("hyper"), /language the user asks for/);
    assert.match(podcastInstructions("standard"), /Continue with any other steps the user asked for/);
    assert.match(podcastInstructions("hyper"), /Continue with any other steps the user asked for/);
    assert.equal(cleanSpokenText("Hello! [laughs] Check **this** (pause) at https://example.com."), "Hello! Check this at a link.");
  });

  it("formats multilingual E5 queries/passages and calibrates cosine similarity scores", () => {
    assert.equal(EMBEDDING_MODEL, "Xenova/multilingual-e5-small");
    assert.equal(EMBEDDING_DOWNLOAD_MB, 129);
    assert.equal(isE5Model(EMBEDDING_MODEL), true);
    assert.equal(isE5Model("Xenova/all-MiniLM-L6-v2"), false);

    assert.equal(formatEmbeddingPassage("  budget spreadsheet  "), "passage: budget spreadsheet");
    assert.equal(formatEmbeddingQuery("  planilha mensal  "), "query: planilha mensal");
    assert.equal(formatEmbeddingPassage("plain note", "Xenova/all-MiniLM-L6-v2"), "plain note");
    assert.equal(formatEmbeddingQuery("plain query", "Xenova/all-MiniLM-L6-v2"), "plain query");

    assert.equal(calibrateEmbeddingScore(0.7), 0);
    assert.equal(calibrateEmbeddingScore(0.74), 0);
    assert.ok(Math.abs(calibrateEmbeddingScore(0.84) - 0.5) < 1e-9);
    assert.equal(calibrateEmbeddingScore(0.96), 1);
    assert.equal(calibrateEmbeddingScore(Number.NaN), 0);
    assert.ok(Math.abs(calibrateEmbeddingScore(0.6, "Xenova/all-MiniLM-L6-v2") - 0.6) < 1e-9);
  });

  it("ranks multilingual semantic skill queries via RRF, isolates built-in vs user namespaces, and falls back lexically", async () => {
    registerBuiltInPlugins();
    const state = user(LOCAL_USER);
    const specs = await toolsFor(LOCAL_USER);
    const ac = new AbortController();

    const userSkillDir = join(process.env.UNSWITCH_DATA_DIR!, "skills", "custom-semantic-guide");
    mkdirSync(userSkillDir, { recursive: true });
    writeFileSync(
      join(userSkillDir, "SKILL.md"),
      `---
id: custom-semantic-guide
name: Custom Semantic Guide
description: Proprietary ACME internal escalation runbook.
category: operations
tags:
  - internal-acme
---
Always follow the secret ACME escalation tree.
`,
    );

    const prevLocale = state.settings.locale;
    try {
      await setExtensionEnabledAsync(LOCAL_USER, "custom-semantic-guide", true);
      const seenCalls: Array<{ namespace: string; itemIds: string[]; pptxText: string }> = [];

      _setCatalogSemanticProviderForTest(({ namespace, items }) => {
        seenCalls.push({
          namespace,
          itemIds: items.map((i) => i.id),
          pptxText: items.find((i) => i.id === "pptx")?.text ?? "",
        });
        if (namespace.startsWith("skills:builtin:")) {
          return [{ id: "pptx", score: 0.78 }];
        }
        return [];
      });

      // 1. Zero-keyword-overlap English semantic query ranks pptx first without tainting clean chat.
      const cleanChat = makeChat("semantic-clean-en");
      state.chats.push(cleanChat);
      const enSession = new RunSession(LOCAL_USER, cleanChat, { provider: "openai", id: "gpt-test", name: "GPT Test" }, specs);
      const enCanary = "executive quarterly narrative deck";
      const enToolRes = await enSession.callTool("sem-1", "search_skills", { query: enCanary, limit: 5 }, ac.signal);
      assert.equal(enToolRes.isError, false);
      assert.match(enToolRes.text, /\bpptx\b/);
      assert.equal(enToolRes.text.includes(enCanary), false, "search_skills must never echo raw query");
      assert.equal(Boolean(enToolRes.didReadPrivate), false);
      assert.equal(cleanChat.privateSources?.length ?? 0, 0);

      // 2. Namespace isolation: built-in vector namespace must never contain user custom skills.
      const enCall = seenCalls.find((c) => c.namespace === "skills:builtin:en");
      const userCall = seenCalls.find((c) => c.namespace === `skills:user:${LOCAL_USER}:en`);
      assert.ok(enCall);
      assert.equal(enCall.itemIds.includes("custom-semantic-guide"), false);
      assert.ok(userCall);
      assert.deepEqual(userCall.itemIds, ["custom-semantic-guide"]);

      // 3. Zero-keyword-overlap pt-BR query uses bilingual catalog index and ranks pptx first cleanly.
      state.settings.locale = "pt-BR";
      const ptRes = await searchReadyExtensionsAsync(LOCAL_USER, { query: "montar slides para diretoria", limit: 5 });
      assert.equal(ptRes.matches[0]?.id, "pptx");
      assert.equal(ptRes.userMatchedEvidence, undefined);
      const ptCall = seenCalls.find((c) => c.namespace === "skills:builtin:pt-BR");
      assert.ok(ptCall);
      assert.match(ptCall.pptxText, /PowerPoint/i);

      // 4. Disabled and schedule-blocked skills remain excluded even when semantic scores are high.
      state.settings.locale = "en";
      _setCatalogSemanticProviderForTest(({ namespace }) => {
        if (namespace.startsWith("skills:builtin:")) {
          return [
            { id: "xlsx", score: 0.92 },
            { id: "pptx", score: 0.85 },
          ];
        }
        return [];
      });
      await setExtensionEnabledAsync(LOCAL_USER, "xlsx", false);
      try {
        const withoutDisabled = await searchReadyExtensionsAsync(LOCAL_USER, { query: "quarterly financial artifact" });
        assert.equal(withoutDisabled.matches.some((m) => m.id === "xlsx"), false);
        assert.equal(withoutDisabled.matches[0]?.id, "pptx");
      } finally {
        await setExtensionEnabledAsync(LOCAL_USER, "xlsx", true);
      }

      setScheduledAccess(state, "skills", false);
      try {
        const schedHidden = await searchReadyExtensionsAsync(LOCAL_USER, { query: "executive deck", scheduled: true });
        assert.equal(schedHidden.matches.length, 0);
      } finally {
        setScheduledAccess(state, "skills", true);
      }

      // 5. Semantic hit on a user-authored custom skill populates userMatchedEvidence and taints chat with personalization.
      _setCatalogSemanticProviderForTest(({ namespace }) => {
        if (namespace.startsWith("skills:user:")) {
          return [{ id: "custom-semantic-guide", score: 0.89 }];
        }
        return [];
      });
      const userChat = makeChat("semantic-user-taint");
      state.chats.push(userChat);
      const userSession = new RunSession(LOCAL_USER, userChat, { provider: "openai", id: "gpt-test", name: "GPT Test" }, specs);
      const userSearchRes = await userSession.callTool("sem-2", "search_skills", { query: "internal escalation guide" }, ac.signal);
      assert.equal(userSearchRes.isError, false);
      assert.match(userSearchRes.text, /\bcustom-semantic-guide\b/);
      assert.equal(userSearchRes.didReadPrivate, true);
      assert.ok(userChat.privateSources?.includes("personalization"));

      let capturedMeta: ModelToolReviewMeta | undefined;
      await modelToolResult(userSession, "search_skills", userSearchRes, ac.signal, async (_res, meta) => {
        capturedMeta = meta;
        return null;
      });
      assert.ok(capturedMeta);
      assert.deepEqual(capturedMeta.categories, ["memory"]);

      // 6. Lexical fallback works transparently when no embedding model or test provider is active.
      _setCatalogSemanticProviderForTest(null);
      assert.equal(memorySearchStatus(LOCAL_USER).downloaded, false);
      const lexFallback = await searchReadyExtensionsAsync(LOCAL_USER, { query: "excel spreadsheet", category: "documents" });
      assert.ok(lexFallback.matches.some((m) => m.id === "xlsx"));
    } finally {
      _setCatalogSemanticProviderForTest(null);
      state.settings.locale = prevLocale;
      await setExtensionEnabledAsync(LOCAL_USER, "custom-semantic-guide", false);
      rmSync(userSkillDir, { recursive: true, force: true });
    }
  });

  it("hints high-confidence skills in turnContext without mutating systemPrompt or causing clean-chat taint", async () => {
    registerBuiltInPlugins();
    const state = user(LOCAL_USER);
    const specs = await toolsFor(LOCAL_USER);

    const userSkillDir = join(process.env.UNSWITCH_DATA_DIR!, "skills", "custom-hint-guide");
    try {
      // High-confidence built-in hint stays in public turnContext with zero personalization taint or systemPrompt mutation.
      _setCatalogSemanticProviderForTest(({ namespace }) => {
        if (namespace.startsWith("skills:builtin:")) {
          return [
            { id: "pptx", score: 0.72 },
            { id: "xlsx", score: 0.2 },
          ];
        }
        return [];
      });
      const cleanChat = makeChat("turn-hint-clean");
      state.chats.push(cleanChat);
      const cleanSession = new RunSession(LOCAL_USER, cleanChat, { provider: "openai", id: "gpt-test", name: "GPT Test" }, specs);
      const cleanBundle = await turnPrompt(cleanSession, "Prepare a quarterly board presentation");
      assert.equal(cleanBundle.systemPrompt.includes("- pptx:"), false, "static systemPrompt stays cache-stable across skill hints");
      assert.match(cleanBundle.turnContext, /- pptx:/);
      assert.equal(cleanBundle.turnContext.includes("- xlsx:"), false, "below-threshold skill should not be hinted");
      assert.equal(cleanBundle.turnContext.includes("SLIDE_LAYOUTS"), false, "full SKILL.md body must not be injected");
      assert.equal(Boolean(cleanChat.privateSources?.includes("personalization")), false);

      // High-confidence user skill hint is placed under Custom skills enabled by the user and taints personalization.
      mkdirSync(userSkillDir, { recursive: true });
      writeFileSync(
        join(userSkillDir, "SKILL.md"),
        `---
id: custom-hint-guide
name: Custom Hint Guide
description: Internal escalation workflow for ACME ops.
category: operations
---
Secret escalation instructions.
`,
      );
      await setExtensionEnabledAsync(LOCAL_USER, "custom-hint-guide", true);
      _setCatalogSemanticProviderForTest(({ namespace }) => {
        if (namespace.startsWith("skills:user:")) {
          return [{ id: "custom-hint-guide", score: 0.81 }];
        }
        return [];
      });
      const userChat = makeChat("turn-hint-user");
      state.chats.push(userChat);
      const userSession = new RunSession(LOCAL_USER, userChat, { provider: "openai", id: "gpt-test", name: "GPT Test" }, specs);
      const userBundle = await turnPrompt(userSession, "help with internal escalation");
      assert.match(userBundle.turnContext, /# Custom skills enabled by the user[\s\S]*- custom-hint-guide:/);
      const beforeCustom = userBundle.turnContext.split("# Custom skills enabled by the user")[0] ?? "";
      assert.equal(beforeCustom.includes("- custom-hint-guide:"), false);
      assert.ok(userChat.privateSources?.includes("personalization"));

      // Scheduled tasks with skills disabled suppress turn hints.
      setScheduledAccess(state, "skills", false);
      try {
        const blocked = await suggestSkillsForTurn(LOCAL_USER, "help with internal escalation", { scheduled: true });
        assert.equal(blocked.matches.length, 0);
      } finally {
        setScheduledAccess(state, "skills", true);
      }

      // Absent model / null provider returns empty turn suggestions without altering O(1) prompt.
      _setCatalogSemanticProviderForTest(null);
      const empty = await suggestSkillsForTurn(LOCAL_USER, "Prepare a quarterly board presentation");
      assert.equal(empty.matches.length, 0);
    } finally {
      _setCatalogSemanticProviderForTest(null);
      await setExtensionEnabledAsync(LOCAL_USER, "custom-hint-guide", false);
      rmSync(userSkillDir, { recursive: true, force: true });
    }
  });

  it("revalidates async skill rankings after disabling, deleting, re-enabling, or schedule-revoking mid-flight", async () => {
    registerBuiltInPlugins();
    const state = user(LOCAL_USER);
    const dataRoot = process.env.UNSWITCH_DATA_DIR!;
    const disabledId = "custom-midflight-disable";
    const enabledId = "custom-midflight-keep";
    const disabledDir = join(dataRoot, "skills", disabledId);
    const enabledDir = join(dataRoot, "skills", enabledId);
    mkdirSync(disabledDir, { recursive: true });
    mkdirSync(enabledDir, { recursive: true });
    const writeSkill = (dir: string, id: string, desc: string) =>
      writeFileSync(join(dir, "SKILL.md"), `---\nid: ${id}\nname: ${id}\ndescription: ${desc}\ncategory: operations\n---\nInstructions for ${id}.\n`);
    writeSkill(disabledDir, disabledId, "Secret escalation runbook disabled mid-flight");
    writeSkill(enabledDir, enabledId, "Active escalation runbook kept enabled");

    const deferredRank = () => {
      let release!: (hits: { id: string; score: number }[]) => void;
      const ready = new Promise<void>((res) => {
        let count = 0;
        _setCatalogSemanticProviderForTest(({ namespace }) => {
          if (namespace.startsWith("skills:user:")) {
            return new Promise<{ id: string; score: number }[]>((resolve) => {
              release = resolve;
              res();
            });
          }
          count++;
          void count;
          return [];
        });
      });
      return { ready, release: (hits: { id: string; score: number }[]) => release(hits) };
    };

    try {
      await setExtensionEnabledAsync(LOCAL_USER, disabledId, true);
      await setExtensionEnabledAsync(LOCAL_USER, enabledId, true);

      // 1. Disabling custom skill during async ranking omits it from turnPrompt & searchReadyExtensionsAsync.
      let pending = deferredRank();
      const chat = makeChat("midflight-disable");
      state.chats.push(chat);
      const specs = await toolsFor(LOCAL_USER);
      const session = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-test", name: "GPT Test" }, specs);
      const turnPromise = turnPrompt(session, "escalation runbook workflow");
      await pending.ready;
      await setExtensionEnabledAsync(LOCAL_USER, disabledId, false);
      pending.release([
        { id: disabledId, score: 0.91 },
        { id: enabledId, score: 0.85 },
      ]);
      const bundle1 = await turnPromise;
      assert.equal(bundle1.turnContext.includes(disabledId), false);
      assert.equal(bundle1.turnContext.includes("Secret escalation runbook"), false);
      assert.match(bundle1.turnContext, new RegExp(`- ${enabledId}:`));

      // Re-enable for lexical fallback & deletion checks.
      await setExtensionEnabledAsync(LOCAL_USER, disabledId, true);
      pending = deferredRank();
      const searchPromise = searchReadyExtensionsAsync(LOCAL_USER, { query: "escalation runbook" });
      await pending.ready;
      await setExtensionEnabledAsync(LOCAL_USER, disabledId, false);
      pending.release([]); // empty semantic -> lexical fallback path
      const lexicalRes = await searchPromise;
      assert.equal(lexicalRes.matches.some((m) => m.id === disabledId), false);
      assert.equal(lexicalRes.matches.some((m) => m.id === enabledId), true);

      // 2. Deleting skill dir on disk OR disable+re-enable mid-rank (enrollment change) excludes stale rank.
      await setExtensionEnabledAsync(LOCAL_USER, disabledId, true);
      pending = deferredRank();
      const turnReenable = suggestSkillsForTurn(LOCAL_USER, "escalation runbook workflow");
      await pending.ready;
      await setExtensionEnabledAsync(LOCAL_USER, disabledId, false);
      await setExtensionEnabledAsync(LOCAL_USER, disabledId, true);
      pending.release([
        { id: disabledId, score: 0.92 },
        { id: enabledId, score: 0.85 },
      ]);
      const reenabledSuggested = await turnReenable;
      assert.equal(reenabledSuggested.matches.some((m) => m.id === disabledId), false);
      assert.equal(reenabledSuggested.matches.some((m) => m.id === enabledId), true);

      pending = deferredRank();
      const searchDelete = searchReadyExtensionsAsync(LOCAL_USER, { query: "escalation runbook" });
      await pending.ready;
      rmSync(disabledDir, { recursive: true, force: true });
      pending.release([
        { id: disabledId, score: 0.95 },
        { id: enabledId, score: 0.85 },
      ]);
      const deleteRes = await searchDelete;
      assert.equal(deleteRes.matches.some((m) => m.id === disabledId), false);

      // 3. Schedule revocation of "skills" mid-rank omits both from scheduled turn.
      pending = deferredRank();
      const schedSuggest = suggestSkillsForTurn(LOCAL_USER, "escalation runbook workflow", { scheduled: true });
      await pending.ready;
      setScheduledAccess(state, "skills", false);
      pending.release([{ id: enabledId, score: 0.9 }]);
      const schedOut = await schedSuggest;
      assert.equal(schedOut.matches.length, 0);
      setScheduledAccess(state, "skills", true);

      // 4. Direct buildTurnContext defense-in-depth drops disabled/missing suggestedSkills even if supplied directly.
      const cleanChat = makeChat("prompt-defense-in-depth");
      const directCtx = buildTurnContext(state, LOCAL_USER, cleanChat, {
        suggestedSkills: [
          {
            id: disabledId,
            source: "user",
            description: "Leaked stale description",
          },
        ],
      });
      assert.equal(directCtx.text.includes("Leaked stale description"), false);
      assert.equal(directCtx.text.includes(disabledId), false);
    } finally {
      setScheduledAccess(state, "skills", true);
      _setCatalogSemanticProviderForTest(null);
      await setExtensionEnabledAsync(LOCAL_USER, disabledId, false).catch(() => {});
      await setExtensionEnabledAsync(LOCAL_USER, enabledId, false).catch(() => {});
      rmSync(disabledDir, { recursive: true, force: true });
      rmSync(enabledDir, { recursive: true, force: true });
    }
  });

  it("exposes POST /api/skills/semantic-model returning the 129 MB multilingual status", async () => {
    const app = new Hono();
    app.route("/api", skillRoutes);
    try {
      const res = await app.request("/api/skills/semantic-model", { method: "POST" });
      assert.equal(res.status, 200);
      const status = (await res.json()) as MemorySearchStatus;
      assert.equal(status.downloadMb, 129);
      assert.equal(status.downloaded, false);
      assert.equal(status.enabled, false);
      assert.ok(["downloading", "starting", "error"].includes(status.stage));
      assert.equal(memorySearchStatus(LOCAL_USER).downloadMb, 129);
    } finally {
      await dropMemoryIndex(LOCAL_USER);
    }
  });

  it("guides scheduled runs cleanly when podcast is blocked without leaking private data or weakening security gates", async () => {
    registerBuiltInPlugins();
    const state = resetUser(LOCAL_USER);
    const ac = new AbortController();

    assert.equal(SCHEDULE_DEFAULTS.podcast, false);
    assert.equal(SCHEDULE_DEFAULTS.skills, true);

    const schedChat = makeChat("sched-podcast-guide-test", { scheduledTaskId: "sched-podcast" });
    const regularChat = makeChat("regular-guide-test");
    state.chats.push(schedChat, regularChat);

    try {
      const schedTools = await toolsFor(LOCAL_USER, schedChat, { unattended: true });
      assert.equal(schedTools.some((t) => t.name === "create_podcast"), false);
      assert.equal(schedTools.some((t) => t.name === "search_skills"), true);
      assert.equal(schedTools.some((t) => t.name === "load_skill"), true);

      const schedSections: SystemPromptSection[] = [];
      const schedPrompt = buildSystemPrompt(state, LOCAL_USER, schedChat, { always: [], relevant: [] }, {
        unattended: true,
        recordPrivate: (source) => assert.fail(`unexpected private source recorded: ${source}`),
        recordSections: (s) => schedSections.push(...s),
      });
      assert.match(schedPrompt, /# This turn is a scheduled task/);
      assert.match(schedPrompt, /Connections → Scheduled task access/);
      assert.match(schedPrompt, /load_skill with id "unswitch-guide"/);
      assert.equal(schedPrompt.includes("create_podcast"), false);
      assert.equal(schedPrompt.includes("Quick symptom → cause → fix guide"), false);
      assert.equal(
        schedSections.some(
          (s) => s.source === "personalization" && (s.text.includes("unswitch-guide") || s.text.includes("This turn is a scheduled task")),
        ),
        false,
      );
      assert.equal(schedChat.privateSources?.length ?? 0, 0);

      const regularPrompt = buildSystemPrompt(state, LOCAL_USER, regularChat, { always: [], relevant: [] });
      assert.equal(regularPrompt.includes("# This turn is a scheduled task"), false);
      assert.match(regularPrompt, /load_skill with id "unswitch-guide"/);

      const schedSession = new RunSession(
        LOCAL_USER,
        schedChat,
        { provider: "openai", id: "gpt-test", name: "GPT Test" },
        schedTools,
        { unattended: true },
      );

      const searchRes = await schedSession.callTool("sg-1", "search_skills", { query: "podcast scheduled task permission" }, ac.signal);
      assert.equal(searchRes.isError, false);
      assert.match(searchRes.text, /\bunswitch-guide\b/);
      assert.equal(Boolean(searchRes.didReadPrivate), false);

      const guideRes = await schedSession.callTool("sg-2", "load_skill", { id: "unswitch-guide" }, ac.signal);
      assert.equal(guideRes.isError, false);
      assert.match(guideRes.text, /Scheduled task access/);
      assert.match(guideRes.text, /Podcasts/);
      assert.equal(Boolean(guideRes.didReadPrivate), false);

      const permRefRes = await schedSession.callTool(
        "sg-3",
        "load_skill",
        { id: "unswitch-guide", reference: "permissions-and-schedules.md" },
        ac.signal,
      );
      assert.equal(permRefRes.isError, false);
      assert.match(permRefRes.text, /Podcasts/);
      assert.match(permRefRes.text, /Skills & Plugins/);
      assert.equal(Boolean(permRefRes.didReadPrivate), false);

      const mapRefRes = await schedSession.callTool(
        "sg-4",
        "load_skill",
        { id: "unswitch-guide", reference: "settings-map.md" },
        ac.signal,
      );
      assert.equal(mapRefRes.isError, false);
      assert.match(mapRefRes.text, /Scheduled tasks/);
      assert.equal(Boolean(mapRefRes.didReadPrivate), false);

      let reviewCalls = 0;
      await modelToolResult(schedSession, "load_skill", guideRes, ac.signal, async () => {
        reviewCalls++;
        return null;
      });
      assert.equal(reviewCalls, 0);
      assert.equal(schedChat.privateSources?.length ?? 0, 0);

      // Disabling unswitch-guide hides it from search/load and removes its cue from prompts.
      await setExtensionEnabledAsync(LOCAL_USER, "unswitch-guide", false);
      try {
        const hiddenSearch = await searchReadyExtensionsAsync(LOCAL_USER, { query: "unswitch-guide" });
        assert.equal(hiddenSearch.matches.some((m) => m.id === "unswitch-guide"), false);
        assert.equal(readReadyExtension(LOCAL_USER, "unswitch-guide").ok, false);
        const promptWithoutGuide = buildSystemPrompt(state, LOCAL_USER, schedChat, { always: [], relevant: [] }, { unattended: true });
        assert.match(promptWithoutGuide, /# This turn is a scheduled task/);
        assert.equal(promptWithoutGuide.includes("unswitch-guide"), false);
      } finally {
        await setExtensionEnabledAsync(LOCAL_USER, "unswitch-guide", true);
      }

      // Turning off skills in scheduled access blocks load_skill and removes the load_skill cue in scheduled runs.
      setScheduledAccess(state, "skills", false);
      try {
        assert.equal(readReadyExtension(LOCAL_USER, "unswitch-guide", undefined, { scheduled: true }).ok, false);
        const noSkillSchedPrompt = buildSystemPrompt(state, LOCAL_USER, schedChat, { always: [], relevant: [] }, { unattended: true });
        assert.match(noSkillSchedPrompt, /# This turn is a scheduled task/);
        assert.equal(noSkillSchedPrompt.includes('load_skill with id "unswitch-guide"'), false);
      } finally {
        setScheduledAccess(state, "skills", true);
      }
    } finally {
      state.chats = state.chats.filter((c) => c.id !== schedChat.id && c.id !== regularChat.id);
    }
  });

  it("contextualizes unattended and manual scheduled runs for end-to-end background execution", () => {
    registerBuiltInPlugins();
    const state = resetUser(LOCAL_USER);
    state.personality.initiative = "ask-first";
    const proton = state.connections.find((c) => c.app === "proton-mail");
    assert.ok(proton, "expected direct proton-mail connection slot");
    proton.connector = "direct";
    proton.state = "ready";
    proton.accounts = [
      { id: "acct-work", label: "work@proton.me", alias: "Work", status: "active" },
      { id: "acct-home", label: "home@proton.me", alias: "Personal", status: "active" },
    ];

    const schedChat = makeChat("sched-exec-prompt", { scheduledTaskId: "sched-daily" });
    const regularChat = makeChat("regular-exec-prompt");

    const unattendedSections: SystemPromptSection[] = [];
    const unattendedPrompt = buildSystemPrompt(state, LOCAL_USER, schedChat, { always: [], relevant: [] }, {
      unattended: true,
      recordPrivate: (source) => assert.fail(`unexpected private source recorded: ${source}`),
      recordSections: (s) => unattendedSections.push(...s),
    });

    const commIdx = unattendedPrompt.indexOf("# How to communicate");
    const schedIdx = unattendedPrompt.indexOf("# This turn is a scheduled task");
    assert.ok(commIdx !== -1 && schedIdx > commIdx, "scheduled section must follow # How to communicate");
    assert.match(unattendedPrompt, /running automatically in the background without live user interaction/);
    assert.match(unattendedPrompt, /Pursue and complete every step requested in the task prompt in this run/);
    assert.match(unattendedPrompt, /never ask for permission or confirmation in text first/i);
    assert.match(unattendedPrompt, /stop the run cleanly and record what needed attention under Scheduled tasks/);
    assert.match(unattendedPrompt, /do not invent results and do not wait for an interactive reply/);
    assert.match(unattendedPrompt, /do not guess—skip that step and explain in your reply which account needs to be specified in the task instructions/);
    assert.equal(unattendedPrompt.includes("If the user declines, do not retry; ask what they would like changed"), false);
    assert.equal(unattendedPrompt.includes("clarify before"), false);
    assert.equal(unattendedPrompt.includes("clarify first"), false);
    assert.equal(
      unattendedSections.some((s) => s.source === "personalization" && s.text.includes("This turn is a scheduled task")),
      false,
    );
    assert.equal(schedChat.privateSources?.length ?? 0, 0);

    const manualPrompt = buildSystemPrompt(state, LOCAL_USER, schedChat, { always: [], relevant: [] }, {
      unattended: false,
    });
    assert.match(manualPrompt, /# This turn is a scheduled task/);
    assert.match(manualPrompt, /Execute every requested step end-to-end/);
    assert.match(manualPrompt, /Never ask for permission or confirmation in text first/);
    assert.match(manualPrompt, /show an approval card directly in this chat/);
    assert.equal(manualPrompt.includes("running automatically in the background without live user interaction"), false);

    const regularPrompt = buildSystemPrompt(state, LOCAL_USER, regularChat, { always: [], relevant: [] }, {
      unattended: false,
    });
    assert.equal(regularPrompt.includes("# This turn is a scheduled task"), false);
    assert.match(regularPrompt, /If the user declines, do not retry; ask what they would like changed/);
    assert.match(regularPrompt, /clarify before sending/);
  });

  it("keeps skills/unswitch-guide synchronized with scheduled defaults, built-in plugins, and contributor guidance", () => {
    registerBuiltInPlugins();
    const skillDir = join(process.cwd(), "skills", "unswitch-guide");
    const skillMd = readFileSync(join(skillDir, "SKILL.md"), "utf8");
    const permissionsDoc = readFileSync(join(skillDir, "references", "permissions-and-schedules.md"), "utf8");
    const settingsMapDoc = readFileSync(join(skillDir, "references", "settings-map.md"), "utf8");
    const allDocs = `${skillMd}\n${permissionsDoc}\n${settingsMapDoc}`;

    const appIds = new Set<string>(APP_IDS);
    for (const id of Object.keys(SCHEDULE_DEFAULTS)) {
      if (appIds.has(id)) continue;
      const key = [`web.connectors.${id}`, `schedules.connector.${id}`].find((name): name is MessageKey => Object.hasOwn(en, name));
      assert.ok(key, `Missing UI label for SCHEDULE_DEFAULTS.${id}`);
      const label = translate("en", key);
      assert.ok(
        permissionsDoc.includes(label),
        `skills/unswitch-guide/references/permissions-and-schedules.md must document SCHEDULE_DEFAULTS.${id} (${label})`,
      );
    }

    for (const plugin of allPlugins()) {
      assert.ok(
        allDocs.includes(plugin.manifest.name),
        `skills/unswitch-guide must document built-in plugin "${plugin.manifest.name}"`,
      );
    }

    const agentsDoc = readFileSync(join(process.cwd(), "AGENTS.md"), "utf8");
    assert.match(agentsDoc, /skills\/unswitch-guide\//);
  });
});

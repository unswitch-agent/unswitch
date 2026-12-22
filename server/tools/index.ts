// Core built-in tools: creating files (documents, spreadsheets, presentations) and using memory.
// Plugin-specific tools live under plugins/ and register through server/core/plugins.ts.

import { skillSection } from "./skill-section.ts";
import { chatExcerpt, copiedEvidence } from "../disclosure/model-transfer.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { arr, bool, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { translator } from "../../shared/messages.ts";
import { validNotePath } from "../../shared/today-source.ts";
import { messagePlainText } from "../../shared/chat.ts";
import { CHART_TYPES, PRESENTATION_THEME_IDS, SLIDE_LAYOUTS } from "../../shared/presentation.mjs";
import { SKILL_CATEGORY_IDS } from "../../shared/skill-categories.ts";
import { readLearnedProcedure } from "../learning/retrieve.ts";
import { readReadyExtension, searchReadyExtensionsAsync } from "../core/plugins.ts";
import { modelCategoriesForSource } from "../store/model-context.ts";
import { searchArchivedOutputs } from "../engine/context-archive.ts";
import { readRoom, startPosition } from "../core/read-budget.ts";
import { registerToolProvider, type ToolContext, type ToolSpec } from "../core/tools.ts";
import { type Checked, checkNote, isGroundedGraphLabel, NoteRefused } from "../memory/guard.ts";
import { recallMemories } from "../memory/recall.ts";
import {
  addMemory,
  addMemorySuggestion,
  applyMemoryMapPatch,
  type EntityInput,
  ensureMemoryGraphBackfilled,
  forgetMemory,
  isSelfEntityName,
  localDateIso,
  type MemoryMapEntityMerge,
  type MemoryMapEntityUpdate,
  type MemoryMapLinkUpdate,
  type MemoryMapPatch,
  type MemoryMapRelationRemove,
  parseExpiresAt,
  previewFitAlways,
  type RelationInput,
  validateMemoryMapPatch,
} from "../memory/store.ts";
import { pdfFormTools } from "./pdf-forms.ts";
import { attachmentFormat, attachmentText, ocrFallback, onlineOcrParameter, readPdfDocument, startAtParameter } from "../documents/attachment.ts";
import { hasPdfMagic, isPdfAttachment, pdfPaginationHint, textContinuationHint } from "../documents/pdf.ts";
import { textWindow } from "../documents/text-window.mjs";
import { OFFICE_MIME, officeName, SPREADSHEET_FORMATS, type OfficeFormat, type OfficeSource } from "../../shared/office.ts";
import { spreadsheetPreview } from "../documents/spreadsheet.mjs";
import type { EntityType, PresentationMeta, PresentationThemeOverride, Slide } from "../../shared/types.ts";
import { artifactStructuredText, chatFile, readChatFile, storeChatFile } from "../store/chat-files.ts";
import { extractVisualText, searchArtifacts } from "../files/artifact-search.ts";
import { emit, save, user } from "../store/db.ts";

export type { ToolSpec } from "../core/tools.ts";

function ownWords(ctx: ToolContext): string {
  return (user(ctx.userId).messages[ctx.chatId] ?? [])
    .filter((m) => m.role === "user")
    .map((m) => m.text ?? "")
    .join("\n");
}

const quote = (s: string | undefined) => (s && s.trim() ? `“${s.trim()}”` : "");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function createOffice(ctx: ToolContext, source: OfficeSource, format: OfficeFormat, signal?: AbortSignal) {
  if (typeof source.title !== "string" || !source.title.trim()) throw new Error("Provide a title for the file.");
  const filename = officeName(source.title, format);
  const input = { ...source, title: filename.slice(0, -(format.length + 1)) };
  const { renderOffice } = await import("../documents/render.ts");
  const bytes = await renderOffice(input, format, signal);
  signal?.throwIfAborted();
  const preview = format === "xlsx" ? spreadsheetPreview(input) : input;
  const file = storeChatFile(user(ctx.userId), ctx.chatId, filename, OFFICE_MIME[format], bytes, "generated", preview);
  save();
  emit(ctx.userId, { type: "artifact", artifact: file });
  const formulaInfo = input.formulas?.length ? " Excel will calculate the formulas on open." : "";
  const literalInfo = input.rows?.some(row => row.some(value => value.startsWith("=")))
    ? " Cells beginning with = in rows were saved as literal text. For calculations, leave those cells blank and use formulas." : "";
  return { artifactId: file.id, summary: filename + " ready",
    text: `Created ${filename} (${bytes.length} bytes) in this chat, ready to download.${formulaInfo}${literalInfo} The file_id is ${file.id}. For an explicitly requested shared folder use files_save_artifact with this ID; to email or upload it, pass file_id "${file.id}" to gmail_send_chat_attachment, direct mail *_send, google_drive_upload_chat_file, or onedrive_upload_chat_file.` };
}

const ENTITY_TYPES: EntityType[] = ["person", "organization", "project", "place", "event", "topic", "thing"];
const MEMORY_OWN_SOURCES = new Set(["memory", "personalization", "project", "recall", "inspect_memory_map"]);

const ENTITY_INPUT_SCHEMA = obj({
  name: str({ description: 'Entity name (use "User" for the person).' }),
  type: opt(oneOf(ENTITY_TYPES, { description: "Entity category: person, organization, project, place, event, topic, or thing." })),
});

const RELATION_INPUT_SCHEMA = obj({
  from: str({ description: 'Source entity name (use "User" for the person).' }),
  label: str({ description: 'Short relation phrase (e.g. "works at", "lives in", "stored in", "prefers").' }),
  to: str({ description: "Target entity name." }),
});

function parseEntities(raw: unknown): EntityInput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => ({
      name: String(item.name ?? ""),
      ...(typeof item.type === "string" ? { type: item.type } : {}),
    }));
}

function parseRelations(raw: unknown): RelationInput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => ({
      from: String(item.from ?? ""),
      label: String(item.label ?? ""),
      to: String(item.to ?? ""),
    }));
}

function formatMapSummary(entities?: EntityInput[], relations?: RelationInput[]): string {
  const parts: string[] = [];
  if (entities?.length) {
    parts.push(`Entities: ${entities.map((e) => (e.type ? `${e.name} (${e.type})` : e.name)).join(", ")}`);
  }
  if (relations?.length) {
    parts.push(`Connections: ${relations.map((r) => `${r.from} ${r.label} ${r.to}`).join("; ")}`);
  }
  return parts.join("\n");
}

function graphInputsGrounded(
  userId: string,
  words: string,
  entities?: EntityInput[],
  relations?: RelationInput[],
): boolean {
  const state = user(userId);
  for (const e of entities ?? []) {
    const name = String(e.name ?? "").trim();
    if (!name || isSelfEntityName(state, name)) continue;
    if (!isGroundedGraphLabel(name, words, "entity")) return false;
  }
  for (const r of relations ?? []) {
    const from = String(r.from ?? "").trim();
    const to = String(r.to ?? "").trim();
    const label = String(r.label ?? "").trim();
    if (from && !isSelfEntityName(state, from) && !isGroundedGraphLabel(from, words, "entity")) return false;
    if (to && !isSelfEntityName(state, to) && !isGroundedGraphLabel(to, words, "entity")) return false;
    if (label && !isGroundedGraphLabel(label, words, "relation")) return false;
  }
  return true;
}

function parseMemoryMapPatch(raw: Record<string, unknown>): MemoryMapPatch {
  const memoryLinks: MemoryMapLinkUpdate[] = Array.isArray(raw.memory_links)
    ? raw.memory_links
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item) => ({
          memoryId: String(item.memory_id ?? item.memoryId ?? ""),
          ...(item.entities !== undefined ? { entities: parseEntities(item.entities) ?? [] } : {}),
          ...(item.relations !== undefined ? { relations: parseRelations(item.relations) ?? [] } : {}),
        }))
    : [];
  const updateEntities: MemoryMapEntityUpdate[] = Array.isArray(raw.update_entities)
    ? raw.update_entities
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item) => ({
          entity: String(item.entity ?? ""),
          ...(typeof item.name === "string" ? { name: item.name } : {}),
          ...(typeof item.type === "string" ? { type: item.type as EntityType } : {}),
        }))
    : [];
  const mergeEntities: MemoryMapEntityMerge[] = Array.isArray(raw.merge_entities)
    ? raw.merge_entities
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item) => ({
          from: String(item.from ?? ""),
          into: String(item.into ?? ""),
          ...(typeof item.type === "string" ? { type: item.type as EntityType } : {}),
        }))
    : [];
  const removeEntities: string[] = Array.isArray(raw.remove_entities) ? raw.remove_entities.map((v) => String(v ?? "")) : [];
  const removeRelations: Array<string | MemoryMapRelationRemove> = Array.isArray(raw.remove_relations)
    ? raw.remove_relations
        .map((item): string | MemoryMapRelationRemove | null => {
          if (typeof item === "string") return item;
          if (!item || typeof item !== "object") return null;
          const r = item as Record<string, unknown>;
          return {
            ...(typeof r.relation_id === "string" || typeof r.relationId === "string"
              ? { relationId: String(r.relation_id ?? r.relationId) }
              : {}),
            ...(typeof r.from === "string" ? { from: r.from } : {}),
            ...(typeof r.label === "string" ? { label: r.label } : {}),
            ...(typeof r.to === "string" ? { to: r.to } : {}),
          };
        })
        .filter((v): v is string | MemoryMapRelationRemove => v !== null)
    : [];
  return {
    ...(memoryLinks.length ? { memoryLinks } : {}),
    ...(updateEntities.length ? { updateEntities } : {}),
    ...(mergeEntities.length ? { mergeEntities } : {}),
    ...(removeEntities.length ? { removeEntities } : {}),
    ...(removeRelations.length ? { removeRelations } : {}),
  };
}

const MAX_SUGGESTIONS_PER_TURN = 3;
const turnSuggestions = new WeakMap<object, number>();

const MEMORY_NOTE_FIELDS = {
  text: str({ description: "One self-contained sentence, written so it makes sense later without this chat." }),
  scope: opt(oneOf(["personal", "project"], { description: "Use project only for facts about the current project." })),
  kind: opt(oneOf(["preference", "fact", "decision", "task", "procedure"])),
  always: opt(oneOf([true, false], { description: "True only for who the user is, the people closest to them, or how they want you to work with them in every conversation. Otherwise leave it out." })),
  inferred: opt(oneOf([true, false], { description: "True if you inferred this rather than the user stating it." })),
  expires_at: opt(
    str({
      description:
        'Optional YYYY-MM-DD expiry date for temporary or time-bounded notes (trips, upcoming meetings, deadlines, short-term status). Always set expires_at for kind "task" (meeting prep, action items, follow-ups): use the day after the meeting/deadline if known, or 14-30 days ahead if undated. Leave omitted for lasting facts, preferences, relationships, or decisions.',
    }),
  ),
  entities: opt(
    arr(ENTITY_INPUT_SCHEMA, {
      description: 'Relevant people, organizations, projects, places, events, topics, or things for the Knowledge Map (use "User" for the person). Extracted automatically if omitted.',
    }),
  ),
  relations: opt(
    arr(RELATION_INPUT_SCHEMA, {
      description: "Connections between those entities for the Knowledge Map.",
    }),
  ),
};

const MEMORY_NOTE_PARAMETERS = obj(MEMORY_NOTE_FIELDS);
const SUGGEST_MEMORY_PARAMETERS = obj({
  ...MEMORY_NOTE_FIELDS,
  source_note: opt(str({ description: 'Relative path of the note (e.g. "Info/Apartment.md") if spotted while reading a note.' })),
});

export const TOOLS: ToolSpec[] = [
  // ---------- Scalable skill & plugin catalog ----------
  {
    name: "search_skills",
    scheduledConnector: "skills",
    label: "Search skills and plugins",
    readsPrivateData: false,
    readsUntrustedExternal: false,
    description:
      "Search enabled skills and plugins by keyword or category ID; use load_skill on a returned id for full instructions. Local only.",
    parameters: obj({
      query: opt(str({ description: "Keywords to match (e.g. 'excel', 'contract review'). Omit to list a category." })),
      category: opt(str({ description: `Optional category ID (${SKILL_CATEGORY_IDS.join(", ")}, plugins, or custom).` })),
      kind: opt(oneOf(["all", "skill", "plugin"], { description: 'Filter by "skill", "plugin", or "all" (default).' })),
      limit: opt(int({ description: "Max matches (1–20, default 8)." })),
    }),
    running: () => "Checking available skills",
    run: async (a, ctx) => {
      const res = await searchReadyExtensionsAsync(ctx.userId, {
        query: typeof a.query === "string" ? a.query : undefined,
        category: typeof a.category === "string" ? a.category : undefined,
        kind: a.kind === "skill" || a.kind === "plugin" ? a.kind : "all",
        limit: typeof a.limit === "number" ? a.limit : undefined,
        scheduled: ctx.scheduled,
      });
      if (res.userMatchedEvidence) {
        ctx.recordPrivate?.("personalization", res.userMatchedEvidence);
      }
      if (!res.matches.length) {
        return {
          text: `No matching enabled skills or plugins were found (${res.totalReady} ready in catalog). Try broader keywords or list by category.`,
          summary: "No matching skills found",
        };
      }
      const lines = res.matches.map((m) => {
        const refs = m.references?.length ? ` | references: ${m.references.join(", ")}` : "";
        const adds = m.adds ? ` | adds: ${m.adds}` : "";
        return `- ${m.id} (${m.kind}, ${m.category} [${m.categoryId}]): ${m.name} — ${m.description}${refs}${adds}`;
      });
      return {
        text: `Matching enabled extensions (${res.matches.length} of ${res.totalReady} ready):\n${lines.join("\n")}\n\nCall load_skill with an id to read its full instructions.`,
        summary: `Found ${plural(res.matches.length, "matching skill")}`,
      };
    },
  },
  {
    name: "load_skill",
    scheduledConnector: "skills",
    label: "Load skill instructions",
    readsPrivateData: false,
    readsUntrustedExternal: false,
    description:
      "Read full instructions (or a listed reference guide) for an enabled skill or discoverable plugin by id.",
    parameters: obj({
      id: str({ description: "Exact skill or plugin id from search_skills." }),
      section: opt(str({ description: "Optional heading or unique part of one. Use index to list headings." })),
      reference: opt(str({ description: "Optional reference filename (e.g. 'themes.md')." })),
    }),
    running: (a) => `Loading skill ${quote(typeof a?.id === "string" ? a.id.slice(0, 64) : "")}`,
    run: (a, ctx) => {
      const res = readReadyExtension(ctx.userId, String(a.id ?? ""), typeof a.reference === "string" ? a.reference : undefined, {
        scheduled: ctx.scheduled,
        projectId: ctx.projectId,
      });
      if (!res.ok) {
        return { isError: true, text: res.reason, summary: "Skill unavailable" };
      }
      if (res.id.startsWith("learned:")) {
        const loaded = ctx.memoryAllowed && readLearnedProcedure(ctx.userId,res.id,{projectId:ctx.projectId});
        if (!loaded || !ctx.recordWorkflow?.({id:loaded.id,version:loaded.version,revision:loaded.revision,title:loaded.title,why:loaded.why})) {
          return { isError:true,text:"Workflow unavailable or changed. Review the latest version.",summary:"Workflow unavailable" };
        }
      }
      const body = skillSection(res.text, typeof a.section === "string" ? a.section : "",
        res.id === "unswitch-guide" && !res.reference && res.source === "built-in");
      if (res.source === "user") {
        ctx.recordPrivate?.("personalization", body);
      }
      const header = res.reference
        ? `# ${res.name} (${res.id}) — Reference: ${res.reference}`
        : `# ${res.name} (${res.id}) [${res.category}]`;
      const footer = !res.reference && res.references.length
        ? `\n\nAvailable reference guides (load with load_skill id="${res.id}" and reference="<name>"): ${res.references.join(", ")}`
        : "";
      return {
        text: `${header}\n\n${body}${footer}`,
        summary: res.reference ? `Loaded ${res.name} (${res.reference})` : `Loaded ${res.name}`,
      };
    },
  },

  {
    name: "read_chat_file", scheduledConnector: "documents",
    label: "Read an attached file",
    readsPrivateData: true,
    readsUntrustedExternal: true,
    sources: () => ["attachment"],
    description:
      "Read PDF, DOCX, XLSX, PPTX, JPEG/PNG or text files in this chat by file_id. For missing details after offline OCR or a requested visual check, use online_ocr=true to request approval to show the image or scanned page to the selected model.",
    parameters: obj({
      file_id: str({ description: "Exact file_id (art_...) of a file in this chat." }),
      online_ocr: onlineOcrParameter,
      start_page: opt(int({ description: "1-based starting page number for PDFs (default 1)." })),
      end_page: opt(int({ description: "1-based inclusive ending page number for PDFs." })),
      start_at: startAtParameter,
    }),
    running: () => "Reading attached file",
    run: async (a, ctx, signal) => {
      const file = chatFile(ctx.userId, ctx.chatId, a.file_id);
      const bytes = readChatFile(file.id);
      const fallback = ocrFallback(ctx, a.online_ocr, () => chatFile(ctx.userId, ctx.chatId, file.id) === file);
      const startAt = startPosition(a.start_at);
      const maxChars = readRoom(ctx);
      if (isPdfAttachment(file.title, file.file?.mime) || hasPdfMagic(bytes)) {
        const startPage = typeof a.start_page === "number" ? a.start_page : undefined;
        const endPage = typeof a.end_page === "number" ? a.end_page : undefined;
        const res = await readPdfDocument(file.title, bytes, { startPage, endPage, startAt, maxChars }, signal, fallback);
        if (!res.ok) {
          return { isError: true, text: `Could not read ${file.title}: ${res.error}`, summary: `Could not read ${file.title}` };
        }
        if (res.noText) {
          return {
            text: `${file.title} (${res.pageCount} ${res.pageCount === 1 ? "page" : "pages"}) contains no selectable text (it appears to be scanned or image-only). ${res.ocrNotice ?? ""}`.trim(),
            summary: `No selectable text in ${file.title}`,
          };
        }
        if (startPage && startPage > res.pageCount) {
          return {
            text: `${file.title} has only ${res.pageCount} ${res.pageCount === 1 ? "page" : "pages"} (requested start_page=${startPage}).`,
            summary: `Page out of range for ${file.title}`,
          };
        }
        const hint = pdfPaginationHint(res, { tool: "read_chat_file", fileId: file.id });
        const rangeLabel = res.pageCount > 1 ? ` (pages ${res.startPage}–${res.endPage} of ${res.pageCount})` : "";
        return {
          paged: true,
          text: wrapUntrusted("chat-file", `${file.title}${rangeLabel}\n\n${res.text}${hint}`, "a file attached in this chat"),
          summary: `Read ${file.title}${rangeLabel}`,
        };
      }
      const info = { name: file.title, mime: file.file?.mime };
      const format = attachmentFormat(info);
      if (format && format !== "text") {
        const text = await attachmentText(info, bytes, { startAt, maxChars }, signal, fallback);
        return { paged: true, text: wrapUntrusted("chat-file", file.title + "\n\n" + text, "a file attached in this chat"), summary: "Read attachment" };
      }
      const probeLen = Math.min(bytes.length, 8192);
      for (let i = 0; i < probeLen; i++) {
        if (bytes[i] === 0) {
          return {
            isError: true,
            text: `${file.title} is a binary file (${file.file?.mime || "application/octet-stream"}) whose contents cannot be extracted as text directly.`,
            summary: `Cannot read binary ${file.title}`,
          };
        }
      }
      const part = textWindow(bytes.toString("utf8"), startAt ?? 0, maxChars);
      const hint = textContinuationHint(part.next, { tool: "read_chat_file", fileId: file.id });
      return {
        paged: true,
        text: wrapUntrusted("chat-file", `${file.title}\n\n${part.text}${hint}`, "a file attached in this chat"),
        summary: `Read ${file.title}`,
      };
    },
  },
  ...pdfFormTools(),
  // ---------- Files the assistant creates ----------
  {
    name: "create_document", scheduledConnector: "documents",
    label: "Create document",
    readsPrivateData: false,
    readsUntrustedExternal: false,
    description:
      "Create a real downloadable Word (.docx) or PDF (.pdf) file in this chat. Supply the document content in Markdown. Use format pdf for a NEW document only. For an existing PDF form use inspect_pdf_form and fill_pdf_form. Works locally with no connected app or shared folder.",
    parameters: obj({ title: str(), markdown: str({ description: "Full document content in Markdown." }), format: opt(oneOf(["docx", "pdf"])) }),
    running: (a) => `Writing ${quote(a.title)}`,
    run: (a, ctx, signal) => createOffice(ctx, { kind: "document", title: a.title, markdown: a.markdown },
      a.format ?? (/\.pdf$/i.test(a.title) ? "pdf" : "docx"), signal),
  },
  {
    name: "create_spreadsheet", scheduledConnector: "documents",
    label: "Create spreadsheet",
    readsPrivateData: false,
    readsUntrustedExternal: false,
    description: "Create a downloadable Excel workbook (.xlsx) locally. Use formulas for live calculations and formats for percentages and dates. Excel recalculates on open. No folder access needed.",
    parameters: obj({ title: str(), columns: arr(str(), { description: "Column headers." }),
      rows: arr(arr(str()), { description: "Data starts in row 2. Plain decimals become numbers. Strings starting with = stay text. Leave formula targets blank or omit trailing cells." }),
      formulas: opt(arr(obj({
        range: str({ description: "A cell (C5), vertical range (C2:C4) or column (C for all data rows). Targets must be blank and cannot overlap." }),
        formula: str({ description: "Same-sheet Excel formula, e.g. =SUM(B2:B4) or =IFERROR(B{row}/$B$5,0). {row} expands to the target row. Use English functions and commas. No external links." }),
      }), { description: "Native formulas. Use arithmetic, comparisons and common functions such as SUM, IF, IFERROR, ABS, ROUND and AVERAGE." })),
      formats: opt(arr(obj({
        column: str({ description: "Column letter, e.g. C." }),
        format: oneOf([...SPREADSHEET_FORMATS], { description: "date uses YYYY-MM-DD inputs. percent displays 0.15 as 15.00%. number and usd show two decimals." }),
      }))),
    }),
    running: (a) => `Building ${quote(a.title)}`,
    run: (a, ctx, signal) => createOffice(ctx, { kind: "spreadsheet", title: a.title, columns: a.columns, rows: a.rows,
      formulas: a.formulas, formats: a.formats }, "xlsx", signal),
  },
  {
    name: "search_tool_output",
    scheduledConnector: "memory",
    label: "Search archived tool output",
    readsPrivateData: true,
    readsUntrustedExternal: true,
    sources: (a, ctx) => {
      const args = a && typeof a === "object" ? (a as Record<string, unknown>) : {};
      const res = searchArchivedOutputs({
        chatId: ctx.chatId,
        query: typeof args.query === "string" ? args.query : undefined,
        id: typeof args.id === "string" ? args.id : undefined,
        offset: typeof args.offset === "number" ? args.offset : undefined,
      });
      const sources = [
        ...new Set(
          res.matches
            .map((m) => m.source)
            .filter(Boolean)
            .map((source) => (modelCategoriesForSource(source) ? source : "search_tool_output")),
        ),
      ];
      return sources.length ? sources : ["search_tool_output"];
    },
    description:
      "Read or search large tool outputs archived earlier in this chat (ctx_... IDs). Give id and offset to read one in order, or query to find a passage. Scoped strictly to the current chat.",
    parameters: obj({
      query: opt(str({ description: "Keywords to search within archived tool outputs." })),
      id: opt(str({ description: "Archive ID (ctx_...). Without a query, reads that output in order." })),
      offset: opt(int({ description: "Where to continue when reading by id without a query (default 0). Copy the offset the previous call gave." })),
    }),
    running: (a) => (a.id && !a.query ? `Reading archived output ${String(a.id).slice(0, 24)}` : `Searching archived tool output ${quote(typeof a.query === "string" ? a.query : undefined)}`).trim(),
    run: (a, ctx) => {
      const res = searchArchivedOutputs({
        chatId: ctx.chatId,
        query: typeof a.query === "string" ? a.query : undefined,
        id: typeof a.id === "string" ? a.id : undefined,
        offset: typeof a.offset === "number" ? a.offset : undefined,
        maxChars: readRoom(ctx),
      });
      if (!res.totalEntries) {
        return { text: "No tool outputs have been archived in this chat.", summary: "No archived outputs" };
      }
      if (!res.matches.length) {
        return { text: "No matching archived tool output chunks were found in this chat.", summary: "No matches found" };
      }
      const first = res.matches[0]!;
      const label = (m: typeof first) => `[${m.entryId} · ${m.toolName} · offset ${m.chunkIndex} of ${m.chunkCount}]`;
      const inOrder = typeof a.id === "string" && a.id.trim() && !(typeof a.query === "string" && a.query.trim());
      const body = inOrder
        ? `${label(first)}\n${res.matches.map(m => m.text).join("")}\n\n${res.nextOffset === undefined ? "[End of this output.]"
          : `[There is more. Call this tool again with id="${first.entryId}" and offset=${res.nextOffset} to read on.]`}`
        : res.matches.map(m => `${label(m)}\n${m.text}`).join("\n\n---\n\n") +
          "\n\n[To read around a match, call this tool with its id and offset, without a query.]";
      return {
        text: wrapUntrusted("tool-archive", body, "archived tool output from this chat"),
        summary: `Found ${plural(res.matches.length, "archived chunk")}`,
      };
    },
  },
  {
    name: "create_presentation", scheduledConnector: "documents",
    label: "Create presentation",
    readsPrivateData: false,
    readsUntrustedExternal: false,
    description:
      "Create a designed, editable PowerPoint (.pptx) locally with themes, KPI cards, comparisons, tables, charts, timelines, quotes, callouts, and speaker notes. Check pptx and theme-factory skills for design guidance and vary layouts.",
    parameters: obj({
      title: str({ description: "Presentation title / filename." }),
      theme: opt(
        oneOf([...PRESENTATION_THEME_IDS], {
          description: "Theme ID (e.g. 'ocean-depths', 'midnight-executive', 'sunset-boulevard'). Default: 'ocean-depths'.",
        }),
      ),
      custom_theme: opt(
        obj({
          name: opt(str()),
          primary: opt(str({ description: "6-char hex color, e.g. #1E2761" })),
          accent: opt(str({ description: "6-char hex accent color" })),
          secondary: opt(str({ description: "6-char hex secondary color" })),
          background: opt(str({ description: "6-char hex background color" })),
          surface: opt(str({ description: "6-char hex card surface color" })),
          text: opt(str({ description: "6-char hex body text color" })),
          heading_font: opt(str({ description: "Safe heading font (Calibri, Georgia, Cambria, Arial)" })),
          body_font: opt(str({ description: "Safe body font (Calibri, Arial, Georgia)" })),
          dark: opt(bool({ description: "Use dark canvas defaults across content slides." })),
        }),
      ),
      subtitle: opt(str({ description: "Cover subtitle." })),
      author: opt(str({ description: "Presenter or team name." })),
      date: opt(str({ description: "Date or period label." })),
      show_slide_numbers: opt(bool({ description: "Show footer slide numbers (default true)." })),
      slides: arr(
        obj({
          layout: opt(
            oneOf([...SLIDE_LAYOUTS], {
              description: "Slide layout (inferred automatically when omitted).",
            }),
          ),
          tone: opt(oneOf(["light", "dark"], { description: "Light/dark slide surface override." })),
          kicker: opt(str({ description: "Short section tag above title." })),
          title: str({ description: "Action-oriented slide headline." }),
          subtitle: opt(str({ description: "Optional framing line below title." })),
          bullets: opt(arr(str(), { description: "Scannable bullet points (no bullet symbol)." })),
          columns: opt(
            arr(
              obj({
                heading: str(),
                body: opt(str()),
                bullets: opt(arr(str())),
              }),
              { description: "2-6 columns or cards for 'two-column' / 'cards'." },
            ),
          ),
          metrics: opt(
            arr(
              obj({
                value: str({ description: "Metric value, e.g. '+38%'." }),
                label: str({ description: "Metric label." }),
                detail: opt(str({ description: "Optional short context." })),
              }),
              { description: "1-8 KPI cards for 'metrics' layout." },
            ),
          ),
          table: opt(
            obj({
              headers: arr(str()),
              rows: arr(arr(str())),
            }),
          ),
          chart: opt(
            obj({
              type: oneOf([...CHART_TYPES]),
              title: opt(str()),
              categories: arr(str()),
              series: arr(obj({ name: str(), values: arr(num()) })),
              unit: opt(str({ description: "Optional unit symbol such as '$', '%', or 'M'." })),
            }),
          ),
          steps: opt(
            arr(
              obj({
                label: opt(str({ description: "Phase/date tag, e.g. 'Q1'." })),
                title: str(),
                detail: opt(str()),
              }),
              { description: "1-8 milestones for 'timeline' or 'closing'." },
            ),
          ),
          quote: opt(
            obj({
              text: str(),
              author: opt(str()),
              role: opt(str()),
            }),
          ),
          callout: opt(
            obj({
              title: opt(str()),
              text: str(),
            }),
          ),
          notes: opt(str({ description: "Optional presenter notes." })),
        }),
        { description: "Ordered slides; vary layouts across the deck." },
      ),
    }),
    running: (a) => `Putting together ${quote(a.title)}`,
    run: (a, ctx, signal) => {
      const customRaw = a.custom_theme;
      let customTheme: PresentationThemeOverride | undefined;
      if (customRaw && typeof customRaw === "object") {
        customTheme = {
          ...(customRaw.name !== undefined ? { name: customRaw.name } : {}),
          ...(customRaw.primary !== undefined ? { primary: customRaw.primary } : {}),
          ...(customRaw.accent !== undefined ? { accent: customRaw.accent } : {}),
          ...(customRaw.secondary !== undefined ? { secondary: customRaw.secondary } : {}),
          ...(customRaw.background !== undefined ? { background: customRaw.background } : {}),
          ...(customRaw.surface !== undefined ? { surface: customRaw.surface } : {}),
          ...(customRaw.text !== undefined ? { text: customRaw.text } : {}),
          ...(customRaw.heading_font !== undefined ? { headingFont: customRaw.heading_font } : {}),
          ...(customRaw.body_font !== undefined ? { bodyFont: customRaw.body_font } : {}),
          ...(customRaw.dark !== undefined ? { dark: customRaw.dark } : {}),
        };
      }
      const presentation: PresentationMeta = {
        ...(a.theme !== undefined ? { theme: a.theme } : {}),
        ...(customTheme ? { customTheme } : {}),
        ...(a.subtitle !== undefined ? { subtitle: a.subtitle } : {}),
        ...(a.author !== undefined ? { author: a.author } : {}),
        ...(a.date !== undefined ? { date: a.date } : {}),
        ...(a.show_slide_numbers !== undefined ? { showSlideNumbers: a.show_slide_numbers } : {}),
      };
      const hasMeta = Object.keys(presentation).length > 0;
      return createOffice(
        ctx,
        {
          kind: "presentation",
          title: a.title,
          slides: a.slides as Slide[],
          ...(hasMeta ? { presentation } : {}),
        },
        "pptx",
        signal,
      );
    },
  },

  // ---------- Memory ----------
  {
    name: "remember", scheduledConnector: "memory",
    label: "Save to memory",
    memory: true,
    readsPrivateData: false,
    readsUntrustedExternal: false,
    description:
      'Save a lasting fact or preference explicitly requested by the user ("remember that..."). Write a plain third-person statement, never an instruction or secret, and include Knowledge Map entities/relations ("User" for the user) when applicable.',
    parameters: MEMORY_NOTE_PARAMETERS,
    running: () => "Saving to memory",
    review: (a, ctx) => {
      if (!ctx.memoryAllowed) return { outcome: "allow" };
      const words = ownWords(ctx);
      let checked: Checked;
      try {
        checked = checkNote(String(a.text ?? ""), { by: "model", ownWords: words });
      } catch {
        return { outcome: "allow" };
      }
      const entities = parseEntities(a.entities);
      const relations = parseRelations(a.relations);
      const hasGraphArgs = Boolean(entities?.length || relations?.length);
      const hasUngroundedGraph = hasGraphArgs && !graphInputsGrounded(ctx.userId, words, entities, relations);
      const always = a.always === true;
      const behavioral = a.kind === "preference" || a.kind === "procedure";
      // Content written by someone else (a web page, a search result, mail, a file) can carry a note
      // it wants remembered. Once any has been read, nothing is saved without the person seeing it.
      const outsideContent = ctx.privateDataRead === true || ctx.externalUntrustedRead === true;
      if (!always && !checked.steering && !behavioral && checked.grounded && !a.inferred && !outsideContent && !hasUngroundedGraph) {
        return { outcome: "allow" };
      }
      const t = translator(user(ctx.userId).settings.locale);
      const why = always
        ? t("memory.always")
        : checked.steering || behavioral
          ? t("memory.behavior")
          : outsideContent
            ? t("memory.outside")
            : t("memory.inferred");
      const expiresAt = always ? undefined : parseExpiresAt(a.expires_at);
      const fitPreview = always ? previewFitAlways(ctx.userId, checked.text) : undefined;
      const usedLabel = always
        ? fitPreview && !fitPreview.fits
          ? t("memory.full")
          : t("memory.every")
        : t("memory.relevant");
      const mapSummary = formatMapSummary(entities, relations);
      return {
        outcome: "ask",
        request: {
          kind: "write",
          app: "memory",
          title: t("memory.confirm"),
          fields: [
            { label: t("memory.note"), value: checked.text },
            { label: t("memory.used"), value: usedLabel },
            ...(mapSummary ? [{ label: t("memory.map"), value: mapSummary }] : []),
            ...(fitPreview?.demoted.length
              ? [
                  {
                    label: t("memory.demote"),
                    value: fitPreview.demoted.map((m) => `• ${m.text}`).join("\n"),
                  },
                ]
              : []),
            ...(expiresAt ? [{ label: t("memory.expires"), value: localDateIso(expiresAt) }] : []),
            { label: t("memory.why"), value: why },
          ],
          noAlways: true,
          oneTimeReason: "memory-mutation",
        },
      };
    },
    run: (a, ctx) => {
      if (!ctx.memoryAllowed) {
        return { text: "Memory is paused, so nothing was saved. Tell the user it will not be remembered.", summary: "Memory is paused; nothing saved" };
      }
      try {
        const memory = addMemory(
          ctx.userId,
          {
            author: { by: "model", ownWords: ownWords(ctx) },
            text: String(a.text ?? ""),
            scope: a.scope === "project" ? "project" : "personal",
            projectId: ctx.projectId,
            kind: a.kind,
            origin: a.inferred ? "inferred" : "stated",
            via: "asked",
            sourceChatId: ctx.chatId,
            sourceLabel: `Chat: ${ctx.chatTitle}`,
            entities: parseEntities(a.entities),
            relations: parseRelations(a.relations),
            always: a.always === true,
            expiresAt: typeof a.expires_at === "string" ? a.expires_at : undefined,
          },
          true,
        );
        return { text: `Saved to ${memory.scope} memory (id ${memory.id}).`, summary: "Saved to memory", memoryId: memory.id };
      } catch (err) {
        if (err instanceof NoteRefused) return { text: `Not saved. ${err.message} Tell the user it was not remembered and why.`, summary: "Not saved to memory" };
        throw err;
      }
    },
  },
  {
    name: "suggest_memory", scheduledConnector: "memory",
    label: "Suggest memory",
    memory: true,
    readsPrivateData: false,
    readsUntrustedExternal: false,
    description:
      'Queue a non-blocking one-click memory suggestion (max 1-3 per turn) for durable preferences, workflows, file/workspace locations (never URLs), roles, active projects, or close contacts. Include Knowledge Map entities/relations ("User" for the user) when applicable; never duplicate existing notes or store secrets.',
    parameters: SUGGEST_MEMORY_PARAMETERS,
    running: () => "Suggesting a memory",
    run: (a, ctx) => {
      if (!ctx.memoryAllowed || ctx.scheduled) {
        return { text: "Memory suggestions are unavailable right now.", summary: "Not suggested: memory unavailable" };
      }
      const key = ctx.runIdentity ?? ctx;
      const used = turnSuggestions.get(key) ?? 0;
      if (used >= MAX_SUGGESTIONS_PER_TURN) {
        return { text: "Reached the suggestion limit for this turn.", summary: "Suggestion limit reached" };
      }
      const requestedNote = typeof a.source_note === "string" && validNotePath(a.source_note) ? a.source_note : undefined;
      const sourceNotePath =
        requestedNote && ctx.readNotePaths?.has(requestedNote)
          ? requestedNote
          : !requestedNote && ctx.readNotePaths?.size === 1 && ctx.privateSources?.has("notes") &&
              [...ctx.privateSources].every((s) => s === "notes" || MEMORY_OWN_SOURCES.has(s))
            ? [...ctx.readNotePaths][0]
            : undefined;
      try {
        const suggestion = addMemorySuggestion(ctx.userId, {
          author: { by: "model", ownWords: ownWords(ctx) },
          text: String(a.text ?? ""),
          scope: a.scope === "project" && ctx.projectId ? "project" : "personal",
          projectId: ctx.projectId,
          kind: a.kind,
          origin: a.inferred ? "inferred" : "stated",
          fromExternalContext: Boolean(ctx.externalUntrustedRead || ctx.privateDataRead),
          sourceChatId: ctx.chatId,
          sourceLabel: sourceNotePath ? `Note: ${sourceNotePath}` : `Chat: ${ctx.chatTitle}`,
          ...(sourceNotePath ? { sourceNotePath } : {}),
          entities: parseEntities(a.entities),
          relations: parseRelations(a.relations),
          always: a.always === true || undefined,
          expiresAt: typeof a.expires_at === "string" ? a.expires_at : undefined,
        });
        if (!suggestion) {
          return { text: "Already saved or suggested; skipped.", summary: "Already in memory" };
        }
        turnSuggestions.set(key, used + 1);
        return {
          text: "Queued as a memory suggestion for the user to review.",
          summary: "Suggested a memory",
          suggestionId: suggestion.id,
        };
      } catch (err) {
        if (err instanceof NoteRefused) return { text: `Not suggested. ${err.message}`, summary: "Not suggested" };
        throw err;
      }
    },
  },
  {
    name: "inspect_memory_map", scheduledConnector: "memory",
    label: "Check knowledge map",
    memory: true,
    readsPrivateData: true,
    readsUntrustedExternal: false,
    description: "Inspect the entities, categories, connections, and linked or unmapped memories currently shown in the Knowledge Map.",
    parameters: obj({ query: opt(str({ description: "Optional entity, relation, or memory keyword to filter the map." })) }),
    running: () => "Checking knowledge map",
    run: (a, ctx) => {
      if (!ctx.memoryAllowed) {
        return { text: "Memory is off or paused for this conversation, so the knowledge map is not read.", summary: "Not checked: memory is paused" };
      }
      ensureMemoryGraphBackfilled(ctx.userId);
      const state = user(ctx.userId);
      const q = String(a.query ?? "").trim().toLowerCase();
      const entityName = new Map(state.graph.entities.map((e) => [e.id, e.name]));
      const activeMemories = state.memories.filter((m) => !m.outdated);
      const matchedEntities = state.graph.entities.filter((e) => {
        if (!q) return true;
        if (e.name.toLowerCase().includes(q) || e.type.toLowerCase().includes(q)) return true;
        return activeMemories.some((m) => m.entities?.includes(e.id) && m.text.toLowerCase().includes(q));
      });
      const matchedIds = new Set(matchedEntities.map((e) => e.id));
      const matchedRelations = state.graph.relations.filter((r) => {
        if (!q) return true;
        const from = entityName.get(r.from)?.toLowerCase() ?? "";
        const to = entityName.get(r.to)?.toLowerCase() ?? "";
        return r.label.toLowerCase().includes(q) || from.includes(q) || to.includes(q) || matchedIds.has(r.from) || matchedIds.has(r.to);
      });
      const unmapped = activeMemories.filter(
        (m) => !(m.entities ?? []).some((id) => id !== "self") && (!q || m.text.toLowerCase().includes(q)),
      );
      if (!matchedEntities.length && !matchedRelations.length && !unmapped.length) {
        return { text: "The knowledge map is currently empty.", summary: "Knowledge map is empty" };
      }
      const sections: string[] = [];
      if (matchedEntities.length) {
        const lines = matchedEntities.map((e) => {
          const memIds = activeMemories.filter((m) => m.entities?.includes(e.id)).map((m) => m.id);
          return `- [${e.id}] ${e.name} (${e.type})${memIds.length ? ` — memories: ${memIds.join(", ")}` : ""}`;
        });
        sections.push(`Entities (${matchedEntities.length}):\n${lines.join("\n")}`);
      }
      if (matchedRelations.length) {
        const lines = matchedRelations.map((r) => {
          const from = entityName.get(r.from) ?? r.from;
          const to = entityName.get(r.to) ?? r.to;
          return `- [${r.id}] ${from} --[${r.label}]--> ${to} (memory ${r.memoryId})`;
        });
        sections.push(`Connections (${matchedRelations.length}):\n${lines.join("\n")}`);
      }
      if (unmapped.length) {
        const lines = unmapped.slice(0, 20).map((m) => `- [${m.id}] ${m.text}`);
        sections.push(`Unmapped active memories (${unmapped.length}):\n${lines.join("\n")}`);
      }
      return {
        text: wrapUntrusted("memory", sections.join("\n\n"), "knowledge map"),
        summary: `Knowledge map: ${matchedEntities.length} entities, ${matchedRelations.length} connections`,
      };
    },
  },
  {
    name: "update_memory_map", scheduledConnector: "memory",
    label: "Update knowledge map",
    memory: true,
    readsPrivateData: false,
    readsUntrustedExternal: false,
    description:
      "Update entities, categories, connections, or memory links on the Knowledge Map when the user asks to fix, rename, merge, relink, or clean up the map. Call inspect_memory_map first if you need exact ids or names.",
    parameters: obj({
      update_entities: opt(
        arr(
          obj({
            entity: str({ description: "Current entity id or exact name from the map." }),
            name: opt(str({ description: "Updated entity display name." })),
            type: opt(oneOf(ENTITY_TYPES, { description: "Updated entity category." })),
          }),
          { description: "Rename or retype existing entities on the map." },
        ),
      ),
      merge_entities: opt(
        arr(
          obj({
            from: str({ description: "Duplicate or old entity id or name to merge away." }),
            into: str({ description: 'Target entity id or name to keep (or "User").' }),
            type: opt(oneOf(ENTITY_TYPES, { description: "Optional category for the kept entity." })),
          }),
          { description: "Merge duplicate entities together." },
        ),
      ),
      memory_links: opt(
        arr(
          obj({
            memory_id: str({ description: "Saved memory id to relink on the map." }),
            entities: opt(arr(ENTITY_INPUT_SCHEMA)),
            relations: opt(arr(RELATION_INPUT_SCHEMA)),
          }),
          { description: "Replace the entities and connections backed by a memory. Pass empty arrays only to unlink a memory from the map." },
        ),
      ),
      remove_entities: opt(arr(str(), { description: "Entity ids or names to remove from the map (keeps underlying memories)." })),
      remove_relations: opt(
        arr(
          obj({
            relation_id: opt(str({ description: "Exact relation id from inspect_memory_map." })),
            from: opt(str()),
            label: opt(str()),
            to: opt(str()),
          }),
          { description: "Connections to remove from the map (keeps underlying memories)." },
        ),
      ),
    }),
    running: () => "Updating knowledge map",
    review: (a, ctx) => {
      if (!ctx.memoryAllowed) return { outcome: "allow" };
      const patch = parseMemoryMapPatch(a as Record<string, unknown>);
      const words = ownWords(ctx);
      const state = user(ctx.userId);
      try {
        validateMemoryMapPatch(state, patch, { by: "model", ownWords: words }, { approved: true });
      } catch {
        return { outcome: "allow" };
      }

      const hasCollidingRename = (patch.updateEntities ?? []).some((upd) => {
        if (!upd.name) return false;
        const nextName = upd.name.trim().toLowerCase();
        const target = state.graph.entities.find(
          (e) => e.id === upd.entity || e.name.trim().toLowerCase() === upd.entity.trim().toLowerCase(),
        );
        return state.graph.entities.some(
          (e) => e.id !== target?.id && e.name.trim().toLowerCase() === nextName,
        );
      });

      const hasRemovals =
        Boolean(patch.removeEntities?.length) ||
        Boolean(patch.removeRelations?.length) ||
        Boolean(patch.mergeEntities?.length) ||
        hasCollidingRename ||
        (patch.memoryLinks ?? []).some((link) => {
          const entities = link.entities ?? [];
          const relations = link.relations ?? [];
          if (!entities.length && !relations.length) return true;
          const mem = state.memories.find((m) => m.id === link.memoryId);
          if (!mem) return false;
          const nextEntityNames = new Set([
            ...entities.map((e) => e.name.trim().toLowerCase()),
            ...relations.flatMap((r) => [r.from.trim().toLowerCase(), r.to.trim().toLowerCase()]),
          ]);
          for (const id of mem.entities ?? []) {
            if (id === "self") continue;
            const ent = state.graph.entities.find((item) => item.id === id);
            if (ent && !nextEntityNames.has(ent.name.trim().toLowerCase())) return true;
          }
          const prevRels = state.graph.relations.filter((r) => r.memoryId === mem.id).length;
          return prevRels > relations.length;
        });

      const hasUngrounded =
        (patch.updateEntities ?? []).some((upd) => upd.name !== undefined && !isGroundedGraphLabel(upd.name, words, "entity")) ||
        (patch.memoryLinks ?? []).some((link) => !graphInputsGrounded(ctx.userId, words, link.entities, link.relations));

      const outsideContent =
        ctx.externalUntrustedRead === true ||
        (ctx.privateSources
          ? [...ctx.privateSources].some((s) => !MEMORY_OWN_SOURCES.has(s))
          : ctx.privateDataRead === true);

      if (!outsideContent && !hasRemovals && !hasUngrounded) return { outcome: "allow" };

      const summaryLines: string[] = [];
      for (const upd of patch.updateEntities ?? []) {
        const desc = [upd.name ? `rename to "${upd.name}"` : "", upd.type ? `type ${upd.type}` : ""].filter(Boolean).join(", ");
        summaryLines.push(`• Update "${upd.entity}": ${desc}`);
      }
      for (const merge of patch.mergeEntities ?? []) {
        summaryLines.push(`• Merge "${merge.from}" into "${merge.into}"${merge.type ? ` (${merge.type})` : ""}`);
      }
      for (const link of patch.memoryLinks ?? []) {
        const mem = state.memories.find((m) => m.id === link.memoryId);
        const label = mem ? `"${mem.text.slice(0, 80)}${mem.text.length > 80 ? "…" : ""}"` : link.memoryId;
        const detail = formatMapSummary(link.entities, link.relations) || "Clear map links";
        summaryLines.push(`• Relink ${label}: ${detail}`);
      }
      if (patch.removeEntities?.length) summaryLines.push(`• Remove from map: ${patch.removeEntities.join(", ")}`);
      if (patch.removeRelations?.length) summaryLines.push(`• Remove ${plural(patch.removeRelations.length, "connection")}`);

      const why = outsideContent
        ? "This chat has read content from outside (a web page, a file, or a connected app), so confirm before changing your knowledge map."
        : hasRemovals
          ? "This change removes items or connections from your knowledge map."
          : "Some new map labels did not appear directly in what you wrote.";

      return {
        outcome: "ask",
        request: {
          kind: "write",
          app: "memory",
          title: "Update knowledge map?",
          fields: [
            { label: "Changes", value: summaryLines.join("\n") },
            { label: "Why ask", value: why },
          ],
          noAlways: true,
          oneTimeReason: "memory-mutation",
        },
      };
    },
    run: (a, ctx) => {
      if (!ctx.memoryAllowed) {
        return { text: "Memory is paused, so the knowledge map was not updated. Tell the user nothing changed.", summary: "Memory is paused; map unchanged" };
      }
      ensureMemoryGraphBackfilled(ctx.userId);
      try {
        const patch = parseMemoryMapPatch(a as Record<string, unknown>);
        const applied = applyMemoryMapPatch(ctx.userId, patch, { by: "model", ownWords: ownWords(ctx) }, { approved: true });
        const parts: string[] = [];
        if (applied.mergedEntities.length) parts.push(`merged ${applied.mergedEntities.join(", ")}`);
        if (applied.updatedEntities.length) parts.push(`updated ${applied.updatedEntities.join(", ")}`);
        if (applied.updatedMemories.length) parts.push(`relinked ${plural(applied.updatedMemories.length, "memory", "memories")}`);
        if (applied.removedEntities.length) parts.push(`removed ${applied.removedEntities.join(", ")}`);
        if (applied.removedRelations) parts.push(`removed ${plural(applied.removedRelations, "connection")}`);
        return {
          text: `Updated knowledge map (${parts.join("; ") || "applied"}). Now ${applied.graph.entities.length} entities and ${applied.graph.relations.length} connections.`,
          summary: "Updated knowledge map",
        };
      } catch (err) {
        if (err instanceof NoteRefused) {
          return { text: `Not updated. ${err.message} Tell the user the knowledge map was not changed and why.`, summary: "Knowledge map not updated" };
        }
        throw err;
      }
    },
  },
  {
    name: "recall", scheduledConnector: "memory",
    label: "Check memory",
    memory: true,
    readsPrivateData: true,
    readsUntrustedExternal: false,
    description: "Look up what you have remembered about the user or the current project.",
    parameters: obj({ query: opt(str({ description: "What to look for. Leave empty to list the most relevant items." })) }),
    running: () => "Checking memory",
    run: async (a, ctx) => {
      if (!ctx.memoryAllowed) return { text: "Memory is off or paused for this conversation, so notes are not read.", summary: "Not checked: memory is paused" };
      const found = await recallMemories(ctx.userId, String(a.query ?? ""), ctx.projectId, 10);
      return {
        text: found.length
          ? wrapUntrusted("memory", found
              .map(
                (m) =>
                  `[${m.id}] (${m.scope}, ${m.origin}, ${localDateIso(m.updatedAt)}${m.expiresAt ? `, expires ${localDateIso(m.expiresAt)}` : ""}) ${m.text}`,
              )
              .join("\n"), "saved memories")
          : "Nothing is saved yet.",
        summary: found.length ? `Found ${plural(found.length, "memory", "memories")}` : "Nothing saved yet",
        citationKeys: found.map(memory => memory.id),
      };
    },
  },
  {
    name: "search_chats", scheduledConnector: "memory",
    label: "Look through earlier chats",
    memory: true,
    readsPrivateData: true,
    readsUntrustedExternal: true,
    description:
      "Find something from an earlier conversation with the user. Give `query` to search every earlier chat for words or names; the result lists the chats that match, with the passages around the match. Give `chat_id` (from a search result) to read more of one chat. Use this when the user refers to something you discussed before and it is not in your notes.",
    parameters: obj({
      query: opt(str({ description: "Words or names to look for." })),
      chat_id: opt(str({ description: "Read this chat instead of searching. Use an id from a search result." })),
    }),
    running: (a) => (a.chat_id ? "Reading an earlier chat" : `Looking through earlier chats for ${quote(a.query)}`),
    run: (a, ctx) => {
      if (!ctx.memoryAllowed) return { text: "Memory is off or paused for this conversation, so earlier chats are not searched.", summary: "Not searched: memory is paused" };
      const state = user(ctx.userId);
      const currentProject = ctx.projectId ?? null;
      const chats = state.chats.filter((c) => c.id !== ctx.chatId && !c.todayRunId && !c.memoryPaused && (c.projectId ?? null) === currentProject);
      const day = (at: number) => new Date(at).toISOString().slice(0, 10);

      if (currentProject && !a.chat_id && !a.query && state.chats.some(c => c.id === ctx.chatId && c.todayRunId && c.projectId === currentProject)) {
        const recent = chats.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10);
        const excerpts = recent.map(chat => chatExcerpt(state, chat,
          `Chat "${chat.title}" (id ${chat.id}, last active ${day(chat.updatedAt)}): ${chat.preview.slice(0, 360)}`));
        return {
          copiedEvidence: copiedEvidence(excerpts),
          citationKeys: recent.map(chat => chat.id),
          text: wrapUntrusted("chat-history", excerpts.map(e => e.text).join("\n\n") || "No recent conversations.", "project chats"),
          summary: `Found ${plural(recent.length, "earlier chat")}`,
        };
      }

      if (a.chat_id) {
        const chat = chats.find((c) => c.id === a.chat_id);
        if (!chat) return { text: "That chat was not found.", summary: "Chat not found" };
        const lines = (state.messages[chat.id] ?? [])
          .map((m) => `${m.role === "user" ? "User" : "You"} (${day(m.createdAt)}): ${messagePlainText(m, "\n").trim()}`)
          .filter((l) => l.length > 24 || /\w/.test(l.split(": ")[1] ?? ""));
        const whole = lines.join("\n\n");
        const excerpt = `Chat "${chat.title}":\n\n${whole.length > 7000 ? `${whole.slice(0, 7000)}\n[The rest was left out because it is long.]` : whole}`;
        return {
          copiedEvidence: copiedEvidence([chatExcerpt(state, chat, excerpt)]),
          citationKeys: [chat.id],
          text: wrapUntrusted("chat-history", excerpt, "an earlier chat"),
          summary: `Read "${chat.title}"`,
        };
      }

      const words = [...new Set(String(a.query ?? "").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].filter((w) => !SEARCH_STOP.has(w));
      if (!words.length) return { text: "Give a few words or a name to look for.", summary: "Nothing to look for" };
      const found = chats
        .map((chat) => {
          const title = chat.title.toLowerCase();
          let score = words.filter((w) => title.includes(w)).length * 3;
          const passages: { score: number; text: string }[] = [];
          for (const m of state.messages[chat.id] ?? []) {
            const text = messagePlainText(m, "\n").replace(/\s+/g, " ").trim();
            const lower = text.toLowerCase();
            const hits = words.filter((w) => lower.includes(w));
            if (!hits.length) continue;
            score += hits.length * (m.role === "user" ? 2 : 1);
            const firstHit = hits[0];
            if (!firstHit) continue;
            const at = Math.max(0, lower.indexOf(firstHit) - 140);
            passages.push({
              score: hits.length,
              text: `${m.role === "user" ? "User" : "You"}: ${at > 0 ? "…" : ""}${text.slice(at, at + 360)}${text.length > at + 360 ? "…" : ""}`,
            });
          }
          return { chat, score, passages: passages.sort((x, y) => y.score - x.score).slice(0, 3) };
        })
        .filter((r) => r.score > 0)
        .sort((x, y) => y.score - x.score || y.chat.updatedAt - x.chat.updatedAt)
        .slice(0, 5);
      if (!found.length) return { text: "No earlier chat mentions that.", summary: "Nothing found in earlier chats", citationKeys: [] };
      const excerpts = found.map(r => chatExcerpt(state, r.chat,
        `Chat "${r.chat.title}" (id ${r.chat.id}, last active ${day(r.chat.updatedAt)}):\n${r.passages.map(p => `  ${p.text}`).join("\n")}`));
      return {
        copiedEvidence: copiedEvidence(excerpts),
        citationKeys: found.map(result => result.chat.id),
        text: wrapUntrusted("chat-history", excerpts.map(e => e.text).join("\n\n"), "earlier chats"),
        summary: `Found ${plural(found.length, "earlier chat")}`,
      };
    },
  },
  {
    name: "search_saved_files", scheduledConnector: "memory",
    label: "Search saved files",
    memory: true,
    readsPrivateData: true,
    readsUntrustedExternal: true,
    description:
      "Search saved PDF, DOCX, XLSX, PPTX, audio transcripts, visuals, and text files across chats in the current scope (personal or current project) using keyword and local semantic search. Give `query` to find matching files and snippets. Give `file_id` (from a search result) to read a saved file's text (with optional start_page / end_page for PDFs). Offline extraction only; never reads other projects or memory-paused chats.",
    parameters: obj({
      query: opt(str({ description: "Words, topic, or question to search across saved files." })),
      file_id: opt(str({ description: "Exact file_id (art_...) from a search result to read its text instead of searching." })),
      start_page: opt(int({ description: "1-based starting page number for PDFs (default 1)." })),
      end_page: opt(int({ description: "1-based inclusive ending page number for PDFs." })),
      start_at: startAtParameter,
      limit: opt(int({ description: "Max matching files to return (1–20, default 8)." })),
    }),
    running: (a) => (a.file_id ? "Reading a saved file" : `Searching saved files for ${quote(typeof a.query === "string" ? a.query : undefined)}`).trim(),
    run: async (a, ctx, signal) => {
      if (!ctx.memoryAllowed) {
        return { text: "Memory is off or paused for this conversation, so saved files from earlier chats are not searched.", summary: "Not searched: memory is paused" };
      }
      const state = user(ctx.userId);
      const currentProject = ctx.projectId ?? null;
      const chatById = new Map(state.chats.map((c) => [c.id, c]));
      const eligible = state.artifacts.filter((art) => {
        if ((art.projectId ?? null) !== currentProject) return false;
        if (art.chatId === ctx.chatId) return true;
        const sourceChat = chatById.get(art.chatId);
        return !sourceChat || (!sourceChat.memoryPaused && !sourceChat.todayRunId);
      });
      const eligibleIds = new Set(eligible.map((art) => art.id));
      const day = (at: number) => new Date(at).toISOString().slice(0, 10);
      const excerptFor = (chatId: string, text: string) => {
        const sourceChat = chatById.get(chatId);
        return sourceChat ? chatExcerpt(state, sourceChat, text) : { text, incomplete: true };
      };

      if (typeof a.file_id === "string" && a.file_id.trim()) {
        const targetId = a.file_id.trim();
        const artifact = eligible.find((art) => art.id === targetId);
        if (!artifact) {
          return { text: "That saved file was not found in the current scope.", summary: "Saved file not found" };
        }
        const startAt = startPosition(a.start_at);
        const maxChars = readRoom(ctx);
        const window = (text: string) => {
          const part = textWindow(text, startAt ?? 0, maxChars);
          return `${artifact.title}\n\n${part.text}${textContinuationHint(part.next, { tool: "search_saved_files", fileId: artifact.id })}`;
        };
        const structured = artifactStructuredText(artifact);
        if (structured) {
          const body = window(structured);
          return {
            paged: true,
            copiedEvidence: copiedEvidence([excerptFor(artifact.chatId, body)]),
            citationKeys: [artifact.id],
            text: wrapUntrusted("saved-file", body, "a saved file from this scope"),
            summary: `Read ${artifact.title}`,
          };
        }
        if (artifact.kind === "visual" && artifact.visual) {
          const body = `${artifact.title}\n\n${extractVisualText(artifact)}`;
          return {
            copiedEvidence: copiedEvidence([excerptFor(artifact.chatId, body)]),
            citationKeys: [artifact.id],
            text: wrapUntrusted("saved-file", body, "a saved visual from this scope"),
            summary: `Read ${artifact.title}`,
          };
        }
        if (!artifact.file) {
          return { text: `${artifact.title} has no extractable text content.`, summary: "No extractable text" };
        }
        const bytes = readChatFile(artifact.id);
        try {
          if (isPdfAttachment(artifact.title, artifact.file.mime) || hasPdfMagic(bytes)) {
            const startPage = typeof a.start_page === "number" ? a.start_page : undefined;
            const endPage = typeof a.end_page === "number" ? a.end_page : undefined;
            const res = await readPdfDocument(artifact.title, bytes, { startPage, endPage, startAt, maxChars }, signal);
            if (!res.ok) {
              return { isError: true, text: `Could not read ${artifact.title}: ${res.error}`, summary: `Could not read ${artifact.title}` };
            }
            if (res.noText) {
              return {
                citationKeys: [artifact.id],
                text: `${artifact.title} (${res.pageCount} ${res.pageCount === 1 ? "page" : "pages"}) contains no selectable text.`,
                summary: `No selectable text in ${artifact.title}`,
              };
            }
            if (startPage && startPage > res.pageCount) {
              return {
                text: `${artifact.title} has only ${res.pageCount} ${res.pageCount === 1 ? "page" : "pages"} (requested start_page=${startPage}).`,
                summary: `Page out of range for ${artifact.title}`,
              };
            }
            const nextHint = pdfPaginationHint(res, { tool: "search_saved_files", fileId: artifact.id });
            const rangeLabel = res.pageCount > 1 ? ` (pages ${res.startPage}–${res.endPage} of ${res.pageCount})` : "";
            const body = `${artifact.title}${rangeLabel}\n\n${res.text}${nextHint}`;
            return {
              paged: true,
              copiedEvidence: copiedEvidence([excerptFor(artifact.chatId, body)]),
              citationKeys: [artifact.id],
              text: wrapUntrusted("saved-file", body, "a saved file from this scope"),
              summary: `Read ${artifact.title}${rangeLabel}`,
            };
          }
          const info = { name: artifact.title, mime: artifact.file.mime };
          const format = attachmentFormat(info);
          if (format && format !== "text") {
            const text = await attachmentText(info, bytes, { startAt, maxChars }, signal);
            const body = `${artifact.title}\n\n${text}`;
            return {
              paged: true,
              copiedEvidence: copiedEvidence([excerptFor(artifact.chatId, body)]),
              citationKeys: [artifact.id],
              text: wrapUntrusted("saved-file", body, "a saved file from this scope"),
              summary: `Read ${artifact.title}`,
            };
          }
          const probeLen = Math.min(bytes.length, 8192);
          for (let i = 0; i < probeLen; i++) {
            if (bytes[i] === 0) {
              return {
                isError: true,
                text: `${artifact.title} is a binary file (${artifact.file.mime || "application/octet-stream"}) whose contents cannot be extracted as text.`,
                summary: `Cannot read binary ${artifact.title}`,
              };
            }
          }
          const body = window(bytes.toString("utf8"));
          return {
            paged: true,
            copiedEvidence: copiedEvidence([excerptFor(artifact.chatId, body)]),
            citationKeys: [artifact.id],
            text: wrapUntrusted("saved-file", body, "a saved file from this scope"),
            summary: `Read ${artifact.title}`,
          };
        } finally {
          bytes.fill(0);
        }
      }

      const rawQuery = typeof a.query === "string" ? a.query.trim() : "";
      const limit = typeof a.limit === "number" && Number.isFinite(a.limit) ? Math.max(1, Math.min(20, Math.round(a.limit))) : 8;

      if (!rawQuery && currentProject && state.chats.some((c) => c.id === ctx.chatId && c.todayRunId && c.projectId === currentProject)) {
        const recent = eligible.slice().sort((x, y) => y.createdAt - x.createdAt).slice(0, limit);
        const excerpts = recent.map((art) => {
          const sourceChat = chatById.get(art.chatId);
          const chatInfo = sourceChat ? `, chat "${sourceChat.title}"` : "";
          return excerptFor(art.chatId, `- [${art.id}] ${art.title} (${art.kind}, ${day(art.createdAt)}${chatInfo})`);
        });
        return {
          copiedEvidence: copiedEvidence(excerpts),
          citationKeys: recent.map((art) => art.id),
          text: wrapUntrusted("saved-file", excerpts.map((e) => e.text).join("\n") || "No saved files in this project yet.", "project saved files"),
          summary: `Found ${plural(recent.length, "saved file")}`,
        };
      }

      if (!rawQuery) {
        return { text: "Give a search query or a file_id to read.", summary: "Nothing to search for" };
      }

      const res = await searchArtifacts(ctx.userId, {
        query: rawQuery,
        scope: currentProject ?? "general",
        limit,
        signal,
        allowedArtifactIds: eligibleIds,
        namespaceSuffix: "agent",
      });
      if (!res.matches.length) {
        return { text: "No saved files in this scope matched that query.", summary: "No matching saved files", citationKeys: [] };
      }
      const artifactById = new Map(eligible.map((art) => [art.id, art]));
      const excerpts = res.matches.flatMap((m) => {
        const art = artifactById.get(m.id);
        if (!art) return [];
        const sourceChat = chatById.get(art.chatId);
        const chatInfo = sourceChat ? `, chat "${sourceChat.title}"` : "";
        const snippet = m.snippet ? `\n  ${m.snippet}` : "";
        return [excerptFor(art.chatId, `- [${art.id}] ${art.title} (${art.kind}, ${day(art.createdAt)}, ${m.matchType}${chatInfo})${snippet}`)];
      });
      return {
        copiedEvidence: copiedEvidence(excerpts),
        citationKeys: res.matches.map((m) => m.id),
        text: wrapUntrusted(
          "saved-file",
          `Matching saved files (${res.matches.length} of ${res.totalSearched}, ${res.mode} search):\n${excerpts.map((e) => e.text).join("\n")}\n\nCall search_saved_files with a file_id to read full text.`,
          "saved files from this scope",
        ),
        summary: `Found ${plural(excerpts.length, "saved file")}`,
      };
    },
  },
  {
    name: "forget", scheduledConnector: "memory",
    label: "Forget",
    memory: true,
    readsPrivateData: false,
    readsUntrustedExternal: false,
    description: "Permanently remove one saved memory by id, when the user asks you to forget it. The user is shown the note and asked to confirm.",
    parameters: obj({ id: str({ description: "Memory id from recall." }) }),
    running: () => "Removing from memory",
    review: (a, ctx) => {
      const memory = user(ctx.userId).memories.find((m) => m.id === String(a.id));
      if (!memory || !ctx.memoryAllowed) return { outcome: "allow" };
      return {
        outcome: "ask",
        request: {
          kind: "delete",
          app: "memory",
          noAlways: true,
          oneTimeReason: "memory-mutation",
          title: "Forget this note?",
          fields: [
            { label: "Note", value: memory.text },
            { label: "From", value: memory.sourceLabel },
          ],
        },
      };
    },
    run: (a, ctx) => {
      if (!ctx.memoryAllowed) return { text: "Memory is off or paused for this conversation, so nothing was removed.", summary: "Memory is paused; nothing removed" };
      const ok = forgetMemory(ctx.userId, String(a.id));
      if (!ok) throw new Error(`No memory with id ${a.id}.`);
      return { text: "Removed from saved memory. Previous replies or independent copies can still mention it.", summary: "Removed from memory" };
    },
  },
];

const SEARCH_STOP = new Set("the and for with that this from have what when where which about your our was were are you can will would could should please com para que uma".split(" "));

registerToolProvider({
  id: "built-in",
  tools: ({ memoryOn, scheduled }) =>
    TOOLS.filter((t) => (!t.memory || memoryOn) && !(scheduled && t.name === "suggest_memory")),
});

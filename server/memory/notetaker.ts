// Background memory reviewer. After each finished exchange it reads recent context and decides
// what lasting facts to save, update, or retire.

import { bindChatProject, effectiveChatModel, modelSelectionKey } from "../disclosure/model-transfer.ts";
import { buildNotetakerInstructions } from "../disclosure/auxiliary-input.ts";
import { resolveBackgroundModel } from "../engine/background-model.ts";
import { messagePlainText } from "../../shared/chat.ts";
import { ALWAYS_BUDGET, type Chat, type ChatMessage, type Memory, type MemoryKind, type MemorySuggestion, type ModelRef } from "../../shared/types.ts";
import { completeOnce, ModelConsentRequired } from "../core/providers.ts";
import { permissionRevision } from "../security/permission-revision.ts";
import { generation, user } from "../store/db.ts";
import { checkNote, inert, NoteRefused, oneLine } from "./guard.ts";
import { recallMemories } from "./recall.ts";
import { addMemory, addMemorySuggestion, alwaysNotes, alwaysSize, applyMemoryMapPatch, type EntityInput, localDateIso, parseExpiresAt, type RelationInput, SELF_ID, updateMemory } from "./store.ts";

export interface Exchange {
  said: string;
  answered: string;
}

interface NoteOp {
  text: string;
  kind?: string;
  scope?: string;
  origin?: string;
  always?: boolean;
  expires_at?: string | null;
  entities?: EntityInput[];
  relations?: RelationInput[];
}

interface Review {
  notes?: NoteOp[];
  updates?: { id: string; text?: string; always?: boolean; expires_at?: string | null; entities?: EntityInput[]; relations?: RelationInput[] }[];
  outdated?: { id: string; replaced_by_note?: number }[];
}

const KINDS: MemoryKind[] = ["preference", "fact", "decision", "task", "procedure"];



function parse(text: string): Review | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1)) as Review;
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

export interface ReviewResult {
  saved: Memory[];
  suggested: MemorySuggestion[];
  updated: Memory[];
  retired: Memory[];
}

const COMMON = new Set(
  "their them they this that with from have will would about prefers works work lives when what which were been being than then also into over more most some such only very just like does doing done make made want wants need needs every always never sobre para pelo pela " +
  "cette avec pour dans elle leur plus aussi quand sont dass diese dieser eine einen nicht seine ihre wird haben sehr auch questo questa sono della nella anche molto quando este esta pero como cuando donde tambien".split(" "),
);
const GREETING = /^(?:(?:hi|hello|hey)(?: there)?|good (?:morning|afternoon|evening|night)|bye|goodbye|olá|ola|oi|bom dia|boa (?:tarde|noite)|tchau|здравей(?:те)?|добро утро|добър ден|добър вечер|чао|bonjour|bonsoir|salut|bonne (?:journée|soirée|nuit)|au revoir|hallo|guten (?:morgen|tag|abend)|gute nacht|servus|tschüss?|auf wiedersehen|ciao|salve|buongiorno|buonasera|buonanotte|arrivederci|hola|buenos días|buenas (?:tardes|noches)|adiós|hasta luego)[.!,? ]*$/iu;
const ACK = /^(ok(ay)?|yes|yep|yeah|no|nope|sure|thanks?( you)?|thx|great|good|nice|perfect|cool|got it|go ahead|do it|send it|please do|continue|stop|cancel|never ?mind|done|sim|não|nao|beleza|valeu|obrigad[oa]|perfeito|pode fazer|pronto|oui|non|merci|parfait|d['’]accord|vas-y|c['’]est bon|continue[rz]?|ja|nein|danke(?: schön)?|bitte|perfekt|gut|passt|alles klar|mach weiter|weiter|fertig|s[iìí]|grazie|perfetto|va bene|fatto|continua|gracias|perfecto|vale|de acuerdo|hecho|adelante|sigue)[.!]*$/i;

function earlierTurns(list: ChatMessage[], said: string): string[] {
  const done = list.filter((m) => m.role === "user" || m.status === "done");
  let end = done.length;
  for (let i = done.length - 1; i >= 0; i--) {
    const msg = done[i];
    if (msg && msg.role === "user" && (msg.text ?? "").trim() === said) {
      end = i;
      break;
    }
  }
  return done
    .slice(Math.max(0, end - 4), end)
    .map((m) => ({ who: m.role === "user" ? "Person" : "Assistant", text: messagePlainText(m, "\n").trim() }))
    .filter((m) => m.text)
    .map((m) => `${m.who}: ${inert(m.text.slice(0, m.who === "Person" ? 800 : 350))}`);
}

export async function reviewExchange(
  userId: string,
  chat: Chat,
  ref: ModelRef,
  exchange: Exchange,
  opts: { tainted?: boolean } = {},
): Promise<ReviewResult> {
  const state = user(userId);
  const began = generation(userId);
  const projectCurrent = bindChatProject(chat);
  const projectId = chat.projectId;
  const configuredModel = () => modelSelectionKey(effectiveChatModel(state, chat));
  const selected = configuredModel();
  const target = effectiveChatModel(state, chat);
  const bgRef = resolveBackgroundModel(state, ref);
  const bgKey = modelSelectionKey(bgRef);
  const result: ReviewResult = { saved: [], suggested: [], updated: [], retired: [] };
  const said = exchange.said.trim();
  // Never auto-extract background memories from turns that ingested untrusted external tool content
  // (emails, webpages, Slack, external MCP) to prevent indirect prompt injection -> memory poisoning.
  if (opts.tainted || chat.untrustedContentRead || !state.settings.memoryEnabled || chat.memoryPaused || !said || GREETING.test(said)) return result;

  const before = earlierTurns(state.messages[chat.id] ?? [], said);
  const lastAssistant = [...before].reverse().find((line) => line.startsWith("Assistant:")) ?? "";
  if (ACK.test(said) && !lastAssistant.includes("?")) return result;

  const now = new Date();
  const weekday = now.toLocaleDateString("en-US", { weekday: "long" });
  const todayIso = localDateIso(now.getTime());
  const project = projectId ? state.projects.find((p) => p.id === projectId) : undefined;
  const initialProfileName = state.settings.profileName;
  const initialProjectName = project?.name;
  const recalled = await recallMemories(userId, `${said}\n${exchange.answered}`, projectId, 14, { withoutAlways: true });
  const always = alwaysNotes(userId, projectId);
  const alwaysIds = new Set(always.map((m) => m.id));
  const others = recalled.filter((m) => !m.outdated && !alwaysIds.has(m.id));
  const candidateSnapshots = [...new Map([...always, ...others].map((m) => [
    m.id,
    {
      ref: m,
      rev: permissionRevision(m),
      text: m.text,
      scope: m.scope,
      projectId: m.projectId,
      kind: m.kind,
      origin: m.origin,
      updatedAt: m.updatedAt,
      expiresAt: m.expiresAt,
      outdated: Boolean(m.outdated),
      always: Boolean(m.always),
      pinned: Boolean(m.pinned),
    },
  ])).values()];
  const snapById = new Map(candidateSnapshots.map((s) => [s.ref.id, s]));
  const noteUnchanged = (snap: (typeof candidateSnapshots)[number] | undefined): boolean => {
    if (!snap) return false;
    const live = state.memories.find((m) => m.id === snap.ref.id);
    return live === snap.ref &&
      permissionRevision(live) === snap.rev &&
      live.text === snap.text &&
      live.scope === snap.scope &&
      live.projectId === snap.projectId &&
      live.kind === snap.kind &&
      live.origin === snap.origin &&
      live.updatedAt === snap.updatedAt &&
      live.expiresAt === snap.expiresAt &&
      Boolean(live.outdated) === snap.outdated &&
      Boolean(live.always) === snap.always &&
      Boolean(live.pinned) === snap.pinned;
  };
  const describe = (m: Memory) => {
    const expiry = typeof m.expiresAt === "number" ? `, expires ${localDateIso(m.expiresAt)}` : "";
    return `- ${m.id} (${m.scope}, ${m.kind}, ${m.origin}, saved ${localDateIso(m.updatedAt)}${expiry}): ${inert(m.text)}`;
  };

  const prompt = [
    `Today is ${weekday}, ${todayIso}.`,
    project ? `Current project: ${project.name}` : "Current project: none",
    state.settings.profileName ? `The person is called ${state.settings.profileName} in the app.` : "",
    "",
    `ALWAYS notes now (${alwaysSize(state)} of ${ALWAYS_BUDGET} characters used):`,
    ...(always.length ? always.map(describe) : ["- none yet"]),
    "",
    others.length ? "ORDINARY notes that may be related:" : "ORDINARY notes that may be related: none.",
    ...others.map(describe),
    "",
    ...(before.length ? ["Earlier in this conversation, for context only (already reviewed):", ...before, ""] : []),
    "The newest exchange, which is what you are reviewing:",
    `<person>\n${inert(said.slice(0, 6000))}\n</person>`,
    `<assistant>\n${inert(exchange.answered.slice(0, 3000))}\n</assistant>`,
  ]
    .filter((line, i, all) => line !== "" || all[i - 1] !== "")
    .join("\n");

  const sources = new Set<string>();
  if (always.length || others.length) sources.add("memory");
  if (project || state.settings.profileName) sources.add("personalization");
  const stillAllowed = () => projectCurrent() && generation(userId) === began && selected === configuredModel() &&
    state.chats.includes(chat) && state.settings.memoryEnabled && !chat.memoryPaused &&
    !chat.untrustedContentRead && (!target || selected === modelSelectionKey(ref)) &&
    bgKey === modelSelectionKey(resolveBackgroundModel(state, ref)) &&
    state.settings.profileName === initialProfileName &&
    (!projectId || state.projects.find((p) => p.id === projectId)?.name === initialProjectName) &&
    candidateSnapshots.every(noteUnchanged);
  let review;
  try {
    review = parse(await completeOnce(bgRef, buildNotetakerInstructions(state.settings.locale), prompt, {
      purpose: "memory", userId, chat, sources: [...sources], stillAllowed,
    }));
  } catch (error) {
    if (error instanceof ModelConsentRequired) return result;
    throw error;
  }
  if (!review || !stillAllowed()) return result;

  const known = new Map([...always, ...others].map((m) => [m.id, m]));
  const ownWords = [said, ...before.filter((line) => line.startsWith("Person:"))].join("\n");
  const author = { by: "model" as const, ownWords };
  const sourceLabel = `Chat: ${chat.title}`;
  const quietly = <T>(write: () => T): T | undefined => {
    try {
      return write();
    } catch (err) {
      if (err instanceof NoteRefused) return undefined;
      throw err;
    }
  };

  // Only explicit human confirmation can make a background observation permanent.
  const observationExpiry = (requested: unknown, existing?: number) => {
    const limit = now.getTime() + 90 * 86_400_000;
    return Math.min(limit, existing ?? limit, parseExpiresAt(requested, now.getTime()) ?? limit);
  };
  const savedAt: (Memory | undefined)[] = [];
  for (const note of (review.notes ?? []).slice(0, 5)) {
    const text = oneLine(String(note?.text ?? ""));
    const kind: MemoryKind = KINDS.includes(note.kind as MemoryKind) ? (note.kind as MemoryKind) : "fact";
    const origin = note.origin === "inferred" ? "inferred" : "stated";
    const scope = note.scope === "project" && projectId ? "project" : "personal";
    const wantsAlways = note.always === true;
    const checked = quietly(() => checkNote(text, author));
    if (!checked || !checked.grounded) {
      savedAt.push(undefined);
      continue;
    }
    const dup = state.memories.find(
      (m) =>
        !m.outdated &&
        m.scope === scope &&
        (scope !== "project" || m.projectId === projectId) &&
        m.text.toLowerCase() === checked.text.toLowerCase(),
    );
    if (dup) {
      if (
        !dup.mapCleared &&
        !(dup.entities ?? []).some((id) => id !== SELF_ID) &&
        ((Array.isArray(note.entities) && note.entities.length > 0) || (Array.isArray(note.relations) && note.relations.length > 0))
      ) {
        quietly(() =>
          applyMemoryMapPatch(
            userId,
            {
              memoryLinks: [
                {
                  memoryId: dup.id,
                  entities: Array.isArray(note.entities) ? note.entities : [],
                  relations: Array.isArray(note.relations) ? note.relations : [],
                },
              ],
            },
            author,
            { approved: false },
          ),
        );
      }
      savedAt.push(undefined);
      continue;
    }
    // Behavioral preferences, procedures, always-in-mind notes, and action-bearing notes require user confirmation,
    // so queue them as non-blocking one-click suggestions rather than dropping or saving them silently.
    if (origin === "inferred" || kind === "preference" || kind === "procedure" || wantsAlways || checked.steering) {
      const suggestion = quietly(() =>
        addMemorySuggestion(userId, {
          author,
          text: checked.text,
          scope,
          projectId,
          kind,
          origin,
          sourceChatId: chat.id,
          sourceLabel,
          always: wantsAlways || undefined,
          expiresAt: wantsAlways ? undefined : (typeof note.expires_at === "string" ? note.expires_at : undefined),
          entities: Array.isArray(note.entities) ? note.entities : [],
          relations: Array.isArray(note.relations) ? note.relations : [],
        }),
      );
      if (suggestion) result.suggested.push(suggestion);
      savedAt.push(undefined);
      continue;
    }
    const saved = quietly(() =>
      addMemory(userId, {
        author,
        text: checked.text,
        scope,
        projectId,
        kind,
        origin,
        via: "noticed",
        sourceChatId: chat.id,
        sourceLabel,
        entities: Array.isArray(note.entities) ? note.entities : [],
        relations: Array.isArray(note.relations) ? note.relations : [],
        always: false,
        expiresAt: kind === "task" && !note.expires_at ? undefined : observationExpiry(note.expires_at),
      }),
    );
    savedAt.push(saved);
    if (saved) result.saved.push(saved);
  }

  const saidWords = new Set(said.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);
  const mentionsNote = (noteText: string) =>
    (noteText.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).some((w) => saidWords.has(w) && !COMMON.has(w));
  const autoSaveable = (candidate: string) => {
    const checked = quietly(() => checkNote(candidate, author));
    return Boolean(checked && !checked.steering && checked.grounded);
  };

  for (const update of (review.updates ?? []).slice(0, 5)) {
    const existing = known.get(update?.id);
    if (!existing || !noteUnchanged(snapById.get(existing.id)) || existing.via !== "noticed" ||
        existing.pinned || existing.always || existing.kind === "preference" || existing.kind === "procedure") continue;
    const text = typeof update.text === "string" ? oneLine(update.text) : "";
    if (text && !autoSaveable(text)) continue;
    const hasExpiryUpdate = update.expires_at === null || typeof update.expires_at === "string";
    if (!text && !hasExpiryUpdate) continue;
    // Expiry changes can retire a note automatically, so require the same grounding check as `outdated`.
    if (hasExpiryUpdate && !text && !mentionsNote(existing.text)) {
      continue;
    }
    const memory = quietly(() =>
      updateMemory(userId, update.id, {
        author,
        ...(text
          ? {
              text,
              ...(Array.isArray(update.entities) && update.entities.length > 0 ? { entities: update.entities } : {}),
              ...(Array.isArray(update.relations) && update.relations.length > 0 ? { relations: update.relations } : {}),
            }
          : {}),
        expiresAt: observationExpiry(update.expires_at, existing.expiresAt),
      }),
    );
    if (memory && text) result.updated.push(memory);
  }

  for (const old of (review.outdated ?? []).slice(0, 3)) {
    const target = known.get(old?.id);
    if (!target || !noteUnchanged(snapById.get(target.id)) || target.via !== "noticed" || target.pinned || target.always) continue;
    const replacement = typeof old.replaced_by_note === "number" ? savedAt[old.replaced_by_note] : undefined;
    const touched = mentionsNote(target.text);
    if (!touched && !replacement) continue;
    const memory = quietly(() => updateMemory(userId, old.id, { author, outdated: true, supersededBy: replacement?.id }));
    if (memory) result.retired.push(memory);
  }
  return result;
}

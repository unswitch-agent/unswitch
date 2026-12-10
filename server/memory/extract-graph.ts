import type { EntityType, MemoryKind, MemoryScope } from "../../shared/types.ts";
import { isSafeGraphLabel, oneLine } from "./guard.ts";

export interface ExtractedEntity {
  name: string;
  type?: EntityType;
}

export interface ExtractedRelation {
  from: string;
  label: string;
  to: string;
}

export interface ExtractGraphInput {
  text: string;
  scope?: MemoryScope;
  projectName?: string;
  kind?: MemoryKind;
  existingEntities?: ReadonlyArray<{ id?: string; name: string; type: EntityType }>;
}

const MAX_ENTITIES = 6;
const MAX_RELATIONS = 6;
const MAX_ENTITY_CHARS = 55;

const keyOf = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const SELF_WORDS = new Set([
  "user", "the user", "you", "me", "i", "self", "myself",
  "usuário", "usuario", "o usuário", "o usuario", "voce", "você", "eu",
]);

const LEADING_DETERMINER_RE =
  /^(?:a|an|the|my|our|your|their|his|her|this|that|these|those|some|any|each|o|a|os|as|um|uma|uns|umas|meu|minha|meus|minhas|nosso|nossa|nossos|nossas|seu|sua|seus|suas|dele|dela|deles|delas|este|esta|esse|essa)\s+/i;

const CALENDAR_OR_GENERIC_WORDS = new Set([
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "segunda", "terca", "terça", "quarta", "quinta", "sexta", "sabado", "sábado", "domingo",
  "janeiro", "fevereiro", "marco", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
  "today", "tomorrow", "yesterday", "hoje", "amanha", "amanhã", "ontem",
  "it", "them", "they", "this", "that", "something", "anything", "everything", "nothing",
  "isso", "isto", "aquilo", "algo", "tudo", "nada", "family", "familia", "família", "work", "trabalho",
  "home", "casa", "week", "semana", "month", "mes", "mês", "year", "ano", "morning", "manhã", "afternoon", "evening", "night",
]);

const SKIP_PROPER_START = new Set([
  "always", "never", "currently", "recently", "usually", "often", "regularly", "mostly", "primarily",
  "prefers", "prefer", "uses", "use", "using", "likes", "like", "has", "have", "keeps", "keep", "tracks", "track",
  "stores", "store", "saves", "save", "manages", "manage", "maintains", "maintain", "organizes", "organize",
  "owns", "own", "runs", "run", "leads", "lead", "founded", "builds", "build", "writing", "writes", "write",
  "works", "work", "working", "worked", "lives", "live", "living", "based", "located", "married", "partner",
  "speaks", "speak", "wants", "want", "needs", "need", "plans", "plan", "planning", "attends", "attend",
  "visit", "visits", "visited", "visiting", "traveling", "travelling", "focuses", "focusing", "interested", "allergic", "quarterly",
  "monthly", "weekly", "daily", "annual", "senior", "lead", "built",
  "prefere", "usa", "usando", "gosta", "tem", "guarda", "acompanha", "mantem", "mantém", "salva",
  "gerencia", "organiza", "possui", "fundou", "lidera", "escreve", "escrevendo", "trabalha", "trabalhando",
  "mora", "morando", "baseado", "baseada", "casado", "casada", "fala", "precisa", "planeja",
  "visita", "visitando", "viajando", "focando", "sempre", "nunca", "atualmente",
]);

const FILENAME_RE = /\b[A-Za-z0-9][A-Za-z0-9._-]{0,40}\.(?:md|txt|csv|pdf|docx|xlsx|pptx|canvas|json|yaml|yml)\b/gi;

const ROLE_TO_RELATION: Record<string, string> = {
  wife: "married to",
  husband: "married to",
  spouse: "married to",
  esposa: "casado com",
  marido: "casada com",
  partner: "partner of",
  parceiro: "partner of",
  parceira: "partner of",
  mother: "parent of",
  father: "parent of",
  mom: "parent of",
  dad: "parent of",
  parent: "parent of",
  mãe: "parent of",
  mae: "parent of",
  pai: "parent of",
  son: "child of",
  daughter: "child of",
  child: "child of",
  filho: "child of",
  filha: "child of",
  brother: "brother of",
  sister: "sister of",
  sibling: "sibling of",
  irmão: "sibling of",
  irmao: "sibling of",
  irmã: "sibling of",
  irma: "sibling of",
  friend: "friend of",
  amigo: "friend of",
  amiga: "friend of",
  colleague: "colleague of",
  coworker: "colleague of",
  teammate: "colleague of",
  colega: "colleague of",
  manager: "reports to",
  boss: "reports to",
  advisor: "advisor to",
  mentor: "advisor to",
  client: "client of",
  cliente: "client of",
};

function cleanCandidate(raw: string, opts?: { allowProperCaseOnly?: boolean }): string | null {
  let s = oneLine(raw).replace(/^[\s.,;:!?'"“”‘’()[\]]+|[\s.,;:!?'"“”‘’()[\]]+$/g, "");
  // Cut dangling trailing clauses cleanly without breaking internal prepositional names like "Studio Porto"
  s = (s.split(/\s*(?:[.;!?—]|,\s+|\s+(?:because|since|so that|which|while|unless|instead of|rather than|without|sem|pois|porque)\s+)/i)[0] ?? "").trim();
  for (let i = 0; i < 2; i++) {
    s = s.replace(LEADING_DETERMINER_RE, "").trim();
  }
  s = s.replace(/^[\s.,;:!?'"“”‘’()[\]-]+|[\s.,;:!?'"“”‘’()[\]-]+$/g, "");
  if (s.length < 2 || s.length > MAX_ENTITY_CHARS) return null;
  if (/^\d+(?:[-/:.]\d+)*$/.test(s)) return null;
  const k = keyOf(s);
  if (SELF_WORDS.has(k) || CALENDAR_OR_GENERIC_WORDS.has(k)) return null;
  if (opts?.allowProperCaseOnly && SKIP_PROPER_START.has(k)) return null;
  const words = s.split(/\s+/);
  if (words.length > 6) return null;
  return isSafeGraphLabel(s, 80);
}

function inferTypeForPhrase(name: string, fallback: EntityType): EntityType {
  const lower = keyOf(name);
  if (/\b(?:folder|directory|workspace|sheet|spreadsheet|doc|document|notebook|file|vault|repo|repository|pasta|planilha|arquivo|documento|caderno|espaco|espaço)\b/i.test(lower) || FILENAME_RE.test(name)) {
    FILENAME_RE.lastIndex = 0;
    return "thing";
  }
  FILENAME_RE.lastIndex = 0;
  if (/\b(?:corp|inc|llc|ltd|studio|company|firm|agency|labs|group|team|consultoria|empresa|agencia|agência|estudio|estúdio)\b/i.test(lower)) {
    return "organization";
  }
  if (/\b(?:project|roadmap|initiative|projeto|iniciativa)\b/i.test(lower)) {
    return "project";
  }
  return fallback;
}

function stripPathsInParens(text: string): string {
  return text.replace(/\s*\([^)]*(?:\/|~\/|\\)[^)]*\)/g, " ");
}

function capitalizeSentenceFirst(phrase: string): string {
  const first = phrase[0];
  return first && /[a-zà-öø-ÿ]/.test(first) ? first.toUpperCase() + phrase.slice(1) : phrase;
}

/**
 * Automatically extracts safe, concise Knowledge Map entities and relations from a memory note
 * across English and Portuguese without requiring an LLM round-trip.
 */
export function extractGraphFromMemory(input: ExtractGraphInput): {
  entities: ExtractedEntity[];
  relations: ExtractedRelation[];
} {
  const cleanedText = stripPathsInParens(oneLine(input.text));
  if (!cleanedText) return { entities: [], relations: [] };

  const entities = new Map<string, { name: string; type: EntityType }>();
  const relations: ExtractedRelation[] = [];
  const relationKeys = new Set<string>();
  const linkedEntities = new Set<string>();

  const registerEntity = (rawName: string, type: EntityType, alreadyCleaned = false): string | null => {
    const name = alreadyCleaned ? isSafeGraphLabel(rawName, 80) : cleanCandidate(rawName);
    if (!name) return null;
    const k = keyOf(name);
    if (SELF_WORDS.has(k)) return "User";
    const existing = entities.get(k);
    if (existing) {
      if (existing.type === "thing" && type !== "thing") existing.type = type;
      return existing.name;
    }
    if (entities.size >= MAX_ENTITIES - 1) return null;
    entities.set(k, { name, type });
    return name;
  };

  const addRelation = (fromRaw: string, labelRaw: string, toRaw: string): void => {
    if (relations.length >= MAX_RELATIONS) return;
    const label = isSafeGraphLabel(labelRaw, 60);
    if (!label) return;
    const fromIsSelf = SELF_WORDS.has(keyOf(fromRaw));
    const toIsSelf = SELF_WORDS.has(keyOf(toRaw));
    const fromName = fromIsSelf ? "User" : (entities.get(keyOf(fromRaw))?.name ?? null);
    const toName = toIsSelf ? "User" : (entities.get(keyOf(toRaw))?.name ?? null);
    if (!fromName || !toName || keyOf(fromName) === keyOf(toName)) return;
    const rk = `${keyOf(fromName)}\0${keyOf(label)}\0${keyOf(toName)}`;
    if (relationKeys.has(rk)) return;
    relationKeys.add(rk);
    relations.push({ from: fromName, label, to: toName });
    if (!fromIsSelf) linkedEntities.add(keyOf(fromName));
    if (!toIsSelf) linkedEntities.add(keyOf(toName));
  };

  // 1. Project scope node.
  if (input.scope === "project" && input.projectName) {
    const projectName = isSafeGraphLabel(oneLine(input.projectName).slice(0, 60), 80);
    if (projectName && !SELF_WORDS.has(keyOf(projectName))) {
      const registered = registerEntity(projectName, "project", true);
      if (registered) addRelation("User", "works on", registered);
    }
  }

  // 2. Reuse existing non-self entities mentioned whole-word in the memory text.
  const reusedNames: string[] = [];
  if (input.existingEntities?.length) {
    const sorted = [...input.existingEntities]
      .filter((e) => e.id !== "self" && e.name.trim().length >= 3 && !SELF_WORDS.has(keyOf(e.name)))
      .sort((a, b) => b.name.length - a.name.length);
    for (const existing of sorted) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(existing.name)}(?![\\p{L}\\p{N}])`, "iu");
      if (re.test(cleanedText)) {
        const reg = registerEntity(existing.name, existing.type, true);
        if (reg) reusedNames.push(reg);
      }
    }
  }

  // 3a. Places (EN + pt-BR).
  const placeMatches: Array<[RegExp, string]> = [
    [/\b(?:lives?|lived|living)\s+(?:in|at)\s+([^,.;!?()—]+?)(?=\s+(?:and|or|but|with|while|where|since|that|which)\b|[,.;!?()—]|$)/gi, "lives in"],
    [/\b(?:lives?|located)\s+near\s+([^,.;!?()—]+?)(?=\s+(?:and|or|but|with|where)\b|[,.;!?()—]|$)/gi, "lives near"],
    [/\b(?:based|located|relocating|relocated|moved)\s+(?:in|to|at)\s+([^,.;!?()—]+?)(?=\s+(?:and|or|but|with|where|since|for)\b|[,.;!?()—]|$)/gi, "based in"],
    [/\b(?:traveling|travelling)\s+to\s+([^,.;!?()—]+?)(?=\s+(?:and|or|but|in|on|from|for|with|this|next)\b|[,.;!?()—]|$)/gi, "traveling to"],
    [/\b(?:[Vv]isits?|[Vv]isiting)\s+(\p{Lu}[\p{L}'-]+(?:\s+\p{Lu}[\p{L}'-]+){0,2})/gu, "visiting"],
    [/\b(?:mora|morou|morando|vive|vivendo|basead[oa]|localizad[oa])\s+(?:em|no|na)\s+([^,.;!?()—]+?)(?=\s+(?:e|mas|com|onde|que)\b|[,.;!?()—]|$)/gi, "mora em"],
    [/\b(?:[Vv]iajando\s+para|[Vv]isitando|[Vv]isita)\s+(\p{Lu}[\p{L}'-]+(?:\s+\p{Lu}[\p{L}'-]+){0,2})/gu, "visitando"],
  ];
  for (const [re, label] of placeMatches) {
    re.lastIndex = 0;
    for (let m = re.exec(cleanedText); m; m = re.exec(cleanedText)) {
      const target = m[1] ? registerEntity(m[1], "place") : null;
      if (target) addRelation("User", label, target);
    }
  }

  // 3b. Organizations & work roles (EN + pt-BR).
  const orgPatterns: Array<[RegExp, string, EntityType]> = [
    [/\b(?:works?\s+(?:at|for)|worked\s+(?:at|for)|consults?\s+for)\s+([^,.;!?()—]+?)(?=\s+(?:in|near|and|or|but|as|with|while|since|that|which|from|to)\b|[,.;!?()—]|$)/gi, "works at", "organization"],
    [/\b(?:owns?|runs?)\s+([^,.;!?()—]+?)(?=\s+(?:in|near|and|or|but|with|that|which|for)\b|[,.;!?()—]|$)/gi, "owns", "organization"],
    [/\b(?:founded|co-founded)\s+([^,.;!?()—]+?)(?=\s+(?:in|near|and|or|but|with|that|which)\b|[,.;!?()—]|$)/gi, "founded", "organization"],
    [/\b(?:leads?|manages?|advises?)\s+([^,.;!?()—]+?)(?=\s+(?:in|at|for|and|or|but|that|which)\b|[,.;!?()—]|$)/gi, "leads", "organization"],
    [/\b(?:trabalha\s+(?:em|no|na|para)|trabalhou\s+(?:em|no|na|para))\s+([^,.;!?()—]+?)(?=\s+(?:e|mas|como|com|desde|que)\b|[,.;!?()—]|$)/gi, "trabalha em", "organization"],
    [/\b(?:possui|fundou|co-?fundou)\s+([^,.;!?()—]+?)(?=\s+(?:em|no|na|e|mas|com|que)\b|[,.;!?()—]|$)/gi, "fundou", "organization"],
    [/\b(?:lidera|gerencia)\s+([^,.;!?()—]+?)(?=\s+(?:em|no|na|e|mas|com|que)\b|[,.;!?()—]|$)/gi, "lidera", "organization"],
    [/\b(?:é\s+(?:dono|dona|fundador|fundadora|diretor|diretora))\s+(?:de|da|do)\s+([^,.;!?()—]+?)(?=\s+(?:em|no|na|e|mas|com|que)\b|[,.;!?()—]|$)/gi, "dono de", "organization"],
  ];
  for (const [re, label, defaultType] of orgPatterns) {
    re.lastIndex = 0;
    for (let m = re.exec(cleanedText); m; m = re.exec(cleanedText)) {
      const candidate = m[1] ? cleanCandidate(m[1]) : null;
      if (!candidate) continue;
      // Handle trailing "in <Capitalized Place>" when it wasn't stopped (e.g. "design studio in Porto")
      const inPlace = /\s+(?:in|em|no|na)\s+(\p{Lu}[\p{L}'-]+(?:\s+\p{Lu}[\p{L}'-]+){0,2})$/u.exec(candidate);
      if (inPlace) {
        const orgPart = candidate.slice(0, inPlace.index).trim();
        const orgName = registerEntity(orgPart, inferTypeForPhrase(orgPart, defaultType));
        const placeName = inPlace[1] ? registerEntity(inPlace[1], "place") : null;
        if (orgName) {
          addRelation("User", label, orgName);
          if (placeName) addRelation(orgName, "located in", placeName);
        }
        continue;
      }
      const orgName = registerEntity(candidate, inferTypeForPhrase(candidate, defaultType), true);
      if (orgName) addRelation("User", label, orgName);
    }
  }
  const roleAtRe = /\b(?:[Ee]ngineer|[Dd]esigner|[Dd]eveloper|[Mm]anager|[Dd]irector|[Ll]ead|[Ff]ounder|[Cc]o-founder|CEO|CTO|[Cc]onsultant|[Aa]nalyst|[Pp]roduct manager|[Ee]ngenheir[oa]|[Ff]undador|[Ff]undadora|[Dd]iretor|[Dd]iretora)\s+(?:at|of|for|na|no|em|da|do)\s+(\p{Lu}[\p{L}\p{N}.&-]+(?:\s+\p{Lu}[\p{L}\p{N}.&-]+){0,3})/gu;
  for (let m = roleAtRe.exec(cleanedText); m; m = roleAtRe.exec(cleanedText)) {
    const cap = m[1];
    if (!cap) continue;
    const orgName = registerEntity(cap, inferTypeForPhrase(cap, "organization"));
    if (orgName) addRelation("User", "works at", orgName);
  }
  const worksInTopicRe = /\bworks?\s+in\s+([^,.;!?()—]+?)(?=\s+(?:at|for|with|and|or|but|that|which)\b|[,.;!?()—]|$)/gi;
  for (let m = worksInTopicRe.exec(cleanedText); m; m = worksInTopicRe.exec(cleanedText)) {
    const raw = m[1] ? cleanCandidate(m[1]) : null;
    if (!raw) continue;
    const looksPlace = /^\p{Lu}[\p{L}'-]+(?:\s+\p{Lu}[\p{L}'-]+){0,2}$/u.test(raw) && !/studio|labs|tech|finance|design|research/i.test(raw);
    const target = registerEntity(raw, looksPlace ? "place" : inferTypeForPhrase(raw, "topic"), true);
    if (target) addRelation("User", "works in", target);
  }

  // 3c. People & family relationships (EN + pt-BR).
  const directRelationRe = /\b([Mm]arried to|[Ee]ngaged to|[Pp]artner of|[Ss]pouse of|[Rr]eports to|[Cc]ollaborates with|[Cc]asad[oa] com)\s+(\p{Lu}[\p{L}'-]+(?:\s+\p{Lu}[\p{L}'-]+){0,2})/gu;
  for (let m = directRelationRe.exec(cleanedText); m; m = directRelationRe.exec(cleanedText)) {
    const rawRel = (m[1] ?? "").toLowerCase().replace(/^engaged to$/, "partner of");
    const rel = ROLE_TO_RELATION[rawRel] ?? rawRel;
    const person = m[2] ? registerEntity(m[2], "person") : null;
    if (person) addRelation("User", rel, person);
  }
  const roleBeforeNameRe =
    /\b([Ww]ife|[Hh]usband|[Ss]pouse|[Pp]artner|[Ff]ianc[eé]e?|[Mm]other|[Ff]ather|[Mm]om|[Dd]ad|[Pp]arent|[Ss]on|[Dd]aughter|[Cc]hild|[Bb]rother|[Ss]ister|[Ss]ibling|[Ff]riend|[Cc]olleague|[Cc]oworker|[Tt]eammate|[Mm]anager|[Bb]oss|[Aa]dvisor|[Mm]entor|[Cc]lient|[Ee]sposa|[Mm]arido|[Pp]arceir[oa]|[Mm][ãa]e|[Pp]ai|[Ff]ilh[oa]|[Ii]rm[ãa]o?|[Cc]olega|[Aa]mig[oa]|[Cc]liente)\s+(?:named\s+|called\s+)?(\p{Lu}[\p{L}'-]+(?:\s+\p{Lu}[\p{L}'-]+){0,2})/gu;
  for (let m = roleBeforeNameRe.exec(cleanedText); m; m = roleBeforeNameRe.exec(cleanedText)) {
    const roleKey = (m[1] ?? "").toLowerCase();
    const rel = ROLE_TO_RELATION[roleKey] ?? "related to";
    const person = m[2] ? registerEntity(m[2], "person") : null;
    if (person) addRelation("User", rel, person);
  }
  const nameIsRoleRe =
    /\b(\p{Lu}[\p{L}'-]+(?:\s+\p{Lu}[\p{L}'-]+){0,2})\s+is\s+(?:their|my|his|her|the)\s+(wife|husband|spouse|partner|mother|father|brother|sister|friend|colleague|manager|boss|advisor|mentor|client)\b/gu;
  for (let m = nameIsRoleRe.exec(cleanedText); m; m = nameIsRoleRe.exec(cleanedText)) {
    const rel = ROLE_TO_RELATION[(m[2] ?? "").toLowerCase()] ?? "related to";
    const person = m[1] ? registerEntity(m[1], "person") : null;
    if (person) addRelation("User", rel, person);
  }

  // 3d. Storage / files / folders / workspaces (EN + pt-BR).
  const keepStoreRe =
    /\b(?:keeps?|tracks?|stores?|maintains?|organizes?|manages?|saves?)\s+([^,.;!?()—]{2,45}?)\s+(?:in|inside|under|on|using|with)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:for|about|and|or|which|that|except|unless)\b|[,.;!?()—]|$)/gi;
  for (let m = keepStoreRe.exec(cleanedText); m; m = keepStoreRe.exec(cleanedText)) {
    const g1 = m[1] ?? "";
    const g2 = m[2] ?? "";
    const subj = registerEntity(g1, inferTypeForPhrase(g1, "topic"));
    const target = registerEntity(g2, inferTypeForPhrase(g2, "thing"));
    if (target) {
      addRelation("User", "uses", target);
      if (subj && keyOf(subj) !== keyOf(target)) addRelation(subj, "stored in", target);
    }
  }
  const passiveStoreRe =
    /\b([A-Za-zÀ-Ý][^,.;!?()—]{2,40}?)\s+(?:lives?|live|is stored|are stored|is kept|are kept|is tracked|are tracked)\s+(?:in|inside|under|on)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:for|about|and|or|which|that|except|unless)\b|[,.;!?()—]|$)/gi;
  for (let m = passiveStoreRe.exec(cleanedText); m; m = passiveStoreRe.exec(cleanedText)) {
    const g1 = m[1] ?? "";
    const g2 = m[2] ?? "";
    const subj = registerEntity(g1, inferTypeForPhrase(g1, "topic"));
    const target = registerEntity(g2, inferTypeForPhrase(g2, "thing"));
    if (target) {
      addRelation("User", "uses", target);
      if (subj && keyOf(subj) !== keyOf(target)) addRelation(subj, "stored in", target);
    }
  }
  const ptStoreRe =
    /\b(?:guarda|mant[eé]m|acompanha|organiza|gerencia|salva)\s+([^,.;!?()—]{2,45}?)\s+(?:em|no|na|dentro de|usando|com)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:para|sobre|e|ou|que)\b|[,.;!?()—]|$)/gi;
  for (let m = ptStoreRe.exec(cleanedText); m; m = ptStoreRe.exec(cleanedText)) {
    const g1 = m[1] ?? "";
    const g2 = m[2] ?? "";
    const subj = registerEntity(g1, inferTypeForPhrase(g1, "topic"));
    const target = registerEntity(g2, inferTypeForPhrase(g2, "thing"));
    if (target) {
      addRelation("User", "usa", target);
      if (subj && keyOf(subj) !== keyOf(target)) addRelation(subj, "armazenado em", target);
    }
  }

  // 3e. Active projects & focus (EN + pt-BR).
  const projectWorkRe: Array<[RegExp, string, EntityType]> = [
    [/\b(?:works?\s+on|working\s+on)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:at|for|in|with|and|or|which|that)\b|[,.;!?()—]|$)/gi, "works on", "project"],
    [/\b(?:builds?|building|develops?|developing|creates?|creating)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:at|for|in|with|and|or|which|that)\b|[,.;!?()—]|$)/gi, "builds", "project"],
    [/\b(?:focuses?\s+on|focusing\s+on)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:at|for|in|with|and|or|which|that)\b|[,.;!?()—]|$)/gi, "focuses on", "topic"],
    [/\b(?:writes?|writing)\s+(?:a\s+book\s+on\s+|about\s+|on\s+)?([^,.;!?()—]{2,55}?)(?=\s+(?:for|in|with|and|or|which|that)\b|[,.;!?()—]|$)/gi, "writes", "topic"],
    [/\b(?:trabalha\s+em|trabalhando\s+em|desenvolvendo|construindo)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:em|no|na|para|com|e|que)\b|[,.;!?()—]|$)/gi, "works on", "project"],
    [/\b(?:focando\s+em|escrevendo(?:\s+sobre)?)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:em|no|na|para|com|e|que)\b|[,.;!?()—]|$)/gi, "focuses on", "topic"],
  ];
  for (const [re, label, defaultType] of projectWorkRe) {
    re.lastIndex = 0;
    for (let m = re.exec(cleanedText); m; m = re.exec(cleanedText)) {
      const candidate = m[1] ? cleanCandidate(m[1]) : null;
      if (!candidate) continue;
      const target = registerEntity(candidate, inferTypeForPhrase(candidate, defaultType), true);
      if (target) addRelation("User", label, target);
    }
  }

  // 3f. Tools, preferences, languages, interests (EN + pt-BR).
  const prefPatterns: Array<[RegExp, string, EntityType]> = [
    [/\b(?:uses?|using)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:for|to|when|and|or|because|in)\b|[,.;!?()—]|$)/gi, "uses", "thing"],
    [/\b(?:prefers?|preferring)\s+(?:to\s+)?([^,.;!?()—]{2,55}?)(?=\s+(?:over|instead|rather|when|and|or|because|for)\b|[,.;!?()—]|$)/gi, "prefers", "topic"],
    [/\b(?:likes?|enjoys?)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:when|and|or|because|over)\b|[,.;!?()—]|$)/gi, "likes", "topic"],
    [/\b(?:speaks?)\s+([^,.;!?()—]{2,40}?)(?=\s+(?:at|with|and|or|fluently)\b|[,.;!?()—]|$)/gi, "speaks", "topic"],
    [/\b(?:usa|usando)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:para|quando|e|ou|porque|em)\b|[,.;!?()—]|$)/gi, "usa", "thing"],
    [/\b(?:prefere)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:a|em vez|quando|e|ou|porque)\b|[,.;!?()—]|$)/gi, "prefere", "topic"],
    [/\b(?:gosta\s+de)\s+([^,.;!?()—]{2,55}?)(?=\s+(?:quando|e|ou|porque)\b|[,.;!?()—]|$)/gi, "gosta de", "topic"],
    [/\b(?:fala)\s+([^,.;!?()—]{2,40}?)(?=\s+(?:com|e|ou|fluentemente)\b|[,.;!?()—]|$)/gi, "fala", "topic"],
  ];
  for (const [re, label, defaultType] of prefPatterns) {
    re.lastIndex = 0;
    for (let m = re.exec(cleanedText); m; m = re.exec(cleanedText)) {
      const candidate = m[1] ? cleanCandidate(m[1]) : null;
      if (!candidate) continue;
      const target = registerEntity(candidate, inferTypeForPhrase(candidate, defaultType), true);
      if (target) addRelation("User", label, target);
    }
  }

  // 4. Safe filename & capitalized entity fallback when fewer than 2 entities were found.
  if (entities.size < 2) {
    FILENAME_RE.lastIndex = 0;
    for (let m = FILENAME_RE.exec(cleanedText); m; m = FILENAME_RE.exec(cleanedText)) {
      const file = registerEntity(m[0], "thing", true);
      if (file) addRelation("User", "uses", file);
    }
    FILENAME_RE.lastIndex = 0;

    const properRe = /(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}'’.-]{1,}(?:\s+(?:of|and|de|da|do|&)?\s*\p{Lu}[\p{L}\p{N}'’.-]{1,}){0,2}/gu;
    for (let m = properRe.exec(cleanedText); m; m = properRe.exec(cleanedText)) {
      const raw = m[0].trim();
      const firstWord = keyOf(raw.split(/\s+/)[0] ?? "");
      if (SKIP_PROPER_START.has(firstWord)) continue;
      const cleaned = cleanCandidate(raw, { allowProperCaseOnly: true });
      if (!cleaned) continue;
      const target = registerEntity(cleaned, inferTypeForPhrase(cleaned, "thing"), true);
      if (target && !linkedEntities.has(keyOf(target))) {
        addRelation("User", "about", target);
      }
    }
  }

  // 5. Concise-topic fallback for short lowercase/predicate-less notes so valid notes still map cleanly.
  if (entities.size === 0) {
    let topic = cleanedText
      .replace(/^(?:the\s+(?:person|user)\s+|o\s+usu[áa]rio\s+)/i, "")
      .replace(/^(?:is|are|has|have|was|were|prefers?|prefer|likes?|uses?|wants?|needs?|keeps?|tracks?|always|never|prefere|usa|gosta\s+de|tem|precisa(?:\s+de)?|sempre|nunca)\s+(?:to\s+)?/i, "")
      .trim();
    topic = capitalizeSentenceFirst(cleanCandidate(topic) ?? "");
    if (topic) {
      const target = registerEntity(topic, inferTypeForPhrase(topic, "topic"), true);
      if (target) {
        const pref = /^(?:prefers?|prefere)\b/i.test(cleanedText);
        addRelation("User", pref ? "prefers" : "about", target);
      }
    }
  }

  // Ensure any reused existing entity gets at least one edge if not yet linked by clause rules.
  for (const name of reusedNames) {
    if (!linkedEntities.has(keyOf(name))) {
      addRelation("User", "related to", name);
    }
  }

  if (entities.size === 0) return { entities: [], relations: [] };

  return {
    entities: [{ name: "User", type: "person" as const }, ...entities.values()].slice(0, MAX_ENTITIES),
    relations: relations.slice(0, MAX_RELATIONS),
  };
}

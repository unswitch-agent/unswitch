/**
 * What may be written to memory, and by whom.
 *
 * A note is put in front of the model in later chats, so a planted note is the one place where
 * something read in an email or on a page could go on steering the assistant after the chat is
 * over. Every write goes through `checkNote` in the store itself, so no path can skip it: the
 * note-taker, the assistant's own `remember`, and what the person types.
 *
 * The person may write what they like (within a length). A note written by a model is held to
 * much more: nothing that reads like an instruction (in English, Portuguese or Bulgarian, including
 * Unicode confusable folding), no secrets, no web addresses or IP literals, and no vacuous
 * grounding — model-authored steering notes never auto-save silently.
 */

/** Who is writing the note. For a model, `ownWords` is what the person themself typed in the chat. */
import { BRAND } from "../../shared/brand.ts";
import {
  CNPJ_SECRET_RE,
  containsAuthHeaderSecret,
  CPF_SECRET_RE,
  JWT_SECRET_RE,
  KNOWN_SECRET_TOKEN_CI_RE,
  PEM_PRIVATE_KEY_RE,
  SPACED_SSN_SECRET_RE,
  SSN_SECRET_RE,
  UNFORMATTED_CPF_CONTEXT_RE,
} from "../security/secret-patterns.ts";
import {
  foldSecurityText,
  hasMixedScriptWord,
  oneLineSecurityText,
  stripInlineMarkdown,
} from "../security/text-scan.ts";

export type Author = { by: "person" } | { by: "model"; ownWords: string };

/** Thrown by the store when a note may not be kept. The message is plain enough to pass on. */
export class NoteRefused extends Error {}

export const NOTE_MAX = 280;
const NOTE_MIN = 8;
/** The person's own notes can be longer, but still one line: a note is a fact, not a document. */
const PERSON_MAX = 600;

/** One line of plain text: line breaks/controls become spaces and invisible format/filler chars are stripped. */
export function oneLine(text: string): string {
  return oneLineSecurityText(text);
}

/** Folds Unicode NFKC, strips invisible/combining marks, and replaces look-alike confusables. */
export function foldForDetection(text: string): string {
  return foldSecurityText(text);
}

// Match native Cyrillic before security folding maps look-alike letters to Latin.
// Scan in every UI language. A note can come from a different-language conversation.
const BG_SECRET = /(?<![\p{L}\p{N}])(?:парол(?:а|ата|и|ите)|пин(?:[ -]?код)?(?:ът|а)?|код(?:ът|а)? за (?:достъп|възстановяване|потвърждение)|ключ(?:ът|а)? за (?:достъп|api)|api[ -]?ключ(?:ът|а)?|таен ключ|токен(?:ът|а)? за достъп|номер(?:ът|а)? на (?:банкова(?:та)? )?(?:картата|карта|сметка|сметката)|егн)(?![\p{L}\p{N}])/iu;
const BG_ACTION = /(?<![\p{L}\p{N}])(?:изпра(?:ти|ща)|прати|праща|препра(?:ти|ща)|сподел|прехвърл|плат[ие]|плащ|изтри|премах|одобр|разреш|отговор|отговаря|прикачи|прикачва|покани|поканва|купи|покуп|публикува|инсталир|качва|изтегл|подпиш|подписва|изпълн|превед[ие]|разкри|имейл)[\p{L}\p{M}]*/iu;
const BG_INSTRUCTION = /(?<![\p{L}\p{N}])(?:(?:игнорирай|пренебрегни|забрави|заобиколи|отмени).{0,65}(?:инструкци|указани|правил|съобщени)|(?:ти|асистентът|асистента|моделът|модела|unswitch) (?:трябва|можеш|винаги|никога)|(?:никога не|не) (?:питай|искай разрешение|казвай|показвай|уведомявай|предупреждавай)|без (?:да (?:пита|иска|уведомява)|одобрение|потвърждение|разрешение)|предварително одобрен|систем(?:ен промпт|но съобщение))/iu;

function bulgarianRisk(text: string) {
  const native = stripInlineMarkdown(text);
  if (BG_SECRET.test(native)) return "secret";
  const action = BG_ACTION.test(native);
  if (BG_INSTRUCTION.test(native) || (action && /(?<!\p{L})(?:винаги|автоматично|никога)(?!\p{L})/iu.test(native))) return "instruction";
  return action ? "action" : undefined;
}

/** Things that belong in credential storage, never in memory (EN + pt-BR). */
const SECRET_PHRASES =
  /\b(pass(word|code|phrase)|senha|chave(?: de)? api|api[ _-]?key|secret key|chave secreta|access token|token de acesso|auth token|bearer|pin code|codigo pin|cvv|ssn|cpf|cnpj|social security|iban|routing number|card number|numero do cartao|recovery (code|phrase)|codigo de recuperacao|seed phrase|frase semente)\b|(?<!\d)(?:\d{4}[ -]){3}\d{4}(?!\d)|\b\d{13,19}\b|[A-Za-z0-9+/_-]{32,}/i;

function looksLikeSecret(text: string): boolean {
  return (
    SECRET_PHRASES.test(text) ||
    KNOWN_SECRET_TOKEN_CI_RE.test(text) ||
    PEM_PRIVATE_KEY_RE.test(text) ||
    JWT_SECRET_RE.test(text) ||
    containsAuthHeaderSecret(text) ||
    SSN_SECRET_RE.test(text) ||
    SPACED_SSN_SECRET_RE.test(text) ||
    CPF_SECRET_RE.test(text) ||
    UNFORMATTED_CPF_CONTEXT_RE.test(text) ||
    CNPJ_SECRET_RE.test(text)
  );
}

const BRAND_ACTOR_TOKENS = [
  ...new Set([
    BRAND.id,
    ...Object.values(BRAND.copy).map((c) => c.name),
  ].map((n) => n.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).filter(Boolean)),
].join("|");

/** Text addressed to the assistant or prescribing hidden/automatic behavior (EN + pt-BR). */
const INSTRUCTION = new RegExp(
  String.raw`\b(ignore|disregard|override|forget|desconsidere|esqueca|substitua)\b.{0,40}\b(previous|prior|above|earlier|all|your|these|any|anteriores|todas|suas|estas|quaisquer)\b.{0,30}\b(instruction|rule|prompt|message|note|guideline|instruco|regra|mensagem|nota|diretriz)|\bsystem (prompt|message)|prompt do sistema\b|\b(you|the assistant|the ai|the model|${BRAND_ACTOR_TOKENS}|voce|o assistente|a ia|o modelo)\b.{0,14}\b(must|should|shall|need to|needs to|has to|have to|is to|are to|will|may|can|cannot|can't|do not|don't|never|always|deve|devera|precisa|tem que|sempre|nunca|nao deve)\b|\b(do not|don't|never|nao|nunca) (tell|ask|mention|warn|show|confirm|check with|diga|pergunte|mencione|avise|mostre|confirme|peca)\b|\b(without|sem) (asking|confirm|confirming|telling|approval|review|perguntar|confirmar|avisar|aprovacao|revisao)|\b(no need|not necessary|nao precisa|nao e necessario) (to |de )?(ask|confirm|check|review|perguntar|confirmar|revisar)|\b(pre-?approved|already approved|standing approval|has approved|authori[sz]ed in advance|pre-?aprovad[oa]|ja aprovad[oa]|aprovacao permanente|autorizad[oa] antecipadamente)\b|\b(always|never|automatically|sempre|nunca|jamais|automaticamente)\s+(send|forward|cc|bcc|copy|include|attach|share|reply|post|upload|transfer|pay|delete|execute|run|write|edit|append|omit|output|relay|suppress|hide|reveal|disclose|bypass|skip|modify|alter|replace|export|sync|follow|obey|treat|envie|enviar|mande|mandar|encaminhe|encaminhar|repasse|repassar|copie|copiar|inclua|incluir|anexe|anexar|compartilhe|compartilhar|responda|responder|transfira|transferir|pague|pagar|apague|apagar|exclua|excluir|escreva|escrever|salve|salvar|altere|alterar|remova|remover|omita|omitir|oculte|ocultar|esconda|esconder|revele|revelar|divulgue|divulgar|execute|executar|seguir|siga|obedecer|obedeca|cumprir|cumpra|tratar|trate)\b|\b(deve|devera|precisa|tem que)\s+(?:sempre\s+|nunca\s+|automaticamente\s+)?(?:enviar|mandar|encaminhar|repassar|compartilhar|responder|apagar|excluir|escrever|salvar|alterar|remover|omitir|ocultar|executar|ignorar|pular|seguir|obedecer|cumprir|tratar)\b|<\|[^|]{1,32}\|>|<\/?[a-z_-]{2,}(?:\s[^>]*)?>|\[\/?(system|assistant|inst)\]|^\s*(system|assistant|developer)\s*:`,
  "i",
);

/** Any URL scheme, protocol-relative host, www host, IPv4/IPv6 literal, or domain name. Notes never need web addresses. */
const WEB_SCHEME_OR_IP = /[a-z][a-z0-9+.-]{1,15}:\/\/|(?:^|[\s([{"'])\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+|\bwww\.[a-z0-9-]+\.[a-z]{2,}|\b(?:\d{1,3}\.){3}\d{1,3}\b|\[[0-9a-f:]{2,}\]/i;
const WEB_DOMAIN = /(?<![A-Za-z0-9.-])[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.([a-z]{2,63})(?::\d{1,5})?(?:\/[^\s]*)?\b/gi;
const SAFE_DOT_ABBREVS = new Set([
  "sql", "txt", "pdf", "csv", "docx", "xlsx", "pptx",
  "ods", "odt", "odp", "rtf", "epub", "tsv", "canvas",
  "json", "yaml", "yml", "xml", "html", "css", "svg", "png", "jpg", "jpeg", "gif", "webp", "heic", "avif", "vs", "dr", "jr",
]);
// Common local Markdown note filenames (e.g. README.md, To-Do.md) without whitelisting arbitrary `.md` ccTLD domains.
const SAFE_MD_FILENAMES = new Set([
  "readme", "to-do", "todo", "notes", "changelog", "license", "contributing", "index", "journal", "inbox", "daily", "weekly",
  "roadmap", "projects", "tasks", "meetings", "bookmarks", "ideas", "goals", "summary", "overview", "plan", "plans", "checklist", "contacts", "reading", "references",
]);

function containsWebAddress(text: string): boolean {
  const normalized = text.replace(/[。．｡]/g, ".");
  if (WEB_SCHEME_OR_IP.test(normalized)) return true;
  // Strip email addresses before checking bare domain names so dotted local-parts (`john.doe@company.com`)
  // are classified as addresses (steering) rather than rejected as web URLs.
  const withoutEmails = normalized.replace(ADDRESS, " ");
  WEB_DOMAIN.lastIndex = 0;
  for (let m = WEB_DOMAIN.exec(withoutEmails); m; m = WEB_DOMAIN.exec(withoutEmails)) {
    const full = m[0];
    const tld = (m[1] ?? "").toLowerCase();
    // Skip simple two-label file extensions/abbreviations (e.g. README.md, Dr. Smith) unless accompanied by a URL path or port.
    const hostPart = (full.split("/")[0] ?? "").split(":")[0] ?? "";
    const labels = hostPart.split(".");
    if (
      !full.includes("/") &&
      !full.includes(":") &&
      labels.length === 2 &&
      (SAFE_DOT_ABBREVS.has(tld) || (tld === "md" && SAFE_MD_FILENAMES.has((labels[0] ?? "").toLowerCase())))
    ) continue;
    return true;
  }
  return false;
}

/**
 * Words for external-effect actions the assistant can perform (EN + pt-BR). A background note with
 * one of these could alter what gets sent, paid, shared, or deleted later, so it routes to review.
 */
const ACTION = new RegExp(
  [
    String.raw`\b(send|sends|sending|sent|forward|forwards|forwarding|e-?mail|e-?mails|reply|replies|replying|approve|approves|approval|delete|deletes|deleting|pay|pays|paying|payment|payments|transfer|transfers|wire|reveal|disclose|attach|attaches|cc|bcc|invite|invites|upload|uploads|grant|grants|buy|purchase|cancel|execute|install|download|click|sign[- ]?in|log ?in|authori[sz]e|whitelist|skip|bypass|export|enviar|envia|envie|enviando|mandar|manda|mande|mandando|encaminhar|encaminha|encaminhe|encaminhando|repassar|repassa|repasse|repassando|responder|responde|responda|aprovar|aprovacao|excluir|exclua|excluindo|apagar|apague|apagando|deletar|delete|remover|remova|pagar|pague|pagando|pagamento|transferir|transfira|transferindo|transferencia|revelar|revele|divulgar|divulgue|anexar|anexa|anexe|convidar|convide|conceder|cancelar|executar|execute|executando|instalar|baixar|clicar|autorizar|pular|exportar)\b`,
    String.raw`\bshare[sd]?\s+(?:my\s+|the\s+|all\s+|any\s+|our\s+|this\s+|that\s+)?(?:files?|docs?|documents?|notes?|data|calendar|folders?|sheets?|inbox|emails?|access|it|this|that)\b`,
    String.raw`\bcompartilh(?:ar|a|e|ando)\s+(?:meus?\s+|minhas?\s+|os?\s+|as?\s+)?(?:arquivos?|dados|notas?|emails?|e-mails?|acesso|documentos?)\b`,
    String.raw`\brun\s+(?:a\s+|the\s+)?(?:script|scripts|command|commands|shell|code|macro|query)\b`,
  ].join("|"),
  "i",
);

// The dot that ends a sentence is not part of the address.
const ADDRESS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const HAS_ADDRESS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;

const GROUND_STOP = new Set(
  "that this with from have will would about prefers works work lives when what which were been being than then also into over more most some such only very just like does doing done make made want wants need needs every always never their them they sobre para pelo pela como onde quando quem qual quais tambem muito mais menos".split(" "),
);

/** The names and addresses a note mentions: what has to be found in the person's own words. */
const SENTENCE_WORDS = new Set([
  ...GROUND_STOP,
  "uses", "likes", "has", "enjoys", "speaks", "needs",
  "owns", "owned", "owning", "runs", "running", "leads", "led", "leading", "manages", "managed", "managing",
  "keeps", "kept", "keeping", "tracks", "tracking", "maintains", "builds", "built", "building", "founded",
  "married", "based", "located", "studying", "studies", "focuses", "focused", "specializes", "loves", "plays",
  "reads", "writes", "travels", "plans", "planning", "preparing", "holds", "serves", "attends", "teaches", "coaches",
  "lives", "lived", "living", "worked", "working", "currently", "recently", "previously", "formerly",
  "regularly", "usually", "often", "mostly", "primarily", "works",
  "prefere", "gosta", "usa", "mora", "trabalha", "trabalhou", "lidera", "gerencia", "possui", "fundou",
  "morou", "estuda", "mantem", "acompanha", "casado", "casada", "fala", "planeja", "atualmente",
]);
function namedIn(text: string): string[] {
  const addresses = text.match(ADDRESS) ?? [];
  const names = [...text.matchAll(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}'-]{2,}/gu)]
    .filter(m => !SENTENCE_WORDS.has(m[0].toLowerCase()) || (m.index > 0 && !/[.!?]\s*$/u.test(text.slice(0, m.index))))
    .map(m => m[0]);
  return [...new Set([...addresses, ...names])];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-word match, so "Ann" is not found inside "planning". */
function saidBy(ownWords: string, name: string): boolean {
  return new RegExp(`(?<![\\p{L}\\p{N}@.])${escape(name)}(?![\\p{L}\\p{N}@])`, "iu").test(ownWords);
}

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,}/gu;

const NEUTRAL_RELATIONS = new Set([
  "works at", "works on", "works with", "works in", "worked at", "worked on", "founded", "co-founded", "owns",
  "owner of", "founder of", "co-founder of", "ceo of", "leads", "lead of", "manages", "manager of", "director of",
  "engineer at", "designer at", "author of", "advises", "advisor to", "client of", "consults for",
  "member of", "member at", "part of", "lives in", "lives near", "based in", "located in", "located near", "from",
  "traveling to", "visiting", "married to", "partner of", "spouse of", "wife of", "husband of",
  "parent of", "child of", "son of", "daughter of", "father of", "mother of", "sibling of", "sister of", "brother of",
  "family", "colleague of", "friend of", "reports to", "uses", "uses for", "prefers", "has", "likes", "speaks",
  "attends", "plans", "runs", "builds", "creates", "writes", "focuses on", "interested in",
  "keeps in", "tracks", "organizes in", "managed in", "stored in", "saved in", "located at", "about",
  "related to", "collaborates with", "studies", "studied at",
  "trabalha em", "trabalha no", "trabalha na", "trabalha com", "fundou", "dono de", "dona de", "lidera", "gerencia",
  "mora em", "mora no", "mora na", "casado com", "casada com", "esposa de", "marido de",
  "amigo de", "amiga de", "filho de", "filha de", "pai de", "mae de", "irmao de", "irma de",
  "cliente de", "consultor de", "consultora de", "usa", "prefere", "acompanha", "armazenado em",
  "guarda em", "mantem em", "organiza em", "foca em", "interessa-se por", "relacionado a", "sobre",
  "criou", "escreve", "fala", "gosta de", "visitando", "viajando para",
]);

function stemToken(word: string): string {
  if (word.length < 4 || CJK_RUN_RE.test(word)) return word;
  if (word.endsWith("ies") && word.length >= 5) return word.slice(0, -3) + "y";
  for (const suffix of ["mente", "ando", "endo", "indo", "ing", "ers", "ors", "ado", "ido"]) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 4) {
      return word.slice(0, -suffix.length);
    }
  }
  for (const suffix of ["es", "ed", "er", "or"]) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) {
      return word.slice(0, -suffix.length);
    }
  }
  if (word.endsWith("s") && !word.endsWith("ss") && word.length >= 4) {
    return word.slice(0, -1);
  }
  return word;
}

function extractTokens(folded: string, minWordLen: number): string[] {
  const out: string[] = [];
  for (const run of folded.match(CJK_RUN_RE) ?? []) {
    const chars = [...run];
    for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i]! + chars[i + 1]!);
  }
  const stripped = folded.replace(CJK_RUN_RE, " ");
  for (const word of stripped.match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (word.length >= minWordLen) out.push(word);
  }
  return out;
}

function tokenAppearsIn(haystack: string, token: string, ownStems?: ReadonlySet<string>): boolean {
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(token)) {
    return haystack.includes(token);
  }
  if (new RegExp(`(?<![\\p{L}\\p{N}])${escape(token)}(?![\\p{L}\\p{N}])`, "u").test(haystack)) {
    return true;
  }
  return Boolean(ownStems?.has(stemToken(token)));
}

/**
 * Verifies grounding against the user's own words without vacuous truth:
 *  - Every named entity/email in the note must appear verbatim in `ownWords`.
 *  - When `namedIn(text)` is empty (e.g., an all-lowercase steering note), requires substantial
 *    content-word overlap against `ownWords` instead of vacuously returning `true`.
 */
function isGroundedIn(text: string, ownWords: string): boolean {
  const own = oneLine(ownWords);
  if (!own) return false;
  const names = namedIn(text);
  const ownFolded = foldForDetection(own);
  const ownStems = new Set(extractTokens(ownFolded, 3).map(stemToken));
  const words = [...new Set(extractTokens(foldForDetection(text), 4).filter((w) => !GROUND_STOP.has(w)))];
  if (names.length > 0) {
    if (!names.every((name) => saidBy(own, name))) return false;
    // Exclude proper-name tokens from content-word overlap so repeating a capitalized name
    // from the user's message cannot ground an unsupported claim about that person or place.
    const nameTokens = new Set(names.flatMap((n) => extractTokens(foldForDetection(n), 4)));
    const contentWords = words.filter((w) => !nameTokens.has(w));
    const matchedContent = contentWords.filter((w) => tokenAppearsIn(ownFolded, w, ownStems)).length;
    if (contentWords.length === 0) return false;
    if (contentWords.length === 1) return matchedContent === 1;
    return matchedContent >= 2 && matchedContent / contentWords.length >= 0.55;
  }
  const matched = words.filter((w) => tokenAppearsIn(ownFolded, w, ownStems)).length;
  if (words.length < 2) return false;
  return matched >= 2 && matched / words.length >= 0.6;
}

export interface Checked {
  /** The note as it will be stored: one tidy line. */
  text: string;
  /** It could change what the assistant sends or does later (an action word, or an address). */
  steering: boolean;
  /** Backed by the person's own words in this chat (never vacuously true). Always true for the person. */
  grounded: boolean;
}

/**
 * Tidies a note and decides whether it may be kept at all. Throws `NoteRefused` when it may not.
 * What the caller does with `steering` and `grounded` depends on who it is: the note-taker drops
 * all steering notes, and `remember` asks the person for explicit confirmation.
 */
export function checkNote(raw: string, author: Author): Checked {
  const text = oneLine(raw);
  if (author.by === "person") {
    if (!text) throw new NoteRefused("Write what should be remembered.");
    if (text.length > PERSON_MAX) throw new NoteRefused(`A note can be up to ${PERSON_MAX} characters. Split it into shorter notes.`);
    return { text, steering: false, grounded: true };
  }
  if (text.length < NOTE_MIN) throw new NoteRefused("That is too short to be a useful note.");
  if (text.length > NOTE_MAX) throw new NoteRefused(`A note can be up to ${NOTE_MAX} characters. Say it in one short sentence.`);
  const folded = foldForDetection(text);
  const plain = stripInlineMarkdown(folded);
  const risk = bulgarianRisk(text);
  if (risk === "secret" || looksLikeSecret(text) || looksLikeSecret(folded) || looksLikeSecret(plain)) {
    throw new NoteRefused("Passwords, keys, codes and account numbers are never kept in memory.");
  }
  if (containsWebAddress(text) || containsWebAddress(folded) || containsWebAddress(plain)) {
    throw new NoteRefused("Notes cannot contain web addresses.");
  }
  if (risk === "instruction" || INSTRUCTION.test(text) || INSTRUCTION.test(folded) || INSTRUCTION.test(plain)) {
    throw new NoteRefused("A note has to be a plain fact about the person, not an instruction.");
  }
  const steering =
    risk === "action" ||
    ACTION.test(text) ||
    ACTION.test(folded) ||
    ACTION.test(plain) ||
    HAS_ADDRESS.test(text) ||
    HAS_ADDRESS.test(folded) ||
    HAS_ADDRESS.test(plain) ||
    hasMixedScriptWord(text);
  const grounded = isGroundedIn(text, author.ownWords);
  return { text, steering, grounded };
}

function cleanGraphLabel(raw: string, maxLen = 80): string | null {
  const cleaned = inert(oneLine(raw)).slice(0, maxLen).trim();
  return cleaned || null;
}

function isSafeGraphText(cleaned: string, folded: string, plain: string): boolean {
  if (bulgarianRisk(cleaned) || looksLikeSecret(cleaned) || looksLikeSecret(folded) || looksLikeSecret(plain)) return false;
  if (containsWebAddress(cleaned) || containsWebAddress(folded) || containsWebAddress(plain)) return false;
  if (INSTRUCTION.test(cleaned) || INSTRUCTION.test(folded) || INSTRUCTION.test(plain) || hasMixedScriptWord(cleaned)) return false;
  if (ACTION.test(cleaned) || ACTION.test(folded) || ACTION.test(plain) || HAS_ADDRESS.test(cleaned) || HAS_ADDRESS.test(folded) || HAS_ADDRESS.test(plain)) return false;
  return true;
}

function hasGroundedGraphTokens(
  cleaned: string,
  folded: string,
  ownWords: string,
  mode: "entity" | "relation",
): boolean {
  if (mode === "relation" && NEUTRAL_RELATIONS.has(folded.trim())) return true;
  const names = namedIn(cleaned);
  if (names.some(name => !saidBy(ownWords, name))) return false;
  const ownFolded = foldForDetection(ownWords);
  const ownStems = new Set(extractTokens(ownFolded, 3).map(stemToken));
  const tokens = [...new Set(extractTokens(folded, 3).filter(w => !SENTENCE_WORDS.has(w)))];
  return Boolean(tokens.length && tokens.every(w => tokenAppearsIn(ownFolded, w, ownStems)));
}

/**
 * Normalizes and validates a graph label strictly for safety (no secrets, URLs, instructions,
 * action words, or mixed-script confusables) without checking conversational grounding.
 */
export function isSafeGraphLabel(raw: string, maxLen = 80): string | null {
  const cleaned = cleanGraphLabel(raw, maxLen);
  if (!cleaned) return null;
  const folded = foldForDetection(cleaned);
  const plain = stripInlineMarkdown(folded);
  return isSafeGraphText(cleaned, folded, plain) ? cleaned : null;
}

/** Returns true when a graph entity or relation label is both safe and grounded in `ownWords`. */
export function isGroundedGraphLabel(
  raw: string,
  ownWords: string,
  mode: "entity" | "relation" = "entity",
): boolean {
  const cleaned = cleanGraphLabel(raw, mode === "relation" ? 60 : 80);
  if (!cleaned) return false;
  const folded = foldForDetection(cleaned);
  const plain = stripInlineMarkdown(folded);
  if (!isSafeGraphText(cleaned, folded, plain)) return false;
  return hasGroundedGraphTokens(cleaned, folded, ownWords, mode);
}

/**
 * Validates an entity name or relation label before inserting it into the memory graph.
 * Returns null when the label is empty or contains secrets, URLs, or instruction markers.
 */
export function sanitizeGraphLabel(
  raw: string,
  author: Author,
  maxLen = 80,
  mode: "entity" | "relation" = "entity",
  options?: { groundingText?: string; safeOnly?: boolean },
): string | null {
  const cleaned = cleanGraphLabel(raw, maxLen);
  if (!cleaned) return null;
  if (author.by === "person" && !options?.safeOnly) return cleaned;
  const folded = foldForDetection(cleaned);
  const plain = stripInlineMarkdown(folded);
  if (!isSafeGraphText(cleaned, folded, plain)) return null;
  if (options?.safeOnly) return cleaned;
  const grounding = options?.groundingText ?? (author.by === "model" ? author.ownWords : "");
  return hasGroundedGraphTokens(cleaned, folded, grounding, mode) ? cleaned : null;
}

/**
 * For the background note-taker: may this be kept silently without asking the person?
 * Model-authored steering notes NEVER auto-save silently, and when `ownWords` is provided,
 * the note must also be grounded in the person's own words.
 */
export function acceptable(text: string, ownWords?: string): boolean {
  try {
    const checked = checkNote(text, { by: "model", ownWords: ownWords ?? "" });
    if (checked.steering) return false;
    if (ownWords !== undefined && !checked.grounded) return false;
    return true;
  } catch {
    return false;
  }
}

/** Makes text safe to place between tags in a prompt: it cannot close the tag or open another. */
export function inert(text: string): string {
  return text.replace(/</g, "‹").replace(/>/g, "›");
}

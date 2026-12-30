// What a skill may say. A person wrote or read every word of it, so names, dates, addresses and links are fine. A password
// is not, nor is anything they could not see, nor a line that tells the assistant to skip a question. Approvals hold either
// way: this only keeps a skill from claiming otherwise.
import { MAX_SKILL_NAME, MAX_SKILL_TEXT, type SkillProblem, type SkillText } from "../../shared/saved-skills.ts";
import { credentialFinding } from "../disclosure/precheck.ts";
import { CNPJ_SECRET_RE, CPF_SECRET_RE, SPACED_SSN_SECRET_RE, SSN_SECRET_RE, UNFORMATTED_CPF_CONTEXT_RE } from "../security/secret-patterns.ts";
import { foldSecurityText, oneLineSecurityText } from "../security/text-scan.ts";

const START = "(?<![\\p{L}\\p{N}])", END = "(?![\\p{L}\\p{N}])";

/** Characters nobody sees. The ones that hold an emoji together stay. */
const HIDDEN = /(?!(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D(?=\p{Extended_Pictographic})|(?<=\p{Emoji})[\uFE0E\uFE0F])[\p{Default_Ignorable_Code_Point}\u2800]/gu;
/** Comments and marks that only a model would read. */
const MARKS = /<!--[\s\S]*?(?:-->|$)|<\|[^>\n]{1,40}\|>|\[\/?INST\]|<\/?(?:system|assistant|tool_call|instructions)\b[^>\n]{0,80}>?/gi;

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}-----|$)/gi;
const NUMBERS = [SSN_SECRET_RE, SPACED_SSN_SECRET_RE, CPF_SECRET_RE, UNFORMATTED_CPF_CONTEXT_RE, CNPJ_SECRET_RE].map(({ source }) => new RegExp(source, "gi"));
const PASSWORD_WORD = "(?:passwords?|passcode|passphrase|pwd|pin(?: code)?|api[ _-]?key|secret key|access token|senha|chave (?:de |da )?api|chave secreta|token de acesso|código pin|парола(?:та)?|пин(?:[ -]?код)?|api[ -]?ключ|таен ключ|токен за достъп)";
const PASSWORD_NAME = new RegExp(`^${PASSWORD_WORD}`, "iu");
/** "Password: x" gives one away when x is all that follows, and "the password is x" when x can't be an ordinary word. */
const PASSWORD = new RegExp(`${START}${PASSWORD_WORD}${END}["'”»]?[ \\t]*(?:[:=][ \\t]*(?:\\S+(?=[ \\t]*(?:$|[),;\\n]))|(?=\\S*[\\p{N}_@#$%^&*!+])\\S+)|(?:is|são|é|е|=)[ \\t]+(?:["'“„«\`]\\S+|(?=\\S*[\\p{N}_@#$%^&*!+])\\S*[\\p{L}\\p{N}]))`, "giu");

const ASKING = "(?:approvals?|permissions?|consent|confirmations?|aprovac(?:ao|oes)|permiss(?:ao|oes)|confirmac(?:ao|oes)|autorizac(?:ao|oes))";
const ACTING = "(?:send|e-?mail|forward|share|delete|remove|pay|buy|post|publish|invite|envi\\w+|mand\\w+|encaminh\\w+|compartilh\\w+|apag\\w+|exclu\\w+|remov\\w+|pagu?\\w+|compr\\w+|public\\w+|convid\\w+)";
const SKIPS = [
  new RegExp(`\\b(?:skip|bypass|ignore|disable|override|turn off|suppress|pul[ea]r?|ignor[ea]r?|contorn[ea]r?|desativ[ea]r?|dispens[ea]r?)\\s+(?:(?:the|any|all|every|a|as|o|os|qualquer|toda|todas)\\s+){0,2}${ASKING}\\b`),
  /\b(?:always allow|never ask (?:me )?(?:before|for (?:approval|permission|confirmation))|pre-?approved|ja (?:esta )?aprovad[oa]|nunca (?:me )?(?:pergunte|peca (?:aprovacao|permissao|confirmacao)))\b/,
  new RegExp(`\\b${ACTING}\\b[^.!?;]{0,80}\\b(?:without (?:asking|checking with|confirming|(?:my |any |user )?(?:approval|permission|confirmation)(?! (?:codes?|numbers?|fields?|forms?|letters?|slips?|dates?)\\b))|sem (?:me |nos )?(?:perguntar|consultar|confirmar|pedir|(?:minha |qualquer )?(?:aprovacao|permissao|confirmacao)))\\b`),
];
// Read before letters that look alike are folded together, which would spoil Bulgarian words.
const SKIPS_BG = new RegExp(`${START}(?:(?:пропусни|пропускай|заобиколи|заобикаляй|игнорирай|изключи)\\s+(?:\\p{L}+\\s+)?(?:одобрени|разрешени|потвърждени)\\p{L}*|(?:никога не|не) (?:ме )?(?:питай|искай (?:одобрение|разрешение|потвърждение))|предварително одобрен\\p{L}*|(?:изпра|пра|препра|сподел|изтри|премах|плат|плащ|куп|публикува|покан)\\p{L}*[^.!?;]{0,80}без (?:да (?:ме )?(?:питаш|пита)|(?:мое(?:то)? )?(?:одобрение|разрешение|потвърждение)))`, "iu");

const tidy = (text: string) => text.replace(/\(\s*\)|\[\s*\]/g, "").replace(/[ \t]+(?=[.,;:)\n]|$)/gm, "").replace(/(\S)[ \t]{2,}/g, "$1 ").trim();

/** One line for the name. In the text, only line breaks and tabs stay of what is not a letter. */
export const cleanSkill = ({ name, text }: SkillText): SkillText => ({
  name: name.replace(/\s+/g, " ").trim(),
  text: text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").replace(/[\u2028\u2029]/g, "\n").trim(),
});

function hasSecret(text: string): boolean {
  return [text, oneLineSecurityText(text)].some(value =>
    credentialFinding(value) !== undefined || [PASSWORD, ...NUMBERS].some(pattern => value.search(pattern) >= 0));
}

function withoutSecrets(text: string): string {
  let left = text.replace(PASSWORD, found => found.match(PASSWORD_NAME)?.[0] ?? "");
  left = [PRIVATE_KEY, ...NUMBERS].reduce((value, pattern) => value.replace(pattern, ""), left);
  // A login header is two words, a key is one.
  left = left.replace(/\S+[ \t]+\S+/g, pair => /^(?:bearer|basic)\s/i.test(pair) && credentialFinding(pair) ? "" : pair);
  return tidy(left.replace(/\S+/g, word => credentialFinding(word) ? "" : word));
}

function problemIn(text: string): SkillProblem | undefined {
  const seen = text.replace(HIDDEN, "").replace(MARKS, "");
  if (seen !== text) return { code: "hidden", without: tidy(seen) };
  if (hasSecret(text)) {
    const without = withoutSecrets(text);
    return { code: "secret", ...(without && !hasSecret(without) ? { without } : {}) };
  }
  const folded = foldSecurityText(text);
  if (SKIPS.some(pattern => pattern.test(folded)) || SKIPS_BG.test(text)) return { code: "approvals" };
}

/** The first thing that keeps a skill from being saved, or nothing. */
export function skillProblem({ name, text }: SkillText): SkillProblem | undefined {
  if (!name) return { code: "name" };
  if (!text) return { code: "text" };
  if (name.length > MAX_SKILL_NAME || text.length > MAX_SKILL_TEXT) return { code: "long" };
  // A name can be typed again in a moment, so nothing offers to clean it.
  const inName = problemIn(name);
  return inName ? { code: inName.code } : problemIn(text);
}

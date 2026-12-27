// GPL-free pure-JavaScript English grapheme-to-phoneme converter for Kokoro-82M.
//
// Uses the public-domain CMU Pronouncing Dictionary (`cmu-pronouncing-dictionary`, ISC license)
// with American (`a`) and British (`b`) ARPABET-to-Kokoro IPA mappings, English text normalization
// (numbers, currency, times, abbreviations, decimals, acronyms), inflectional stem resolution, and
// a rule-based letter-to-sound fallback for out-of-vocabulary words. Zero eSpeak / GPL code.

import { dictionary as CMU_DICT } from "cmu-pronouncing-dictionary";
import { splitPunctuation } from "./g2p-shared.mjs";

const ARPABET_US = Object.assign(Object.create(null), {
  AA: "ɑ", AE: "æ", AH0: "ə", AH: "ʌ", AO: "ɔ", AW: "aʊ", AY: "aɪ",
  EH: "ɛ", ER0: "ɚ", ER: "ɜɹ", EY: "eɪ", IH: "ɪ", IY: "i",
  OW: "oʊ", OY: "ɔɪ", UH: "ʊ", UW: "u",
  B: "b", CH: "tʃ", D: "d", DH: "ð", F: "f", G: "ɡ", HH: "h", JH: "dʒ",
  K: "k", L: "l", M: "m", N: "n", NG: "ŋ", P: "p", R: "ɹ", S: "s",
  SH: "ʃ", T: "t", TH: "θ", V: "v", W: "w", Y: "j", Z: "z", ZH: "ʒ",
});

const ARPABET_GB = Object.assign(Object.create(null), {
  AA: "ɑː", AE: "a", AH0: "ə", AH: "ʌ", AO: "ɔː", AW: "aʊ", AY: "aɪ",
  EH: "ɛ", ER0: "ə", ER: "ɜː", EY: "eɪ", IH: "ɪ", IY: "iː",
  OW: "əʊ", OY: "ɔɪ", UH: "ʊ", UW: "uː",
  B: "b", CH: "tʃ", D: "d", DH: "ð", F: "f", G: "ɡ", HH: "h", JH: "dʒ",
  K: "k", L: "l", M: "m", N: "n", NG: "ŋ", P: "p", R: "ɹ", S: "s",
  SH: "ʃ", T: "t", TH: "θ", V: "v", W: "w", Y: "j", Z: "z", ZH: "ʒ",
});

// Common modern words / brand names missing from CMUdict 0.7b.
const EXTRA_WORDS = Object.assign(Object.create(null), {
  kokoro: "kˈoʊkəɹoʊ",
  unswitch: "ʌnswˈɪtʃ",
  gmail: "dʒˈiːmeɪl",
  icloud: "ˈaɪklaʊd",
  iphone: "ˈaɪfoʊn",
  ipad: "ˈaɪpæd",
  macos: "mˈækoʊɛs",
  oauth: "ˈoʊɔθ",
  github: "ɡˈɪthʌb",
  openai: "ˌoʊpənˈeɪaɪ",
  chatgpt: "tʃˈætdʒˌiːpiːtˈiː",
  gemini: "dʒˈɛmənaɪ",
  anthropic: "ænθɹˈɑpɪk",
  claude: "klˈɔd",
  podcast: "pˈɑdkæst",
  podcasts: "pˈɑdkæsts",
  webhook: "wˈɛbhʊk",
  webhooks: "wˈɛbhʊks",
  emoji: "ɪmˈoʊdʒi",
  emojis: "ɪmˈoʊdʒiz",
  wifi: "wˈaɪfaɪ",
  whatsapp: "wˈɑtsæp",
  youtube: "jˈuːtuːb",
  spotify: "spˈɑtəfaɪ",
  notion: "nˈoʊʃən",
  slack: "slˈæk",
  zoom: "zˈuːm",
  figma: "fˈɪɡmə",
  linear: "lˈɪniɚ",
  calendly: "kˈæləndli",
  oura: "ˈɔɹə",
  garmin: "ɡˈɑɹmɪn",
  elevenlabs: "ɪlˈɛvənlæbz",
  whisper: "wˈɪspɚ",
  markdown: "mˈɑɹkdaʊn",
  json: "dʒˈeɪsən",
  yaml: "jˈæməl",
  regex: "ɹˈɛdʒɛks",
  plugin: "plˈʌɡɪn",
  plugins: "plˈʌɡɪnz",
  async: "ˈeɪsɪŋk",
  localhost: "lˈoʊkəlhoʊst",
  roadmap: "ɹˈoʊdmæp",
  workflow: "wˈɜɹkfloʊ",
  workflows: "wˈɜɹkfloʊz",
  inbox: "ˈɪnbɑks",
  signup: "sˈaɪnʌp",
  login: "lˈɔɡɪn",
  logout: "lˈɔɡaʊt",
  passkey: "pˈæski",
  passkeys: "pˈæskiz",
  sandbox: "sˈændbɑks",
  sandboxed: "sˈændbɑkst",
  keychain: "kˈitʃeɪn",
  ok: "ˌoʊkˈeɪ",
  okay: "ˌoʊkˈeɪ",
  etc: "ɛtsˈɛtɚə",
});

const LETTER_IPA = Object.assign(Object.create(null), {
  a: "ˈeɪ", b: "bˈi", c: "sˈi", d: "dˈi", e: "ˈi", f: "ˈɛf", g: "dʒˈi",
  h: "ˈeɪtʃ", i: "ˈaɪ", j: "dʒˈeɪ", k: "kˈeɪ", l: "ˈɛl", m: "ˈɛm", n: "ˈɛn",
  o: "ˈoʊ", p: "pˈi", q: "kjˈu", r: "ˈɑɹ", s: "ˈɛs", t: "tˈi", u: "jˈu",
  v: "vˈi", w: "dˈʌbəlju", x: "ˈɛks", y: "wˈaɪ", z: "zˈi",
});

const SPELLED_ACRONYMS = new Set([
  "AI", "AM", "API", "CLI", "CPU", "CSV", "DNS", "FAQ", "GPU", "HTML", "HTTP", "HTTPS",
  "ID", "IDE", "IOS", "IP", "IPC", "JWT", "LLM", "MCP", "ML", "OS", "PDF", "PM", "PR",
  "RAM", "REST", "RSS", "SDK", "SMS", "SQL", "SSH", "SSL", "SSO", "STT", "TLS",
  "TTS", "UI", "URI", "URL", "USB", "UTC", "UX", "VM", "VPN", "WASM", "XML",
]);

const SMALL_NUMS = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen",
];
const HOUR_WITH_MERIDIEM = new RegExp(`\\b(\\d{1,2}|${SMALL_NUMS.slice(1, 13).join("|")})\\s+([ap])m\\b`, "gi");
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const ORDINAL_MAP = Object.assign(Object.create(null), {
  one: "first", two: "second", three: "third", five: "fifth", eight: "eighth",
  nine: "ninth", twelve: "twelfth",
});

function under1000(n) {
  const parts = [];
  const h = Math.floor(n / 100);
  const r = n % 100;
  if (h > 0) parts.push(`${SMALL_NUMS[h]} hundred`);
  if (r >= 20) {
    const t = Math.floor(r / 10);
    const u = r % 10;
    parts.push(u > 0 ? `${TENS[t]} ${SMALL_NUMS[u]}` : TENS[t]);
  } else if (r > 0 || parts.length === 0) {
    parts.push(SMALL_NUMS[r]);
  }
  return parts.join(" ");
}

function integerToWords(digits) {
  if (digits.length > 15 || (digits.length > 1 && digits.startsWith("0"))) {
    return [...digits].map((d) => SMALL_NUMS[Number(d)]).join(" ");
  }
  const n = Number(digits);
  if (!Number.isFinite(n)) return digits;
  if (n === 0) return "zero";
  const scales = [
    [1e12, "trillion"],
    [1e9, "billion"],
    [1e6, "million"],
    [1e3, "thousand"],
  ];
  const parts = [];
  let rem = n;
  for (const [val, label] of scales) {
    if (rem >= val) {
      const chunk = Math.floor(rem / val);
      parts.push(`${under1000(chunk)} ${label}`);
      rem %= val;
    }
  }
  if (rem > 0) parts.push(under1000(rem));
  return parts.join(" ");
}

function ordinalToWords(digits) {
  const words = integerToWords(digits).split(" ");
  const last = words[words.length - 1];
  if (ORDINAL_MAP[last]) {
    words[words.length - 1] = ORDINAL_MAP[last];
  } else if (last.endsWith("y")) {
    words[words.length - 1] = `${last.slice(0, -1)}ieth`;
  } else {
    words[words.length - 1] = `${last}th`;
  }
  return words.join(" ");
}

function expandTime(hStr, mStr, suffix = "") {
  const hour = integerToWords(String(Number(hStr)));
  const m = Number(mStr);
  if (m === 0) return hour + (suffix || " o'clock");
  return `${hour} ${m < 10 ? "oh " : ""}${integerToWords(String(m))}${suffix}`;
}

function expandYear(yearStr) {
  const plural = yearStr.endsWith("s") ? "s" : "";
  const digits = plural ? yearStr.slice(0, -1) : yearStr;
  const n = Number(digits);
  if (n < 1100 || n >= 2100) return integerToWords(digits);
  if (n >= 2000 && n <= 2009) return `${integerToWords(digits)}${plural}`;
  const hi = Number(digits.slice(0, 2));
  const lo = Number(digits.slice(2, 4));
  if (lo === 0) return `${integerToWords(String(hi))} hundred${plural}`;
  if (lo < 10) return `${integerToWords(String(hi))} oh ${integerToWords(String(lo))}${plural}`;
  return `${integerToWords(String(hi))} ${integerToWords(String(lo))}${plural}`;
}

function expandCurrency(symbol, rawAmount) {
  const unit = symbol === "£" ? ["pound", "pounds", "penny", "pence"]
    : symbol === "€" ? ["euro", "euros", "cent", "cents"]
    : ["dollar", "dollars", "cent", "cents"];
  const clean = rawAmount.replace(/,/g, "");
  if (!clean.includes(".")) {
    const n = Number(clean);
    return `${integerToWords(clean)} ${n === 1 ? unit[0] : unit[1]}`;
  }
  const [wholeStr, fracStr] = clean.split(".");
  const whole = Number(wholeStr);
  const cents = Number(fracStr.padEnd(2, "0").slice(0, 2));
  const wholePart = `${integerToWords(wholeStr)} ${whole === 1 ? unit[0] : unit[1]}`;
  if (cents === 0) return wholePart;
  return `${wholePart} and ${integerToWords(String(cents))} ${cents === 1 ? unit[2] : unit[3]}`;
}

/** Normalizes English punctuation, currency, times, years, numbers, and abbreviations. */
export function normalizeEnglishText(input) {
  return String(input ?? "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”«»]/g, '"')
    .replace(/[–—]/g, "—")
    .replace(/\.{3,}/g, "…")
    .replace(/[^\S \n]/g, " ")
    .replace(/\bDr\.(?=\s+[A-Z])/g, "Doctor")
    .replace(/\bMr\.(?=\s+[A-Z])/g, "Mister")
    .replace(/\bMs\.(?=\s+[A-Z])/g, "Miss")
    .replace(/\bMrs\.(?=\s+[A-Z])/g, "Missus")
    .replace(/\bProf\.(?=\s+[A-Z])/g, "Professor")
    .replace(/\betc\./gi, "etc")
    .replace(/\be\.g\./gi, "for example")
    .replace(/\bi\.e\./gi, "that is")
    // Route time markers through SPELLED_ACRONYMS before splitting on punctuation.
    // Only capitalize undotted "am" after a time, leaving "I am" alone.
    .replace(/(\d)(?=[ap](?:\.\s*)?m\b)/gi, "$1 ")
    .replace(HOUR_WITH_MERIDIEM, (_, hour, letter) => `${hour} ${letter.toUpperCase()}M`)
    .replace(/\b([ap])\.\s*m\b/gi, (_, letter) => `${letter.toUpperCase()}M`)
    .replace(/\b([AP]M)\.(?=\s+[a-z]|\s*[,;:!?…—])/g, "$1")
    .replace(/([$£€])(\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*(thousand|million|billion|trillion)\b/gi, (_, sym, num, scale) => {
      const unit = sym === "£" ? "pounds" : sym === "€" ? "euros" : "dollars";
      return `${num.replace(/,/g, "")} ${scale} ${unit}`;
    })
    .replace(/([$£€])(\d+(?:,\d{3})*(?:\.\d{1,2})?)\b/g, (_, sym, amt) => expandCurrency(sym, amt))
    .replace(/(?<!:)\b([01]?\d|2[0-3]):([0-5]\d)\b(?!:)(\s+[AP]M\b)?/g, (_, h, m, suffix) => expandTime(h, m, suffix))
    .replace(/\b(1[1-9]\d{2}|20\d{2})s?\b/g, (m) => expandYear(m))
    .replace(/(?<=\d),(?=\d{3}\b)/g, "")
    .replace(/\b(\d+)(?:st|nd|rd|th)\b/gi, (_, d) => ordinalToWords(d))
    .replace(/\b(\d+)\.(\d+)\b/g, (_, a, b) => `${integerToWords(a)} point ${[...b].map((d) => SMALL_NUMS[Number(d)]).join(" ")}`)
    .replace(/(?<=\d)-(?=\d)/g, " to ")
    .replace(/(\d+)%/g, (_, d) => `${integerToWords(d)} percent`)
    .replace(/\b\d+\b/g, (d) => integerToWords(d))
    .replace(/&/g, " and ")
    .replace(/%/g, " percent ")
    .replace(/\+/g, " plus ")
    .replace(/=/g, " equals ")
    .replace(/@/g, " at ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function arpabetToIpa(arpabet, accent) {
  const table = accent === "b" ? ARPABET_GB : ARPABET_US;
  const phones = arpabet.split(" ");
  let out = "";
  for (let i = 0; i < phones.length; i++) {
    const raw = phones[i];
    const stress = raw.slice(-1);
    const hasStress = stress === "0" || stress === "1" || stress === "2";
    const base = hasStress ? raw.slice(0, -1) : raw;
    if (stress === "1") out += "ˈ";
    else if (stress === "2") out += "ˌ";

    // British non-rhotic R before consonant or word end.
    if (accent === "b" && base === "R") {
      const next = phones[i + 1];
      const nextIsVowel = next && /^[AEIOU]/.test(next);
      if (!nextIsVowel) continue;
    }

    const mapped = (stress === "0" && table[`${base}0`]) ? table[`${base}0`] : (table[base] ?? "");
    out += mapped;
  }
  return out;
}

function lookupCmu(word, accent) {
  if (EXTRA_WORDS[word]) return EXTRA_WORDS[word];
  const entry = CMU_DICT[word];
  if (entry) return arpabetToIpa(entry, accent);
  return null;
}

function suffixS(stemIpa) {
  if (/(?:s|z|ʃ|ʒ|tʃ|dʒ)$/.test(stemIpa)) return `${stemIpa}ɪz`;
  if (/(?:p|t|k|f|θ)$/.test(stemIpa)) return `${stemIpa}s`;
  return `${stemIpa}z`;
}

function suffixEd(stemIpa) {
  if (/(?:t|d)$/.test(stemIpa)) return `${stemIpa}ɪd`;
  if (/(?:p|k|f|s|ʃ|tʃ|θ)$/.test(stemIpa)) return `${stemIpa}t`;
  return `${stemIpa}d`;
}

function lookupInflected(word, accent) {
  const direct = lookupCmu(word, accent);
  if (direct) return direct;

  if (word.endsWith("'s") && word.length > 2) {
    const base = lookupInflected(word.slice(0, -2), accent);
    if (base) return suffixS(base);
  }
  if (word.endsWith("ies") && word.length > 4) {
    const base = lookupCmu(`${word.slice(0, -3)}y`, accent);
    if (base) return `${base}z`;
  }
  if (word.endsWith("es") && word.length > 3) {
    const base = lookupCmu(word.slice(0, -2), accent) ?? lookupCmu(word.slice(0, -1), accent);
    if (base) return suffixS(base);
  }
  if (word.endsWith("s") && word.length > 2 && !word.endsWith("ss")) {
    const base = lookupCmu(word.slice(0, -1), accent);
    if (base) return suffixS(base);
  }
  if (word.endsWith("ied") && word.length > 4) {
    const base = lookupCmu(`${word.slice(0, -3)}y`, accent);
    if (base) return `${base}d`;
  }
  if (word.endsWith("ed") && word.length > 3) {
    const stem = word.slice(0, -2);
    const base =
      lookupCmu(stem, accent) ??
      lookupCmu(`${stem}e`, accent) ??
      (stem.length > 2 && stem.at(-1) === stem.at(-2) ? lookupCmu(stem.slice(0, -1), accent) : null);
    if (base) return suffixEd(base);
  }
  if (word.endsWith("ing") && word.length > 4) {
    const stem = word.slice(0, -3);
    const base =
      lookupCmu(stem, accent) ??
      lookupCmu(`${stem}e`, accent) ??
      (stem.length > 2 && stem.at(-1) === stem.at(-2) ? lookupCmu(stem.slice(0, -1), accent) : null);
    if (base) return `${base}ɪŋ`;
  }
  if (word.endsWith("ly") && word.length > 4) {
    const base = lookupCmu(word.slice(0, -2), accent);
    if (base) return `${base}li`;
  }
  if (word.endsWith("er") && word.length > 4) {
    const stem = word.slice(0, -2);
    const base = lookupCmu(stem, accent) ?? lookupCmu(`${stem}e`, accent);
    if (base) return `${base}${accent === "b" ? "ə" : "ɚ"}`;
  }
  return null;
}

/** Rule-based English letter-to-sound fallback for OOV proper nouns and rare words. */
function fallbackWordToIpa(word, accent) {
  const w = word.replace(/[^a-z]/g, "");
  if (!w) return "";
  let out = "";
  let i = 0;
  let stressed = false;
  const r = accent === "b" ? "ə" : "ɚ";

  while (i < w.length) {
    const rest = w.slice(i);
    if (rest.startsWith("tion")) { out += "ʃən"; i += 4; continue; }
    if (rest.startsWith("sion")) { out += "ʒən"; i += 4; continue; }
    if (rest.startsWith("ough")) { out += "oʊ"; i += 4; continue; }
    if (rest.startsWith("igh")) { out += (stressed ? "" : ((stressed = true), "ˈ")) + "aɪ"; i += 3; continue; }
    if (rest.startsWith("tch")) { out += "tʃ"; i += 3; continue; }
    if (rest.startsWith("dge")) { out += "dʒ"; i += 3; continue; }
    if (rest.startsWith("ch")) { out += "tʃ"; i += 2; continue; }
    if (rest.startsWith("sh")) { out += "ʃ"; i += 2; continue; }
    if (rest.startsWith("th")) { out += "θ"; i += 2; continue; }
    if (rest.startsWith("ph")) { out += "f"; i += 2; continue; }
    if (rest.startsWith("wh")) { out += "w"; i += 2; continue; }
    if (rest.startsWith("ck")) { out += "k"; i += 2; continue; }
    if (rest.startsWith("ng")) { out += "ŋ"; i += 2; continue; }
    if (rest.startsWith("qu")) { out += "kw"; i += 2; continue; }
    if (rest.startsWith("kn") && i === 0) { out += "n"; i += 2; continue; }
    if (rest.startsWith("wr") && i === 0) { out += "ɹ"; i += 2; continue; }
    if (rest.startsWith("ee") || rest.startsWith("ea")) { out += (stressed ? "" : ((stressed = true), "ˈ")) + "i"; i += 2; continue; }
    if (rest.startsWith("oo")) { out += (stressed ? "" : ((stressed = true), "ˈ")) + "u"; i += 2; continue; }
    if (rest.startsWith("ai") || rest.startsWith("ay")) { out += (stressed ? "" : ((stressed = true), "ˈ")) + "eɪ"; i += 2; continue; }
    if (rest.startsWith("oi") || rest.startsWith("oy")) { out += (stressed ? "" : ((stressed = true), "ˈ")) + "ɔɪ"; i += 2; continue; }
    if (rest.startsWith("ou") || rest.startsWith("ow")) { out += (stressed ? "" : ((stressed = true), "ˈ")) + "aʊ"; i += 2; continue; }
    if (rest.startsWith("au") || rest.startsWith("aw")) { out += (stressed ? "" : ((stressed = true), "ˈ")) + "ɔ"; i += 2; continue; }
    if (rest.startsWith("er") || rest.startsWith("ir") || rest.startsWith("ur")) { out += r; i += 2; continue; }
    if (rest.startsWith("ar")) { out += (stressed ? "" : ((stressed = true), "ˈ")) + (accent === "b" ? "ɑː" : "ɑɹ"); i += 2; continue; }
    if (rest.startsWith("or")) { out += (stressed ? "" : ((stressed = true), "ˈ")) + (accent === "b" ? "ɔː" : "ɔɹ"); i += 2; continue; }

    const ch = w[i];
    const next = w[i + 1] ?? "";
    if (ch === next && !"aeiou".includes(ch)) { i += 1; continue; }
    if (ch === "e" && i === w.length - 1 && w.length > 2) { i += 1; continue; }
    if (ch === "c") { out += "eiy".includes(next) ? "s" : "k"; i += 1; continue; }
    if (ch === "g") { out += "eiy".includes(next) ? "dʒ" : "ɡ"; i += 1; continue; }
    if (ch === "x") { out += "ks"; i += 1; continue; }
    if (ch === "r") { out += "ɹ"; i += 1; continue; }
    if (ch === "j") { out += "dʒ"; i += 1; continue; }
    if (ch === "q") { out += "k"; i += 1; continue; }
    if (ch === "y") {
      if (i === 0) out += "j";
      else if (i === w.length - 1) out += "i";
      else out += "ɪ";
      i += 1;
      continue;
    }
    if ("aeiou".includes(ch)) {
      const mark = stressed ? "" : ((stressed = true), "ˈ");
      const silentE = i + 2 === w.length - 1 && w[w.length - 1] === "e" && !"aeiou".includes(w[i + 1]);
      if (ch === "a") out += mark + (silentE ? "eɪ" : "æ");
      else if (ch === "e") out += mark + (silentE ? "i" : "ɛ");
      else if (ch === "i") out += mark + (silentE ? "aɪ" : "ɪ");
      else if (ch === "o") out += mark + (silentE ? (accent === "b" ? "əʊ" : "oʊ") : "ɑ");
      else out += mark + (silentE ? "ju" : "ʌ");
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function spellAcronym(letters) {
  return [...letters.toLowerCase()]
    .map((ch, idx, arr) => {
      const ipa = LETTER_IPA[ch] ?? "";
      return idx === arr.length - 1 ? ipa : ipa.replace("ˈ", "ˌ");
    })
    .join("");
}

function phonemizeClause(segment, accent) {
  const tokens = segment.match(/[A-Za-z]+(?:['-][A-Za-z]+)*/g) ?? [];
  if (tokens.length === 0) return "";
  const out = [];

  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    const lower = raw.toLowerCase();
    const nextLower = tokens[i + 1]?.toLowerCase() ?? "";

    // Contextual weak forms for natural English rhythm.
    if (lower === "the") {
      out.push(/^[aeiou]/.test(nextLower) ? "ði" : "ðə");
      continue;
    }
    if (lower === "a" && raw === "a") {
      out.push("ə");
      continue;
    }
    if (SPELLED_ACRONYMS.has(raw) || (raw.length >= 2 && raw.length <= 5 && raw === raw.toUpperCase() && !/[AEIOUY]/.test(raw))) {
      out.push(spellAcronym(raw));
      continue;
    }

    const parts = lower.split("-").filter(Boolean);
    const ipas = parts.map((part) => lookupInflected(part, accent) ?? fallbackWordToIpa(part, accent)).filter(Boolean);
    if (ipas.length > 0) out.push(ipas.join(" "));
  }
  return out.join(" ");
}

/**
 * Converts English text into Kokoro-82M IPA phonemes (`accent = "a"` for US English, `"b"` for
 * British English), preserving clause punctuation for natural prosody.
 */
export function phonemizeEnglish(text, accent = "a") {
  const normalized = normalizeEnglishText(text);
  if (!normalized) return "";
  const parts = splitPunctuation(normalized).map(({ punct, text: segment }) => {
    if (punct) return segment;
    return phonemizeClause(segment, accent);
  });
  return parts
    .join("")
    .replace(/\s+/g, " ")
    .replace(/\s+([;:,.!?…])/g, "$1")
    .trim();
}

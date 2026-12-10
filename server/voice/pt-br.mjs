// Brazilian Portuguese (pt-BR) text normalization and IPA phonemization for Kokoro-82M.
//
// Ported from TigreGotico/tugaphone (Copyright 2021 Casimiro Ferreira, Apache-2.0) and
// TigreGotico/orthography2ipa (Copyright TigreGoticoLda, Apache-2.0). Pure JavaScript,
// zero Python runtime required, zero GPL / eSpeak NG dependencies.

import { portugueseToIpa, TUGAPHONE_LETTER_EXPRESSIONS } from "./pt-br-g2p.mjs";
import { splitPunctuation } from "./g2p-shared.mjs";

/** True when a Kokoro voice ID uses the Brazilian Portuguese phonemizer (pf_*, pm_*). */
export function isPortugueseVoice(voice) {
  return typeof voice === "string" && /^p[fm]_/.test(voice);
}

// ---------------------------------------------------------------------------------------------
// Brazilian Portuguese cardinal & ordinal numbers (ported from TugaPhone / pt-BR rules)
// ---------------------------------------------------------------------------------------------

const UNITS_M = [
  "zero", "um", "dois", "três", "quatro", "cinco", "seis", "sete", "oito", "nove",
  "dez", "onze", "doze", "treze", "quatorze", "quinze", "dezesseis", "dezessete", "dezoito", "dezenove",
];
const UNITS_F = [
  "zero", "uma", "duas", ...UNITS_M.slice(3),
];
const TENS = ["", "", "vinte", "trinta", "quarenta", "cinquenta", "sessenta", "setenta", "oitenta", "noventa"];
const HUNDREDS_M = [
  "", "cento", "duzentos", "trezentos", "quatrocentos", "quinhentos",
  "seiscentos", "setecentos", "oitocentos", "novecentos",
];
const HUNDREDS_F = [
  "", "cento", "duzentas", "trezentas", "quatrocentas", "quinhentas",
  "seiscentas", "setecentas", "oitocentas", "novecentas",
];
const ORDINALS_M = [
  "", "primeiro", "segundo", "terceiro", "quarto", "quinto",
  "sexto", "sétimo", "oitavo", "nono", "décimo",
];
const ORDINALS_F = [
  "", "primeira", "segunda", "terceira", "quarta", "quinta",
  "sexta", "sétima", "oitava", "nona", "décima",
];

function under1000Pt(n, feminine = false) {
  const units = feminine ? UNITS_F : UNITS_M;
  const hundreds = feminine ? HUNDREDS_F : HUNDREDS_M;
  if (n === 100) return "cem";
  const h = Math.floor(n / 100);
  const rem = n % 100;
  const parts = [];
  if (h > 0) parts.push(hundreds[h]);
  if (rem >= 20) {
    const t = Math.floor(rem / 10);
    const u = rem % 10;
    parts.push(u > 0 ? `${TENS[t]} e ${units[u]}` : TENS[t]);
  } else if (rem > 0 || parts.length === 0) {
    parts.push(units[rem]);
  }
  return parts.join(" e ");
}

/** Converts an integer string to Brazilian Portuguese cardinal words (short scale: bilhão/trilhão). */
export function numberToPortugueseWords(digits, feminine = false) {
  const clean = String(digits).replace(/^0+(?=\d)/, "");
  if (digits.length > 15 || (digits.length > 1 && digits.startsWith("0"))) {
    return [...digits].map((d) => UNITS_M[Number(d)]).join(" ");
  }
  const value = Number(clean);
  if (!Number.isFinite(value)) return digits;
  if (value === 0) return "zero";
  if (value < 1000) return under1000Pt(value, feminine);

  const trillions = Math.floor(value / 1e12);
  const billions = Math.floor(value / 1e9) % 1000;
  const millions = Math.floor(value / 1e6) % 1000;
  const thousands = Math.floor(value / 1e3) % 1000;
  const rest = value % 1000;

  const parts = [];
  if (trillions) parts.push(trillions === 1 ? "um trilhão" : `${under1000Pt(trillions)} trilhões`);
  if (billions) parts.push(billions === 1 ? "um bilhão" : `${under1000Pt(billions)} bilhões`);
  if (millions) parts.push(millions === 1 ? "um milhão" : `${under1000Pt(millions)} milhões`);
  if (thousands) parts.push(thousands === 1 ? "mil" : `${under1000Pt(thousands)} mil`);
  if (rest) {
    const joinWithE = parts.length > 0 && (rest < 100 || rest % 100 === 0);
    const tail = under1000Pt(rest, feminine);
    if (joinWithE) parts.push(`e ${tail}`);
    else parts.push(tail);
  }
  return parts.join(" ");
}

// ---------------------------------------------------------------------------------------------
// TugaPhone text normalization (abbreviations, acronyms, SI units, Roman numerals, currencies)
// ---------------------------------------------------------------------------------------------

const LETTER_NAMES_BR = Object.assign(Object.create(null), {
  A: "á", B: "bê", C: "cê", D: "dê", E: "é", F: "éfe", G: "gê", H: "agá", I: "i",
  J: "jota", K: "cá", L: "éle", M: "éme", N: "éne", O: "ó", P: "pê", Q: "quê",
  R: "érre", S: "ésse", T: "tê", U: "u", V: "vê", W: "dâblio", X: "xis", Y: "ípsilon", Z: "zê",
});

function spellLetters(acronym) {
  return [...acronym].map((c) => LETTER_NAMES_BR[c] ?? c).join(" ");
}

const ACRONYMS = Object.assign(Object.create(null), {
  IA: "i á", LLM: "éle éle éme", UTC: "u tê cê", TTS: "tê tê ésse", PT: "pê tê",
  GPS: spellLetters("GPS"), USB: spellLetters("USB"), PDF: spellLetters("PDF"),
  SMS: spellLetters("SMS"), CPU: spellLetters("CPU"), URL: spellLetters("URL"),
  API: spellLetters("API"), CPF: spellLetters("CPF"), CNPJ: spellLetters("CNPJ"),
  RG: spellLetters("RG"), CEP: spellLetters("CEP"), PIX: "piks",
});

const SI_UNITS_BR = Object.assign(Object.create(null), {
  "km/h": ["quilômetro por hora", "quilômetros por hora"],
  mm2: ["milímetro quadrado", "milímetros quadrados"],
  cm2: ["centímetro quadrado", "centímetros quadrados"],
  "cm²": ["centímetro quadrado", "centímetros quadrados"],
  m2: ["metro quadrado", "metros quadrados"],
  "m²": ["metro quadrado", "metros quadrados"],
  km2: ["quilômetro quadrado", "quilômetros quadrados"],
  "km²": ["quilômetro quadrado", "quilômetros quadrados"],
  cm3: ["centímetro cúbico", "centímetros cúbicos"],
  "cm³": ["centímetro cúbico", "centímetros cúbicos"],
  m3: ["metro cúbico", "metros cúbicos"],
  "m³": ["metro cúbico", "metros cúbicos"],
  mm: ["milímetro", "milímetros"],
  cm: ["centímetro", "centímetros"],
  km: ["quilômetro", "quilômetros"],
  mg: ["miligrama", "miligramas"],
  kg: ["quilograma", "quilogramas"],
  ml: ["mililitro", "mililitros"],
  mL: ["mililitro", "mililitros"],
  m: ["metro", "metros"],
  g: ["grama", "gramas"],
  l: ["litro", "litros"],
  L: ["litro", "litros"],
});

const SI_PATTERN = Object.keys(SI_UNITS_BR)
  .sort((a, b) => b.length - a.length)
  .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");
const SI_UNIT_RE = new RegExp(`(?<![\\p{L}\\d.,])(\\d+(?:\\.\\d{3})*(?:,\\d+)?)\\s*(${SI_PATTERN})(?![\\p{L}\\d/²³])`, "gu");

const ROMAN_VALUES = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
const ROMAN_RE = /^M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/;
const WORK_PARTS = Object.assign(Object.create(null), {
  século: "m", capítulo: "m", tomo: "m", volume: "m", livro: "m", canto: "m", ato: "m", título: "m",
  parte: "f", seção: "f", secção: "f",
});

function romanValue(str) {
  if (!str || !ROMAN_RE.test(str)) return null;
  let total = 0;
  for (let i = 0; i < str.length; i++) {
    const v = ROMAN_VALUES[str[i]];
    const next = ROMAN_VALUES[str[i + 1]] ?? 0;
    total += v < next ? -v : v;
  }
  return total > 0 ? total : null;
}

function expandRomanAfterWorkParts(text) {
  const words = text.split(" ");
  for (let i = 1; i < words.length; i++) {
    const prevClean = words[i - 1].replace(/[.,;:!?()""«»]+$/g, "").toLowerCase();
    const m = words[i].match(/^([IVXLCDM]+)([.,;:!?)"”»]*)$/);
    if (!m) continue;
    const [, numeral, trail] = m;
    if (TUGAPHONE_LETTER_EXPRESSIONS.has(`${prevClean} ${numeral.toLowerCase()}`)) continue;
    const gender = WORK_PARTS[prevClean];
    if (!gender) continue;
    const val = romanValue(numeral);
    if (!val) continue;
    const spoken = val <= 10
      ? (gender === "f" ? ORDINALS_F[val] : ORDINALS_M[val])
      : numberToPortugueseWords(String(val));
    words[i] = `${spoken}${trail}`;
  }
  return words.join(" ");
}

function formatReais(intPart, centsPart) {
  const clean = intPart.replace(/\./g, "");
  const reais = Number(clean);
  if (centsPart === undefined) return reais === 1 ? "um real" : `${numberToPortugueseWords(clean)} reais`;
  const cents = Number(centsPart.length === 1 ? `${centsPart}0` : centsPart);
  if (reais === 0 && cents > 0) return cents === 1 ? "um centavo" : `${numberToPortugueseWords(String(cents))} centavos`;
  const realText = reais === 1 ? "um real" : `${numberToPortugueseWords(clean)} reais`;
  if (cents === 0) return realText;
  return `${realText} e ${cents === 1 ? "um centavo" : `${numberToPortugueseWords(String(cents))} centavos`}`;
}

function formatDollars(intPart, centsPart) {
  const clean = intPart.replace(/\./g, "");
  const dollars = Number(clean);
  if (centsPart === undefined) return dollars === 1 ? "um dólar" : `${numberToPortugueseWords(clean)} dólares`;
  const cents = Number(centsPart.length === 1 ? `${centsPart}0` : centsPart);
  if (dollars === 0 && cents > 0) return cents === 1 ? "um centavo" : `${numberToPortugueseWords(String(cents))} centavos`;
  const dollarText = dollars === 1 ? "um dólar" : `${numberToPortugueseWords(clean)} dólares`;
  if (cents === 0) return dollarText;
  return `${dollarText} e ${cents === 1 ? "um centavo" : `${numberToPortugueseWords(String(cents))} centavos`}`;
}

function formatEuros(intPart, centsPart) {
  const clean = intPart.replace(/\./g, "");
  const euros = Number(clean);
  if (centsPart === undefined) return euros === 1 ? "um euro" : `${numberToPortugueseWords(clean)} euros`;
  const cents = Number(centsPart.length === 1 ? `${centsPart}0` : centsPart);
  if (euros === 0 && cents > 0) return cents === 1 ? "um centavo" : `${numberToPortugueseWords(String(cents))} centavos`;
  const euroText = euros === 1 ? "um euro" : `${numberToPortugueseWords(clean)} euros`;
  if (cents === 0) return euroText;
  return `${euroText} e ${cents === 1 ? "um centavo" : `${numberToPortugueseWords(String(cents))} centavos`}`;
}

function formatTime(hourStr, minStr) {
  const h = Number(hourStr);
  const hourText = h === 1 ? "uma hora" : `${numberToPortugueseWords(String(h), true)} horas`;
  if (minStr === undefined) return hourText;
  const m = Number(minStr);
  if (m === 0) return hourText;
  return `${hourText} e ${numberToPortugueseWords(String(m))}`;
}

/**
 * Normalizes Brazilian Portuguese currency, times, SI units, abbreviations, acronyms, Roman
 * numerals, ranges, and numbers before TugaPhone G2P so Kokoro reads them naturally.
 */
export function normalizePortugueseText(input) {
  let text = String(input ?? "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”«»]/g, '"')
    .replace(/[–—]/g, "—")
    .replace(/\.{3,}/g, "…")
    .replace(/、/g, ", ")
    .replace(/。/g, ". ")
    .replace(/！/g, "! ")
    .replace(/，/g, ", ")
    .replace(/：/g, ": ")
    .replace(/；/g, "; ")
    .replace(/？/g, "? ")
    .replace(/[^\S \n]/g, " ")
    // Currency with magnitude word: "R$ 2,5 milhões", "R$ 500 mil"
    .replace(/R\$\s*(\d+(?:\.\d{3})*(?:,\d+)?)\s*(mil|milh(?:ão|ões)|bilh(?:ão|ões)|trilh(?:ão|ões))\b/gi, (_, num, scale) => {
      const clean = num.replace(/\./g, "");
      return /^mil$/i.test(scale) ? `${clean} ${scale} reais` : `${clean} ${scale} de reais`;
    })
    .replace(/R\$\s*(\d+(?:\.\d{3})*),(\d{1,2})\b/g, (_, intPart, centsPart) => formatReais(intPart, centsPart))
    .replace(/R\$\s*(\d+(?:\.\d{3})*)\b/g, (_, intPart) => formatReais(intPart))
    // US Dollars
    .replace(/US\$\s*(\d+(?:\.\d{3})*(?:,\d+)?)\s*(mil|milh(?:ão|ões)|bilh(?:ão|ões)|trilh(?:ão|ões))\b/gi, (_, num, scale) => {
      const clean = num.replace(/\./g, "");
      return /^mil$/i.test(scale) ? `${clean} ${scale} dólares` : `${clean} ${scale} de dólares`;
    })
    .replace(/US\$\s*(\d+(?:\.\d{3})*)[,.](\d{1,2})\b/g, (_, intPart, centsPart) => formatDollars(intPart, centsPart))
    .replace(/US\$\s*(\d+(?:\.\d{3})*)\b/g, (_, intPart) => formatDollars(intPart))
    // Euros
    .replace(/€\s*(\d+(?:\.\d{3})*),(\d{1,2})\b/g, (_, intPart, centsPart) => formatEuros(intPart, centsPart))
    .replace(/€\s*(\d+(?:\.\d{3})*)\b/g, (_, intPart) => formatEuros(intPart))
    // Times: "14h30", "14h", "14:30"
    .replace(/\b([01]?\d|2[0-3])h([0-5]\d)\b/gi, (_, h, m) => formatTime(h, m))
    .replace(/\b([01]?\d|2[0-3])h\b/gi, (_, h) => formatTime(h))
    .replace(/(?<!:)\b([01]?\d|2[0-4]):([0-5]\d)\b(?!:)/g, (_, h, m) => formatTime(h, m))
    // SI unit symbols after numbers (CLDR pt-BR singular for integer 0..1)
    .replace(SI_UNIT_RE, (_, rawNum, unit) => {
      const intPart = rawNum.split(",")[0].replace(/\./g, "");
      const plural = intPart !== "0" && intPart !== "1";
      const [sing, plur] = SI_UNITS_BR[unit];
      return `${rawNum} ${plural ? plur : sing}`;
    })
    // Portuguese thousands separators: "1.250" -> "1250"
    .replace(/(?<!\d)(\d{1,3}(?:\.\d{3})+)(?!\d)/g, (m) => m.replace(/\./g, ""))
    // Decimal commas: "12,5%" -> "12 vírgula 5%"
    .replace(/(?<=\d),(\d+)/g, (_, frac) => {
      const leadingZeros = frac.match(/^0+/)?.[0] ?? "";
      const rest = frac.slice(leadingZeros.length);
      if (!leadingZeros) return ` vírgula ${frac}`;
      const zeros = Array.from({ length: leadingZeros.length }, () => "zero").join(" ");
      return rest ? ` vírgula ${zeros} ${rest}` : ` vírgula ${zeros}`;
    })
    // Multiplication: "15x8", "2 × 3"
    .replace(/(?<![\p{L}\d.,])(\d+)\s*[x×]\s*(\d+)(?![\p{L}\d])/gu, (_, a, b) => `${a} vezes ${b}`)
    // Numeric ranges: "10-20" -> "10 a 20"
    .replace(/(?<=\d)[-–—](?=\d)/g, " a ")
    // Dotted label/version numbers: "3.2" -> "3 ponto 2"
    .replace(/(?<![\p{L}\d.,])(\d+)\.(\d{1,2})(?![\p{L}\d,.])/gu, (_, a, b) => `${a} ponto ${b}`)
    // TugaPhone unconditional abbreviations
    .replace(/\bDra\.(?=\s|$|[.,;:!?])/g, "Doutora")
    .replace(/\bDr\.(?=\s|$|[.,;:!?])/g, "Doutor")
    .replace(/\bSra\.(?=\s|$|[.,;:!?])/g, "Senhora")
    .replace(/\bSras\.(?=\s|$|[.,;:!?])/g, "Senhoras")
    .replace(/\bSrta\.(?=\s|$|[.,;:!?])/g, "Senhorita")
    .replace(/\bSrs\.(?=\s|$|[.,;:!?])/g, "Senhores")
    .replace(/\bSr\.(?=\s|$|[.,;:!?])/g, "Senhor")
    .replace(/\bProfa\.(?=\s|$|[.,;:!?])/g, "Professora")
    .replace(/\bProf\.(?=\s|$|[.,;:!?])/g, "Professor")
    .replace(/\bEng\.(?=\s|$|[.,;:!?])/g, "Engenheiro")
    .replace(/\bAv\.(?=\s)/g, "Avenida")
    .replace(/\bvs\.(?=\s)/gi, "versus")
    .replace(/\bpág\.(?=\s)/gi, "página")
    .replace(/\bpágs\.(?=\s)/gi, "páginas")
    .replace(/\btel\.(?=\s)/gi, "telefone")
    .replace(/\bart\.(?=\s)/gi, "artigo")
    .replace(/\bfig\.(?=\s)/gi, "figura")
    .replace(/\bcap\.(?=\s)/gi, "capítulo")
    .replace(/\bséc\.(?=\s)/gi, "século")
    .replace(/\bn\.?º(?=\s|\d)/gi, "número")
    .replace(/\betc\.(?=\s+[\p{L}0-9])/giu, "etcétera")
    .replace(/\betc\./gi, "etcétera.")
    // Letter-digit codes ("T2" -> "tê 2", "mp3" -> "éme pê 3")
    .replace(/(?<![\p{L}\d])([A-Z]{1,3}|[a-z]{1,2})(\d+)(?![\p{L}\d])/gu, (full, letters, digits) => {
      if (letters.toLowerCase() === "r" && digits.length <= 2) return full;
      return `${spellLetters(letters.toUpperCase())} ${digits}`;
    });

  // Expand Roman numerals after work parts ("século XIX", "parte II") respecting letter_expressions.json
  text = expandRomanAfterWorkParts(text);

  // TugaPhone explicit acronyms (case-sensitive so lowercase "ia" stays the verb)
  text = text.replace(/\b(IA|LLM|UTC|TTS|PT|GPS|USB|PDF|SMS|CPU|URL|API|CPF|CNPJ|RG|CEP|PIX)\b/g, (m) => ACRONYMS[m] ?? m);

  // Symbols & remaining digits -> Portuguese words
  text = text
    .replace(/(\d+)\s*%/g, (_, d) => `${numberToPortugueseWords(d)} por cento`)
    .replace(/%/g, " por cento ")
    .replace(/&/g, " e ")
    .replace(/\+/g, " mais ")
    .replace(/=/g, " igual ")
    .replace(/@/g, " arroba ")
    .replace(/\b\d+\b/g, (d) => numberToPortugueseWords(d))
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  return text;
}

/**
 * Converts Brazilian Portuguese text into a Kokoro-ready IPA string while preserving clause
 * punctuation for natural prosody. `synthesizeIpa` is injectable for offline unit testing.
 */
export function phonemizePortuguese(text, synthesizeIpa) {
  const normalized = normalizePortugueseText(text);
  if (!normalized) return "";

  const parts = splitPunctuation(normalized).map(({ punct, text: segment }) => {
    if (punct) return segment;
    const raw = synthesizeIpa(segment) ?? "";
    return raw
      .replace(/_/g, "")
      .replace(/\u0361/g, "")
      .replace(/\r?\n+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  });

  return parts
    .join("")
    .replace(/\s+/g, " ")
    .replace(/\s+([;:,.!?…])/g, "$1")
    .trim();
}

let cachedPhonemizer = null;

/** Returns the local TugaPhone-ported pt-BR phonemizer (zero network, zero GPL). */
export async function getPortuguesePhonemizer() {
  cachedPhonemizer ??= (text) => phonemizePortuguese(text, portugueseToIpa);
  return cachedPhonemizer;
}

// Writes out numbers, amounts, dates, times and short forms in French, German, Italian and Spanish, because
// the local voices for these languages misread figures: "1.250,50 €" lost most of its digits. Pure JavaScript.

const FR_UNITS = "zéro un deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze seize dix-sept dix-huit dix-neuf".split(" ");
const FR_TENS = ["", "", "vingt", "trente", "quarante", "cinquante", "soixante", "soixante", "quatre-vingt", "quatre-vingt"];
const DE_UNITS = "null eins zwei drei vier fünf sechs sieben acht neun zehn elf zwölf dreizehn vierzehn fünfzehn sechzehn siebzehn achtzehn neunzehn".split(" ");
const DE_TENS = ["", "", "zwanzig", "dreißig", "vierzig", "fünfzig", "sechzig", "siebzig", "achtzig", "neunzig"];
const IT_UNITS = "zero uno due tre quattro cinque sei sette otto nove dieci undici dodici tredici quattordici quindici sedici diciassette diciotto diciannove".split(" ");
const IT_TENS = ["", "", "venti", "trenta", "quaranta", "cinquanta", "sessanta", "settanta", "ottanta", "novanta"];
const ES_UNITS = ("cero uno dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince dieciséis diecisiete dieciocho diecinueve " +
  "veinte veintiuno veintidós veintitrés veinticuatro veinticinco veintiséis veintisiete veintiocho veintinueve").split(" ");
const ES_TENS = ["", "", "", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa"];
const ES_HUNDREDS = ["", "ciento", "doscientos", "trescientos", "cuatrocientos", "quinientos", "seiscientos", "setecientos", "ochocientos", "novecientos"];

function frenchHundreds(n, last) {
  const hundreds = Math.floor(n / 100), rest = n % 100, words = [];
  if (hundreds) words.push(hundreds === 1 ? "cent" : `${FR_UNITS[hundreds]} cent${rest || !last ? "" : "s"}`);
  if (rest && rest < 20) words.push(FR_UNITS[rest]);
  else if (rest) {
    const ten = Math.floor(rest / 10), unit = rest % 10 + (ten === 7 || ten === 9 ? 10 : 0);
    if (!unit) words.push(FR_TENS[ten] + (ten === 8 && last ? "s" : ""));
    else words.push(`${FR_TENS[ten]}${unit % 10 === 1 && ten < 8 ? " et " : "-"}${FR_UNITS[unit]}`);
  }
  return words.join(" ");
}

/** Up to 999. "eins" loses its ending inside a longer word: "einundzwanzig", "einhundert". */
function germanHundreds(n) {
  const hundreds = Math.floor(n / 100), rest = n % 100, inside = unit => unit === 1 ? "ein" : DE_UNITS[unit];
  const small = rest < 20 ? (rest ? DE_UNITS[rest] : "") : `${rest % 10 ? `${inside(rest % 10)}und` : ""}${DE_TENS[Math.floor(rest / 10)]}`;
  return `${hundreds ? `${inside(hundreds)}hundert` : ""}${small}`;
}

function italianHundreds(n) {
  const hundreds = Math.floor(n / 100), rest = n % 100;
  let out = hundreds ? `${hundreds === 1 ? "" : IT_UNITS[hundreds]}cento` : "";
  if (rest && rest < 20) out += IT_UNITS[rest];
  else if (rest) {
    const ten = IT_TENS[Math.floor(rest / 10)], unit = rest % 10;
    out += unit === 1 || unit === 8 ? ten.slice(0, -1) + IT_UNITS[unit] : ten + (unit === 3 ? "tré" : unit ? IT_UNITS[unit] : "");
  }
  return out;
}

function spanishHundreds(n) {
  if (n === 100) return "cien";
  const hundreds = Math.floor(n / 100), rest = n % 100, words = [];
  if (hundreds) words.push(ES_HUNDREDS[hundreds]);
  if (rest && rest < 30) words.push(ES_UNITS[rest]);
  else if (rest) words.push(ES_TENS[Math.floor(rest / 10)] + (rest % 10 ? ` y ${ES_UNITS[rest % 10]}` : ""));
  return words.join(" ");
}

/** "uno" loses its ending before a noun or a larger number: "veintiún mil". */
const shorten = words => words.replace(/veintiuno$/, "veintiún").replace(/\buno$/, "un");

const READ = {
  fr: n => {
    const parts = [], scale = (value, one, many) => { if (value) parts.push(`${frenchHundreds(value, true)} ${value === 1 ? one : many}`); };
    scale(Math.floor(n / 1e12), "billion", "billions");
    scale(Math.floor(n / 1e9) % 1000, "milliard", "milliards");
    scale(Math.floor(n / 1e6) % 1000, "million", "millions");
    const thousands = Math.floor(n / 1000) % 1000;
    if (thousands) parts.push(thousands === 1 ? "mille" : `${frenchHundreds(thousands, false)} mille`);
    if (n % 1000) parts.push(frenchHundreds(n % 1000, true));
    return parts.join(" ");
  },
  de: n => {
    const parts = [], scale = (value, one, many) => { if (value) parts.push(value === 1 ? `eine ${one}` : `${germanHundreds(value)} ${many}`); };
    scale(Math.floor(n / 1e12), "Billion", "Billionen");
    scale(Math.floor(n / 1e9) % 1000, "Milliarde", "Milliarden");
    scale(Math.floor(n / 1e6) % 1000, "Million", "Millionen");
    const thousands = Math.floor(n / 1000) % 1000;
    // One word when spelled, but two words are easier to follow and to say.
    if (thousands) parts.push(`${germanHundreds(thousands).replace(/eins$/, "ein")}tausend`);
    if (n % 1000) parts.push(germanHundreds(n % 1000));
    return parts.join(" ");
  },
  it: n => {
    const parts = [], scale = (value, one, many) => { if (value) parts.push(value === 1 ? `un ${one}` : `${italianHundreds(value)} ${many}`); };
    scale(Math.floor(n / 1e12), "bilione", "bilioni");
    scale(Math.floor(n / 1e9) % 1000, "miliardo", "miliardi");
    scale(Math.floor(n / 1e6) % 1000, "milione", "milioni");
    const thousands = Math.floor(n / 1000) % 1000;
    if (thousands) parts.push(thousands === 1 ? "mille" : `${italianHundreds(thousands)}mila`);
    if (n % 1000) parts.push(italianHundreds(n % 1000));
    return parts.join(" ");
  },
  es: n => {
    const parts = [], under = value => [Math.floor(value / 1000), value % 1000];
    const group = value => {
      const [thousands, rest] = under(value);
      return [thousands && (thousands === 1 ? "mil" : `${shorten(spanishHundreds(thousands))} mil`), rest && spanishHundreds(rest)].filter(Boolean).join(" ");
    };
    const scale = (value, one, many) => { if (value) parts.push(value === 1 ? `un ${one}` : `${shorten(group(value))} ${many}`); };
    scale(Math.floor(n / 1e12), "billón", "billones");
    scale(Math.floor(n / 1e6) % 1e6, "millón", "millones");
    if (n % 1e6) parts.push(group(n % 1e6));
    return parts.join(" ");
  },
};

/** The words for a whole number written in digits. Codes and phone numbers that start with a zero are read digit by digit. */
export function numberWords(digits, language) {
  const units = { fr: FR_UNITS, de: DE_UNITS, it: IT_UNITS, es: ES_UNITS }[language];
  if (digits.length > 15 || (digits.length > 1 && digits.startsWith("0"))) return [...digits].map(d => units[Number(d)]).join(" ");
  const value = Number(digits);
  return value === 0 ? units[0] : READ[language](value);
}

const DE_MONTHS = "Januar Februar März April Mai Juni Juli August September Oktober November Dezember".split(" ");
const DE_ORDINALS = { 1: "erst", 3: "dritt", 7: "siebt", 8: "acht" };
/** "am 3. Mai" is "am dritten Mai", "der 3. Mai" is "der dritte Mai", and "3. Mai" alone is "dritter Mai". */
function ordinalDe(day, before) {
  const n = Number(day), stem = DE_ORDINALS[n] ?? numberWords(String(n), "de") + (n < 20 ? "t" : "st");
  const words = before.trim().toLowerCase().split(/\s+/), last = words.at(-1);
  if (/^(?:die|das|diese|dieses|jede|jedes)$/.test(last) || (last === "der" && !/^(?:in|mit|nach|von|vor|zu|bei|aus|seit|ab|während)$/.test(words.at(-2) ?? ""))) return `${stem}e`;
  return last && /^\p{L}+$/u.test(last) ? `${stem}en` : `${stem}er`;
}
/** 1998 is "neunzehnhundertachtundneunzig". */
const yearDe = year => /^1[1-9]/.test(year) ? `${germanHundreds(Number(year.slice(0, 2)))}hundert${germanHundreds(Number(year.slice(2)))}` : numberWords(year, "de");
const eitherCase = words => words.split(" ").map(word => `[${word[0].toUpperCase()}${word[0]}]${word.slice(1)}`).join("|");
const DE_BEFORE = `(?:(?:(?<!\\p{L})(?:${eitherCase("in mit nach von vor zu bei aus seit ab während")}) )?(?<!\\p{L})(?:${eitherCase("am vom zum zur beim im ins dem den des der die das bis seit ab und oder diese[mnrs]? jede[mnrs]? eine[mnrs]? ihre[mnrs]?")}) )?`;

const LANGUAGES = {
  de: {
    comma: "Komma", point: "Punkt", percent: "Prozent", minus: "minus", to: "bis", and: "und", of: "", times: "mal", number: "Nummer",
    symbols: { "&": "und", "+": "plus", "=": "gleich", "@": "ät" },
    money: { "€": ["Euro", "Euro"], $: ["Dollar", "Dollar"], "£": ["Pfund", "Pfund"] }, cents: ["Cent", "Cent"],
    scales: "[Tt]ausend|Million(?:en)?|Milliarden?",
    months: DE_MONTHS,
    date: (day, month, year, before = "") => `${before}${ordinalDe(day, before)} ${DE_MONTHS[Number(month) - 1]}${year ? ` ${yearDe(year)}` : ""}`,
    one: next => !next ? "eins" : /^(?:Mail|E-Mail|Datei|Person|Zahl|Uhrzeit|Antwort|App|Mitteilung)$|(?:e|ung|heit|keit|schaft|ion|tät|ei)$/.test(next) && !/^(?:Name|Ende|Interesse|Kunde|Kollege|Gebäude|Ergebnisse)$/.test(next) ? "eine" : "ein",
    time: (hours, minutes) => `${hours === "1" ? "ein" : numberWords(hours, "de")} Uhr${Number(minutes) ? ` ${numberWords(String(Number(minutes)), "de")}` : ""}`,
    timeDot: /()(?<![\d.,])([01]?\d|2[0-3])[.:]([0-5]\d) ?Uhr(?!\p{L})/giu,
    ordinals: [
      [new RegExp(String.raw`(${DE_BEFORE})(?<![\d.,])(\d{1,2})\. ?(?=(?:${DE_MONTHS.join("|")})(?!\p{L}))`, "gu"), (_, before, n) => `${before}${ordinalDe(n, before)} `],
      [new RegExp(String.raw`(${DE_BEFORE})(?<![\d.,])(\d{1,3})\. (?=\p{Ll}|(?:Stock|Etage|Woche|Quartal|Halbjahr|Platz|Tag|Mal|Kapitel|Teil|Klasse|Jahrhundert|Runde|Person|Punkt|Absatz|Schritt|Versuch|Geburtstag|Advent|Mahnung|Erinnerung|Termin|Seite|Zeile)(?!\p{L}))`, "gu"), (_, before, n) => `${before}${ordinalDe(n, before)} `],
      [new RegExp(String.raw`(?<=(?:${DE_MONTHS.join("|")}|Jahre?|Anfang|Mitte|Ende|Sommer|Winter|Herbst|Frühling|seit) )1[1-9]\d\d(?!\d)`, "gu"), yearDe],
    ],
    short: { "z. B.": "zum Beispiel", "z.B.": "zum Beispiel", "d. h.": "das heißt", "d.h.": "das heißt", "u. a.": "unter anderem", "u.a.": "unter anderem", "i. d. R.": "in der Regel", "usw.": "und so weiter", "etc.": "et cetera", "bzw.": "beziehungsweise", "ca.": "circa", "vgl.": "vergleiche", "inkl.": "inklusive", "zzgl.": "zuzüglich", "evtl.": "eventuell", "ggf.": "gegebenenfalls", "max.": "maximal", "mind.": "mindestens", "Nr.": "Nummer", "Tel.": "Telefon", "Dr.": "Doktor", "Prof.": "Professor", "Hr.": "Herr", "Hrn.": "Herrn", "Str.": "Straße", "Std.": "Stunden", "Min.": "Minuten", "Mio.": "Millionen", "Mrd.": "Milliarden", "Jan.": "Januar", "Feb.": "Februar", "Aug.": "August", "Sept.": "September", "Okt.": "Oktober", "Nov.": "November", "Dez.": "Dezember", GmbH: "ge em be ha" },
    units: { "km/h": "Kilometer pro Stunde", km: "Kilometer", cm: "Zentimeter", mm: "Millimeter", m: "Meter", kg: "Kilo", mg: "Milligramm", g: "Gramm", l: "Liter", L: "Liter", ml: "Milliliter", GB: "Gigabyte", MB: "Megabyte", kB: "Kilobyte", "°C": "Grad", "°": "Grad", min: "Minuten", h: "Stunden", s: "Sekunden", x: "mal" },
    letters: "a be ce de e eff ge ha i jott ka ell emm enn o pe ku err ess te u vau we ix üpsilon zett".split(" "),
  },
  fr: {
    comma: "virgule", point: "point", percent: "pour cent", minus: "moins", to: "à", and: "et", of: "d’", times: "fois", number: "numéro",
    symbols: { "&": "et", "+": "plus", "=": "égale", "@": "arobase" },
    money: { "€": ["euro", "euros"], $: ["dollar", "dollars"], "£": ["livre", "livres"] }, cents: ["centime", "centimes"],
    scales: "mille|millions?|milliards?",
    months: "janvier février mars avril mai juin juillet août septembre octobre novembre décembre".split(" "),
    first: "premier",
    one: next => /^(?:heure|minute|seconde|journée|semaine|année|fois|personne|page|note|tâche|réunion|pièce|question|demande|application|livre|photo|chose|étape|autorisation|connexion|adresse|image|invitation|ligne)s?$/i.test(next) ? "une" : "un",
    time: (hours, minutes) => `${hours === "1" ? "une" : numberWords(hours, "fr")} ${Number(hours) > 1 ? "heures" : "heure"}${Number(minutes) ? ` ${numberWords(String(Number(minutes)), "fr")}` : ""}`,
    ordinals: [
      [/\b1er\b/gi, "premier"], [/\b1(?:re|ère)(?![\p{L}])/giu, "première"], [/\b2(?:nde?)\b/gi, "second"],
      [/\b(\d{1,3})(?:e|è|ème|ième)s?(?![\p{L}])/giu, (_, n) => {
        const words = numberWords(n, "fr");
        return n === "1" ? "premier" : `${words.replace(/cinq$/, "cinqu").replace(/neuf$/, "neuv").replace(/(?:e|s)$/, "")}ième`.replace("troiième", "troisième").replace("siième", "sixième");
      }],
    ],
    short: { "M.": "monsieur", "MM.": "messieurs", Mme: "madame", Mmes: "mesdames", Mlle: "mademoiselle", Dr: "docteur", Pr: "professeur", "p. ex.": "par exemple", "etc.": "et cetera", "env.": "environ", "av.": "avenue", "bd": "boulevard", "tél.": "téléphone", "n°": "numéro", "c.-à-d.": "c’est-à-dire", "St": "saint", "Ste": "sainte", "RDV": "rendez-vous", "rdv": "rendez-vous" },
    units: { "km/h": "kilomètres heure", km: "kilomètres", cm: "centimètres", mm: "millimètres", m: "mètres", kg: "kilos", mg: "milligrammes", g: "grammes", l: "litres", L: "litres", ml: "millilitres", Go: "gigaoctets", GB: "gigaoctets", Mo: "mégaoctets", MB: "mégaoctets", Ko: "kilooctets", "°C": "degrés", "°": "degrés", min: "minutes", h: "heures", s: "secondes" },
    letters: "a bé cé dé e effe gé ache i ji ka elle emme enne o pé ku erre esse té u vé double-vé ixe i-grec zède".split(" "),
  },
  it: {
    comma: "virgola", point: "punto", percent: "per cento", minus: "meno", to: "a", and: "e", of: "di ", times: "per", number: "numero",
    symbols: { "&": "e", "+": "più", "=": "uguale", "@": "chiocciola" },
    money: { "€": ["euro", "euro"], $: ["dollaro", "dollari"], "£": ["sterlina", "sterline"] }, cents: ["centesimo", "centesimi"],
    scales: "mila|milion[ei]|miliard[oi]",
    months: "gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre".split(" "),
    first: "primo",
    one: next => /(?:a|tà|ione)$/i.test(next) && !/^(?:milione|problema|programma|sistema|tema|giga|mega)$/i.test(next) ? "una" : next ? "un" : "uno",
    time: (hours, minutes) => `${hours === "1" ? "una" : numberWords(hours, "it")}${Number(minutes) ? ` e ${numberWords(String(Number(minutes)), "it")}` : ""}`,
    timeDot: /\b((?:ore|alle|dalle|le|all’|all'|dall’)\s*)([01]?\d|2[0-3])\.([0-5]\d)(?![.,]?\d)/gi,
    ordinals: [[/\b(\d{1,2})[º°](?=\s+\p{L})/gu, (_, n) => ordinalIt(n, "o")], [/\b(\d{1,2})ª/g, (_, n) => ordinalIt(n, "a")]],
    short: { "Sig.ra": "signora", "Sig.": "signor", "Sigg.": "signori", "Dott.ssa": "dottoressa", "Dott.": "dottor", "Dr.": "dottor", "Prof.ssa": "professoressa", "Prof.": "professor", "Avv.": "avvocato", "Ing.": "ingegner", "p. es.": "per esempio", "ad es.": "ad esempio", "es.": "esempio", "ecc.": "eccetera", "tel.": "telefono", "n.": "numero", "n°": "numero", "ca.": "circa", "pag.": "pagina" },
    units: { "km/h": "chilometri orari", km: "chilometri", cm: "centimetri", mm: "millimetri", m: "metri", kg: "chili", mg: "milligrammi", g: "grammi", l: "litri", L: "litri", ml: "millilitri", GB: "gigabyte", MB: "megabyte", "°C": "gradi", "°": "gradi", min: "minuti", h: "ore", s: "secondi" },
    letters: "a bi ci di e effe gi acca i i-lunga cappa elle emme enne o pi cu erre esse ti u vu doppia-vu ics ipsilon zeta".split(" "),
  },
  es: {
    comma: "coma", point: "punto", percent: "por ciento", minus: "menos", to: "a", and: "y", of: "de ", times: "por", number: "número",
    symbols: { "&": "y", "+": "más", "=": "igual", "@": "arroba" },
    money: { "€": ["euro", "euros"], $: ["dólar", "dólares"], "£": ["libra", "libras"] }, cents: ["céntimo", "céntimos"],
    scales: "mil|mill(?:ón|ones)|billones",
    months: "enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre".split(" "),
    first: "uno",
    one: next => /(?:a|as|ión|dad)$/i.test(next) && !/^(?:día|problema|programma|programa|sistema|tema|mapa)s?$/i.test(next) ? "una" : next ? "un" : "uno",
    time: (hours, minutes) => {
      const part = Number(minutes);
      return `${hours === "1" ? "una" : numberWords(hours, "es")}${part ? ` ${part < 10 ? "cero " : ""}${numberWords(String(part), "es")}` : ""}`;
    },
    ordinals: [[/\b(\d{1,2})\.?[º°](?=\s+\p{L}|[.,;:]|$)/gu, (_, n) => ordinalEs(n, "o")], [/\b(\d{1,2})\.?ª/g, (_, n) => ordinalEs(n, "a")], [/\b1\.er\b/g, "primer"], [/\b3\.er\b/g, "tercer"]],
    short: { "Sra.": "señora", "Sras.": "señoras", "Srta.": "señorita", "Sr.": "señor", "Sres.": "señores", "Dra.": "doctora", "Dr.": "doctor", "Prof.": "profesor", "Ud.": "usted", "Uds.": "ustedes", "p. ej.": "por ejemplo", "etc.": "etcétera", "EE. UU.": "Estados Unidos", "EE.UU.": "Estados Unidos", "tel.": "teléfono", "n.º": "número", "n.°": "número", "nº": "número", "n°": "número", "núm.": "número", "pág.": "página", "Avda.": "avenida", "a. m.": "de la mañana", "a.m.": "de la mañana", "p. m.": "de la tarde", "p.m.": "de la tarde" },
    units: { "km/h": "kilómetros por hora", km: "kilómetros", cm: "centímetros", mm: "milímetros", m: "metros", kg: "kilos", mg: "miligramos", g: "gramos", l: "litros", L: "litros", ml: "mililitros", GB: "gigabytes", MB: "megabytes", "°C": "grados", "°": "grados", min: "minutos", h: "horas", s: "segundos" },
    letters: "a be ce de e efe ge hache i jota ka ele eme ene o pe cu erre ese te u uve uve-doble equis i-griega zeta".split(" "),
  },
};

const IT_ORDINALS = ["", "prim", "second", "terz", "quart", "quint", "sest", "settim", "ottav", "non", "decim"];
const ES_ORDINALS = ["", "primer", "segund", "tercer", "cuart", "quint", "sext", "séptim", "octav", "noven", "décim"];
const ordinalIt = (n, end) => IT_ORDINALS[Number(n)] ? IT_ORDINALS[Number(n)] + end : `${numberWords(n, "it").replace(/[aeiou]$/, "")}esim${end}`;
const ordinalEs = (n, end) => ES_ORDINALS[Number(n)] ? ES_ORDINALS[Number(n)] + end : numberWords(n, "es");

const escaped = text => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/** Letters that stand for themselves, although they could be read as a word. */
const SPELLED = /^(?:IA|AI|PDF|API|URL|USB|SMS|GPS|CPU|GPU|HTML|CSS|TV|TTS|LLM|MCP|IBAN|PME|SNCF|RH|RRHH|IT|VPN|DNS|HTTP|HTTPS|CSV|FAQ|CEO|PC|QR|EU|KI|USA|AGB|IHK|AG|ICE|ARD|IP|UE)$/;

function rulesFor(language) {
  const say = LANGUAGES[language];
  const longest = list => list.sort((a, b) => b.length - a.length).map(escaped).join("|");
  return {
    ...say,
    language,
    shortForms: new RegExp(`(?<![\\p{L}\\d])(?:${longest(Object.keys(say.short))})(?![\\p{L}\\d])`, "gu"),
    unitForms: new RegExp(`(?<=\\d)[ ]?(${longest(Object.keys(say.units))})(?![\\p{L}\\d/])`, "gu"),
  };
}
const RULES = { fr: rulesFor("fr"), de: rulesFor("de"), it: rulesFor("it"), es: rulesFor("es") };

const CODES = { EUR: "€", USD: "$", GBP: "£", US$: "$" };
const NUMBER = String.raw`\d+(?:,\d+)?`;

/** The text with every figure and short form written out in the given language ("fr", "de", "it" or "es"). */
export function writeOut(input, language) {
  const say = RULES[language];
  const count = (whole, next = "") => /(?:^|[^1])1$/.test(whole) && (next || whole === "1") && !whole.startsWith("0")
    ? numberWords(whole, language).replace(language === "it" ? /^uno$/ : language === "de" ? /^eins$/ : /(?:uno|un)$/, say.one(next)).replace(/veintiun$/, "veintiún")
    : numberWords(whole, language);
  const decimals = digits => {
    if (language === "de") return [...digits].map(d => numberWords(d, language)).join(" ");
    const zeros = digits.match(/^0*/)[0], rest = digits.slice(zeros.length);
    return [...Array.from(zeros, () => numberWords("0", language)), ...(rest ? [rest.length > 3 ? [...rest].map(d => numberWords(d, language)).join(" ") : numberWords(rest, language)] : [])].join(" ");
  };
  const amount = (number, scale, sign) => {
    const [one, many] = say.money[sign];
    if (scale) return `${number} ${scale} ${/mil(?:le|a)?$/i.test(scale) ? "" : say.of}${many}`;
    const [whole, part = ""] = number.split(",");
    const cents = Number(part.padEnd(2, "0").slice(0, 2));
    if (part.length > 2) return `${number} ${many}`;
    const main = `${count(whole, one)} ${/^[1-9]\d*0{6}$/.test(whole) ? say.of : ""}${whole === "1" || (language === "fr" && whole === "0") ? one : many}`;
    const small = `${count(String(cents), say.cents[0])} ${say.cents[cents === 1 ? 0 : 1]}`;
    if (!cents) return main;
    return Number(whole) === 0 ? small : `${main} ${language === "es" ? "con" : say.and} ${small}`;
  };

  const date = (day, month, year) => say.date?.(day, month, year)
    ?? `${Number(day) === 1 ? say.first : Number(day)} ${language === "es" ? "de " : ""}${say.months[Number(month) - 1]} ${language === "es" ? "de " : ""}${year}`;

  let text = String(input ?? "").normalize("NFC");
  if (language === "de") text = germanForms(text);
  text = text
    .replace(/[‘’ʼ]/g, "’").replace(/(?<=\p{L})'(?=\p{L})/gu, "’")
    .replace(/[“”«»„]/g, '"').replace(/\be-?mail/gi, "email").replace(/\.{3,}/g, "…")
    .replace(say.shortForms, found => say.short[found] ?? found)
    // 1.234,56 and 1 234,56 are how these languages write it. 1,234.56 is English.
    .replace(/(?<![\d.,])(\d{1,3}(?:,\d{3})+)\.(\d+)(?!\d)/g, (_, whole, part) => `${whole.replaceAll(",", "")},${part}`)
    .replace(/(?<![\d.,])\d{1,3}(?:\.\d{3})+(?![\d]|\.\d)/g, found => found.replaceAll(".", ""))
    .replace(/(?<![\d.,])\d{1,3}(?:[   ]\d{3})+(?!\d)/g, found => found.replace(/\D/g, ""))
    .replace(/[^\S\n]/g, " ")
    // Dates come before ranges and fractions.
    .replace(/(?<![\d/])(0?[1-9]|[12]\d|3[01])\/(0?[1-9]|1[0-2])\/(\d{4})(?![\d/])/g, (_, day, month, year) => date(day, month, year))
    .replace(/(?<![\d-])(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?![\d-])/g, (_, year, month, day) => date(day, month, year))
    // From one time to another.
    .replace(/(?<=\d[:h][0-5]\d) ?[-–—] ?(?=\d{1,2}[:h][0-5]\d)/g, ` ${say.to} `);

  if (say.timeDot) text = text.replace(say.timeDot, (_, before, hours, minutes) => `${before}${say.time(String(Number(hours)), minutes)}`);
  text = text
    .replace(/(?<![\d:])([01]?\d|2[0-4])(?::| ?h ?)([0-5]\d)(?: ?h)?(?!:?\d)/gi, (_, hours, minutes) => say.time(String(Number(hours)), minutes));
  if (language === "fr") text = text.replace(/(?<![\d:,])([01]?\d|2[0-4]) ?h(?![\p{L}\d/])/gu, (_, hours) => say.time(String(Number(hours)), "0"));
  for (const [form, words] of say.ordinals) text = text.replace(form, words);

  const signs = String.raw`US\$|[€$£]|\b(?:EUR|USD|GBP)\b`;
  return text
    .replace(new RegExp(`(?:${signs.replace("|\\b", " ?|\\b")}) ?(?=\\d)(${NUMBER})(?: ?(${say.scales})\\b)?`, "gu"), (found, number, scale) => {
      const sign = found.match(new RegExp(signs, "u"))[0];
      return amount(number, scale, CODES[sign] ?? sign);
    })
    .replace(new RegExp(`(${NUMBER})(?: (${say.scales}))? ?(${signs})`, "gu"), (_, number, scale, sign) => amount(number, scale, CODES[sign] ?? sign))
    .replace(say.unitForms, (_, unit) => ` ${say.units[unit]}`)
    .replace(/(?<![\p{L}\d.,])(\d+)((?:\.\d+)+)(?![\p{L}\d])/gu, (_, first, rest) => first + rest.replaceAll(".", ` ${say.point} `))
    .replace(/(?<=\d) ?[-–—] ?(?=\d)/g, ` ${say.to} `)
    .replace(/(?<![\p{L}\d])[-−](?=\d)/gu, `${say.minus} `)
    .replace(/(?<=\d) ?[x×] ?(?=\d)/g, ` ${say.times} `)
    .replace(/ ?%/g, ` ${say.percent}`)
    .replace(/#(?=\d)/g, `${say.number} `)
    .replace(/[&+=@]/g, sign => ` ${say.symbols[sign]} `)
    // Letters next to figures: "T2", "mp3".
    .replace(/(?<![\p{L}\d])([A-Z]{1,4}|[a-z]{1,2})(\d+)(?![\p{L}\d])/gu, (_, letters, digits) => `${spell(letters, say)} ${digits}`)
    .replace(/(?<![\p{L}])\p{Lu}{2,5}(?![\p{L}])/gu, word => SPELLED.test(word) || !/[AEIOUYÀ-Ý]/.test(word) ? spell(word, say) : word)
    .replace(/(\d+),(\d+)/g, (_, whole, part) => `${numberWords(whole, language)} ${say.comma} ${decimals(part)}`)
    .replace(/(\d+)(?= ?(\p{L}+)?)/gu, (_, whole, next) => count(whole, next ?? ""))
    .replace(/[—–]/g, "—").replace(/[/_*\\|~^<>[\]{}#]/g, " ")
    .replace(/ {2,}/g, " ").trim();
}

/** What only German writes: 12.03.2026, 12.3., 1 Mio., 3 %, Hauptstr. 5, Fr. Weber. */
function germanForms(text) {
  const { date } = LANGUAGES.de, DAY = "(0?[1-9]|[12]\\d|3[01])", MONTH = "(0?[1-9]|1[0-2])";
  return text.replace(/[  ]/g, " ")
    .replace(new RegExp(`(${DE_BEFORE})(?<![\\d.,])${DAY}\\. ?${MONTH}\\. ?(\\d{4})(?!\\d|\\.\\d)`, "giu"), (_, before, day, month, year) => date(day, month, year, before))
    .replace(new RegExp(`((?:am|vom|zum|bis|ab|den|der|dem|seit|und) |(?:tag|woch), )${DAY}\\.${MONTH}\\.(?!\\d)`, "gi"), (_, before, day, month) => date(day, month, "", before))
    .replace(/(?<![\d.,])1 Mio\.?(?!\p{L})/gu, "1 Million").replace(/(?<![\d.,])1 Mrd\.?(?!\p{L})/gu, "1 Milliarde")
    .replace(/(?<![\d.,])1 ?h(?![\p{L}\d])/gu, "1 Stunde").replace(/(?<![\d.,])1 ?min(?![\p{L}\d])/gu, "1 Minute").replace(/(?<![\d.,])1 ?s(?![\p{L}\d])/gu, "1 Sekunde")
    .replace(/(?<![\d.,])1(?= ?x(?!\p{L})|-mal)/gu, "ein")
    .replace(/(?<=\p{L})str\.(?!\p{L})/gu, "straße").replace(/(?<!\p{L})Fr\. (?=\p{Lu})/gu, "Frau ").replace(/(?<!\p{L})St\. (?=\p{Lu})/gu, "Sankt ");
}

function spell(word, say) {
  return [...word.toUpperCase()].map(letter => say.letters[letter.charCodeAt(0) - 65] ?? letter).join(" ");
}

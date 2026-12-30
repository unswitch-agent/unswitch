// Spanish letters to sounds for Kokoro-82M. Spanish spelling says almost everything, so these are rules only.
// Written for Unswitch. No eSpeak or other GPL parts.

const WEAK = new Set(["de", "del", "la", "las", "el", "los", "lo", "le", "les", "me", "te", "se", "nos", "os", "un", "y", "e", "o", "u", "a", "al", "en", "con", "por", "sin", "que", "si", "mi", "mis", "tu", "tus", "su", "sus", "para", "como", "desde", "pero"]);
/** Words that keep their foreign sound. */
const WORDS = {
  email: "imˈeil", emails: "imˈeils", software: "sˈoftweɾ", web: "wˈeb", google: "ɡˈuɡel", gmail: "ximˈeil", online: "onlˈain", whatsapp: "wˈatsap", wifi: "wˈifi", outlook: "ˈautluk",
  unswitch: "answˈitʃ", méxico: "mˈexiko", mexicano: "mexikˈano", mexicana: "mexikˈana", gigabytes: "xiɣaβˈaits", megabytes: "meɣaβˈaits", chat: "tʃˈat", chats: "tʃˈats", y: "i",
};
const ACCENT = { á: "a", é: "e", í: "i", ó: "o", ú: "u" };
const VOWEL = /[aeiouáéíóúü]/;
const FRONT = /[eiéí]/;

/** One word as a list of sounds. Vowels carry whether they are written with an accent. */
function sounds(word) {
  const out = [], add = (sound, more) => out.push({ sound, ...more });
  for (let i = 0; i < word.length; i++) {
    const c = word[i], next = word[i + 1] ?? "", after = word[i + 2] ?? "";
    if (VOWEL.test(c)) add(ACCENT[c] ?? (c === "ü" ? "u" : c), { vowel: true, accent: c in ACCENT });
    else if (c === "y") {
      if (VOWEL.test(next)) add("ʝ");
      else add("i", { vowel: true });
    }
    else if (c === "c" && next === "h") { add("tʃ"); i++; }
    else if (c === "l" && next === "l") { add("ʝ"); i++; }
    else if (c === "r" && next === "r") { add("r"); i++; }
    else if (c === "r") add(i === 0 || /[nls]/.test(word[i - 1]) ? "r" : "ɾ");
    else if (c === "q") { add("k"); if (next === "u") i++; }
    else if (c === "c" && next === "c" && FRONT.test(after)) { add("k"); add("θ"); i++; }
    else if (c === "c") add(FRONT.test(next) ? "θ" : "k");
    else if (c === "s" && next === "c" && FRONT.test(after)) { add("s"); add("θ"); i++; }
    else if (c === "s" && next === "h") { add("ʃ"); i++; }
    else if (c === "z") add("θ");
    else if (c === "g" && next === "u" && FRONT.test(after)) { add("ɡ"); i++; }
    else if (c === "g") add(FRONT.test(next) ? "x" : "ɡ");
    else if (c === "j") add("x");
    else if (c === "h") { if (/u[eé]/.test(next + after)) { add("w"); i++; } }
    else if (c === "p" && next === "h") { add("f"); i++; }
    else if (c === "ñ") add("ɲ");
    else if (c === "v") add("b");
    else if (c === "x") { if (i) add("k"); add("s"); }
    else if (c === "n") add(/[pbvm]/.test(next) ? "m" : /[ckgqjx]/.test(next) && !(/[cg]/.test(next) && FRONT.test(after)) ? "ŋ" : "n");
    else if (c === "w") add("w");
    else if (/[a-z]/.test(c) && c !== next) add(c);
  }
  return out;
}

/** Marks the vowels that make a syllable. An unaccented i or u beside another vowel only glides. */
function glide(list) {
  const isVowel = at => list[at]?.vowel === true;
  const strong = at => isVowel(at) && (/[aeo]/.test(list[at].sound) || list[at].accent);
  for (let i = 0; i < list.length; i++) {
    if (!isVowel(i) || strong(i)) continue;
    const { sound } = list[i];
    if (strong(i + 1) || (isVowel(i + 1) && !strong(i - 1))) list[i] = { sound: sound === "i" ? "j" : "w" };
    else if (strong(i - 1)) list[i] = { sound, tail: true };
  }
  return list;
}

function soften(list) {
  const soft = { b: "β", d: "ð", "ɡ": "ɣ" };
  return list.map((item, i) => {
    const before = list[i - 1];
    if (!before || !soft[item.sound]) return item;
    const hard = /^[mnŋɲ]$/.test(before.sound) || (item.sound === "d" && before.sound === "l");
    return hard ? item : { ...item, sound: soft[item.sound] };
  });
}

function stressed(word, list) {
  const nuclei = list.flatMap((item, i) => item.vowel ? [i] : []);
  const accent = nuclei.find(i => list[i].accent);
  if (accent !== undefined || nuclei.length < 2) return accent ?? nuclei[0];
  return nuclei.at(/[aeiouns]$/.test(word) ? -2 : -1);
}

export function spanishWord(word) {
  if (Object.hasOwn(WORDS, word)) return WORDS[word];
  const list = glide(sounds(word));
  const stress = WEAK.has(word) ? -1 : stressed(word, list);
  return soften(list).map((item, i) => (i === stress ? "ˈ" : "") + item.sound).join("");
}

/** A stretch of written-out text without punctuation. */
export const spanishToIpa = text => (text.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []).map(spanishWord).join(" ");

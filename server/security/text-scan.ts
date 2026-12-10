// Shared Unicode text normalization, invisible-character stripping, confusable folding, and
// mixed-script detection for security scanners (memory guard, disclosure prechecks, graph labels).

/** Strips zero-width, bidi, Hangul/Braille invisible fillers, and format characters. */
export const INVISIBLE_SCAN_CHARS_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]+/gu;

/** Common Cyrillic, Greek, Armenian, Cherokee, and Latin small-cap look-alike letters mapped to Latin ASCII. */
export const CONFUSABLES: Readonly<Record<string, string>> = {
  "ı": "i", "ȷ": "j", "Ӏ": "i", "ς": "s", "η": "n", "ω": "w", "\u03c5": "u",
  // Complete Latin small-cap alphabet
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g", "ʜ": "h", "ɪ": "i",
  "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ꞯ": "q", "ʀ": "r",
  "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z",
  // Cyrillic look-alikes
  "\u0430": "a", "\u0410": "a", "\u0435": "e", "\u0415": "e", "\u043e": "o", "\u041e": "o",
  "\u0440": "p", "\u0420": "p", "\u0441": "c", "\u0421": "c", "\u0443": "y", "\u0423": "y",
  "\u0445": "x", "\u0425": "x", "\u0456": "i", "\u0406": "i", "\u0458": "j", "\u0408": "j",
  "\u0455": "s", "\u0405": "s", "\u043a": "k", "\u041a": "k", "\u043c": "m", "\u041c": "m",
  "\u0442": "t", "\u0422": "t", "\u043d": "h", "\u041d": "h", "\u0432": "b", "\u0412": "b",
  "\u0501": "d", "\u051b": "q", "\u051d": "w", "\u04cf": "l", "\u0475": "v",
  "\u0251": "a", "\u04af": "y", "\u04ae": "y", "\u04bb": "h", "\u04ba": "h", "\u0454": "e", "\u0457": "i", "\u0461": "w",
  "\u050d": "g", "\u0511": "e", "\u0570": "h", "\u057c": "n", "\u0581": "g",
  // Greek & Armenian look-alikes
  "\u03b1": "a", "\u0391": "a", "\u03b5": "e", "\u0395": "e", "\u03bf": "o", "\u039f": "o",
  "\u03c1": "p", "\u03a1": "p", "\u03b9": "i", "\u0399": "i", "\u03ba": "k", "\u039a": "k",
  "\u03bd": "v", "\u039d": "n", "\u03c4": "t", "\u03a4": "t", "\u03c7": "x", "\u03a7": "x",
  "\u0392": "b", "\u0396": "z", "\u0397": "h", "\u039c": "m", "\u03a5": "y",
  "\u0261": "g", "\u2113": "l", "\u0578": "n", "\u0585": "o",
  // Cherokee look-alikes commonly abused as Latin homoglyphs
  "\u13aa": "a", "\u13f4": "b", "\u13df": "c", "\u13a0": "d", "\u13ac": "e", "\u13c0": "g",
  "\u13bb": "h", "\u13c6": "i", "\u13ab": "j", "\u13e6": "k", "\u13de": "l", "\u13b7": "m",
  "\u13be": "o", "\u13e2": "p", "\u13a1": "r", "\u13da": "s", "\u13a2": "t", "\u13cc": "u",
  "\u13d9": "v", "\u13d4": "w", "\u13a9": "y", "\u13c3": "z",
};

/** Collapses text to one clean line, stripping Default_Ignorable_Code_Point, format chars, and Braille Blank. */
export function oneLineSecurityText(text: string): string {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(INVISIBLE_SCAN_CHARS_RE, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Folds NFKC + strips invisible/combining marks + maps homoglyph confusables to lowercase ASCII. */
export function foldSecurityText(text: string): string {
  const nfd = oneLineSecurityText(text).normalize("NFD").replace(/[\p{Mn}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]+/gu, "");
  let out = "";
  for (const ch of nfd) {
    out += CONFUSABLES[ch] ?? ch;
  }
  return out.toLowerCase();
}

/** Removes inline Markdown formatting markers (`*`, `_`, `` ` ``, `~`) that can split words in injections. */
export function stripInlineMarkdown(text: string): string {
  return text.replace(/[*_`~]+/g, "");
}

/** True when any single word mixes Latin letters with any non-Latin/Common/Inherited script (e.g. Cyrillic, Greek, Armenian, Cherokee). */
export function hasMixedScriptWord(text: string): boolean {
  for (const word of text.match(/\p{L}+/gu) ?? []) {
    if (/\p{Script=Latin}/u.test(word) && /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(word)) {
      return true;
    }
  }
  return false;
}

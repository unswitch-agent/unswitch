// Pure-JavaScript Brazilian Portuguese (pt-BR) grapheme-to-phoneme engine ported from
// TugaPhone and orthography2ipa (Apache-2.0) for Kokoro-82M.
//
// Attribution (Apache License 2.0):
//   - TigreGotico/tugaphone — Copyright 2021 Casimiro Ferreira (Apache-2.0)
//     https://github.com/TigreGotico/tugaphone
//   - TigreGotico/orthography2ipa — Copyright TigreGoticoLda (Apache-2.0)
//     https://github.com/TigreGotico/orthography2ipa
//
// Adapted to JavaScript for Unswitch with Kokoro-82M tokenizer normalization (NFD nasal vowels,
// tie-bar-free affricates, zero GPL / eSpeak NG dependencies).

import { readFileSync } from "node:fs";

const DATA = JSON.parse(
  readFileSync(new URL("./tugaphone-ptbr-data.json", import.meta.url), "utf8"),
);

const CLITICLESS = new Set(DATA.cliticlessWords);
const FINAL_R_NONVERB = new Set(DATA.finalRNonverb);
const INFINITIVE_R_DROP_POR = new Set(DATA.infinitiveRDropPor);
const LEX_CLOSE_O = new Set(DATA.lexCloseO);
const LEX_CLOSE_E = new Set(DATA.lexCloseE);
const LEX_OPEN_O = new Set(DATA.lexOpenO);
const LEX_OPEN_E = new Set(DATA.lexOpenE);
const LEX_CLOSE_E_SUFFIX = new Set(DATA.lexCloseESuffix);
const LEX_X_S = new Set(DATA.lexXS);
const LEX_NASAL_UI = new Set(DATA.lexNasalUi);
const QU_GLIDE_EQUINO = new Set(DATA.quGlideEquinoWords);
const WORD_EXCEPTIONS = Object.assign(Object.create(null), DATA.wordExceptions);
const LOANWORDS = Object.assign(Object.create(null), DATA.loanwords);

const GU_GLIDE_STEMS = DATA.guGlideStems;
const QU_GLIDE_STEMS = DATA.quGlideStems;
const QU_GLIDE_EQUI_STEMS = DATA.quGlideEquiStems;
const QU_GLIDE_EQUI_NOT = DATA.quGlideEquiNot;

// Additional frequent Brazilian Portuguese closed/open mid-vowel sets beyond the seed lists
// (Cunha & Cintra 1984; Barbosa & Albano 2004).
const EXTRA_OPEN_E = new Set([
  "ideia", "ideias", "assembleia", "plateia", "geleia", "europeia", "estreia", "colmeia",
  "velha", "velho", "velhos", "velhas", "reta", "poeta", "dieta", "dezessete", "inveja",
  "ferro", "ferros", "começa", "começam", "peça", "peço", "pede", "pedem", "perde", "perdem",
  "consegue", "conseguem", "fecha", "fecham", "pedra", "pedras", "leva", "levo", "levam",
  "quer", "querem", "mulher", "mulheres", "leste", "oeste", "café", "pé", "fé", "mel",
]);
const EXTRA_CLOSE_E = new Set([
  "governo", "governos", "preto", "pretos", "chega", "chego", "chegam", "chegue", "emprego",
  "empregos", "cabelo", "cabelos", "gelo", "pelo", "pelos", "modelo", "modelos", "selo",
  "cesta", "cestas", "avesso", "ele", "eles", "este", "estes", "esse", "esses", "aquele",
  "aqueles", "mesmo", "mesmos", "mesma", "mesmas", "verde", "verdes", "cedo", "medo", "dedo",
  "rede", "sede", "parede", "vez", "vezes", "mês", "três", "você", "vocês",
]);
const EXTRA_OPEN_O = new Set([
  "ovos", "novos", "povos", "jogos", "fogos", "porcos", "corpos", "postos", "ossos", "portos",
  "mortos", "tortos", "fornos", "esforços", "socorros", "impostos", "poços", "grossos", "logo",
  "solo", "melhor", "melhores", "pior", "piores", "maior", "maiores", "menor", "menores",
  "volta", "voltas", "voltam", "volte", "resolve", "resolvem", "hora", "horas", "agora",
  "fora", "porta", "portas", "nota", "notas", "bola", "escola", "história", "memória",
  "próximo", "próxima", "próximos", "próximas", "pode", "posso", "nossa", "nosso", "nossos",
  "nossas", "olhos", "hoje", "onze", "doze", "dezenove",
]);
const EXTRA_CLOSE_O = new Set([
  "cebola", "cebolas", "toda", "todas", "todo", "todos", "gota", "gotas", "garoto", "garotos",
  "esposa", "esposas", "raposa", "raposas", "arroz", "sob", "força", "forças", "quatorze",
  "porque", "escova", "coco", "boca", "bocas", "moça", "moças", "novo", "povo", "jogo", "fogo",
  "corpo", "posto", "osso", "morto", "torto", "forno", "esforço", "socorro", "imposto", "poço",
  "grosso", "olho", "ovo", "outro", "outra", "outros", "outras", "pouco", "pouca", "muito",
  "muita", "ponto", "pontos", "conta", "contas", "nome", "nomes", "homem", "homens", "ontem",
]);

const X_KS_RE = /fix|flex|plex|nex|sex|t[oó]xi|oxig|ox[ií]d|box|sax|maxil|axil|dox|l[eé]xi|t[aá]xi(?!a)|sintax|flux|[oô]nix|látex|convex|conex/;
const X_S_RE = /pr[oó]xim|m[aá]xim|aproxim|aux[ií]l/;

const VOWELS = Object.assign(Object.create(null), {
  a: { base: "a", acc: "" }, á: { base: "a", acc: "acute" }, à: { base: "a", acc: "grave" },
  â: { base: "a", acc: "circ" }, ã: { base: "a", acc: "tilde" },
  e: { base: "e", acc: "" }, é: { base: "e", acc: "acute" }, ê: { base: "e", acc: "circ" },
  ë: { base: "e", acc: "diaer" },
  i: { base: "i", acc: "" }, í: { base: "i", acc: "acute" }, ï: { base: "i", acc: "diaer" },
  y: { base: "i", acc: "" },
  o: { base: "o", acc: "" }, ó: { base: "o", acc: "acute" }, ô: { base: "o", acc: "circ" },
  õ: { base: "o", acc: "tilde" },
  u: { base: "u", acc: "" }, ú: { base: "u", acc: "acute" }, ü: { base: "u", acc: "diaer" },
});

const isVowelChar = (ch) => ch !== undefined && ch in VOWELS;
const isFrontVowelChar = (ch) => ch !== undefined && "eiéêíyëï".includes(ch);

const VOICED_CONSONANT = new Set(["b", "d", "ɡ", "v", "z", "ʒ", "dʒ", "m", "n", "ɲ", "l", "ʎ", "ɾ", "ʁ"]);
const OBSTRUENT_STOP_FRIC = new Set(["p", "b", "t", "d", "k", "ɡ", "f", "v"]);
const EPENTHESIS_RIGHT_OBST = new Set(["p", "b", "t", "d", "k", "ɡ", "f", "v", "s", "z", "ʃ", "ʒ", "tʃ", "dʒ"]);
const EPENTHESIS_RIGHT_ALL = new Set([...EPENTHESIS_RIGHT_OBST, "m", "n"]);

function hasGuGlide(word) {
  return GU_GLIDE_STEMS.some((s) => word.includes(s));
}

function hasQuGlide(word) {
  if (QU_GLIDE_EQUINO.has(word)) return true;
  if (QU_GLIDE_STEMS.some((s) => word.includes(s))) return true;
  if (QU_GLIDE_EQUI_STEMS.some((s) => word.includes(s)) && !QU_GLIDE_EQUI_NOT.some((s) => word.includes(s))) {
    return true;
  }
  return false;
}

/** Tokenizes a lowercase word into orthographic units following orthography2ipa/data/pt-BR.json. */
function scanGraphemes(word) {
  const units = [];
  const n = word.length;
  for (let i = 0; i < n; i++) {
    const ch = word[i];
    const next = word[i + 1];
    const after = word[i + 2];

    if (isVowelChar(ch)) {
      const v = VOWELS[ch];
      units.push({ kind: "V", g: ch, base: v.base, acc: v.acc });
      continue;
    }

    const pair = ch + (next ?? "");
    const tri = pair + (after ?? "");

    // BR_TCH_AFFRICATE: loanword <tch> -> single [tʃ] (tchau, tcheco)
    if (tri === "tch") {
      units.push({ kind: "C", g: "tch", p: "tʃ" });
      i += 2;
      continue;
    }
    if (pair === "ch" || pair === "lh" || pair === "nh" || pair === "rr" || pair === "ss") {
      units.push({ kind: "C", g: pair });
      i++;
      continue;
    }
    if (pair === "ck") {
      units.push({ kind: "C", g: "ck", p: "k" });
      i++;
      continue;
    }
    if (pair === "sh") {
      units.push({ kind: "C", g: "sh", p: "ʃ" });
      i++;
      continue;
    }
    if (pair === "zz") {
      units.push({ kind: "C", g: "zz", p: "ts" });
      i++;
      continue;
    }
    // BR_SC_ONE_S & BR_XC_ONE_S: <sc>/<xc> before front vowel and <sç> -> single [s]
    if ((pair === "sc" || pair === "xc") && isFrontVowelChar(after)) {
      units.push({ kind: "C", g: pair, p: "s" });
      i++;
      continue;
    }
    if (pair === "sç") {
      units.push({ kind: "C", g: "sç", p: "s" });
      i++;
      continue;
    }
    // <gü> / <qü> trema spellings (AO1990 Base XIV / XX)
    if ((ch === "g" || ch === "q") && next === "ü") {
      units.push({ kind: "C", g: `${ch}ü`, p: ch === "q" ? "kw" : "ɡw" });
      i++;
      continue;
    }
    // <gu> / <qu> before vowel
    if ((ch === "g" || ch === "q") && next === "u" && isVowelChar(after) && !"uúü".includes(after)) {
      const hard = ch === "q" ? "k" : "ɡ";
      // Final -guo(s)/-quo(s) keeps full u (ambíguo, oblíquo).
      if (after === "o" && (i + 3 === n || (i + 4 === n && word[i + 3] === "s"))) {
        units.push({ kind: "C", g: ch, p: hard });
        continue;
      }
      const pronounceU = !isFrontVowelChar(after) || (ch === "g" ? hasGuGlide(word) : hasQuGlide(word));
      units.push({ kind: "C", g: `${ch}u`, p: pronounceU ? `${hard}w` : hard, digraph: !pronounceU });
      i++;
      continue;
    }
    if (ch === "h") {
      // Silent in Portuguese (ch/lh/nh/sh already handled above).
      continue;
    }
    if (/[a-zç]/.test(ch)) {
      units.push({ kind: "C", g: ch });
    }
  }
  return units;
}

const isC = (u, ...gs) => u !== undefined && u.kind === "C" && (gs.length === 0 || gs.includes(u.g));
const isCodaLetter = (units, idx, letters) =>
  isC(units[idx]) && letters.includes(units[idx].g) && (units[idx + 1] === undefined || isC(units[idx + 1]));

/** Groups vowels into syllable nuclei (diphthongs + AO1990 hiatus rules) and marks nasal/lateral codas. */
function buildSyllableUnits(units, word) {
  const hasWrittenAccent = units.some(
    (u) => u.kind === "V" && (u.acc === "acute" || u.acc === "circ" || u.acc === "tilde"),
  );
  const merged = [];

  for (let i = 0; i < units.length; i++) {
    const v1 = units[i];
    if (v1.kind !== "V") {
      merged.push(v1);
      continue;
    }
    const v2 = units[i + 1];
    const v3 = units[i + 2];

    const nuc = {
      kind: "N",
      g: v1.g,
      base: v1.base,
      acc: v1.acc,
      glide: "",
      nasal: v1.acc === "tilde" ? "tilde" : "",
      nasalLetter: "",
      nasalBefore: "",
      lcoda: false,
      stress: 0,
      forcedStress: false,
    };

    if (v2?.kind === "V" && v2.acc === "" && v1.acc !== "diaer") {
      let glide = "";
      if (v1.acc === "tilde" && "eoi".includes(v2.base)) {
        // Nasal diphthongs: ão, ãe, ãi, õe
        glide = v2.base;
      } else if (v1.acc !== "tilde" && (v2.base === "i" || v2.base === "u") && v1.base !== v2.base) {
        const pairOk =
          "aeo".includes(v1.base) ||
          (v1.base === "u" && v2.base === "i") ||
          (v1.base === "i" && v2.base === "u");
        // AO1990 Base X 2.º closed hiatus: i/u before nh or coda l/m/n/r/z splits into hiatus.
        const closedHiatus =
          isC(v3, "nh") ||
          isCodaLetter(units, i + 2, ["l", "m", "n", "r", "z"]);
        // AO1990 Base X 6.º final diphthongs: distraiu, instruiu, pauis -> final iu/ui is its own syllable.
        const v3IsFinalDiphthong =
          v2.base === "i" &&
          v3?.kind === "V" &&
          v3.base === "u" &&
          v3.acc === "" &&
          (units[i + 3] === undefined || (isC(units[i + 3], "s") && units[i + 4] === undefined));
        if (pairOk && !closedHiatus && !v3IsFinalDiphthong) {
          glide = v2.base;
        }
      }
      if (glide) {
        nuc.glide = glide;
        nuc.g += v2.g;
        i++;
      }
    }
    merged.push(nuc);
  }

  // Absorb coda <m>/<n> as nasalisation tilde (positional_graphemes m/n before_consonant/word_final -> ̃)
  // and mark coda <l> (vocalized to [w]).
  const out = [];
  for (let i = 0; i < merged.length; i++) {
    const u = merged[i];
    const prev = out[out.length - 1];
    const next = merged[i + 1];
    const endsSyllable = next === undefined || next.kind === "C";
    if (prev?.kind === "N" && u.kind === "C" && endsSyllable) {
      if ((u.g === "m" || u.g === "n") && !(u.g === "m" && isC(next, "n")) && !prev.lcoda) {
        if (!prev.nasal) prev.nasal = "coda";
        prev.nasalLetter = u.g;
        prev.nasalBefore = next?.g ?? "";
        // Guard against doubled <nn> in loans (inn, Finn): keep second nasal consonant if doubled.
        if (u.g === "n" && isC(next, "n")) {
          // Consume this coda n as tilde, leave the next n as consonant.
        }
        continue;
      }
      if (u.g === "l" && !prev.nasal) {
        prev.lcoda = true;
        continue;
      }
    }
    out.push(u);
  }

  // Handle AO1990 final -io(s) without accent (rio, frio, navio): penult stress falls naturally on i.
  void hasWrittenAccent;
  void word;
  return out;
}

/** Assigns AO1990 primary stress following orthography2ipa/data/pt-BR.json `stress`. */
function assignWordStress(units, word) {
  const nuclei = units.filter((u) => u.kind === "N");
  if (nuclei.length === 0) return nuclei;

  let primary = -1;
  // 1. Written acute or circumflex always attracts primary stress.
  for (let i = nuclei.length - 1; i >= 0; i--) {
    if (nuclei[i].acc === "acute" || nuclei[i].acc === "circ") {
      primary = i;
      break;
    }
  }
  const last = nuclei.length - 1;
  // 2. Final nasal tilde diphthong/vowel (ão, ãe, õe, ã, õ) attracts final stress (unless earlier tilde like cãibra/órgão).
  if (primary < 0 && nuclei[last].nasal === "tilde") {
    primary = last;
  }
  if (primary < 0) {
    for (let i = nuclei.length - 1; i >= 0; i--) {
      if (nuclei[i].nasal === "tilde") {
        primary = i;
        break;
      }
    }
  }
  // 3. `final_stress_endings` from pt-BR.json:
  //    djavan, r, l, z, x, i, u, im, om, um, is, us, ins, ons, uns, au, iu, ui
  //    Unmarked -a(s), -e(s), -o(s), -em, -ens, -am take paroxytone (-2) default.
  if (primary < 0) {
    if (word === "djavan") {
      primary = last;
    } else if (
      /(?:[rlzx]|[iu]s?|[iou]m|[iou]ns|[aeo][iu]s?)$/.test(word) &&
      !/(?:[aeo]m|ens)$/.test(word)
    ) {
      primary = last;
    } else {
      primary = last > 0 ? last - 1 : 0;
    }
  }

  nuclei[primary].stress = 1;
  nuclei.forEach((n, idx) => {
    n.index = idx;
    n.last = idx === last;
    n.pretonic = idx < primary;
    n.posttonic = idx > primary;
  });
  return nuclei;
}

/** Determines open (ɛ/ɔ) vs close (e/o) stressed mid-vowel height using pt-BR.json + Portuguese grammar rules. */
function isStressedMidOpen(word, base, nuc, units, pos) {
  if (nuc.acc === "acute") return true;
  if (nuc.acc === "circ") return false;
  if (nuc.nasal) return false;

  const next = units[pos + 1];
  const next2 = units[pos + 2];
  const next3 = units[pos + 3];

  if (base === "e") {
    // Lexicon overrides from pt-BR.json first.
    if (LEX_CLOSE_E.has(word) || LEX_CLOSE_E_SUFFIX.has(word) || EXTRA_CLOSE_E.has(word)) return false;
    if (LEX_OPEN_E.has(word) || EXTRA_OPEN_E.has(word)) return true;

    // BR_FINAL_EL_OPEN: stressed word-final <el> -> [ɛw] (papel, hotel, mel)
    if (nuc.lcoda && nuc.last && next === undefined) return true;
    // BR_SUFFIX_ELA_OPEN / BR_SUFFIX_ELAS_OPEN: janela(s), tela(s), ela(s)
    if (isC(next, "l") && next2?.kind === "N" && next2.base === "a" && (next3 === undefined || isC(next3, "s"))) {
      return true;
    }
    // BR_SUFFIX_ECA_OPEN / BR_SUFFIX_ECAS_OPEN: boneca(s), biblioteca(s)
    if (isC(next, "c") && next2?.kind === "N" && next2.base === "a" && (next3 === undefined || isC(next3, "s"))) {
      return true;
    }
    // BR_SUFFIX_ESE_OPEN: tese, diocese, maionese
    if (isC(next, "s") && next2?.kind === "N" && next2.base === "e" && next3 === undefined) {
      return true;
    }
    // Common Brazilian open-e endings (-erra, -erto, -esta, -etra, -edra, -eto, -evo)
    if (/(?:err[ao]s?|ert[ao]s?|est[ao]s?|etr[ao]s?|edr[ao]s?|et[ao]s?|ev[aeo]m?)$/.test(word) && !/^(?:este|estes|esta|estas|esse|esses|essa|essas)$/.test(word)) {
      return true;
    }
    return false;
  }

  // base === "o"
  if (LEX_CLOSE_O.has(word) || EXTRA_CLOSE_O.has(word)) return false;
  if (LEX_OPEN_O.has(word) || EXTRA_OPEN_O.has(word)) return true;

  // BR_FINAL_OL_OPEN: stressed word-final <ol> -> [ɔw] (sol, futebol, lençol; gol is in LEX_CLOSE_O)
  if (nuc.lcoda && nuc.last && next === undefined) return true;
  // BR_SUFFIX_OSA_OPEN: gostosa(s), famosa(s)
  if (pos >= 2 && isC(next, "s") && next2?.kind === "N" && next2.base === "a" && (next3 === undefined || isC(next3, "s"))) {
    return true;
  }
  // BR_SUFFIX_OSOS_OPEN: gostosos, famosos (masculine plural; singular -oso stays close)
  if (pos >= 2 && isC(next, "s") && next2?.kind === "N" && next2.base === "o" && isC(next3, "s") && units[pos + 4] === undefined) {
    return true;
  }
  if (/(?:ort[ao]s?|oss[ao]s?|ost[ao]s?|orr[aeo]m?|olh[ao]s?|ot[ao]s?|od[ao]s?|ov[ao]s?|og[ao]s?|obr[ae]s?|op[ao]s?)$/.test(word)) {
    return true;
  }
  return false;
}

/** Converts a single lowercase orthographic Portuguese word (no hyphen) to pt-BR IPA. */
function transcribeWord(word, isClitic) {
  if (!word) return "";
  if (WORD_EXCEPTIONS[word]) return WORD_EXCEPTIONS[word];

  // TugaPhone loanwords.json (English/international tech & everyday terms used in Brazilian Portuguese)
  if (LOANWORDS[word]) {
    return adaptLoanwordToKokoro(LOANWORDS[word]);
  }

  const rawUnits = scanGraphemes(word);
  const units = buildSyllableUnits(rawUnits, word);
  const nuclei = assignWordStress(units, word);
  if (nuclei.length === 0) return "";

  const totalNuclei = nuclei.length;
  const wordFinalS = (idx) => isC(units[idx], "s") && idx === units.length - 1;

  // Pass 1: Pre-lexical grapheme -> phoneme slots + TugaPhone pt-BR rules
  const slots = [];
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    const prev = units[i - 1];
    const next = units[i + 1];
    const next2 = units[i + 2];

    if (u.kind === "N") {
      const stressed = u.stress === 1;
      const isFinalBare = u.last && next === undefined;
      const isFinalBeforeS = u.last && wordFinalS(i + 1);
      const isWordInitial = i === 0;
      const beforeNasalOnset = isC(next, "m", "n", "nh");
      const beforePalatalNasal = isC(next, "nh");
      const unstressed = !stressed || isClitic;

      let p = "";
      let nasalize = Boolean(u.nasal);

      // PT_LEX_NASAL_UI: muito, muita, muitos, muitas, muitíssimo, mui -> [ũj]
      if (LEX_NASAL_UI.has(word) && u.base === "u" && u.glide === "i") {
        slots.push({ kind: "N", p: "u\u0303j", stress: u.stress, g: u.g, unit: u });
        continue;
      }

      if (u.base === "a") {
        if (u.nasal === "tilde") {
          p = u.glide === "o" ? "ɐ\u0303w" : u.glide === "e" || u.glide === "i" ? "ɐ\u0303j" : "ɐ\u0303";
        } else if (u.nasal === "coda") {
          // BR_FINAL_AM_GLIDE: word-final -am (3pl verb ending) -> [ɐ̃w]
          if (isFinalBare && u.nasalLetter === "m" && !stressed) {
            p = "ɐ\u0303w";
          } else {
            // PT_NASAL_A_RAISE: [a] -> [ɐ̃]
            p = "ɐ\u0303";
          }
        } else if (u.glide === "i") {
          p = "aj";
        } else if (u.glide === "u" || u.lcoda) {
          p = "aw";
        } else if (stressed && beforeNasalOnset) {
          // BR_NASAL_STRESSED_A
          p = "ɐ\u0303";
        } else if (!stressed && beforePalatalNasal && next2?.kind === "N") {
          // BR_NASAL_PRETONIC_A_NH
          p = "ɐ\u0303";
        } else if ((isFinalBare && !stressed && !isClitic) || (isFinalBeforeS && u.posttonic && totalNuclei > 1)) {
          // Final unstressed <a> and BR_REDUCE_FINAL_AS -> [ɐ]
          p = "ɐ";
        } else {
          p = u.acc === "circ" ? "ɐ" : "a";
        }
      } else if (u.base === "e") {
        if (u.nasal) {
          // BR_INITIAL_EN_RAISE: word-initial unstressed en-/em- before consonant -> [ĩ]
          if (isWordInitial && !stressed && next?.kind === "C") {
            p = "i\u0303";
          } else if (
            // BR_FINAL_EM_GLIDE / BR_FINAL_ENS_GLIDE: word-final -em/-en/-ens -> [ẽj]
            (isFinalBare && (u.nasalLetter === "m" || u.nasalLetter === "n")) ||
            (isFinalBeforeS && u.nasalLetter === "n")
          ) {
            p = "e\u0303j";
          } else {
            // PT_NASAL_E_RAISE -> [ẽ]
            p = "e\u0303";
          }
        } else if (u.glide === "i") {
          p = u.acc === "acute" ? "ɛj" : "ej";
        } else if (u.glide === "u") {
          p = u.acc === "acute" ? "ɛw" : "ew";
        } else if (u.lcoda) {
          const open = stressed ? isStressedMidOpen(word, "e", u, units, i) : false;
          p = open ? "ɛw" : "ew";
        } else if (stressed && beforeNasalOnset) {
          // BR_NASAL_STRESSED_E
          p = "e\u0303";
        } else if (!stressed && beforePalatalNasal && next2?.kind === "N") {
          // BR_NASAL_PRETONIC_E_NH
          p = "e\u0303";
        } else if (isWordInitial && !stressed && isC(next, "s") && next2?.kind === "C") {
          // BR_INITIAL_ES_RAISE: estar [isˈta], escola [isˈkɔlɐ], esmola [izˈmɔlɐ]
          p = "i";
        } else if ((isFinalBare || isFinalBeforeS) && unstressed) {
          // BR_RAISE_FINAL_E / BR_RAISE_FINAL_ES -> [i] (including clitics de/que/me/te/se)
          p = "i";
        } else if (stressed) {
          p = isStressedMidOpen(word, "e", u, units, i) ? "ɛ" : "e";
        } else {
          p = "e";
        }
      } else if (u.base === "i") {
        if (u.nasal) {
          p = "i\u0303";
        } else if (u.glide === "u" || u.lcoda) {
          p = "iw";
        } else if (stressed && beforeNasalOnset) {
          // BR_NASAL_STRESSED_I
          p = "i\u0303";
        } else if (!stressed && beforePalatalNasal && next2?.kind === "N") {
          // BR_NASAL_PRETONIC_I_NH
          p = "i\u0303";
        } else {
          p = "i";
        }
      } else if (u.base === "o") {
        if (u.nasal === "tilde") {
          p = u.glide ? "o\u0303j" : "o\u0303";
        } else if (u.nasal === "coda") {
          // PT_NASAL_O_RAISE -> [õ]
          p = "o\u0303";
        } else if (u.glide === "i") {
          p = u.acc === "acute" ? "ɔj" : "oj";
        } else if (u.glide === "u") {
          p = "ow";
        } else if (u.lcoda) {
          const open = stressed ? isStressedMidOpen(word, "o", u, units, i) : false;
          p = open ? "ɔw" : "ow";
        } else if (stressed && beforeNasalOnset) {
          // BR_NASAL_STRESSED_O
          p = "o\u0303";
        } else if (!stressed && beforePalatalNasal && next2?.kind === "N") {
          // BR_NASAL_PRETONIC_O_NH
          p = "o\u0303";
        } else if ((isFinalBare || isFinalBeforeS) && unstressed) {
          // BR_RAISE_FINAL_O / BR_RAISE_FINAL_OS -> [u] (including clitics o/os/do/dos/no/nos)
          p = "u";
        } else if (stressed) {
          p = isStressedMidOpen(word, "o", u, units, i) ? "ɔ" : "o";
        } else {
          p = "o";
        }
      } else {
        // u
        if (u.nasal) {
          p = "u\u0303";
        } else if (u.glide === "i") {
          p = "uj";
        } else if (u.lcoda) {
          p = "uw";
        } else if (stressed && beforeNasalOnset) {
          // BR_NASAL_STRESSED_U
          p = "u\u0303";
        } else if (!stressed && beforePalatalNasal && next2?.kind === "N") {
          // BR_NASAL_PRETONIC_U_NH
          p = "u\u0303";
        } else {
          p = "u";
        }
      }

      void nasalize;
      slots.push({ kind: "N", p, stress: u.stress, g: u.g, unit: u });
      continue;
    }

    // Consonant
    const onset = next?.kind === "N";
    const afterCoda =
      (prev?.kind === "N" && Boolean(prev.nasal)) ||
      (prev?.kind === "C" && ["s", "z", "x"].includes(prev.g));

    let p = u.p ?? "";
    if (!p) {
      switch (u.g) {
        case "ch": p = "ʃ"; break;
        case "lh": p = "ʎ"; break;
        case "nh": p = "ɲ"; break;
        case "ç": p = "s"; break;
        case "ss": p = "s"; break;
        case "j": p = "ʒ"; break;
        case "rr": p = "ʁ"; break;
        case "c": p = isFrontVowelChar(next?.g?.[0]) ? "s" : "k"; break;
        case "g": p = isFrontVowelChar(next?.g?.[0]) ? "ʒ" : "ɡ"; break;
        case "q": p = "k"; break;
        case "l": p = onset ? "l" : "w"; break;
        case "w": p = "w"; break;
        case "r": {
          if (i === 0) {
            p = "ʁ";
          } else if (onset && afterCoda) {
            // BR_STRONG_R_AFTER_CODA: honra [ˈõʁɐ], Israel [izʁaˈɛw]
            p = "ʁ";
          } else if (next === undefined) {
            // BR_INFINITIVE_R_DROP / BR_INFINITIVE_R_DROP_POR vs BR_FINAL_R_NONVERB
            const dropPor = INFINITIVE_R_DROP_POR.has(word);
            const dropInf =
              !FINAL_R_NONVERB.has(word) &&
              prev?.kind === "N" &&
              prev.stress === 1 &&
              prev.acc === "" &&
              "aei".includes(prev.base) &&
              word.length >= 3;
            p = dropPor || dropInf ? "" : "ɾ";
          } else {
            p = "ɾ";
          }
          break;
        }
        case "s": {
          if (i === 0 || next === undefined) p = "s";
          else if (next.kind === "C") p = "s"; // Voicing assimilated in Pass 2 (BR_CODA_S_VOICED)
          else if (prev?.kind === "N" && !prev.nasal && !prev.lcoda) p = "z";
          else p = "s";
          break;
        }
        case "z": {
          p = next === undefined || next.kind === "C" ? "s" : "z";
          break;
        }
        case "x": {
          if (i === 0) {
            p = "ʃ";
          } else if (next === undefined) {
            p = "ks";
          } else if (next.kind === "C") {
            // BR_CODA_X: texto [ˈtestu], explicar [espliˈka]
            p = "s";
          } else if (LEX_X_S.has(word) || X_S_RE.test(word)) {
            // PT_LEX_X_S: trouxe, próximo, máximo
            p = "s";
          } else if (i === 1 && prev?.kind === "N" && prev.base === "e" && (prev.acc === "" || prev.acc === "circ") && onset) {
            // PT_INITIAL_EX_VOICED: exame, exemplo, existir, êxito
            p = "z";
          } else if (X_KS_RE.test(word)) {
            p = "ks";
          } else {
            p = "ʃ";
          }
          break;
        }
        default:
          p = u.g;
      }
    }

    if (p) {
      slots.push({ kind: "C", p, g: u.g, unit: u, coda: !onset });
    }
  }

  // Pass 2: Post-lexical allophony (allophone_passes: 2 in pt-BR.json)
  // 2a. Collapse identical consonant geminates (BR_GEMINATE_* / collapse_geminates: watts, reddit, buffer)
  const deduped = [];
  for (const s of slots) {
    const prev = deduped[deduped.length - 1];
    if (s.kind === "C" && prev?.kind === "C" && prev.p === s.p && prev.g === s.g) {
      continue;
    }
    deduped.push(s);
  }

  // 2b. BR_EPENTHESIS / BR_EPENTHESIS_POSTTONIC / BR_EPENTHESIS_ONSET:
  // Insert [i] after stop/labiodental before another obstruent or nasal (advogado, opção, pacto, ritmo, técnica, pneu).
  const withEpenthesis = [];
  for (let i = 0; i < deduped.length; i++) {
    const cur = deduped[i];
    const prev = deduped[i - 1];
    const next = deduped[i + 1];
    withEpenthesis.push(cur);

    if (cur.kind !== "C" || !OBSTRUENT_STOP_FRIC.has(cur.p) || next?.kind !== "C") continue;
    // Require a nucleus after the cluster (word-final clusters like chips/blitz do not break).
    const hasNucleusAfter = deduped.slice(i + 1).some((s) => s.kind === "N");
    if (!hasNucleusAfter) continue;
    // Do not break homorganic pairs or <tch>.
    if (cur.p === next.p || cur.g === "tch") continue;

    const prevIsStressed = prev?.kind === "N" && prev.stress === 1;
    let insert = false;
    if (i === 0 && EPENTHESIS_RIGHT_ALL.has(next.p)) {
      // BR_EPENTHESIS_ONSET (pneu, pseudo, psicologia)
      insert = true;
    } else if (prevIsStressed) {
      // BR_EPENTHESIS_POSTTONIC / _T_NASAL / _K_N (pacto, capto, ritmo, técnica, acne)
      if (EPENTHESIS_RIGHT_OBST.has(next.p)) insert = true;
      else if (cur.p === "t" && (next.p === "m" || next.p === "n")) insert = true;
      else if (cur.p === "k" && next.p === "n") insert = true;
    } else if (EPENTHESIS_RIGHT_ALL.has(next.p)) {
      // BR_EPENTHESIS (advogado, obter, hipnose, opção, etnia)
      insert = true;
    }
    if (insert) {
      withEpenthesis.push({ kind: "N", p: "i", stress: 0, g: "", epenthetic: true });
    }
  }

  // 2c. BR_CODA_S_VOICED + BR_AFFRIC_T_RAISED + BR_AFFRIC_D_RAISED
  for (let i = 0; i < withEpenthesis.length; i++) {
    const cur = withEpenthesis[i];
    const next = withEpenthesis[i + 1];
    if (cur.kind === "C" && cur.p === "s" && cur.coda && next?.kind === "C" && VOICED_CONSONANT.has(next.p)) {
      cur.p = "z";
    }
    if (cur.kind === "C" && (cur.p === "t" || cur.p === "d") && next?.kind === "N" && (next.p.startsWith("i") || next.p.startsWith("ɪ"))) {
      cur.p = cur.p === "t" ? "tʃ" : "dʒ";
    }
  }

  // Emit IPA string with primary stress ˈ immediately before the stressed vowel (Kokoro convention).
  let out = "";
  for (const s of withEpenthesis) {
    if (s.kind === "N" && s.stress === 1 && !isClitic) {
      out += `ˈ${s.p}`;
    } else {
      out += s.p;
    }
  }
  return out;
}

/** Adapts TugaPhone's British-style loanword IPA entries to Kokoro-82M's tokenizer vocabulary. */
function adaptLoanwordToKokoro(ipa) {
  return ipa
    .replace(/\u0361/g, "")
    .replace(/ɒ/g, "ɔ")
    .replace(/ɜː/g, "ɜ")
    .replace(/ɑː/g, "ɑ")
    .replace(/ɔː/g, "ɔ")
    .replace(/iː/g, "i")
    .replace(/uː/g, "u")
    .trim();
}

const TOKEN_RE = /\p{L}+(?:[-'’]\p{L}+)*/gu;
const VOWEL_START_RE = /^[ˈˌ]?[aeiouɛɔɐɪʊ]/;
const VOICED_START_RE = /^[ˈˌ]?[bdɡvzʒmnɲlʎɾʁ]/;

/**
 * Cross-word sandhi from orthography2ipa/data/pt-BR.json:
 *   - BR_FINAL_S_VOICING: word-final [s] -> [z] before a voiced consonant
 *   - BR_FINAL_S_PREVOCALIC_VOICE: word-final [s] -> [z] before a vowel
 */
function applyCrossWordSandhi(forms) {
  for (let i = 0; i < forms.length - 1; i++) {
    const cur = forms[i];
    const nxt = forms[i + 1];
    if (cur.endsWith("s") && (VOICED_START_RE.test(nxt) || VOWEL_START_RE.test(nxt))) {
      forms[i] = `${cur.slice(0, -1)}z`;
    }
  }
  return forms;
}

/**
 * Converts one punctuation-free Brazilian Portuguese text clause into Kokoro-82M IPA phonemes
 * using the ported TugaPhone / orthography2ipa `pt-BR` rules.
 */
export function portugueseToIpa(segment) {
  const tokens = String(segment ?? "").normalize("NFC").match(TOKEN_RE) ?? [];
  if (tokens.length === 0) return "";

  const forms = [];
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    const lower = raw.toLowerCase().replace(/['’]/g, "");
    if (!lower) continue;

    const parts = lower.split("-").filter(Boolean);
    if (parts.length === 1) {
      const isClitic = CLITICLESS.has(lower) && tokens.length > 1;
      const ipa = transcribeWord(lower, isClitic);
      if (ipa) forms.push(ipa);
      continue;
    }

    // Compound stress ("compound_stress": "last" in pt-BR.json): each part keeps its phonology,
    // clitics remain unstressed, and earlier parts weaken ˈ -> ˌ so the last element bears primary stress.
    const partForms = parts
      .map((part, idx) => {
        const isLast = idx === parts.length - 1;
        const isClitic = CLITICLESS.has(part) && !(isLast && parts.length === 1);
        const ipa = transcribeWord(part, isClitic);
        return isLast ? ipa : ipa.replace(/ˈ/g, "ˌ");
      })
      .filter(Boolean);
    if (partForms.length > 0) forms.push(partForms.join(""));
  }

  if (forms.length === 0) return "";
  return applyCrossWordSandhi(forms)
    .join(" ")
    .normalize("NFD")
    .replace(/\u0361/g, "")
    .replace(/([jw])\u0303/g, "$1");
}

export const TUGAPHONE_LETTER_EXPRESSIONS = new Set(
  DATA.letterExpressions.map((expr) => expr.toLowerCase()),
);

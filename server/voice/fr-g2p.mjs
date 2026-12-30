// French letters to sounds for Kokoro-82M: ordered spelling rules, lists for the words that break them, and liaison.
// Written for Unswitch. No eSpeak or other GPL parts.

const list = words => new Set(words.trim().split(/\s+/));

/** Small words lean on the next one, so they get no stress. */
const WEAK = {
  le: "lə", la: "la", les: "le", de: "də", des: "de", du: "dy", un: "œ̃", une: "yn", et: "e", à: "a", au: "o", aux: "o", ce: "sə", ces: "se", cet: "sɛt", cette: "sɛt", se: "sə", ne: "nə", me: "mə", te: "tə", que: "kə", qui: "ki",
  je: "ʒə", tu: "ty", il: "il", elle: "ɛl", ils: "il", elles: "ɛl", on: "ɔ̃", nous: "nu", vous: "vu", mon: "mɔ̃", ton: "tɔ̃", son: "sɔ̃", ma: "ma", ta: "ta", sa: "sa", mes: "me", tes: "te", ses: "se", notre: "nɔtʁ", votre: "vɔtʁ", nos: "no", vos: "vo", leur: "lœʁ", leurs: "lœʁ",
  en: "ɑ̃", y: "i", ou: "u", où: "u", dans: "dɑ̃", par: "paʁ", pour: "puʁ", sur: "syʁ", sans: "sɑ̃", sous: "su", avec: "avɛk", est: "ɛ", si: "si", ni: "ni", mais: "mɛ", chez: "ʃe",
  l: "l", d: "d", j: "ʒ", m: "m", t: "t", s: "s", c: "s", n: "n", qu: "k", jusqu: "ʒysk", lorsqu: "lɔʁsk", puisqu: "pɥisk",
};
const WORDS = {
  es: "ɛ", sont: "sˈɔ̃", ont: "ˈɔ̃", a: "a", as: "a", ai: "e", eu: "y", eue: "y", eus: "y", eut: "y", femme: "fˈam", femmes: "fˈam", monsieur: "məsjˈø", messieurs: "mesjˈø", fils: "fˈis", ville: "vˈil", villes: "vˈil", mille: "mˈil",
  oui: "wˈi", six: "sˈis", dix: "dˈis", sept: "sˈɛt", huit: "ɥˈit", vingt: "vˈɛ̃", cent: "sˈɑ̃", cents: "sˈɑ̃", août: "ˈut", second: "səɡˈɔ̃", seconde: "səɡˈɔ̃d", secondes: "səɡˈɔ̃d", deuxième: "døzjˈɛm", sixième: "sizjˈɛm", dixième: "dizjˈɛm", et_cetera: "ɛtsetɛʁa",
  "aujourd’hui": "oʒuʁdɥˈi", "quelqu’un": "kɛlkˈœ̃", œil: "ˈœj", yeux: "jˈø", œuf: "ˈœf", œufs: "ˈø", bœufs: "bˈø", sens: "sˈɑ̃s", pays: "peˈi", paysage: "peizˈaʒ", abbaye: "abeˈi", clef: "klˈe", clé: "klˈe", nerf: "nˈɛʁ", cerf: "sˈɛʁ", gars: "ɡˈa",
  examen: "ɛɡzamˈɛ̃", examens: "ɛɡzamˈɛ̃", agenda: "aʒɛ̃dˈa", agendas: "aʒɛ̃dˈa", hier: "jˈɛʁ", rendez: "ʁɑ̃de", faisons: "fəzˈɔ̃", faisait: "fəzˈɛ", faisant: "fəzˈɑ̃", album: "albˈɔm", pied: "pjˈe", pieds: "pjˈe", temps: "tˈɑ̃", longtemps: "lɔ̃tˈɑ̃", printemps: "pʁɛ̃tˈɑ̃", corps: "kˈɔʁ", alors: "alˈɔʁ", lors: "lˈɔʁ", hors: "ˈɔʁ",
  plus: "plˈy", tous: "tˈu", tout: "tˈu", très: "tʁˈɛ", près: "pʁˈɛ", après: "apʁˈɛ", parc: "pˈaʁk", porc: "pˈɔʁ", tabac: "tabˈa", estomac: "ɛstomˈa", blanc: "blˈɑ̃", blancs: "blˈɑ̃", banc: "bˈɑ̃", franc: "fʁˈɑ̃", francs: "fʁˈɑ̃", donc: "dˈɔ̃k", respect: "ʁɛspˈɛ", aspect: "aspˈɛ", aspects: "aspˈɛ", instinct: "ɛ̃stˈɛ̃", secret: "səkʁˈɛ",
  net: "nˈɛt", internet: "ɛ̃tɛʁnˈɛt", ouest: "wˈɛst", brut: "bʁˈyt", but: "bˈyt", test: "tˈɛst", tests: "tˈɛst", script: "skʁˈipt", scripts: "skʁˈipt", web: "wˈɛb", mars: "mˈaʁs", ours: "ˈuʁs", bus: "bˈys", virus: "viʁˈys", campus: "kɑ̃pˈys", bonus: "bɔnˈys", statut: "statˈy", os: "ˈɔs", tennis: "tenˈis", gaz: "ɡˈaz", focus: "fɔkˈys", hélas: "elˈas", atlas: "atlˈas", jadis: "ʒadˈis", iris: "iʁˈis", oasis: "oazˈis", maïs: "maˈis",
  orchestre: "ɔʁkˈɛstʁ", chaos: "kaˈo", écho: "ekˈo", chœur: "kˈœʁ", chorale: "kɔʁˈal", schéma: "ʃemˈa", schémas: "ʃemˈa", ennui: "ɑ̃nɥˈi", ennuyer: "ɑ̃nɥijˈe", fusil: "fyzˈi", outil: "utˈi", outils: "utˈi", gentil: "ʒɑ̃tˈi", gentils: "ʒɑ̃tˈi", sourcil: "suʁsˈi", persil: "pɛʁsˈi", pays_bas: "peibˈa", automne: "otˈɔn", condamner: "kɔ̃danˈe", damner: "danˈe", compte: "kˈɔ̃t", comptes: "kˈɔ̃t", sculpture: "skyltˈyʁ", baptême: "batˈɛm", solennel: "sɔlanˈɛl", poêle: "pwˈal", moelle: "mwˈal", oignon: "ɔɲˈɔ̃", oignons: "ɔɲˈɔ̃",
  email: "imˈɛl", emails: "imˈɛl", mail: "mˈɛl", mails: "mˈɛl", mél: "mˈɛl", gmail: "dʒimˈɛl", google: "ɡˈuɡœl", whatsapp: "watsˈap", outlook: "awtlˈuk", online: "ɔnlˈajn", chat: "tʃˈat", chats: "tʃˈat", podcast: "pɔdkˈast", podcasts: "pɔdkˈast", wifi: "wifˈi", software: "sɔftwˈɛʁ", unswitch: "œnswˈitʃ", cookies: "kukˈi", week: "wˈik", end: "ˈɛnd", design: "dizˈajn", bluetooth: "blutˈus", desktop: "dɛsktˈɔp", ok: "okˈe", interview: "ɛ̃tɛʁvjˈu",
  ils_ont: "ilzɔ̃", oignon_: "", choeur: "kˈœʁ", tiers: "tjˈɛʁ", cookie: "kukˈi", yahoo: "jaˈu", zoom: "zˈum", windows: "windˈoz", cloud: "klˈawd", drive: "dʁˈajv", live: "lˈajv", powerpoint: "pawɛʁpˈɔjnt", dessus: "dəsˈy", dessous: "dəsˈu", ressource: "ʁəsˈuʁs", ressources: "ʁəsˈuʁs", ressembler: "ʁəsɑ̃blˈe", ressort: "ʁəsˈɔʁ", restructurer: "ʁəstʁyktyʁˈe", aiguille: "eɡɥˈij", linguistique: "lɛ̃ɡɥistˈik", quoi: "kwˈa", pourquoi: "puʁkwˈa", voici: "vwasˈi", juin: "ʒɥˈɛ̃", suisse: "sɥˈis", pull: "pˈyl", club: "klˈœb", clubs: "klˈœb", tramway: "tʁamwˈɛ", maintenant: "mɛ̃tnˈɑ̃", peut: "pˈø", peux: "pˈø", veut: "vˈø", veux: "vˈø", jeudi: "ʒødˈi", zone: "zˈon", zones: "zˈon", chose: "ʃˈoz", autre: "ˈotʁ", autres: "ˈotʁ", gros: "ɡʁˈo", trop: "tʁˈo", beaucoup: "bokˈu", coup: "kˈu", loup: "lˈu", drap: "dʁˈa", champ: "ʃˈɑ̃", champs: "ʃˈɑ̃", camp: "kˈɑ̃", camps: "kˈɑ̃", sirop: "siʁˈo", rang: "ʁˈɑ̃", sang: "sˈɑ̃", long: "lˈɔ̃", longs: "lˈɔ̃", étang: "etˈɑ̃",
};
/** Endings that look like "they do" but are nouns or adjectives with a sounded -ent. */
const SOUNDED_ENT = /^(?:ar?g|ag|urg|cont|réc|d|v|l|t|s|g|excell|par|souv|abs|(?:omni)?prés|repr|tal|équival|intellig|fréqu|conséqu|subséqu|éloqu|délinqu|pertin|contin|compét|précéd|évid|résid|présid|accid|incid|occid|transpar|appar|adolesc|cohér|différ|indiffér|innoc|déc|réc|perman|émin|immin|suffis|insol|viol|turbul|opul|pol|purul|corpul|virul|ass|cons|div|dilig|neglig|négl?ig|indulg|exig|conting|astring|div|dét|pati|orn|torr|clém|lat|pot|omnipot|impot|pénit|ferv|ad|rég|cont|mécont|trid|antécéd|excéd|adhér|inhér|référ|concurr|récurr|déflu|afflu|influ|conflu|flu|cé)ents?$/;
const VERB_MENT = /^(?:ai|for|fer|confir|affir|infor|transfor|consom|nom|dor|esti|ani|expri|suppri|impri|pri|ryth|chô|fu|allu|résu|assu|consu|fil|proclam|réclam|enfer|renfer|som|gom|légiti|déclam|progra|program|ar|désar|char|ai|se|parse|sè|ré?ani|réfor)ment$/;
/** -er is sounded in these. */
const SOUNDED_ER = /^(?:m|f|ch|v|am|enf|hiv|canc|sup|hamst|las|pok|lead|mast|serv|dock|twitt|manag|cut|report|design|develop|stick|post|burg|hamburg|record|spid|must|clust|contain|broker|brok|bookmak|ouve|cuill|univ|outsid|webmast|rout|start|boost|scann|trad|thrill|div|est|geyser|fi)ers?$/;
const SILENT_FINAL = /[dtpsxzg]$/;
const LOUD_FINAL = /^(?:sud|fjord|max|microsoft|soft|minecraft|draft|swift|shift|host|localhost|request|pinterest|podcast|as|stop|app|top|cap|laptop|clip|slip|handicap|chip|ship|shop|snap|hip|rap|trip|zip|jeep|concept|transept|abrupt|direct|indirect|correct|incorrect|contact|contacts|impact|impacts|compact|intact|exact|strict|district|verdict|infect|select|intellect|architect|abject|object|post|best|toast|boost|trust|est|zest|kit|bit|audit|déficit|transit|prétérit|granit|sprint|print|budget_|soit_|gadget_|zut|mazout|scout|input|output|short|spot_|flirt|start|part_|google|set|reset|ticket_|jet_|cet|big|blog|tag|bug|gang|grog|zigzag|iceberg|bled|raid|stand|week-end|weekend|end|cloud|android|ipad|plaid|david|madrid|fax|relax|index|silex|latex|duplex|complex|simplex|box|thorax|linux|unix|fedex|ouest|sud-est|nord-est)$|ing$/;
const LOUD_S = /^(?:processus|consensus|corpus|prospectus|terminus|cactus|status|plexus|versus|express|business|business|process|stress|access|wordpress|fitness|sms|ss|plus_|sinus|humus|lotus|motus|typhus|utérus|crocus|hiatus|us_|bis|tennis|gratis|cassis|pubis|pénis|clitoris|myosotis|métis|vis|as_|lys|blocus|ethos|pathos|cosmos|tétanos|albatros|rhinocéros|kudos|logos|mars|news|jeans|cèdres_)$/;
/** An h that keeps the word before it apart: "les | haricots". */
const ASPIRATED = /^(?:haut|hach|hai|hal[lt]|hameau|hamster|hanche|hand|hangar|hant|happ|harcel|hard|haricot|harp|hasard|hât|hauss|havre|hé?ros$|herse|heurt|hibou|hiérarch|hiss|hobby|hockey|holland|homard|hongr|hont|hors|hotte|houle|housse|hub|huit|hurl|hutte|onz|oui|yaourt|yacht|yoga)/;
const VOWELS = "aàâäeéèêëiîïoôöuùûüyœæ";
const V = `[${VOWELS}]`, FRONT = "[eéèêëiîïy]";
const NASAL = "(?![aàâäeéèêëiîïoôöuùûüyœænmh])";

/** Tried in order at each place in the word. `^` and the look-behinds see the whole word. */
const RULES = [
  // Endings
  ["aient$", "ɛ"], ["(?:ais|ait|aits|aix|aie|aies|ai)$", "ɛ"], ["(?<=[qg])u(?=e(?:s|nt)?$)", ""], ["ées?$", "e"], ["erts?$", "ɛʁ"], ["ied$", "je"], ["(?<=[bcdfgpt][rl])ier(?:s)?$", "ije"], ["iers?$", "je"], ["iez$", "je"], ["ers?$", "e"], ["ez$", "e"], ["ets?$", "ɛ"], ["(?<=.)es$", ""], ["(?<=.)e$", ""],
  ["emmen(?:ts?)?$", "amɑ̃"], ["ompt", "ɔ̃t"], ["erds?$", "ɛʁ"], ["ems?$", "ɛm"], ["(?<=[ao])ë", "ɛ"],
  // Letter groups that hold an l or a y
  ["(?<=^m|^v|^tranqu)ill", "il"], ["(?<=^v|^m|osc|dist|^b|^ach)ill(?=[aeioué])", "il"], ["ueill?", "œj"], ["œill?", "œj"], ["euill?", "œj"], ["eill?(?=[eaoiué]|$|s$)", "ɛj"], ["aill?(?=[eaoiué]|$|s$)", "aj"], ["ouill?(?=[eaoiué]|$|s$)", "uj"], ["(?<=u)ill(?=[eaoué])", "ij"], ["(?<!^)ill(?=[eaoéiu])", "ij"],
  // Nasal vowels
  ["oin(?![aeiouyéèên])", "wɛ̃"], ["(?<=^b?i)en(?=[vtsn])", "ɛ̃"], ["(?<=i|é|y)en(?=s?$|ts?$|dr)", "ɛ̃"], ["(?:ain|aim|ein|eim)" + NASAL, "ɛ̃"], ["(?:în|ïn)" + NASAL, "ɛ̃"], ["(?:in|yn)" + NASAL, "ɛ̃"], ["(?:im|ym)(?=[pb])", "ɛ̃"], ["(?:aon)" + NASAL, "ɑ̃"],
  ["^en(?=n(?:ui|eig|obl))", "ɑ̃"], ["^em(?=m)", "ɑ̃"], ["(?:am|em)(?=[pb])", "ɑ̃"], ["(?:an|en)" + NASAL, "ɑ̃"], ["om(?=[pbt])", "ɔ̃"], ["oms?$", "ɔ̃"], ["on" + NASAL, "ɔ̃"], ["um(?=s?$)", "ɔm"], ["um(?=b)", "œ̃"], ["un" + NASAL, "œ̃"],
  // Vowel groups
  ["(?<!^)eux$|^eux$", "ø"], ["eaux?$", "o"], ["eau", "o"], ["au(?=r)", "ɔ"], ["aux?$", "o"], ["au", "o"], ["oû", "u"], ["oux?$", "u"], ["ou(?=(?:a|e(?!s?$)|é|è|i|î))", "w"], ["ou", "u"], ["oy(?=[aeéèiou])", "waj"], ["o[iî]x?$", "wa"], ["o[iîy]", "wa"], ["ay(?=[aeéèiou])", "ɛj"], ["uy(?=[aeéèiou])", "ɥij"], ["ey(?=[aeéèiou])", "ɛj"], ["(?:aî|ai|ei|ay|ey)", "ɛ"],
  ["œu(?=[rfblvpn])", "œ"], ["œu", "ø"], ["œ", "e"], ["eu(?=x?$|[sz][ea]|t[ei]|d|s$)", "ø"], ["eu(?=r|l|f|v|b|p|n|g|il)", "œ"], ["(?<=[gG])eu(?=r)", "œ"], ["eû", "ø"], ["eu", "ø"], ["æ", "e"],
  // Consonants
  ["(?<=^)ch(?=r|l)", "k"], ["ch(?=r|l|n|œ)", "k"], ["(?<=te|psy)ch(?=[nioé])(?!iq)", "k"], ["(?<=^ar)ch(?=éo|a[iï])", "k"], ["sch", "ʃ"], ["ch", "ʃ"], ["ph", "f"], ["th", "t"], ["rh", "ʁ"], ["sh", "ʃ"], ["gn", "ɲ"],
  ["qu", "k"], ["cqu", "k"], ["ck", "k"], ["q", "k"], ["cc(?=" + FRONT + ")", "ks"], ["cc", "k"], ["sc(?=" + FRONT + ")", "s"], ["ç", "s"], ["c(?=[eéèêëiîïyæ])", "s"], ["cts?$", "kt"], ["c", "k"],
  ["gg(?=[eé])", "ɡʒ"], ["gg", "ɡ"], ["ge(?=[aoôâ])", "ʒ"], ["gu(?=[eéèêiîy])", "ɡ"], ["g(?=" + FRONT + ")", "ʒ"], ["g", "ɡ"],
  ["(?<=^in|^)initi", "inisi"], ["(?<=s)ti(?=on|a|e)", "tj"], ["ti(?=on|onn|el|eux|eus|aire$)", "sj"], ["(?<=pa|quo)ti(?=en|an)", "sj"], ["(?<=en|an|par|mar|pal|ini)ti(?=a[lu]|el)", "sj"], ["(?<=ini|nego|négo|diffé?ren|poten|ascen|essen|spa|substan|dépréc|cré)ti(?=[aeé])", "sj"], ["(?<=cra|iner|pri?ma|acroba)tie$", "si"], ["tt", "t"], ["t", "t"],
  ["ss", "s"], ["(?<=" + V + ")s(?=" + V + ")", "z"], ["(?<=tran)s(?=[aeiou])", "z"], ["s", "s"], ["zz", "dz"], ["z", "z"],
  ["(?<=^|^in|^h|^co|^ré|^préé)ex(?=h?" + V + ")", "ɛɡz"], ["ex(?=c[eéèi])", "ɛk"], ["xc(?=[eéèi])", "ks"], ["x(?=ante|ième)", "s"], ["x", "ks"],
  ["j", "ʒ"], ["w", "w"], ["h", ""], ["r+", "ʁ"], ["v", "v"], ["mm", "m"], ["nn", "n"], ["ll", "l"], ["pp", "p"], ["bb", "b"], ["dd", "d"], ["ff", "f"], ["k", "k"], ["([bdfklmnpv])", "$"],
  // Single vowels
  ["é", "e"], ["[èêë]", "ɛ"],
  ["(?<=^t|^ar?chit|^pol[iy]t)e(?=ch)", "ɛ"], ["(?<=^r)e(?=ss)", "ə"], ["e(?=ss|ff|ll|tt|nn|rr|cc|pp|mm|x|sc|sp|st)", "ɛ"], ["e(?=[bcdfgklmnpqstvz](?:[lr]|h)" + V + ")", "ə"], ["e(?=[bcdfgklmnpqrstvxz]{2})", "ɛ"], ["e(?=[bcdfgklmnpqrtvxz]s?$)", "ɛ"], ["(?<=^[bcdfgjklmnpqrstv][hlr]?u?)e", "ə"], ["(?<=[bcdfgptv][lr]|[bcdfgmnpstlrv](?<!ss|tt|nn|mm|pp|ff|cc|ll|rr)[bcdfgmnpst](?<!ss|tt|nn|mm|pp|ff|cc))e(?=[bcdfglmnprstv])", "ə"], ["(?<=" + V + "[bcdfglmnprstvz]?[bcdfglmnprstvz])e(?=[bcdfgjlmnpqrstv]h?[aàâeéèêiouy])", ""], ["^e", "e"], ["e", "ə"],
  ["[aàâä]", "a"], ["ô", "o"], ["o(?=s[eaioué]|t?s?$|tion)", "o"], ["[oö]", "ɔ"],
  ["(?<=[bcdfgptv][rl])i(?=(?:e(?!s?$)|[aéèoiu]))", "ij"], ["(?<!^)i(?=[aàâeéèêoôuœ](?!$|s$|nt$)|a$|é|en|on|an|ez|er|eu|o)", "j"], ["[iîï]", "i"], ["^y(?=" + V + ")", "j"], ["(?<=" + V + ")y(?=" + V + ")", "j"], ["y", "i"],
  ["(?<=[bcdfgpt][rl])u(?=[aeéèiou])", "y"], ["u(?=[aâeéèêiîo](?!s?$)|i)", "ɥ"], ["[uùûü]", "y"],
].map(([spelling, sound]) => [new RegExp(spelling, "yu"), sound]);

function letters(word) {
  let out = "";
  for (let at = 0; at < word.length;) {
    let step = 1;
    for (const [spelling, sound] of RULES) {
      spelling.lastIndex = at;
      const found = spelling.exec(word);
      if (!found || (!found[0].length)) continue;
      out += sound === "$" ? found[1] : sound;
      step = found[0].length;
      break;
    }
    at += step;
  }
  return out;
}

/** Leaves out the letters that are written at the end but not said. */
function unsaid(word) {
  if (word.endsWith("aient")) return word;
  if (/[ou]ient$/.test(word)) return word.slice(0, -3);
  if (word.endsWith("ent") && word.length > 3) {
    const noun = word.endsWith("ment") ? !VERB_MENT.test(word) : /[iï]ent$/.test(word) ? !/(?:[^v]ri|di|li|ni|fi|gi|pli|ci)ent$/.test(word) || /(?:cli|ori|pati|quoti|récipi|ingrédi|expédi|inconvéni|effici|consci|sci|esci)ent$/.test(word) : SOUNDED_ENT.test(word);
    if (!noun) return `${word.slice(0, -2)}s`.replace(/s$/, "");
    if (/(?:cli|ori|pati|quoti|récipi|ingrédi|expédi|inconvéni|effici|consci|sci|esci)ents?$/.test(word)) return word.replace(/ents?$/, "an");
    return word.slice(0, -1);
  }
  if (/(?:cli|ori|pati|quoti|récipi|ingrédi|inconvéni)ents$/.test(word)) return word.replace(/ents$/, "an");
  if (SOUNDED_ER.test(word) || LOUD_FINAL.test(word) || LOUD_S.test(word)) return word;
  if (/(?:es|ez|er|ert|erts|ers|et|ets|ait|ais|aits|ied|ct|cts|aix|oux|aux|eux|eaux)$/.test(word)) return word;
  let short = word;
  if (short.endsWith("s") && short.length > 2) short = short.slice(0, -1);
  if (/(?:ct|e|erd|ert|emment)$/.test(short) || LOUD_FINAL.test(short)) return short;
  if (SILENT_FINAL.test(short) && short.length > 2) short = short.slice(0, -1);
  return short;
}

const SOUND_VOWEL = /[aeiouyøœəɛɔɑ]\u0303?/gu;

export function frenchWord(word) {
  if (Object.hasOwn(WEAK, word)) return WEAK[word];
  if (Object.hasOwn(WORDS, word)) return WORDS[word];
  // The plural sounds like the singular.
  if (word.endsWith("s") && Object.hasOwn(WORDS, word.slice(0, -1))) return WORDS[word.slice(0, -1)];
  const loud = SOUNDED_ER.test(word);
  let spelled = unsaid(word.replace(/^bapt/, "bat")), end = "";
  if (loud) { spelled = spelled.replace(/ers?$/, ""); end = "ɛʁ"; }
  if (LOUD_S.test(word)) { spelled = spelled.replace(/s+$/, ""); end = "s"; }
  if (LOUD_FINAL.test(word) && word.endsWith("ing")) { spelled = spelled.replace(/ing$/, ""); end = "iŋ"; }
  // A silenced ending must not let the letters before it count as final.
  if (/(?:ent)$/.test(word) && spelled === word.slice(0, -2)) spelled = spelled.replace(/e$/, "") + "e";
  const said = (letters(spelled) + end).normalize("NFC");
  const vowels = [...said.matchAll(SOUND_VOWEL)].filter(found => found[0] !== "ə");
  const last = vowels.at(-1);
  return last ? `${said.slice(0, last.index)}ˈ${said.slice(last.index)}` : said;
}

/** What a word gives to a next word that starts with a vowel. */
const LIAISON = { z: list("les des ces mes tes ses nos vos leurs aux nous vous ils elles dans sans sous chez très deux trois six dix plusieurs quelques certains autres"), n: list("un mon ton son on en aucun bien rien"), t: list("est sont ont petit grand tout cent vingt quand fait") };

/** A stretch of written-out text without punctuation. */
export function frenchToIpa(text) {
  const words = text.toLowerCase().normalize("NFC").match(/(?:aujourd’hui|quelqu’un|[\p{L}\p{M}]+)’?/gu) ?? [];
  let out = "";
  words.forEach((raw, i) => {
    const elided = raw.endsWith("’"), word = elided ? raw.slice(0, -1) : raw, next = words[i + 1]?.replace(/’$/, "") ?? "";
    let said = frenchWord(word);
    const joins = !elided && next && new RegExp(`^h?${V}`, "u").test(next) && !ASPIRATED.test(next);
    const link = joins && Object.keys(LIAISON).find(sound => LIAISON[sound].has(word));
    if (word === "six" || word === "dix") said = link ? said.slice(0, -1) : /^[^aeiouyéèêàâîôûhœ]/.test(next) ? said.slice(0, -1) : said;
    if (word === "huit" && next && !joins) said = said.slice(0, -1);
    out += elided ? said.replace("ˈ", "") : `${said}${link ? link : ""}${i < words.length - 1 ? " " : ""}`;
  });
  return out.trim();
}

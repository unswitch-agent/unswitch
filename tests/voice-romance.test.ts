import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { splitPunctuation } from "../server/voice/g2p-shared.mjs";
import { spanishToIpa, spanishWord } from "../server/voice/es-g2p.mjs";
import { frenchToIpa, frenchWord } from "../server/voice/fr-g2p.mjs";
import { italianToIpa, italianWord } from "../server/voice/it-g2p.mjs";
import { numberWords, writeOut } from "../server/voice/romance-text.mjs";

describe("figures become words before they are spoken", () => {
  const cases = {
    fr: [
      ["Le paiement de 4 000 € attend.", "Le paiement de quatre mille euros attend."],
      ["Total : 1 250,50 € ou 0,05 €", "Total : mille deux cent cinquante euros et cinquante centimes ou cinq centimes"],
      ["$1,250.00 et 2,5 millions €", "mille deux cent cinquante dollars et deux virgule cinq millions d’euros"],
      ["2 000 000 €", "deux millions d’euros"],
      ["1 réunion à 14h30, 21 messages, 80 fichiers", "une réunion à quatorze heures trente, vingt et un messages, quatre-vingts fichiers"],
      ["Le 01/03/2026 à 9 h", "Le premier mars deux mille vingt-six à neuf heures"],
      ["12,5 %, 2e étage, version 3.2", "douze virgule cinq pour cent, deuxième étage, version trois point deux"],
      ["M. Petit a un PDF", "monsieur Petit a un pé dé effe"],
    ],
    it: [
      ["Il pagamento di 4.000 € aspetta.", "Il pagamento di quattro mila euro aspetta."],
      ["€ 1.250,50", "mille duecentocinquanta euro e cinquanta centesimi"],
      ["1 riunione alle 14.30, 1 messaggio, 28 email", "una riunione alle quattordici e trenta, un messaggio, ventotto email"],
      ["Il 12/03/2026 alle 9:05", "Il dodici marzo due mila ventisei alle nove e cinque"],
      ["2 milioni € e 12,5%", "due milioni di euro e dodici virgola cinque per cento"],
    ],
    es: [
      ["El pago de 4.000 € espera.", "El pago de cuatro mil euros espera."],
      ["1.250,50 €", "mil doscientos cincuenta euros con cincuenta céntimos"],
      ["1 reunión a las 14:30, 21 mensajes, 31 tareas", "una reunión a las catorce treinta, veintiún mensajes, treinta y una tareas"],
      ["El 12/03/2026 a las 9:05", "El doce de marzo de dos mil veintiséis a las nueve cero cinco"],
      ["400.000 euros y 21.000", "cuatrocientos mil euros y veintiún mil"],
    ],
  } as const;
  for (const [language, list] of Object.entries(cases)) {
    it(language, () => { for (const [text, words] of list) assert.equal(writeOut(text, language as keyof typeof cases), words); });
  }

  it("no zero is ever lost", () => {
    for (const language of ["fr", "it", "es"] as const) {
      const said = [4, 40, 400, 4_000, 40_000, 400_000, 4_000_000, 4_000_000_000].map(n => numberWords(String(n), language));
      assert.equal(new Set(said).size, said.length, said.join(" | "));
      assert.equal(numberWords("007", language).split(" ").length, 3, "a code is read digit by digit");
    }
  });
});

describe("spelling becomes sounds", () => {
  const same = (say: (word: string) => string, words: Record<string, string>) => {
    for (const [word, sounds] of Object.entries(words)) assert.equal(say(word), sounds, word);
  };
  it("French", () => {
    same(frenchWord, {
      bonjour: "bɔ̃ʒˈuʁ", fille: "fˈij", ville: "vˈil", parlent: "pˈaʁl", argent: "aʁʒˈɑ̃", étaient: "etˈɛ", autorisation: "otɔʁizasjˈɔ̃", ordinateur: "ɔʁdinatˈœʁ",
      montagne: "mɔ̃tˈaɲ", besoin: "bəzwˈɛ̃", patient: "pasjˈɑ̃", voyage: "vwajˈaʒ", client: "klijˈɑ̃", cœur: "kˈœʁ", mer: "mˈɛʁ", envoyer: "ɑ̃vwajˈe",
    });
    assert.equal(frenchToIpa("les amis"), "lez amˈi", "a silent s is heard before a vowel");
    assert.equal(frenchToIpa("les haricots"), "le aʁikˈo", "but not before an aspirated h");
    assert.equal(frenchToIpa("l’email"), "limˈɛl");
  });
  it("Italian", () => same(italianWord, {
    ciao: "tʃˈao", famiglia: "famˈiʎːa", bisogno: "bizˈoɲːo", università: "universitˈa", telefono: "telˈɛfono", parlano: "pˈarlano", italiano: "italjˈano", farmacia: "farmatʃˈia",
    storia: "stˈɔrja", scrivere: "skrˈivere", vedere: "vedˈere", scuola: "skwˈɔla", pizza: "pˈitsːa", zero: "dzˈɛro", gnocchi: "ɲːˈɔkːi", autorizzazione: "autoridzːatsjˈone",
  }));
  it("Spanish", () => same(spanishWord, {
    hola: "ˈola", gracias: "ɡɾˈaθjas", llegar: "ʝeɣˈaɾ", perro: "pˈero", guerra: "ɡˈera", pingüino: "piŋɡwˈino", ciudad: "θjuðˈað", mañana: "maɲˈana", queso: "kˈeso", día: "dˈia",
    reunión: "reunjˈon", jueves: "xwˈeβes", rápido: "rˈapiðo", archivo: "aɾtʃˈiβo", autorización: "autoɾiθaθjˈon",
  }));

  it("only uses sounds that the voice model knows", () => {
    // Kokoro's own list. A letter outside it would be skipped without a word.
    const known = new Set(" ;:,.!?—…\"()“”\u0303ʣʥʦʨᵝꭧAIOQSTWYᵊabcdefhijklmnopqrstuvwxyzɑɐɒæβɔɕçɖðʤəɚɛɜɟɡɥɨɪʝɯɰŋɳɲɴøɸθœɹɾɻʁɽʂʃʈʧʊʋʌɣɤχʎʒʔˈˌːʰʲ↓→↗↘ᵻ");
    const texts = [
      [frenchToIpa, "fr", "L’été, où naît Zoë ? À 14h30, le garçon a payé 1 250,50 € d’œufs : c’est ambigu, ïambe, kayak & cie."],
      [italianToIpa, "it", "Perché più città? Così è: 1.250,50 € alle 14:30, l’hockey & jazz, xilofono, yogurt."],
      [spanishToIpa, "es", "¿Qué tal, Íñigo? ¡Vergüenza! 1.250,50 € a las 14:30, kiwi & whisky, México, exámenes."],
    ] as const;
    for (const [toIpa, language, text] of texts) {
      const sounds = splitPunctuation(writeOut(text, language)).filter(part => !part.punct).map(part => toIpa(part.text)).join(" ");
      assert.deepEqual([...sounds.normalize("NFD")].filter(sound => !known.has(sound) && sound !== "\u0327"), []);
    }
  });
});

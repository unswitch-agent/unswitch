import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { modelText, speechPieces } from "../server/voice/supertonic.mjs";
import { numberWords, writeOut } from "../server/voice/written-out.mjs";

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
    de: [
      ["Die Überweisung über 4.000 € wartet.", "Die Überweisung über viertausend Euro wartet."],
      ["1.250,50 €, 0,05 €, 2,5 Mio. €", "eintausend zweihundertfünfzig Euro und fünfzig Cent, fünf Cent, zwei Komma fünf Millionen Euro"],
      ["Am 12.03.2026 um 14:30 Uhr", "Am zwölften März zweitausend sechsundzwanzig um vierzehn Uhr dreißig"],
      ["Der 3. Mai, am 3. Mai, Montag, 3. Mai", "Der dritte Mai, am dritten Mai, Montag, dritter Mai"],
      ["Es sind 12. Danach mehr.", "Es sind zwölf. Danach mehr."],
      ["9:00–17:00 Uhr, bis 31.12.", "neun Uhr bis siebzehn Uhr, bis einunddreißigsten Dezember"],
      ["1 Datei, 1 Termin, 21 Mails, Version 3.2", "eine Datei, ein Termin, einundzwanzig Mails, Version drei Punkt zwei"],
      ["Fr. Weber, Hauptstr. 5, z. B. 1998 €, seit 1998", "Frau Weber, Hauptstraße fünf, zum Beispiel eintausend neunhundertachtundneunzig Euro, seit neunzehnhundertachtundneunzig"],
    ],
    it: [
      ["Il pagamento di 4.000 € aspetta.", "Il pagamento di quattromila euro aspetta."],
      ["€ 1.250,50", "mille duecentocinquanta euro e cinquanta centesimi"],
      ["1 riunione alle 14.30, 1 messaggio, 28 email", "una riunione alle quattordici e trenta, un messaggio, ventotto email"],
      ["Il 12/03/2026 alle 9:05", "Il dodici marzo duemila ventisei alle nove e cinque"],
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
    for (const language of ["fr", "de", "it", "es"] as const) {
      const said = [4, 40, 400, 4_000, 40_000, 400_000, 4_000_000, 4_000_000_000].map(n => numberWords(String(n), language));
      assert.equal(new Set(said).size, said.length, said.join(" | "));
      assert.equal(numberWords("007", language).split(" ").length, 3, "a code is read digit by digit");
    }
  });
});

describe("what the voice model is given", () => {
  it("has plain punctuation, no pictures and an end", () => {
    assert.equal(modelText("C’est « prêt » 🎉👍🏽 – non ?"), "C'est \" pre\u0302t \" - non?");
    assert.equal(modelText("Fertig"), "Fertig.");
    assert.equal(modelText("🎉"), "");
  });

  it("doesn't end a sentence at a short form, and keeps short sentences together", () => {
    assert.deepEqual(speechPieces("Dr. Weber wartet. Soll ich antworten?", "de"), ["Doktor Weber wartet. Soll ich antworten?"]);
    const long = speechPieces("Das ist ein ganz normaler Satz über den Tag. ".repeat(20), "de");
    assert.ok(long.length > 2 && long.every(piece => piece.length <= 300));
    assert.deepEqual(speechPieces("…", "fr"), []);
  });
});

// What people say in French, German, Italian and Spanish to move around, dictate, press a button and stop. The words the app itself suggests are among them.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isVoiceStopCommand } from "../shared/voice-barge-in.ts";
import { dictated, pressed, understand } from "../src/features/voice/spoken.ts";
import { saysNothing } from "../src/features/voice/talkOver.ts";
import type { ScreenStep } from "../shared/screen.ts";

const go = (page: Extract<ScreenStep, { do: "go" }>["page"]) => ({ do: "go", page });
const act = (name: string) => ({ do: "act", act: name });
const INBOX = go("inbox"), CALENDAR = go("calendar"), TASKS = go("tasks"), SETTINGS = go("settings"), TODAY = go("today"), DARK = { do: "look", mode: "dark" };
const FIRST = { do: "open", at: 1 }, REPLY = { do: "write", draft: "reply" }, ALL = { do: "write", draft: "reply_all" };
const DOWN = { do: "scroll", to: "down" }, NEXT = { do: "step", by: 1 }, TAB = { do: "tab", by: 1 }, WEEK = { do: "calendar", view: "week" };
const MAIL = { do: "write", draft: "mail", to: "ana" }, FORWARD = { do: "write", draft: "forward", to: "ana" }, EVENT = { do: "write", draft: "event" };

const wishes: Record<string, [string, unknown][]> = {
  fr: [
    ["Ouvre ma boîte de réception.", INBOX], ["Va à mon agenda", CALENDAR], ["Montre-moi les tâches", TASKS], ["Peux-tu ouvrir les réglages, s'il te plaît", SETTINGS], ["Va à aujourd’hui", TODAY],
    ["Passe en mode sombre", DARK], ["Ouvre le premier", FIRST], ["Réponds", REPLY], ["Répondre à tous", ALL], ["Descends", DOWN], ["Message suivant", NEXT], ["Onglet suivant", TAB], ["Affiche la semaine", WEEK],
    ["Écris un e-mail à Ana", MAIL], ["Transfère ce message à Ana", FORWARD], ["Nouvel événement", EVENT], ["Archive ce message", act("archive")], ["Supprime-le", act("delete")], ["Marque comme non lu", act("unread")],
    ["Envoie", act("send")], ["Annuler", act("undo")], ["Retour", act("back")], ["Ferme", act("close")], ["Ouvre le dernier message", { do: "open", at: -1 }],
  ],
  de: [
    ["Öffne meinen Posteingang.", INBOX], ["Gehe zu meinem Kalender", CALENDAR], ["Zeig mir die Aufgaben", TASKS], ["Kannst du die Einstellungen öffnen", SETTINGS], ["Gehe zu heute", TODAY],
    ["Wechsle in den dunklen Modus", DARK], ["Öffne die erste", FIRST], ["Antworten", REPLY], ["Allen antworten", ALL], ["Nach unten scrollen", DOWN], ["Nach unten", DOWN], ["Nächste Nachricht", NEXT], ["Nächster Tab", TAB], ["Zeig die Woche", WEEK],
    ["Schreib eine E-Mail an Ana", MAIL], ["Leite das an Ana weiter", FORWARD], ["Neuer Termin", EVENT], ["Archiviere das", act("archive")], ["Lösche diese Nachricht", act("delete")], ["Als ungelesen markieren", act("unread")],
    ["Senden", act("send")], ["Schick es ab", act("send")], ["Rückgängig machen", act("undo")], ["Zurück", act("back")], ["Schließen", act("close")], ["Öffne die letzte Nachricht", { do: "open", at: -1 }],
  ],
  it: [
    ["Apri la posta in arrivo.", INBOX], ["Vai al calendario", CALENDAR], ["Mostrami le attività", TASKS], ["Puoi aprire le impostazioni per favore", SETTINGS], ["Vai a oggi", TODAY],
    ["Passa alla modalità scura", DARK], ["Apri il primo", FIRST], ["Rispondi", REPLY], ["Rispondi a tutti", ALL], ["Scorri in giù", DOWN], ["Messaggio successivo", NEXT], ["Scheda successiva", TAB], ["Mostra la settimana", WEEK],
    ["Scrivi un’email ad Ana", MAIL], ["Inoltra questo messaggio ad Ana", FORWARD], ["Nuovo evento", EVENT], ["Archivialo", act("archive")], ["Elimina questo", act("delete")], ["Segna come da leggere", act("unread")],
    ["Invia", act("send")], ["Annulla", act("undo")], ["Indietro", act("back")], ["Chiudi", act("close")], ["Apri l’ultimo messaggio", { do: "open", at: -1 }],
  ],
  es: [
    ["Abre mi bandeja de entrada.", INBOX], ["Ve a mi calendario", CALENDAR], ["Muéstrame las tareas", TASKS], ["¿Puedes abrir los ajustes por favor", SETTINGS], ["Ve a hoy", TODAY],
    ["Cambia al modo oscuro", DARK], ["Abre el primero", FIRST], ["Responde", REPLY], ["Responde a todos", ALL], ["Desplázate hacia abajo", DOWN], ["Mensaje siguiente", NEXT], ["Pestaña siguiente", TAB], ["Muestra la semana", WEEK],
    ["Escribe un correo a Ana", MAIL], ["Reenvía este mensaje a Ana", FORWARD], ["Nueva cita", EVENT], ["Archívalo", act("archive")], ["Borra esto", act("delete")], ["Marcar como no leído", act("unread")],
    ["Enviar", act("send")], ["Deshacer", act("undo")], ["Atrás", act("back")], ["Cierra", act("close")], ["Abre el último mensaje", { do: "open", at: -1 }],
  ],
};
const leaves: Record<string, string[]> = {
  fr: ["Déplace le déjeuner à 15 h", "Réponds que j'arrive à cinq heures", "Supprime tout ce qui vient de la boutique", "À quoi ressemble mon agenda demain ?", "aujourd’hui"],
  de: ["Verschiebe Mittagessen auf 15 Uhr", "Antworte, dass ich um fünf komme", "Lösche alles aus dem Shop", "Wie sieht mein Kalender morgen aus?", "heute"],
  it: ["Sposta il pranzo alle 15", "Rispondi che arrivo alle cinque", "Elimina tutto quello che arriva dal negozio", "Com’è il mio calendario domani?", "oggi"],
  es: ["Mueve el almuerzo a las 3 de la tarde", "Responde que llego a las cinco", "Borra todo lo de la tienda", "¿Cómo está mi calendario mañana?", "hoy"],
};
for (const [language, cases] of Object.entries(wishes)) describe(`spoken wishes in ${language}`, () => {
  for (const [text, wanted] of cases) it(text, () => {
    const spoken = understand(text);
    assert.deepEqual(typeof spoken === "object" ? spoken.steps[0] : spoken, wanted);
  });
  it("leaves everything else to the assistant", () => { for (const text of leaves[language]!) assert.equal(understand(text), undefined, text); });
});

it("knows today and tomorrow on the calendar", () => {
  const day = (text: string) => { const spoken = understand(text, { onCalendar: true }); return typeof spoken === "object" ? (spoken.steps[0] as { day?: string }).day : undefined; };
  for (const [today, tomorrow] of [["aujourd’hui", "demain"], ["heute", "morgen"], ["oggi", "domani"], ["hoy", "mañana"]] as const) {
    assert.equal(day(today), day("today"), today);
    assert.equal(day(tomorrow), day("tomorrow"), tomorrow);
  }
});

it("starts and ends dictation and voice mode", () => {
  for (const text of ["Commence la dictée", "Diktat starten", "Inizia la dettatura", "Empieza a dictar"]) assert.equal(understand(text), "dictate", text);
  for (const text of ["Quitte le mode vocal", "Sprachmodus beenden", "Esci dalla modalità vocale", "Cierra el modo de voz"]) assert.equal(understand(text), "end", text);
});

it("hears the few words that aren't dictated", () => {
  const said: Record<string, string[]> = {
    line: ["À la ligne", "Neue Zeile", "A capo", "Nueva línea"], scratch: ["Efface ça", "Streich das", "Cancella questo", "Borra eso"], send: ["Envoie", "Senden", "Invia", "Enviar"],
    stop: ["C’est tout.", "Das war’s.", "È tutto.", "Eso es todo."], paragraph: ["Nouveau paragraphe", "Neuer Absatz", "Nuovo paragrafo", "Nuevo párrafo"],
  };
  for (const [what, texts] of Object.entries(said)) for (const text of texts) assert.deepEqual(dictated(text), { do: what }, text);
  for (const [text, words] of [["Objet : Déjeuner vendredi.", "Déjeuner vendredi"], ["Betreff: Mittagessen am Freitag.", "Mittagessen am Freitag"], ["Oggetto: Pranzo venerdì.", "Pranzo venerdì"], ["Asunto: Comida el viernes.", "Comida el viernes"]] as const)
    assert.deepEqual(dictated(text), { do: "subject", words }, text);
  for (const text of ["C’est tout ce que je sais.", "Senden Sie mir bitte die Rechnung.", "Invia i miei saluti ad Ana.", "Eso es todo lo que tengo."]) assert.deepEqual(dictated(text), { do: "write", words: text });
});

it("presses buttons by name", () => {
  for (const [text, what, on] of [
    ["Clique sur Tout marquer", "tout marquer", undefined], ["Active la journée entière", "journee entiere", true], ["Klicke auf Alle markieren", "alle markieren", undefined], ["Schalte Ganztägig ein", "ganztagig", true], ["Schalte Ganztägig aus", "ganztagig", false],
    ["Clicca su Seleziona tutto", "seleziona tutto", undefined], ["Attiva Tutto il giorno", "tutto il giorno", true], ["Pulsa en Seleccionar todo", "seleccionar todo", undefined], ["Desactiva Todo el día", "todo el dia", false],
  ] as const) {
    const found = pressed(text);
    assert.ok(found && found.what.endsWith(what) && !found.exact, `${text}: ${found?.what}`);
    assert.equal(found.on, on, text);
  }
});

it("stops on a stop word alone, and never on a new instruction", () => {
  for (const text of ["Stop !", "Arrête", "Arrête-toi", "Arrête s’il te plaît", "Annule", "Stopp!", "Hör auf", "Abbrechen", "Bitte stopp", "Fermati", "Basta", "Annulla", "¡Para!", "Detente", "Cancela", "Páralo"]) assert.equal(isVoiceStopCommand(text), true, text);
  for (const text of ["Arrête de cliquer sur A1 et choisis la colonne B", "Stopp die Musik und öffne den Kalender", "Ferma il video e apri la posta", "Para el video y abre el correo", "Oui", "Ja", "Sì", "Sí"]) assert.equal(isVoiceStopCommand(text), false, text);
});

it("takes a nod for a nod, and an answer for an answer", () => {
  for (const text of ["d’accord", "alles klar", "ho capito", "de acuerdo"]) assert.equal(saysNothing(text, "Voici ce que dit le message."), true, text);
  for (const text of ["oui", "ja", "sì", "sí"]) assert.equal(saysNothing(text, "On y va ?"), false, text);
});

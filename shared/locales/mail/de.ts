import type { mail as en } from "./en.ts";

export const mail = {
  "mail.send.notSent": "Nicht gesendet",
  "mail.send.notConfirmed": "Nicht bestätigt",
  "mail.send.probablyNot": "Höchstwahrscheinlich nicht gesendet",
  "mail.send.found": "Gesendet. Der Mailserver hat es nicht bestätigt, aber die Nachricht liegt unter „Gesendet“.",

  "mail.send.signIn": "Der Mailserver hat die Anmeldung abgelehnt. Verbinden Sie dieses Konto unter Verbindungen neu.",
  "mail.send.recipients": "Der Mailserver hat keine der Adressen akzeptiert. Prüfen Sie sie auf Tippfehler.",
  "mail.send.sender": "Der Maildienst lässt dieses Konto nicht von dieser Adresse senden.",
  "mail.send.blocked": "Der Maildienst hat diese Nachricht blockiert. Oft liegt es an einem Anhang oder etwas im Text.",
  "mail.send.size": "Die Nachricht ist zu groß für diesen Maildienst. Entfernen Sie eine Datei oder etwas Text.",
  "mail.send.limit": "Dieses Konto hat ein Sendelimit seines Maildienstes erreicht. Warten Sie etwas oder senden Sie an weniger Personen.",
  "mail.send.later": "Der Maildienst kann die Nachricht gerade nicht annehmen. Versuchen Sie es in ein paar Minuten noch einmal.",
  "mail.send.refused": "Der Maildienst hat diese Nachricht abgelehnt.",
  "mail.send.connection": "Der Mailserver war nicht erreichbar. Prüfen Sie die Internetverbindung und versuchen Sie es noch einmal.",
  "mail.send.bridge": "Proton Mail Bridge hat die Nachricht nicht angenommen. Es muss auf diesem Computer laufen und angemeldet sein.",
  "mail.send.interrupted": "Die Verbindung zum Mailserver brach ab, bevor die ganze Nachricht übertragen war.",
  "mail.send.stopped": "{brand} hat vor dem Ende der Übertragung gestoppt, weil die Berechtigungsprüfung fehlschlug. Etwas hat sich evtl. geändert.",
  "mail.send.unconfirmed": "Der Mailserver hatte die ganze Nachricht, bestätigte sie aber nie. Sehen Sie erst unter „Gesendet“ nach.",
  "mail.send.missing": "Der Mailserver hat sie nie bestätigt, und sie liegt nicht unter „Gesendet“.",

  "mail.send.code": "Code des Mailservers: {code}",
  "mail.send.retry": "Erneut versuchen",
  "mail.send.twice": "Falls sie doch rausging, wird sie beim erneuten Versuch doppelt gesendet.",
  "mail.send.keepDraft": "Als Entwurf speichern",
  "mail.send.draftKept": "In Entwürfe gespeichert",
  "mail.send.connections": "Verbindungen öffnen",
  "mail.send.askRetry": "Sende die E-Mail „{subject}“ noch einmal, genau wie sie war.",
  "mail.send.askDraft": "Speichere die E-Mail „{subject}“ mit ihren Dateien als Entwurf.",
  "mail.send.noSubject": "kein Betreff",
} satisfies Record<keyof typeof en, string>;

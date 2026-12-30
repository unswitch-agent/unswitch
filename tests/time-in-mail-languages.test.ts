// Days and times in emails written in French, German, Italian and Spanish.
import assert from "node:assert/strict";
import { it } from "node:test";
import { timeInMail } from "../src/features/pages/timeInMail.ts";

const now = new Date(2026, 2, 2, 9), sent = now; // A Monday.
const found = (text: string) => { const time = timeInMail("", text, sent, now); return time && [time.start.getMonth() + 1, time.start.getDate(), ...(time.whole ? [] : [time.start.getHours(), time.start.getMinutes()])]; };
it("reads a date with a time", () => {
  for (const text of ["On se voit le 24 avril à 15 h 30 ?", "Le 24 avril à 15h30, ça te va ?", "Treffen am 24. April um 15:30 Uhr.", "Am Freitag, 24. April 2026 um 15.30 Uhr", "Ci vediamo il 24 aprile alle 15:30.", "Nos vemos el 24 de abril a las 15:30."])
    assert.deepEqual(found(text), [4, 24, 15, 30], text);
  assert.deepEqual(found("Rendez-vous le 1er avril"), [4, 1]);
});
it("counts tomorrow and weekdays from the day of the email", () => {
  for (const text of ["Demain à 10 h", "Morgen um 10 Uhr", "Domani alle 10:00", "Mañana a las 10:00"]) assert.deepEqual(found(text), [3, 3, 10, 0], text);
  for (const text of ["Vendredi à 10 h", "Freitag um 10 Uhr", "Venerdì alle 10:00", "El viernes a las 10:00"]) assert.deepEqual(found(text), [3, 6, 10, 0], text);
});
it("leaves out what an answer quotes", () => {
  for (const line of ["Le lun. 1 mars 2026, Ana a écrit :", "Am Mo., 1. März 2026 schrieb Ana:", "Il giorno lun 1 mar 2026 Ana ha scritto:", "El lun, 1 mar 2026, Ana escribió:"]) assert.equal(found(`Merci!\n${line}\n24 avril à 15:30`), undefined, line);
});

// Buttons and menu items in French, German, Italian and Spanish that send, delete or shut something down. Apps can use another language than Unswitch.
import assert from "node:assert/strict";
import { it } from "node:test";
import { DELETE_PHRASES } from "../server/desktop/action-phrases.ts";
import { matchBlockedMenuPhrase, matchConsentPhrase, matchDestructivePhrase } from "../server/desktop/guardrails.ts";

const kind = (label: string) => { const phrase = matchDestructivePhrase(label); return phrase === null ? undefined : DELETE_PHRASES.has(phrase) ? "delete" : "send"; };

it("asks before a button that sends or pays", () => {
  for (const label of ["Envoyer", "Payer 49 €", "Passer la commande", "Se déconnecter", "Senden", "Jetzt kaufen", "Zahlungspflichtig bestellen", "Allen antworten", "Invia", "Acquista ora", "Effettua l’ordine", "Rispondi", "Reenviar", "Realizar pedido", "Cerrar sesión", "Tramitar pedido"])
    assert.equal(kind(label), "send", label);
});
it("asks before a button that deletes", () => {
  for (const label of ["Supprimer définitivement", "Vider la corbeille", "Ne pas enregistrer", "Löschen", "Papierkorb leeren", "Nicht sichern", "Elimina", "Svuota il cestino", "Non salvare", "Eliminar cuenta", "Vaciar la papelera", "No guardar"])
    assert.equal(kind(label), "delete", label);
});
it("leaves ordinary buttons alone", () => {
  for (const label of ["Suivant", "Annuler", "Rechercher", "Weiter", "Abbrechen", "Suchen", "Firma", "Avanti", "Annulla", "Cerca", "Ordina per data", "Siguiente", "Cancelar", "Buscar", "Einkaufsliste"]) assert.equal(kind(label), undefined, label);
});
it("knows an answer that agrees to something", () => {
  for (const label of ["Autoriser", "J’accepte", "Erlauben", "Bestätigen", "Consenti", "Accetto", "Permitir", "Aceptar"]) assert.notEqual(matchConsentPhrase(label), null, label);
});
it("never quits, locks or shuts down", () => {
  for (const label of ["Quitter Excel", "Redémarrer…", "Verrouiller l’écran", "Excel beenden", "Herunterfahren …", "Bildschirm sperren", "Esci da Excel", "Riavvia…", "Blocca schermo", "Salir de Excel", "Reiniciar…", "Bloquear pantalla"])
    assert.notEqual(matchBlockedMenuPhrase(label, "AXMenuItem"), null, label);
  for (const label of ["Quitter", "Beenden", "Esci", "Salir", "Forcer à quitter", "Neu starten"]) assert.notEqual(matchBlockedMenuPhrase(label, "AXButton"), null, label);
  // Leaving a call is asked about, and not refused.
  for (const label of ["Quitter la réunion", "Besprechung beenden", "Esci dalla riunione", "Salir de la reunión"]) {
    assert.equal(matchBlockedMenuPhrase(label, "AXButton"), null, label);
    assert.equal(kind(label), "send", label);
  }
});

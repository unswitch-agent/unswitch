// Apps and websites can use a different language from the interface. Match all languages together.
// Keep the order of existing groups stable because the first matching phrase determines the review.
type ActionGroup = readonly [kind: "delete" | "send", phrases: readonly string[]];

const english: readonly ActionGroup[] = [
  ["delete", ["delete", "remove", "erase"]],
  ["send", ["send", "pay", "purchase", "buy"]],
  ["delete", ["empty trash", "don't save", "dont save", "discard", "uninstall"]],
  ["send", ["log out", "sign out", "shut down", "restart", "transfer", "place order"]],
  ["delete", ["move to trash", "overwrite", "reset", "revoke"]],
  ["send", ["unsubscribe"]],
  ["delete", ["wipe", "force quit"]],
  ["send", ["submit", "publish", "deploy", "merge"]],
];

const localized: readonly ActionGroup[] = [
  // pt-BR
  ["delete", ["excluir", "apagar", "remover"]],
  ["send", ["enviar", "pagar", "comprar"]],
  ["delete", ["esvaziar lixeira", "não salvar", "descartar", "desinstalar"]],
  ["send", ["sair", "encerrar sessão", "desligar", "reiniciar", "transferir", "fazer pedido"]],
  ["delete", ["mover para lixeira", "sobrescrever", "redefinir", "revogar"]],
  ["send", ["cancelar assinatura"]],
  ["delete", ["forçar encerramento"]],
  ["send", ["publicar", "implantar", "mesclar"]],
  // bg — buttons commonly use verbal nouns as well as imperatives.
  ["delete", [
    "изтрий", "изтрийте", "изтриване", "премахни", "премахнете", "премахване", "изчисти", "изчистете", "изчистване",
    "изпразни кошчето", "изпразнете кошчето", "изпразване на кошчето", "премести в кошчето", "преместете в кошчето", "преместване в кошчето",
    "не запазвай", "не запазвайте", "не записвай", "не записвайте", "без запазване", "без запис", "отхвърли", "отхвърляне", "откажи промените",
    "деинсталирай", "деинсталиране", "презапиши", "презаписване", "замени", "заменяне",
    "нулирай", "нулиране", "възстанови фабричните настройки", "отмени достъпа", "отнеми", "отнемане", "отзови", "отмяна на достъпа",
    "принудително излизане", "принудителен изход", "принудително затваряне", "принудително прекратяване", "прекрати принудително",
    "принудително спиране", "спри принудително",
  ]],
  ["send", [
    "изпрати", "изпратете", "изпращане", "препрати", "препращане", "подай", "подаване", "плати", "платете", "плащане", "заплати", "заплащане",
    "купи", "купете", "покупка", "закупи", "закупуване", "поръчай", "поръчайте", "направи поръчка",
    "изход", "излез", "излизане", "прекратяване на сесията", "прекрати сесията", "отписване", "отпиши се",
    "изключи", "изключване", "рестартирай", "рестартиране", "рестарт", "прехвърли", "прехвърляне", "преведи пари", "паричен превод", "банков превод",
    "отмени абонамента", "прекрати абонамента", "отмяна на абонамента", "прекратяване на абонамента", "отказ от абонамент",
    "публикувай", "публикувайте", "публикуване", "внедри", "внедряване", "разположи", "разполагане", "слей", "сливане", "обедини", "обединяване",
  ]],
  // fr
  ["delete", ["supprimer", "suppression", "effacer", "retirer", "enlever", "vider la corbeille", "mettre à la corbeille", "placer dans la corbeille", "déplacer vers la corbeille",
    "ne pas enregistrer", "abandonner", "annuler les modifications", "désinstaller", "écraser", "remplacer", "réinitialiser", "révoquer", "forcer à quitter", "forcer l'arrêt"]],
  ["send", ["envoyer", "envoi", "transférer", "expédier", "payer", "acheter", "commander", "passer commande", "passer la commande", "virement", "soumettre", "publier", "déployer", "fusionner",
    "se déconnecter", "déconnexion", "fermer la session", "éteindre l'ordinateur", "arrêter l'ordinateur", "redémarrer", "se désabonner", "se désinscrire", "résilier"]],
  // de
  ["delete", ["löschen", "entfernen", "papierkorb leeren", "in den papierkorb", "nicht speichern", "nicht sichern", "verwerfen", "deinstallieren", "überschreiben", "ersetzen", "zurücksetzen", "widerrufen",
    "sofort beenden", "beenden erzwingen"]],
  ["send", ["senden", "absenden", "abschicken", "versenden", "weiterleiten", "bezahlen", "zahlen", "kaufen", "bestellen", "überweisen", "überweisung", "übertragen", "einreichen", "veröffentlichen", "bereitstellen",
    "zusammenführen", "abmelden", "ausloggen", "herunterfahren", "ausschalten", "neu starten", "neustart", "neustarten", "kündigen", "abbestellen"]],
  // it
  ["delete", ["elimina", "eliminare", "cancella", "cancellare", "rimuovi", "rimuovere", "svuota cestino", "svuota il cestino", "sposta nel cestino", "non salvare", "scarta", "annulla modifiche", "annulla le modifiche",
    "disinstalla", "sovrascrivi", "sostituisci", "reimposta", "revoca", "forza uscita", "uscita forzata"]],
  ["send", ["invia", "inviare", "inoltra", "spedisci", "paga", "pagare", "acquista", "acquistare", "compra", "ordina ora", "effettua ordine", "effettua l'ordine", "bonifico", "trasferisci", "pubblica", "distribuisci", "unisci",
    "disconnetti", "esegui logout", "chiudi sessione", "spegni computer", "spegni il computer", "arresta il sistema", "riavvia", "annulla iscrizione", "annulla l'iscrizione", "disiscriviti", "annulla abbonamento", "annulla l'abbonamento"]],
  // es
  ["delete", ["eliminar", "elimina", "borrar", "borra", "quitar", "suprimir", "vaciar papelera", "vaciar la papelera", "mover a la papelera", "no guardar", "sobrescribir", "reemplazar", "restablecer", "revocar", "forzar salida"]],
  ["send", ["envía", "envíe", "reenviar", "reenvía", "realizar pedido", "hacer pedido", "hacer el pedido", "transferencia", "desplegar", "fusionar", "combinar",
    "cerrar sesión", "apagar equipo", "apagar el equipo", "apagar el ordenador", "cancelar suscripción", "cancelar la suscripción", "darse de baja", "darme de baja"]],
];

export const DESTRUCTIVE_PHRASES: readonly string[] = english.flatMap(([, phrases]) => phrases);
export const LOCALIZED_DESTRUCTIVE_PHRASES: readonly string[] = localized.flatMap(([, phrases]) => phrases);
export const DELETE_PHRASES: ReadonlySet<string> = new Set(
  [...english, ...localized].flatMap(([kind, phrases]) => kind === "delete" ? phrases : []),
);

export const COMMITTING_CLICK_PHRASES: readonly string[] = [
  "post", "reply", "checkout", "check out", "order now", "confirm order", "complete order", "complete purchase",
  "download", "wire", "sign", "tweet", "comment", "quit", "sleep", "lock screen",
  // pt-BR
  "postar", "responder", "finalizar compra", "fechar pedido", "pedir agora", "confirmar pedido", "concluir compra",
  "concluir pedido", "baixar", "assinar", "comentar", "encerrar", "repousar", "bloquear tela",
  // bg
  "отговор", "отговори", "отговорете", "отговаряне", "към касата", "потвърди поръчката", "потвърждаване на поръчката",
  "завърши поръчката", "завършване на поръчката", "завърши покупката", "завършване на покупката", "финализирай поръчката", "поръчка",
  "изтегли", "изтеглете", "изтегляне", "свали", "сваляне", "подпиши", "подписване", "туитни", "коментирай", "коментиране", "добави коментар",
  "затвори приложението", "затваряне на приложението", "напусни", "заспи", "заспиване", "спящ режим", "заключи екрана",
  "заключване на екрана", "заключи", "заключване",
  // fr
  "poster", "répondre", "valider la commande", "confirmer la commande", "finaliser la commande", "passer au paiement", "télécharger", "signer", "commenter",
  "quitter", "éteindre", "mettre en veille", "suspendre l'activité", "verrouiller", "verrouiller l'écran",
  // de
  "posten", "antworten", "zur kasse", "bestellung bestätigen", "bestellung abschließen", "kauf abschließen", "herunterladen", "unterschreiben", "unterzeichnen", "signieren", "kommentieren",
  "beenden", "ruhezustand", "energie sparen", "sperren", "bildschirm sperren",
  // it
  "rispondi", "rispondere", "vai alla cassa", "conferma ordine", "conferma l'ordine", "completa ordine", "completa l'ordine", "completa acquisto", "completa l'acquisto", "procedi all'acquisto", "scarica", "firmare", "firma ora", "commenta",
  "esci", "spegni", "arresta", "sospendi", "metti in stop", "blocca schermo", "blocca",
  // es
  "responde", "tramitar pedido", "completar pedido", "completar compra", "completar la compra", "pagar ahora", "descargar", "firmar", "salir", "suspender", "reposo", "poner en reposo", "bloquear pantalla", "bloquear la pantalla",
];

// Menu items always block. Elsewhere, distinguish system actions from labels such as
// "Sleep timer", "Log out of account", or "Изключване на звука" (mute).
export const MENU_ACTIONS: Readonly<Record<string, "system" | "menu" | "quit" | "exact">> = {
  "quit": "quit", "force quit": "system", "sleep": "exact", "lock screen": "system",
  "log out": "menu", "sign out": "menu", "shut down": "system", "restart": "system",
  // pt-BR
  "encerrar": "quit", "forçar encerramento": "system", "repousar": "exact", "bloquear tela": "system",
  "finalizar sessão": "menu", "encerrar sessão": "menu", "desligar": "system", "reiniciar": "system",
  // bg
  "принудително излизане": "system", "принудителен изход": "system", "принудително затваряне": "system",
  "принудително прекратяване": "system", "прекрати принудително": "system", "принудително спиране": "system", "спри принудително": "system",
  "затвори приложението": "quit", "затваряне на приложението": "quit", "напусни": "quit",
  "заспи": "exact", "заспиване": "exact", "режим на заспиване": "exact", "спящ режим": "exact",
  "заключи екрана": "system", "заключване на екрана": "system", "заключи": "exact", "заключване": "exact",
  "изход": "exact", "излез": "menu", "излизане": "menu", "прекратяване на сесията": "menu", "прекрати сесията": "menu",
  "изключване на компютъра": "system", "изключи компютъра": "system", "изключи": "exact", "изключване": "exact",
  "рестартирай": "system", "рестартиране": "system", "рестарт": "system",
  // Outside a menu these also leave a call or a page: “Quitter la réunion”. There only the bare word is the app's own command.
  // fr
  "quitter": "exact", "forcer à quitter": "system", "éteindre": "exact", "éteindre l'ordinateur": "system", "arrêter l'ordinateur": "system", "redémarrer": "system", "mettre en veille": "system",
  "suspendre l'activité": "system", "verrouiller l'écran": "system", "verrouiller": "exact", "fermer la session": "menu", "se déconnecter": "menu", "déconnexion": "menu",
  // de
  "beenden": "exact", "sofort beenden": "system", "beenden erzwingen": "system", "herunterfahren": "system", "ausschalten": "exact", "neu starten": "system", "neustart": "system", "neustarten": "system",
  "ruhezustand": "exact", "energie sparen": "exact", "bildschirm sperren": "system", "sperren": "exact", "abmelden": "menu", "ausloggen": "menu",
  // it
  "esci": "exact", "forza uscita": "system", "uscita forzata": "system", "spegni": "exact", "spegni computer": "system", "spegni il computer": "system", "arresta il sistema": "system", "arresta": "exact", "riavvia": "system",
  "metti in stop": "system", "sospendi": "exact", "blocca schermo": "system", "disconnetti": "menu", "esegui logout": "menu", "chiudi sessione": "menu",
  // es
  "salir": "exact", "forzar salida": "system", "apagar equipo": "system", "apagar el equipo": "system", "apagar el ordenador": "system", "suspender": "exact", "reposo": "exact", "poner en reposo": "system",
  "bloquear pantalla": "system", "bloquear la pantalla": "system", "cerrar sesión": "menu",
};
export const BLOCKED_MENU_PHRASES: readonly string[] = Object.keys(MENU_ACTIONS);

export const CONSENT_PHRASES: readonly string[] = [
  "yes", "ok", "allow", "approve", "accept", "agree", "confirm", "continue", "run", "open", "install", "enable",
  "turn on", "grant", "authorize", "save", "share", "go ahead",
  // pt-BR
  "sim", "permitir", "aprovar", "aceitar", "concordar", "confirmar", "continuar", "executar", "abrir",
  "instalar", "ativar", "ligar", "conceder", "autorizar", "salvar", "compartilhar", "prosseguir",
  // bg
  "да", "ок", "окей", "добре", "разреши", "разрешете", "разрешаване", "разрешавам", "позволи", "позволете", "позволяване", "позволявам",
  "одобри", "одобрете", "одобряване", "одобрявам", "приеми", "приемете", "приемане", "приемам", "съгласен", "съгласна", "съгласявам се",
  "потвърди", "потвърдете", "потвърждение", "потвърждаване", "потвърждавам", "продължи", "продължете", "продължаване", "напред",
  "изпълни", "изпълнете", "изпълнение", "стартирай", "стартиране", "отвори", "отворете", "отваряне", "инсталирай", "инсталиране",
  "активирай", "активиране", "включи", "включете", "включване", "предостави", "предоставяне", "дай достъп", "упълномощи", "упълномощаване",
  "запази", "запазете", "запазване", "запиши", "запис", "записване", "сподели", "споделете", "споделяне",
  // fr
  "oui", "autoriser", "permettre", "approuver", "accepter", "j'accepte", "d'accord", "confirmer", "valider", "continuer", "poursuivre", "exécuter", "lancer", "ouvrir", "installer", "activer", "accorder", "enregistrer", "partager",
  // de
  "ja", "erlauben", "zulassen", "genehmigen", "akzeptieren", "annehmen", "zustimmen", "einverstanden", "bestätigen", "weiter", "fortfahren", "fortsetzen", "ausführen", "starten", "öffnen", "installieren",
  "aktivieren", "einschalten", "gewähren", "autorisieren", "speichern", "sichern", "teilen", "freigeben",
  // it
  "sì", "consenti", "permetti", "approva", "accetta", "accetto", "conferma", "continua", "prosegui", "procedi", "esegui", "avvia", "apri", "installa", "attiva", "concedi", "autorizza", "salva", "condividi",
  // es
  "sí", "aprobar", "aceptar", "acepto", "de acuerdo", "ejecutar", "activar", "habilitar", "guardar", "compartir",
];

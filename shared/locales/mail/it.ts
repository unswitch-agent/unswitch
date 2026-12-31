import type { mail as en } from "./en.ts";

export const mail = {
  "mail.send.notSent": "Non inviato",
  "mail.send.notConfirmed": "Non confermato",
  "mail.send.probablyNot": "Molto probabilmente non inviato",
  "mail.send.found": "Inviato. Il server di posta non l’ha confermato, ma il messaggio è nella posta inviata.",

  "mail.send.signIn": "Il server di posta ha rifiutato l’accesso. Ricollega questo account in Connessioni.",
  "mail.send.recipients": "Il server di posta non ha accettato nessuno degli indirizzi. Controlla che non ci siano errori di battitura.",
  "mail.send.sender": "Il servizio di posta non consente a questo account di inviare da questo indirizzo.",
  "mail.send.blocked": "Il servizio di posta ha bloccato questo messaggio. Spesso la causa è un file allegato o qualcosa nel testo.",
  "mail.send.size": "Il messaggio è troppo grande per questo servizio di posta. Togli un file o un po’ di testo.",
  "mail.send.limit": "Questo account ha raggiunto un limite di invio del suo servizio di posta. Aspetta un po’ o invia a meno persone.",
  "mail.send.later": "Il servizio di posta non può accettarlo in questo momento. Riprova tra qualche minuto.",
  "mail.send.refused": "Il servizio di posta ha rifiutato questo messaggio.",
  "mail.send.connection": "Impossibile raggiungere il server di posta. Controlla la connessione a internet e riprova.",
  "mail.send.bridge": "Proton Mail Bridge non ha preso il messaggio. Controlla che sia aperto e con accesso effettuato su questo computer.",
  "mail.send.interrupted": "La connessione al server di posta si è interrotta prima che il messaggio fosse trasmesso per intero.",
  "mail.send.stopped": "{brand} si è fermato prima di completare l’invio perché il controllo dei permessi non è riuscito. Forse qualcosa è cambiato.",
  "mail.send.unconfirmed": "Il server di posta aveva tutto il messaggio ma non l’ha mai confermato. Guarda nella posta inviata prima di riprovare.",
  "mail.send.missing": "Il server di posta non l’ha mai confermato e non è nella posta inviata.",

  "mail.send.code": "Codice del server di posta: {code}",
  "mail.send.retry": "Riprova",
  "mail.send.twice": "Se invece è partito, riprovando lo invii due volte.",
  "mail.send.keepDraft": "Salva come bozza",
  "mail.send.draftKept": "Salvato nelle bozze",
  "mail.send.connections": "Apri Connessioni",
  "mail.send.askRetry": "Invia di nuovo l’email “{subject}”, esattamente com’era.",
  "mail.send.askDraft": "Salva l’email “{subject}” come bozza, con i suoi file.",
  "mail.send.noSubject": "nessun oggetto",
} satisfies Record<keyof typeof en, string>;

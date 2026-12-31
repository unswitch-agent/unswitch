import type { mail as en } from "./en.ts";

export const mail = {
  "mail.send.notSent": "Non envoyé",
  "mail.send.notConfirmed": "Non confirmé",
  "mail.send.probablyNot": "Très probablement non envoyé",
  "mail.send.found": "Envoyé. Le serveur de messagerie ne l’a pas confirmé, mais le message est dans Messages envoyés.",

  "mail.send.signIn": "Le serveur de messagerie a refusé la connexion. Reconnectez ce compte dans Connexions.",
  "mail.send.recipients": "Le serveur de messagerie n’a accepté aucune des adresses. Vérifiez les fautes de frappe.",
  "mail.send.sender": "Le service de messagerie n’autorise pas ce compte à envoyer depuis cette adresse.",
  "mail.send.blocked": "Le service de messagerie a bloqué ce message. C’est souvent à cause d’un fichier joint ou d’un passage du texte.",
  "mail.send.size": "Le message est trop volumineux pour ce service de messagerie. Retirez un fichier ou du texte.",
  "mail.send.limit": "Ce compte a atteint une limite d’envoi de son service de messagerie. Patientez, ou réduisez le nombre de destinataires.",
  "mail.send.later": "Le service de messagerie ne peut pas le prendre en charge pour l’instant. Réessayez dans quelques minutes.",
  "mail.send.refused": "Le service de messagerie a refusé ce message.",
  "mail.send.connection": "Impossible de joindre le serveur de messagerie. Vérifiez la connexion internet et réessayez.",
  "mail.send.bridge": "Proton Mail Bridge n’a pas pris le message. Vérifiez qu’il est lancé et connecté sur cet ordinateur.",
  "mail.send.interrupted": "La connexion au serveur de messagerie s’est interrompue avant la fin de la transmission du message.",
  "mail.send.stopped": "{brand} s’est arrêté avant la fin de l’envoi : la vérification des autorisations a échoué. Quelque chose a peut-être changé.",
  "mail.send.unconfirmed": "Le serveur a reçu tout le message mais ne l’a jamais confirmé. Regardez dans Messages envoyés avant de réessayer.",
  "mail.send.missing": "Le serveur de messagerie ne l’a jamais confirmé et il n’est pas dans Messages envoyés.",

  "mail.send.code": "Code du serveur de messagerie : {code}",
  "mail.send.retry": "Réessayer",
  "mail.send.twice": "S’il est bien parti, réessayer l’enverra deux fois.",
  "mail.send.keepDraft": "Enregistrer comme brouillon",
  "mail.send.draftKept": "Enregistré dans Brouillons",
  "mail.send.connections": "Ouvrir Connexions",
  "mail.send.askRetry": "Renvoyer l’e-mail « {subject} » exactement tel qu’il était.",
  "mail.send.askDraft": "Enregistrer l’e-mail « {subject} » comme brouillon, avec ses fichiers.",
  "mail.send.noSubject": "sans objet",
} satisfies Record<keyof typeof en, string>;

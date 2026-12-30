import type { mail as en } from "./en.ts";

export const mail = {
  "mail.send.notSent": "No enviado",
  "mail.send.notConfirmed": "Sin confirmar",
  "mail.send.probablyNot": "Lo más probable es que no se enviara",
  "mail.send.found": "Enviado. El servidor de correo no lo confirmó, pero el mensaje está en Enviados.",

  "mail.send.signIn": "El servidor de correo rechazó el inicio de sesión. Vuelve a conectar esta cuenta en Conexiones.",
  "mail.send.recipients": "El servidor de correo no aceptó ninguna de las direcciones. Revisa si hay errores al escribirlas.",
  "mail.send.sender": "El servicio de correo no permite que esta cuenta envíe desde esta dirección.",
  "mail.send.blocked": "El servicio de correo bloqueó este mensaje. A menudo se debe a un archivo adjunto o a algo del texto.",
  "mail.send.size": "El mensaje es demasiado grande para este servicio de correo. Quita un archivo o parte del texto.",
  "mail.send.limit": "Esta cuenta alcanzó un límite de envío de su servicio de correo. Espera un rato o envíalo a menos personas.",
  "mail.send.later": "El servicio de correo no puede aceptarlo ahora. Inténtalo de nuevo en unos minutos.",
  "mail.send.refused": "El servicio de correo rechazó este mensaje.",
  "mail.send.connection": "No se pudo contactar con el servidor de correo. Revisa la conexión a internet e inténtalo de nuevo.",
  "mail.send.bridge": "Proton Mail Bridge no aceptó el mensaje. Comprueba que esté abierto y con la sesión iniciada en este equipo.",
  "mail.send.interrupted": "La conexión con el servidor de correo se cortó antes de transmitir el mensaje completo.",
  "mail.send.stopped": "{brand} se detuvo antes de completar el envío porque falló la comprobación de permisos. Puede que algo haya cambiado.",
  "mail.send.unconfirmed": "El servidor recibió todo el mensaje, pero nunca lo confirmó. Mira en Enviados antes de volver a intentarlo.",
  "mail.send.missing": "El servidor de correo nunca lo confirmó y no está en Enviados.",

  "mail.send.code": "Código del servidor de correo: {code}",
  "mail.send.retry": "Reintentar",
  "mail.send.twice": "Si llegó a salir, al reintentar se enviará dos veces.",
  "mail.send.keepDraft": "Guardar como borrador",
  "mail.send.draftKept": "Guardado en Borradores",
  "mail.send.connections": "Abrir Conexiones",
  "mail.send.askRetry": "Envía otra vez el correo «{subject}», exactamente como estaba.",
  "mail.send.askDraft": "Guarda el correo «{subject}» como borrador, con sus archivos.",
  "mail.send.noSubject": "sin asunto",
} satisfies Record<keyof typeof en, string>;

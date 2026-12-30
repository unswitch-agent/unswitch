// Phase 3 A5: Dedicated Slack owner-only DM channel pilot types.
// Completely separate from the existing Composio Slack connector.

import type { Locale } from "./brand.ts";

export const SLACK_NOTICE_TEXT = {
  en: {
    review: "One task needs your review inside Unswitch.",
    error: "Unswitch could not complete that request. Check Today.",
    new: "Started a fresh restricted conversation.",
    expired: "That message arrived too late and was skipped.",
  },
  "pt-BR": {
    review: "Uma tarefa precisa da sua revisão no Unswitch.",
    error: "O Unswitch não concluiu o pedido. Verifique Hoje.",
    new: "Nova conversa restrita iniciada.",
    expired: "Essa mensagem expirou e foi ignorada.",
  },
  bg: {
    review: "Една задача изисква вашия преглед в Unswitch.",
    error: "Unswitch не успя да завърши заявката. Проверете Днес.",
    new: "Започнат е нов ограничен разговор.",
    expired: "Това съобщение изтече и беше пропуснато.",
  },
  fr: {
    review: "Une tâche attend votre vérification dans Unswitch.",
    error: "Unswitch n’a pas pu terminer cette demande. Consultez Aujourd’hui.",
    new: "Nouvelle conversation restreinte démarrée.",
    expired: "Ce message est arrivé trop tard et a été ignoré.",
  },
  de: {
    review: "Eine Aufgabe wartet in Unswitch auf Ihre Prüfung.",
    error: "Unswitch konnte die Anfrage nicht abschließen. Sehen Sie unter Heute nach.",
    new: "Ein neuer eingeschränkter Chat wurde gestartet.",
    expired: "Diese Nachricht kam zu spät an und wurde übersprungen.",
  },
  it: {
    review: "Un’attività attende la tua verifica in Unswitch.",
    error: "Unswitch non ha potuto completare la richiesta. Controlla Oggi.",
    new: "Avviata una nuova conversazione con limiti.",
    expired: "Il messaggio è arrivato troppo tardi ed è stato ignorato.",
  },
  es: {
    review: "Una tarea necesita tu revisión en Unswitch.",
    error: "Unswitch no pudo completar la petición. Consulta Hoy.",
    new: "Se inició una conversación nueva con restricciones.",
    expired: "El mensaje llegó demasiado tarde y se omitió.",
  },
} as const satisfies Record<Locale, Record<"review" | "error" | "new" | "expired", string>>;

export type SlackNoticeKind = keyof (typeof SLACK_NOTICE_TEXT)["en"];

export interface SlackChannelAccount {
  workspaceId: string;
  workspaceName: string;
  botUserId: string;
  ownerUserId: string;
  dmChannelId: string;
}

export interface SlackChannelStatus {
  connected: boolean;
  account?: SlackChannelAccount;
  problem?: "socket" | "auth" | "delivery";
}

export interface SlackInboundPrompt {
  eventId: string;
  text: string;
  ts: string;
  ticket: string;
}

export interface SlackChannelBatch {
  prompts: SlackInboundPrompt[];
  problem?: "socket" | "auth" | "delivery";
}

export function isValidSlackBotToken(raw: unknown): raw is string {
  return typeof raw === "string" && /^xoxb-[A-Za-z0-9-]{20,256}$/.test(raw.trim());
}

export function isValidSlackAppToken(raw: unknown): raw is string {
  return typeof raw === "string" && /^xapp-[A-Za-z0-9-]{20,256}$/.test(raw.trim());
}

export function isValidSlackId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[A-Z][A-Z0-9]{6,24}$/.test(raw.trim());
}

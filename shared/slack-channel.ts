// Phase 3 A5: Dedicated Slack owner-only DM channel pilot types.
// Completely separate from the existing Composio Slack connector.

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
} as const;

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

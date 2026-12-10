// Each listed permission is a specific, versioned promise. New effects start with no grants.
import { normalizeRecipientEmail, parseSafeRecipients } from "./mail-address.ts";
import type { ActionKind, AppId } from "./types/policy-primitives.ts";

const mail = ["gmail", "outlook", "icloud-mail", "yahoo-mail", "proton-mail"] as const;
const directMail = ["icloud-mail", "yahoo-mail", "proton-mail"] as const;
const calendars = ["google-calendar", "icloud-calendar"] as const;
interface Change {
  apps: readonly AppId[];
  kind: ActionKind;
  targeted: boolean;
  /** True when the permission must always name a specific target (never whole-account `target: null`). */
  targetRequired?: true;
  publishes?: true;
  en: string;
  pt: string;
}

export const sensitiveChanges = {
  calendarPublish: { publishes: true, apps: calendars, kind: "share", targeted: true, en: "Create events visible to the calendar’s readers, potentially including the public", pt: "Criar eventos visíveis aos leitores da agenda, possivelmente ao público" },
  calendarPublic: { publishes: true, apps: ["google-calendar"], kind: "share", targeted: true, en: "Publish full event details, including to people who normally see only availability", pt: "Publicar detalhes do evento, inclusive para quem normalmente vê apenas a disponibilidade" },
  calendarInvite: { publishes: true, apps: calendars, kind: "invite", targeted: true, en: "Invite the listed guests, who may see the guest list and invite others", pt: "Convidar as pessoas indicadas, que podem ver a lista de convidados e convidar outras pessoas" },
  calendarPresence: { publishes: true, apps: ["google-calendar"], kind: "write", targeted: true, en: "Set Google Chat availability during focus time", pt: "Alterar a disponibilidade no Google Chat durante o tempo de concentração" },
  calendarGuestEdit: { publishes: true, apps: ["google-calendar"], kind: "share", targeted: true, en: "Give invited guests permission to edit the event", pt: "Permitir que convidados editem o evento" },
  calendarUpdate: { publishes: true, apps: ["icloud-calendar"], kind: "write", targeted: true, en: "Edit an event or recurring series and notify its guests or organizer", pt: "Editar um evento ou série recorrente e notificar os convidados ou o organizador" },
  calendarDelete: { publishes: true, apps: ["icloud-calendar"], kind: "delete", targeted: true, en: "Delete an event or recurring series and notify its guests or organizer", pt: "Excluir um evento ou série recorrente e notificar os convidados ou o organizador" },
  sendMail: { publishes: true, apps: mail, kind: "send", targeted: true, targetRequired: true, en: "Send emails and chat attachments", pt: "Enviar e-mails e anexos da conversa" },
  draft: { apps: ["gmail", "outlook"], kind: "write", targeted: false, en: "Create and edit mail drafts, including their recipients and contents", pt: "Criar e editar rascunhos, inclusive destinatários e conteúdo" },
  folderDraft: { publishes: true, apps: directMail, kind: "write", targeted: true, en: "Save drafts where people with folder access can read them", pt: "Salvar rascunhos que os leitores da pasta podem ler" },
  moveMail: { publishes: true, apps: directMail, kind: "share", targeted: true, en: "Move messages where people with folder access can read them", pt: "Mover mensagens que os leitores da pasta podem ler" },
  junkMail: { publishes: true, apps: directMail, kind: "delete", targeted: true, en: "Move messages into a Junk or Spam folder visible to its readers", pt: "Mover mensagens para uma pasta de spam visível aos seus leitores" },
  trashMail: { publishes: true, apps: directMail, kind: "delete", targeted: true, en: "Move messages to Trash, where folder readers can see them", pt: "Mover mensagens para a lixeira, onde os leitores da pasta podem vê-las" },
  deleteMail: { apps: mail, kind: "delete", targeted: false, en: "Delete messages, drafts or entire threads, including permanent deletion", pt: "Excluir mensagens, rascunhos ou conversas inteiras, inclusive permanentemente" },
  labelFilter: { apps: ["gmail"], kind: "write", targeted: false, en: "Create lasting filters that star matching mail", pt: "Criar filtros permanentes que marcam mensagens correspondentes com estrela" },
  shareRead: { publishes: true, apps: ["google-drive", "onedrive"], kind: "share", targeted: true, en: "Give any specified recipients read access to a file or folder, including its contents", pt: "Conceder a quaisquer destinatários indicados acesso de leitura a um arquivo ou pasta, incluindo o conteúdo" },
  shareEdit: { publishes: true, apps: ["google-drive", "onedrive"], kind: "share", targeted: true, en: "Give any specified recipients edit access to a file or folder, including its contents", pt: "Conceder a quaisquer destinatários indicados acesso de edição a um arquivo ou pasta, incluindo o conteúdo" },
  orgViewLink: { publishes: true, apps: ["onedrive"], kind: "share", targeted: true, en: "Let anyone in the organization with the link view the file or folder and its contents", pt: "Permitir que qualquer pessoa da organização com o link veja o arquivo ou pasta e seu conteúdo" },
  orgEditLink: { publishes: true, apps: ["onedrive"], kind: "share", targeted: true, en: "Let anyone in the organization with the link edit the file or folder and its contents", pt: "Permitir que qualquer pessoa da organização com o link edite o arquivo ou pasta e seu conteúdo" },
  publicViewLink: { publishes: true, apps: ["onedrive"], kind: "share", targeted: true, en: "Let anyone with the link view the file or folder and its contents without signing in", pt: "Permitir que qualquer pessoa com o link veja o arquivo ou pasta e seu conteúdo sem fazer login" },
  publicEditLink: { publishes: true, apps: ["onedrive"], kind: "share", targeted: true, en: "Let anyone with the link edit the file or folder and its contents without signing in", pt: "Permitir que qualquer pessoa com o link edite o arquivo ou pasta e seu conteúdo sem fazer login" },
  removeContent: { apps: ["google-docs", "google-slides"], kind: "delete", targeted: true, en: "Remove content from a document or presentation", pt: "Remover conteúdo de um documento ou apresentação" },
  restorePage: { publishes: true, apps: ["notion"], kind: "share", targeted: true, en: "Restore a page where people with access may see it again", pt: "Restaurar uma página para que as pessoas com acesso possam vê-la novamente" },
  archivePage: { apps: ["notion"], kind: "delete", targeted: true, en: "Archive a page or remove a database row", pt: "Arquivar uma página ou remover uma linha de banco de dados" },
} as const satisfies Record<string, Change>;

export type SensitiveChange = keyof typeof sensitiveChanges;
export interface SensitiveScope {
  effect: SensitiveChange;
  target: string | null;
  /** Optional trusted server-authored label safe to read aloud in voice mode (never raw model-supplied IDs, `F261`). */
  spokenTarget?: string | null;
}
export function supportedChanges(app: AppId): SensitiveChange[] {
  return (Object.keys(sensitiveChanges) as SensitiveChange[]).filter(key => (sensitiveChanges[key].apps as readonly AppId[]).includes(app));
}
export function supportsWholeAccount(effect: SensitiveChange): boolean {
  return !("targetRequired" in sensitiveChanges[effect] && sensitiveChanges[effect].targetRequired);
}
export function validSensitiveScope(app: AppId, scope: unknown): scope is SensitiveScope {
  if (!scope || typeof scope !== "object" || !("effect" in scope) || typeof scope.effect !== "string" ||
      !Object.hasOwn(sensitiveChanges, scope.effect) || !("target" in scope)) return false;
  const effect = scope.effect as SensitiveChange;
  if (!supportedChanges(app).includes(effect)) return false;
  if (scope.target === null) return supportsWholeAccount(effect);
  if (!sensitiveChanges[effect].targeted || typeof scope.target !== "string" ||
      scope.target.length > 2048 || !scope.target.trim() || /[\p{Cc}\p{Cf}]/u.test(scope.target)) return false;
  if (effect === "sendMail") return normalizeRecipientEmail(scope.target) === scope.target;
  return true;
}
/** Resolves normalized per-recipient `sendMail` scopes across To/CC/BCC fields. Returns [] if any recipient is missing or invalid. */
export function recipientSendScopes(fields: readonly unknown[]): SensitiveScope[] {
  const recipients = new Set<string>();
  try {
    for (const raw of fields) {
      if (raw === undefined || raw === null || raw === "") continue;
      for (const mailbox of parseSafeRecipients(raw, "recipients", false)) {
        const normalized = normalizeRecipientEmail(mailbox.address);
        if (!normalized) return [];
        recipients.add(normalized);
        if (recipients.size > 100) return [];
      }
    }
  } catch {
    return [];
  }
  if (!recipients.size) return [];
  return [...recipients].sort().map(target => ({ effect: "sendMail" as const, target }));
}
export function sensitiveLabel(scope: SensitiveScope, locale: string) {
  const text = sensitiveChanges[scope.effect][locale === "pt-BR" ? "pt" : "en"];
  return scope.target === null ? text : text + " · " + scope.target;
}

export function publishesSensitiveChange(scopes: readonly SensitiveScope[] | undefined) {
  return scopes?.some(scope => "publishes" in sensitiveChanges[scope.effect]) === true;
}

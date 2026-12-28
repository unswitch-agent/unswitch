import { AppIcon } from "@/design/icons";
import { Button } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { canKeepDraft, canRetry, sendReasonKey, sendStatusKey, surelyUnsent } from "@shared/mail-send";
import type { UnsentPart } from "@shared/types";
import { useState } from "react";
import { ErrorNavButton } from "./Parts";

/**
 * Why an email did not go out, and what can be done about it. A button says it for the person, in the chat, so the message
 * comes back on its review card before anything leaves. Once the chat has gone on, only the reason stays.
 */
export function UnsentCard({ part, chatId, messageId }: { part: UnsentPart; chatId: string; messageId: string }) {
  const t = useT();
  const open = useApp(s => s.messages[chatId]?.at(-1)?.id === messageId && !s.chats.find(c => c.id === chatId)?.running);
  const [busy, setBusy] = useState(false);
  const { app, account, problem, code } = part, subject = part.subject || t("mail.send.noSubject");
  const again = canRetry(problem), draft = canKeepDraft(problem), title = t(sendStatusKey(problem));

  const say = async (text: string) => {
    setBusy(true);
    await useApp.getState().send(chatId, text);
    setBusy(false);
  };

  return (
    <section aria-label={title} className="my-2 flex animate-rise items-start gap-3 rounded-2xl bg-surface p-4 text-left">
      <AppIcon app={app} />
      <div className="min-w-0 flex-1">
        <h3 className="font-medium text-ink">{title}</h3>
        <p className="mt-0.5 text-[0.875rem] text-ink-3 [overflow-wrap:anywhere]"><bdi>{subject}</bdi>{account && <>&nbsp;· <bdi>{account}</bdi></>}</p>
        <p className="mt-2 text-[0.9375rem] text-ink-2 [overflow-wrap:anywhere]">{t(sendReasonKey(app, problem))}</p>
        {open && again && !surelyUnsent(problem) && <p className="mt-1 text-[0.9375rem] text-ink-2">{t("mail.send.twice")}</p>}
        {code && <p className="mt-1 text-xs text-ink-3">{t("mail.send.code", { code })}</p>}
        {open && (
          <div className="mt-3 flex flex-wrap gap-2">
            {again && <Button variant="primary" disabled={busy} onClick={() => void say(t("mail.send.askRetry", { subject }))}>{t("mail.send.retry")}</Button>}
            {draft && <Button variant={again ? "secondary" : "primary"} disabled={busy} onClick={() => void say(t("mail.send.askDraft", { subject }))}>{t("mail.send.keepDraft")}</Button>}
            {!draft && <ErrorNavButton variant="primary" to={`/connections?details=${encodeURIComponent(app)}`} label={t("mail.send.connections")} />}
          </div>
        )}
      </div>
    </section>
  );
}

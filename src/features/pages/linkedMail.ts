// From a task or an event back to the email it was made from. The Inbox page opens with that message, wherever it is now.
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { create } from "zustand";
import type { MailFound } from "@shared/pages";
import { registerLogoutCleanup, sameSession, useApp } from "@/lib/store";
import type { SetFocus } from "./focus";
import { pageApi } from "./pageApi";
import { usePageT } from "./usePageT";

interface Asked { found: MailFound[]; id: string; subject: string }
/** On its way from one page to the other. The Inbox page may be open beside this one already, so `turn` tells it to look. */
const useAsked = create<{ turn: number; mail?: Asked }>(() => ({ turn: 0 }));
registerLogoutCleanup(() => useAsked.setState({ mail: undefined }));
export const useAskedTurn = () => useAsked(s => s.turn);

export function useOpenMail(onOpen: () => void) {
  const t = usePageT(), navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const open = async (messageId: string) => {
    setBusy(true);
    const here = sameSession();
    const { found } = await pageApi.linked(messageId).catch(() => ({ found: [] }));
    if (!here()) return;
    setBusy(false);
    const [message] = found.flatMap(account => account.messages);
    if (!message) return useApp.getState().toast(t("mail.linkGone"), "bad");
    useAsked.setState(s => ({ turn: s.turn + 1, mail: { found, id: message.id, subject: message.subject } }));
    onOpen();
    navigate("/inbox");
  };
  return { busy, open };
}

/** The message the Inbox page was opened for, shown as the result of a search for its subject. It is asked for once. */
export function useAskedMail(name: (subject: string) => string, onFocus: SetFocus): Asked | undefined {
  const [mail] = useState(() => {
    const { mail: asked } = useAsked.getState();
    return asked && { ...asked, name: name(asked.subject) };
  });
  useEffect(() => {
    if (!mail) return;
    useAsked.setState({ mail: undefined });
    onFocus({ picked: mail.id, folder: { name: mail.name, messages: mail.found.flatMap(account => account.messages) } });
  }, [mail, onFocus]);
  return mail;
}

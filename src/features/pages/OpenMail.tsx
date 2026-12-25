import { Mail } from "lucide-react";
import { Button } from "@/design/ui";
import { useOpenMail } from "./linkedMail";
import { usePageT } from "./usePageT";

/** From a task or an event to its email. */
export function OpenMail({ messageId, disabled, onOpen }: { messageId: string; disabled?: boolean; onOpen: () => void }) {
  const t = usePageT(), { busy, open } = useOpenMail(onOpen);
  return <Button className="justify-self-start" loading={busy} disabled={disabled} icon={<Mail className="size-4" aria-hidden />} onClick={() => void open(messageId)}>{t("mail.openLinked")}</Button>;
}

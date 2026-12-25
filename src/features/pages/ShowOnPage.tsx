import { CalendarDays, CircleCheck, Inbox } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { type AccountPage, pageTakes } from "@shared/pages";
import type { AppId } from "@shared/types";
import { Button } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { showOnPage, usePageAccounts } from "./pageAccounts";

const ICONS = { calendar: CalendarDays, inbox: Inbox };

function Offer({ page, app, onOpen }: { page: AccountPage; app: AppId; onOpen: () => void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const accounts = usePageAccounts(page).filter(item => item.conn.app === app && item.conn.state === "ready" && item.account.status === "active");
  const hidden = accounts.filter(item => !item.source);
  const Icon = ICONS[page];
  if (!accounts.length) return null;
  if (!hidden.length) return (
    <p className="flex flex-wrap items-center justify-center gap-x-2 text-sm text-ink-2" role="status">
      <CircleCheck className="size-4 text-ok" aria-hidden />{t(`pages.${page}.shown`)}
      <Link to={`/${page}`} onClick={onOpen} className="inline-flex min-h-6 items-center font-semibold text-accent hover:underline">{t(`pages.${page}.open`)}</Link>
    </p>
  );
  const show = async () => {
    setBusy(true);
    await showOnPage(page, hidden, true);
    setBusy(false);
  };
  return <Button variant="primary" loading={busy} className="h-auto! min-h-11 max-w-full py-2 whitespace-normal!" icon={<Icon className="size-4 shrink-0" aria-hidden />} onClick={() => void show()}>{t(`pages.${page}.showOn`)}</Button>;
}

/** After connecting an account: one click puts it on its page. */
export function ShowOnPage({ app, onOpen }: { app: AppId; onOpen: () => void }) {
  const t = useT();
  const pages = (["inbox", "calendar"] as const).filter(page => pageTakes(page, app));
  if (!pages.length) return null;
  return (
    <div className="mt-4 flex flex-col items-center gap-2">
      {pages.map(page => <Offer key={page} page={page} app={app} onOpen={onOpen} />)}
      <p className="text-[0.875rem] text-ink-3">{t("pages.direct")}</p>
    </div>
  );
}

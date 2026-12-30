import { Bell, X } from "lucide-react";
import { useState } from "react";
import { useLocation } from "react-router";
import { Button, IconButton } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { readFlag, STORAGE_KEYS, writeFlag } from "@/lib/storage";
import { useApp } from "@/lib/store";
import { useAlertPermission } from "@/lib/useAlertPermission";

/** Offers notifications on each device until the person answers. macOS asks a single time, so they hear first where to look. */
export function AlertOffer() {
  const wanted = useApp(state => state.settings.alerts !== false);
  const { pathname, search } = useLocation();
  const [closed, setClosed] = useState(() => readFlag(STORAGE_KEYS.alertsOffered));
  const close = () => { setClosed(true); writeFlag(STORAGE_KEYS.alertsOffered, true); };
  // That page has the same button.
  const there = pathname === "/settings" && new URLSearchParams(search).get("section") === "notifications";
  return wanted && !closed && !there ? <Offer close={close} /> : null;
}

function Offer({ close }: { close: () => void }) {
  const t = useT();
  const { known, here, state, asking, ask, openSettings } = useAlertPermission();
  const [asked, setAsked] = useState(false);
  // Someone who refused earlier is left alone. Someone who just did may have missed the prompt.
  if (!known || !(state === "ask" || (asked && (state === "on" || state === "off")))) return null;
  const text = state === "ask" && asking && here === "mac" ? "settings.alerts.mac.asking" as const : `settings.alerts.${here}.${state}` as const;
  return (
    <section aria-label={t("settings.nav.notifications")} className="relative flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-surface py-2.5 pr-12 pl-4">
      <Bell className="size-5 shrink-0 text-ink-2" aria-hidden />
      <div role="status" className="min-w-48 flex-1 text-sm">
        <p className="font-medium text-ink">{t(state === "on" ? "settings.alerts.turnedOn" : state === "off" ? "settings.alerts.stillOff" : "settings.alerts.offer")}</p>
        <p className="text-ink-2">{t(text)}</p>
      </div>
      {state === "ask" && <Button size="sm" disabled={asking} onClick={() => { setAsked(true); void ask(); }}>{t("common.turnOn")}</Button>}
      {state === "off" && here === "mac" && <Button size="sm" onClick={openSettings}>{t("settings.alerts.open")}</Button>}
      <IconButton label={t(state === "ask" ? "common.notNow" : "common.dismiss")} onClick={close} className="absolute top-1.5 right-1.5"><X className="size-4" /></IconButton>
    </section>
  );
}

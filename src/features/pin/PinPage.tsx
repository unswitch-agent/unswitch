import { Pin } from "lucide-react";
import { pageAt, usePinApps, useStartLayout } from "@/app/places";
import { IconButton } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { usePin } from "@/lib/pinned";
import { useApp } from "@/lib/store";
import "./pin.css";

/** Pins the open page as an app, from its own row in the menu. A page across the top has this beside its name instead. */
export function PinPage({ path }: { path: string }) {
  const t = useT();
  const pin = usePin();
  const tabs = useApp(s => s.settings.start !== false);
  const { layout } = useStartLayout();
  const view = pageAt(path), appOf = usePinApps(), app = view && appOf(view);
  if (!app || app.pin === pin || tabs && layout.tabs.includes(view)) return null;
  return <IconButton label={t("pin.action", { name: app.name })} size="lg" className="menu-pin" onClick={() => useApp.getState().set({ navOpen: false, pinning: view })}><Pin className="size-5" /></IconButton>;
}

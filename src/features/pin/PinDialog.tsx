import { Check, Copy, Link2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { pinBase, pinHome, pinIconPath, SHARE_PIN } from "@shared/pins";
import type { StartTab } from "@shared/start-layout";
import { type PinApp, usePinApps } from "@/app/places";
import { Button, LinkButton, Modal, Spinner } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { isOnHost } from "@/lib/onHost";
import { attempt, useApp } from "@/lib/store";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { deviceOf, howToKeep, howToPin, signsInAgain } from "./device";
import { useAppAddress, useInstall } from "./useInstall";
import "./pin.css";

const isAppWindow = () => window.matchMedia("(display-mode: standalone)").matches;

function CopyRow({ text }: { text: string }) {
  const t = useT();
  const { copied, copy } = useCopyFeedback();
  const press = async () => { if (!await copy(text)) useApp.getState().toast(t("settings.advanced.copyFailed"), "bad"); };
  return (
    <div className="mt-2 flex items-center gap-2 rounded-lg bg-sunken py-1 pr-1 pl-3">
      <code className="min-w-0 flex-1 truncate text-xs text-ink-2 select-all">{text}</code>
      <Button variant="ghost" size="sm" onClick={() => void press()}>
        {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}{t(copied ? "common.copied" : "common.copy")}
      </Button>
    </div>
  );
}

/** A link for the app on the Home Screen, which has no address bar to open one in. See the splash screen in App.tsx. */
function SignInLink() {
  const t = useT();
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const make = async () => {
    setBusy(true);
    const made = await attempt(() => api.createPairingLink());
    setBusy(false);
    if (!made) return;
    setLink(made.url);
    window.setTimeout(() => setLink(null), made.expiresInSeconds * 1000);
  };
  // Whoever has the link is signed in, so only a hand makes or copies one.
  return <div data-hands="">{link ? <CopyRow text={link} />
    : <Button className="mt-2" size="sm" loading={busy} disabled={busy} icon={<Link2 className="size-4" aria-hidden />} onClick={() => void make()}>{t("pin.link")}</Button>}</div>;
}

/** Makes a view an app of its own: by itself where the browser allows it, and otherwise by saying where the browser keeps it. */
export function PinDialog({ view }: { view: StartTab }) {
  const app = usePinApps()(view);
  return app && <OnePin key={app.pin} app={app} />;
}

function OnePin({ app }: { app: PinApp }) {
  const t = useT();
  const { pin, name, icon } = app;
  const close = () => useApp.getState().set({ pinning: null });
  const { ready, waiting, install } = useInstall(app);
  const [done, setDone] = useState(false);
  useAppAddress(pin);
  const device = deviceOf(navigator), how = howToPin(device), keep = howToKeep(device);
  const press = async () => {
    // Browsers refuse a press that no hand made.
    try { setDone(await install()); } catch { useApp.getState().toast(t("pin.needsPress")); }
  };

  const steps: ReactNode[] = [];
  if (ready) steps.push(<Button key="install" data-hands="" variant="primary" onClick={() => void press()}>{t("pin.install", { name })}</Button>);
  else if (isAppWindow()) steps.push(<>{t("pin.how.window", { name })}<LinkButton className="mt-2 w-fit" size="sm" href={pinHome(pin)} target="_blank" rel="noopener">{t("pin.openTab")}</LinkButton></>);
  else if (how) {
    steps.push(t(how));
    if (device.system === "android") steps.push(t("pin.old.android"));
  }
  else steps.push(<>{t("pin.how.none")}<CopyRow text={`${window.location.origin}${pinBase(pin)}/`} /></>);
  if (keep && (ready || how)) steps.push(t(keep));
  if (signsInAgain(device)) steps.push(isOnHost() ? t("pin.signIn.mac", { button: t("splash.pairThisBrowser") }) : <>{t("pin.signIn.phone")}<SignInLink /></>);

  return (
    <Modal open onOpenChange={open => { if (!open) close(); }} title={t("pin.title", { name })} footer={<Button variant={done ? "primary" : "secondary"} onClick={close}>{t("common.done")}</Button>}>
      <div className="flex items-center gap-4">
        <img src={pinIconPath(icon)} alt="" width={64} height={64} className="-m-1 size-16 shrink-0" />
        <p className="min-w-0 text-[0.9375rem] text-ink-2" role="status">{t(done ? "pin.done" : "pin.body", { name })}</p>
      </div>
      {waiting ? <p className="mt-6 flex items-center gap-2 text-[0.9375rem] text-ink-3"><Spinner />{t("pin.checking")}</p>
        : done ? keep && <p className="mt-6 text-[0.9375rem]">{t(keep)}</p> : (
          <ol className="pin-steps" aria-label={t("pin.steps")}>{steps.map((step, index) => <li key={index}><div>{step}</div></li>)}</ol>
        )}
      {!waiting && device.system === "android" && pin === SHARE_PIN && <p className="mt-6 text-[0.9375rem] text-ink-2">{t("pin.share", { name })}</p>}
    </Modal>
  );
}

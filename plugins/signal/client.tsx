import { useId, useRef, useState } from "react";
import { Button, Select, Spinner } from "@/design/ui";
import { PluginReadPermissionsControl } from "@/features/connections/PluginReadPermissionsControl";
import { revealPluginStatus, usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { registerPluginSettings } from "@/lib/pluginUi";
import { encodeQrMatrix, qrToSvgPath } from "@/lib/qr";
import { useFocusReload } from "@/lib/useFocusReload";
import { useApp } from "@/lib/store";
import type { SignalAccount, SignalStatus } from "./types";

const base = "/plugins/signal";
const buttonWrap = "h-auto! min-h-10 max-w-full py-2 whitespace-normal!";
const load = () => apiRequest<SignalStatus>("GET", base + "/status");

function PairingCode({ uri }: { uri: string }) {
  const t = useT();
  const qr = qrToSvgPath(encodeQrMatrix(uri));
  return (
    <div className="space-y-2">
      <p className="font-medium text-ink">{t("signal.scan")}</p>
      <svg ref={revealPluginStatus} className="mx-auto block aspect-square w-52 max-w-full rounded-lg bg-white" role="img"
        aria-label={t("signal.qr")} viewBox={qr.viewBox} shapeRendering="crispEdges">
        <path d={qr.path} fill="black" />
      </svg>
    </div>
  );
}

function SignalSettings() {
  const t = useT();
  const plugin = useApp(s => s.plugins.find(p => p.id === "signal"));
  const { status, setStatus, fallback, reload } = usePluginStatus(load, [plugin], undefined, t("connections.checkError"));
  const field = useId();
  const [accounts, setAccounts] = useState<SignalAccount[]>([]);
  const [selected, select] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<"signal.failed" | "signal.retry" | "common.actionFailed">();
  const pending = status?.setup?.phase === "installing" || status?.setup?.phase === "pairing";
  const revision = useRef(0);
  useFocusReload(async (active, initial) => {
    if (!initial || !pending || busy) return;
    const current = revision.current;
    while (active() && revision.current === current) {
      await new Promise(resolve => setTimeout(resolve, 900));
      if (!active() || revision.current !== current) return;
      try {
        const next = await apiRequest<SignalStatus>("GET", base + "/setup");
        if (!active() || revision.current !== current) return;
        setFailure(undefined);
        setStatus(next);
        if (!next.setup || next.setup.phase === "error") return;
      } catch {
        if (active() && revision.current === current) setFailure("common.actionFailed");
      }
    }
  }, [pending, busy]);
  if (!status) return fallback;
  const setup = status.setup;
  const update = async (action: "install" | "find" | "connect" | "disconnect" | Pick<SignalStatus, "readPolicy">) => {
    if (busy) return;
    revision.current++;
    setBusy(true);
    setFailure(undefined);
    try {
      if (typeof action === "object") {
        setStatus(await apiRequest<SignalStatus>("PATCH", base + "/permissions", { ...action, readVersion: status.readVersion }));
      } else if (action === "find") {
        setAccounts([]);
        select("");
        const result = await apiRequest<{ accounts: SignalAccount[] }>("POST", base + "/discover", {});
        setAccounts(result.accounts);
        if (result.accounts.length === 1) select(result.accounts[0]!.id);
        if (!result.accounts.length) setFailure("signal.failed");
      } else {
        const next = action === "install"
          ? await apiRequest<SignalStatus>("POST", base + "/setup", {})
          : action === "connect"
          ? await apiRequest<SignalStatus>("POST", base + "/connection", { accountId: selected })
          : await apiRequest<SignalStatus>("DELETE", base + "/connection");
        setStatus(next);
        setAccounts([]);
        select("");
      }
    } catch {
      setFailure(action === "install" ? "signal.retry" : action === "find" ? "signal.failed" : "common.actionFailed");
      if (typeof action === "object") reload();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3 text-sm leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
      <p>{t("signal.scope")}</p>
      <p>{t("messaging.review")}</p>
      {status.connected ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
            {status.problem && <p role="alert" className="text-bad">{t("signal.offline")}</p>}
            {status.managed && <p>{t("signal.unlink")}</p>}
            <strong className="text-ink">{status.accounts.map(a => a.label).join(", ")}</strong>
            <Button disabled={busy} onClick={() => void update("disconnect")}>{t("connections.disconnect")}</Button>
          </div>
          <PluginReadPermissionsControl
            perChat
            label={t("messaging.reads", { name: "Signal" })}
            hint={t("messaging.readHint")}
            disabled={busy || plugin?.state !== "ready"}
            value={status.readPolicy}
            onChange={readPolicy => void update({ readPolicy })}
          />
        </>
      ) : plugin?.state !== "ready" ? <p>{t("messaging.add")}</p> : pending ? (
        <div className="space-y-3 border-t border-line pt-3">
          {setup?.phase === "pairing" && setup.uri ? <PairingCode uri={setup.uri} /> : (
            <div className="space-y-2">
              <p className="flex items-center gap-2 text-ink" role="status">
                <Spinner className="size-4 shrink-0" />
                {setup?.phase === "installing" && setup.percent < 100
                  ? t("signal.installing", { percent: setup.percent }) : t("signal.starting")}
              </p>
              {setup?.phase === "installing" && setup.percent < 100 && (
                <progress className="block h-2 w-full accent-accent" aria-label={t("signal.install")} max={100} value={setup.percent} />
              )}
            </div>
          )}
          <Button disabled={busy} onClick={() => void update("disconnect")}>{t("common.cancel")}</Button>
        </div>
      ) : (
        <>
          {setup?.phase === "error" && !failure && <p ref={revealPluginStatus} role="alert" className="text-bad">{t("signal.retry")}</p>}
          {status.unsupported ? <p>{t("signal.unsupported")}</p> : (
            <div className="space-y-2 rounded-xl bg-sunken p-3">
              <p>{t(status.installed ? "signal.ready" : "signal.setup")}</p>
              <p className="text-xs">{t("signal.storage")}</p>
              <Button variant="primary" className={buttonWrap} disabled={busy} onClick={() => void update("install")}>
                {t(status.installed ? "signal.link" : "signal.install")}
              </Button>
            </div>
          )}
          <details className="space-y-2">
            <summary className="cursor-pointer py-1 text-ink-2">{t("signal.existing")}</summary>
            <p className="text-xs">{t("signal.local")}</p>
            {accounts.length > 0 && (
              <div className="space-y-1">
                <label htmlFor={field}>{t("signal.account")}</label>
                <Select id={field} value={selected} onChange={select} disabled={busy}>
                  <option disabled value="">{t("signal.choose")}</option>
                  {accounts.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
                </Select>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" className={buttonWrap} disabled={busy} onClick={() => void update("find")}>
                {t("signal.discover")}
              </Button>
              {accounts.length > 0 && <Button variant="primary" disabled={busy || !selected} loading={busy} onClick={() => void update("connect")}>
                {t("connections.connect")}
              </Button>}
            </div>
          </details>
        </>
      )}
      {failure && <p ref={revealPluginStatus} role="alert" className="text-bad">{t(failure)}</p>}
    </div>
  );
}

registerPluginSettings("signal", SignalSettings);

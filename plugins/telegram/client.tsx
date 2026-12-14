import { ExternalLink } from "lucide-react";
import { useId, useState } from "react";
import type { TelegramSetup, TelegramStatus } from "@shared/telegram";
import { Button, SecretInput, Switch } from "@/design/ui";
import { PluginReadPermissionsControl } from "@/features/connections/PluginReadPermissionsControl";
import { revealPluginStatus, usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useT, type MessageKey } from "@/lib/i18n";
import { registerPluginSettings } from "@/lib/pluginUi";
import { useApp } from "@/lib/store";

const base = "/plugins/telegram";
const load = () => apiRequest<TelegramStatus>("GET", base + "/status");

function TelegramSettings() {
  const t = useT();
  const plugin = useApp(s => s.plugins.find(p => p.id === "telegram"));
  const { status, setStatus, fallback, reload } = usePluginStatus(load, [plugin], undefined, t("connections.checkError"));
  const field = useId();
  const [token, setToken] = useState("");
  const [setup, setSetup] = useState<TelegramSetup>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey>();
  if (!status) return fallback;
  const update = async (action: "start" | "pair" | "disconnect" | "reads" | Pick<TelegramStatus, "readPolicy">) => {
    if (busy) return;
    setError(undefined);
    setBusy(true);
    try {
      if (typeof action === "object") {
        setStatus(await apiRequest<TelegramStatus>("PATCH", base + "/permissions", { ...action, readVersion: status.readVersion }));
      } else if (action === "start") {
        const value = token.trim();
        setToken("");
        const next = await apiRequest<TelegramSetup>("POST", base + "/start", { token: value });
        if (!/^[a-zA-Z0-9_]{5,32}$/.test(next.username) || !/^[a-zA-Z0-9_-]{32}$/.test(next.start)) throw new Error("Invalid link");
        setSetup(next);
      } else {
        const next = action === "pair"
          ? await apiRequest<TelegramStatus>("POST", base + "/pair", { attempt: setup?.attempt })
          : action === "reads"
            ? await apiRequest<TelegramStatus>("PATCH", base + "/connection", { reads: !status.reads })
            : await apiRequest<TelegramStatus>("DELETE", base + "/connection");
        setStatus(next);
        if (action === "pair" && !next.account) setError("telegram.waiting");
        else setSetup(undefined);
      }
    } catch {
      setError(action === "start" ? "telegram.failed" : action === "pair" ? "telegram.expired" : "common.actionFailed");
      if (typeof action === "object") reload();
    } finally {
      setBusy(false);
    }
  };
  const external = "inline-flex items-center gap-1 text-accent underline underline-offset-2";
  return (
    <div className="space-y-3 text-sm leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
      <p>{t("telegram.scope")}</p>
      <p>{t("telegram.privacy")}</p>
      <p>{t("telegram.approvals")}</p>
      {!status.account && <p className="rounded-xl bg-warn-soft px-3 py-2">{t("telegram.permissions")}</p>}
      {status.account ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <a className={external} target="_blank" rel="noopener noreferrer" href={"https://t.me/" + status.account.username}>
              @{status.account.username} <ExternalLink className="size-4 shrink-0" aria-hidden />
            </a>
            <span>{t("telegram.owner", { id: String(status.account.owner) })}</span>
            <Button disabled={busy} onClick={() => void update("disconnect")}>{t("connections.disconnect")}</Button>
          </div>
          {status.problem && <p role="alert" className="text-bad">{t(status.problem === "poll" ? "telegram.poll" : "telegram.delivery")}</p>}
          <div className="space-y-2 border-t border-line pt-3">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={field} className="font-medium text-ink">{t("telegram.reads")}</label>
              <Switch id={field} checked={status.reads} label={t("telegram.reads")} disabled={busy} onChange={() => void update("reads")} />
            </div>
            <p>{t("telegram.history")}</p>
            <p>{t("telegram.consent")}</p>
            <p>{t("telegram.retention")}</p>
            <p>{t("messaging.review")}</p>
            <PluginReadPermissionsControl
              perChat
              label={t("messaging.reads", { name: "Telegram" })}
              hint={t(status.reads ? "messaging.readHint" : "telegram.collectFirst")}
              disabled={busy || plugin?.state !== "ready" || !status.reads}
              value={status.readPolicy}
              onChange={readPolicy => void update({ readPolicy })}
            />
          </div>
        </>
      ) : plugin?.state !== "ready" ? <p>{t("messaging.add")}</p> : setup ? (
        <>
          <p>{t("telegram.pair")}</p>
          <a className={external} target="_blank" rel="noopener noreferrer" href={"https://t.me/" + setup.username + "?start=" + setup.start}>
            {t("telegram.open", { bot: "@" + setup.username })} <ExternalLink className="size-4 shrink-0" aria-hidden />
          </a>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} variant="primary" loading={busy} onClick={() => void update("pair")}>{t("telegram.finish")}</Button>
            <Button disabled={busy} onClick={() => void update("disconnect")}>{t("common.cancel")}</Button>
          </div>
        </>
      ) : (
        <>
          <p>{t("telegram.setup")}</p>
          <a className={external} target="_blank" rel="noopener noreferrer" href="https://t.me/BotFather">
            @BotFather <ExternalLink className="size-4 shrink-0" aria-hidden />
          </a>
          <div className="space-y-1">
            <label htmlFor={field} className="block font-medium text-ink">{t("telegram.token")}</label>
            <SecretInput id={field} value={token} onChange={e => setToken(e.target.value)} disabled={busy} maxLength={150} />
          </div>
          <Button variant="primary" loading={busy} disabled={busy || !token.trim()} onClick={() => void update("start")}>
            {t("telegram.link")}
          </Button>
        </>
      )}
      {error && <p ref={revealPluginStatus} role="alert" className="text-bad">{t(error)}</p>}
    </div>
  );
}

registerPluginSettings("telegram", TelegramSettings);

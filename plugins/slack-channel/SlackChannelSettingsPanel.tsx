import { useT } from "@/lib/i18n";
import { useState } from "react";
import type { SlackChannelStatus } from "@shared/slack-channel";
import { Button, SecretInput } from "@/design/ui";
import { usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useApp } from "@/lib/store";

const base = "/plugins/slack-channel";
const load = () => apiRequest<SlackChannelStatus>("GET", base + "/status");

export function SlackChannelSettingsPanel() {
  const t = useT();
  const plugin = useApp((s) => s.plugins.find((p) => p.id === "slack-channel"));
  const { status, setStatus, fallback } = usePluginStatus(load, [plugin], undefined, t("slackDm.status"));
  const [workspaceId, setWorkspaceId] = useState("");
  const [ownerUserId, setOwnerUserId] = useState("");
  const [botToken, setBotToken] = useState("");
  const [appToken, setAppToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  if (!status) return fallback;

  const enroll = async () => {
    if (busy) return;
    setError(undefined);
    setBusy(true);
    try {
      const next = await apiRequest<SlackChannelStatus>("POST", base + "/enroll", {
        workspaceId: workspaceId.trim(),
        ownerUserId: ownerUserId.trim(),
        botToken: botToken.trim(),
        appToken: appToken.trim(),
      });
      setBotToken("");
      setAppToken("");
      setStatus(next);
    } catch {
      setError(t("slackDm.error"));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (busy) return;
    setError(undefined);
    setBusy(true);
    try {
      setStatus(await apiRequest<SlackChannelStatus>("DELETE", base + "/connection"));
    } catch {
      setError(t("slackDm.stopError"));
    } finally {
      setBusy(false);
    }
  };

  if (status.connected && status.account) {
    return (
      <div className="space-y-3 text-sm">
        <div className="rounded-xl border border-line bg-surface p-3">
          <div className="font-medium text-ink">{status.account.workspaceName}</div>
          <div className="text-xs text-muted">
            {t("slackDm.owner")} · {status.account.ownerUserId} ({status.account.dmChannelId})
          </div>
        </div>
        {error && <div className="text-xs text-danger">{error}</div>}
        {status.problem === "socket" && <p role="status">{t("slackDm.socket")}</p>}
        <Button variant="secondary" disabled={busy} onClick={() => void disconnect()}>
          {t("slackDm.disconnect")}
        </Button>
      </div>
    );
  }

  return (
    <form
      className="space-y-2.5 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void enroll();
      }}
    >
      <input
        type="text"
        value={workspaceId}
        onChange={(e) => setWorkspaceId(e.target.value)}
        placeholder={t("slackDm.workspace")}
        className="w-full rounded-lg border border-line bg-surface px-3 py-1.5 text-xs text-ink"
      />
      <input
        type="text"
        value={ownerUserId}
        onChange={(e) => setOwnerUserId(e.target.value)}
        placeholder={t("slackDm.user")}
        className="w-full rounded-lg border border-line bg-surface px-3 py-1.5 text-xs text-ink"
      />
      <SecretInput
        value={botToken}
        onChange={(e) => setBotToken(e.target.value)}
        placeholder={t("slackDm.bot")}
      />
      <SecretInput
        value={appToken}
        onChange={(e) => setAppToken(e.target.value)}
        placeholder={t("slackDm.app")}
      />
      {error && <div className="text-xs text-danger">{error}</div>}
      <Button
        type="submit"
        disabled={busy || !workspaceId.trim() || !ownerUserId.trim() || !botToken.trim() || !appToken.trim()}
      >
        {t("slackDm.connect")}
      </Button>
    </form>
  );
}

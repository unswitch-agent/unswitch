import type { Connection } from "@shared/types";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { AppIcon } from "@/design/icons";
import { Button, Modal, Notice } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { ConfirmOnComputer } from "@/features/folders/ConfirmOnComputer";

export function EnableConnectionDialog({ conn, close }: {
  conn: Connection; close: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const turnOn = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.setEnabled(conn.app, true);
      useApp.getState().toast(t("connectDialog.onAgain", { name: conn.name }), "ok");
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("connectDialog.turnOnError", { name: conn.name }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open voice="hands"
      onOpenChange={open => { if (!open) close(); }}
      size="sm"
      scrollDescription={conn.app === "mac-calendar"}
      title={t("connectDialog.turnBackOnTitle", { name: conn.name })}
      description={t("connectDialog.turnBackOnDesc", { account: conn.account ? t("connectDialog.asAccount", { account: conn.account }) : "" })}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t("connectDialog.keepOff")}
          </Button>
          <Button variant="primary" loading={busy} onClick={turnOn}>
            {t("common.turnOn")}
          </Button>
        </>
      }
    >
      <div className="flex items-center gap-3.5">
        <AppIcon app={conn.app} size="lg" />
        <p className="text-sm text-ink-2">{t(`connections.description.${conn.app}`)}</p>
      </div>
      {conn.app === "icloud-drive" && <ConfirmOnComputer waiting={busy} className="mt-4" />}
      {error && (
        <Notice tone="bad" className="mt-4" icon={<TriangleAlert className="size-4.5" aria-hidden />} title={t("connectDialog.thatDidNotWork")}>
          {error}
        </Notice>
      )}
    </Modal>
  );
}

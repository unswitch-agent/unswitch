import { useState } from "react";
import { Button, Notice } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";

/** For someone who kept their notes in Notion while that was a choice, until they have read it. */
export function MovedFromNotion() {
  const t = useT();
  const moved = useApp(s => s.settings.notes?.fromNotion === true);
  const [busy, setBusy] = useState(false);
  if (!moved) return null;
  const read = async () => {
    setBusy(true);
    const saved = await attempt(() => api.saveNotesConfig({ provider: "builtin" }));
    if (saved) useApp.getState().set({ settings: saved.settings, memories: saved.memories });
    setBusy(false);
  };
  return <Notice>{t("notes.fromNotion")}<Button className="mt-2.5 flex" size="sm" loading={busy} onClick={() => void read()}>{t("common.done")}</Button></Notice>;
}

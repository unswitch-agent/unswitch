import { Button, IconButton, Modal, Notice } from "@/design/ui";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useBrowserLogins } from "@/lib/useBrowserLogins";
import { browserAddress, MAX_BROWSER_FILES, MAX_BROWSER_UPLOAD, type BrowserFilePicker } from "@shared/browser-navigation";
import { KeyRound, Paperclip } from "lucide-react";
import { useRef, useState } from "react";
import type { BrowserSessionView } from "./useBrowserSession";

function pageTarget(active: BrowserSessionView) {
  return { scopeId: active.scopeId, modeEpoch: active.modeEpoch, docEpoch: active.docEpoch,
    origin: browserAddress(active.currentUrl)?.origin };
}

function LoginChoices({ active, close }: { active: BrowserSessionView; close: () => void }) {
  const t = useT();
  const { rows, failed, reload } = useBrowserLogins();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const matches = rows?.filter(row => row.origin === pageTarget(active).origin);
  const fill = async (id: string, field: "username" | "password") => {
    setBusy(true);
    setError(false);
    try {
      await apiRequest("POST", "/plugins/browser/fill-login", { ...pageTarget(active), id, field });
      close();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3 text-sm">
      <p className="font-mono text-xs [overflow-wrap:anywhere]">{pageTarget(active).origin}</p>
      {failed ? <Button onClick={reload}>{t("browser.settings.refresh")}</Button> :
        !matches?.length && <p>{t(matches ? "browser.login.noneHere" : "common.loading")}</p>}
      {matches?.map(row => (
        <div key={row.id} className="space-y-2 border-t border-line pt-3">
          <p className="font-medium [overflow-wrap:anywhere]"><bdi>{row.username}</bdi></p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => void fill(row.id, "username")}>{t("browser.login.fillName")}</Button>
            <Button size="sm" disabled={busy} onClick={() => void fill(row.id, "password")}>{t("browser.login.fillPassword")}</Button>
          </div>
        </div>
      ))}
      {error && <Notice tone="bad">{t("browser.login.focus")}</Notice>}
    </div>
  );
}

export function BrowserLogin({ active }: { active: BrowserSessionView }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton label={t("browser.login.title")} onClick={() => setOpen(true)}><KeyRound className="size-4" /></IconButton>
      {open && <Modal open onOpenChange={setOpen} size="sm" title={t("browser.login.title")} description={t("browser.login.focus")}>
        <LoginChoices active={active} close={() => setOpen(false)} />
      </Modal>}
    </>
  );
}

function filePayload(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = reader.onabort = () => reject(new Error("File unavailable."));
    reader.readAsDataURL(file);
  });
}

export function BrowserFiles({ active, picker }: { active: BrowserSessionView; picker: BrowserFilePicker }) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [hidden, setHidden] = useState(false);
  const invalid = files.length > MAX_BROWSER_FILES || files.some(f => !f.size) ||
    files.reduce((sum, f) => sum + f.size, 0) > MAX_BROWSER_UPLOAD;
  const upload = async () => {
    if (!files.length || invalid || busy) return;
    setBusy(true);
    setError(false);
    try {
      const payloads = await Promise.all(files.map(async f =>
        ({ name: f.name, mime: f.type || "application/octet-stream", data: await filePayload(f) })));
      await apiRequest("POST", "/plugins/browser/upload", { ...pageTarget(active), pickerId: picker.id, files: payloads });
      setFiles([]);
      setHidden(true);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  if (hidden) return null;
  return (
    <div className="space-y-2 border-b border-line bg-sunken px-3 py-2 text-xs text-ink">
      <p className="[overflow-wrap:anywhere]">{t("browser.files.hint", { site: pageTarget(active).origin ?? "" })}</p>
      <input ref={input} type="file" hidden multiple={picker.multiple} onChange={event => {
        setFiles(Array.from(event.target.files ?? []));
        event.target.value = "";
        setError(false);
      }} />
      <div className="flex flex-wrap gap-2">
        {!!files.length && <Button size="sm" variant="primary" disabled={invalid} loading={busy} onClick={() => void upload()}>{t("browser.files.upload")}</Button>}
        <Button size="sm" disabled={busy} onClick={() => input.current?.click()}><Paperclip className="size-4" />{t("browser.files.choose")}</Button>
        <Button size="sm" disabled={busy} variant="ghost" onClick={() => { setFiles([]); setHidden(true); }}>{t("common.cancel")}</Button>
      </div>
      {!!files.length && <p className="font-medium [overflow-wrap:anywhere]">{files.map(f => f.name).join(", ")}</p>}
      <p className={invalid || error ? "text-bad" : "text-ink-2"}>{t(error ? "browser.files.error" : "browser.files.limit")}</p>
    </div>
  );
}

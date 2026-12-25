// The files that go along with a message: what they are, how large they are together, and the hash the click stands for.
import { File as FileIcon, X } from "lucide-react";
import { downloadName } from "@shared/connector-files";
import { MAX_MAIL_FILES, mailFileLimit, type OutgoingFile } from "@shared/page-changes";
import { IconButton } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { fileSize } from "@/lib/format";
import { pageApi } from "./pageApi";
import type { PageT } from "./usePageT";

const same = (a: File, b: File) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
export const withFiles = (chosen: readonly File[], more: Iterable<File>) => [...more].reduce<readonly File[]>((list, file) => list.some(item => same(item, file)) ? list : [...list, file], chosen);

/** Why these can't go, in words the person can act on. */
export function filesProblem(files: readonly File[], app: string | undefined, t: PageT): string | undefined {
  const empty = files.find(({ size }) => !size), total = files.reduce((sum, { size }) => sum + size, 0), limit = mailFileLimit(app ?? "");
  if (empty) return t("write.fileEmpty", { name: empty.name });
  if (files.length > MAX_MAIL_FILES) return t("write.tooMany", { max: MAX_MAIL_FILES });
  return total > limit ? t("write.tooBig", { size: fileSize(total), limit: fileSize(limit) }) : undefined;
}

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
/** Hands the files to the app one by one. What the person then signs names each by its content. */
export async function handOver(files: readonly File[]): Promise<OutgoingFile[]> {
  const ready: OutgoingFile[] = [];
  for (const file of files) {
    const bytes = await file.arrayBuffer(), kind = file.type.split(";")[0]?.trim() ?? "";
    await pageApi.sendFile(new Blob([bytes]));
    ready.push({ name: downloadName(file.name), type: /^[\w.+-]+\/[\w.+-]+$/.test(kind) ? kind : "application/octet-stream", bytes: bytes.byteLength, sha256: hex(await crypto.subtle.digest("SHA-256", bytes)) });
  }
  return ready;
}

export function MailFiles({ files, disabled, onRemove }: { files: readonly File[]; disabled: boolean; onRemove: (file: File) => void }) {
  const t = useT();
  return (
    <ul className="flex w-full min-w-0 flex-wrap gap-2" aria-label={t("chat.attachedFiles")}>
      {files.map((file, index) => (
        <li key={`${file.name} ${index}`} className="flex max-w-full min-w-0 items-center gap-2 rounded-md bg-sunken py-1 pr-1 pl-2.5 text-sm">
          <FileIcon className="size-4 shrink-0 text-ink-3" aria-hidden />
          <span className="truncate">{file.name}</span>
          <span className="shrink-0 text-ink-3">{fileSize(file.size)}</span>
          <IconButton size="sm" label={t("chat.removeFile", { name: file.name })} disabled={disabled} onClick={() => onRemove(file)}><X className="size-4" aria-hidden /></IconButton>
        </li>
      ))}
    </ul>
  );
}

import type { Editor } from "@tiptap/react";
import { Unlink } from "lucide-react";
import { useState } from "react";
import { Button, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { isOutsideLink } from "@/lib/outside-link";

/** Asks where the selected words of an editor should lead. */
export function LinkForm({ editor, linked, className, onClose }: { editor: Editor; linked: boolean; className: string; onClose: () => void }) {
  const t = useT();
  const [url, setUrl] = useState(() => String(editor.getAttributes("link").href ?? "") || "https://");
  const [wrong, setWrong] = useState(false);
  const apply = () => {
    const trimmed = url.trim();
    if (!trimmed || trimmed === "https://") {
      editor.chain().focus().unsetLink().run();
      return onClose();
    }
    const href = /^https?:\/\/|^mailto:/i.test(trimmed) ? trimmed : /^[^\s/@]+@[^\s/@]+$/.test(trimmed) ? `mailto:${trimmed}` : `https://${trimmed}`;
    if (!isOutsideLink(href)) return setWrong(true);
    // With nothing selected there are no words to turn into a link, so the address itself is written.
    if (editor.state.selection.empty && !linked) editor.chain().focus().insertContent({ type: "text", text: trimmed, marks: [{ type: "link", attrs: { href } }] }).run();
    else editor.chain().focus().extendMarkRange("link").setLink({ href }).run();
    onClose();
  };
  return (
    <form className={`flex flex-wrap items-center gap-2 ${className}`} onSubmit={event => { event.preventDefault(); event.stopPropagation(); apply(); }}>
      <TextInput value={url} onChange={event => { setUrl(event.target.value); setWrong(false); }} placeholder="https://example.com" aria-label={t("notes.linkUrlLabel")} aria-invalid={wrong || undefined}
        autoFocus className="h-8 max-w-sm flex-1 text-xs" />
      <Button type="submit" size="sm" variant="primary">{t("common.save")}</Button>
      {linked && <Button size="sm" variant="ghost" icon={<Unlink className="size-3.5" />} onClick={() => { editor.chain().focus().extendMarkRange("link").unsetLink().run(); onClose(); }}>{t("common.remove")}</Button>}
      <Button size="sm" variant="ghost" onClick={onClose}>{t("common.cancel")}</Button>
      {wrong && <p role="alert" className="w-full text-xs text-bad">{t("notes.linkInvalid")}</p>}
    </form>
  );
}

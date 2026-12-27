// The part of the mail window where the message is written. It loads when a message is opened, because an editor is large.
import StarterKit from "@tiptap/starter-kit";
import { type Content, EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { Bold, Italic, Link2, List, ListOrdered, Quote, Redo2, Underline, Undo2 } from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "@/design/ui";
import { LinkForm } from "@/features/notes/LinkForm";
import { useT } from "@/lib/i18n";
import { canLeadTo, type Words } from "./mailWords";
import { usePageT } from "./usePageT";
import { type Pen, usePen } from "./pen";

/** What the vault lets through, and nothing the person could write and then lose. */
export const EXTENSIONS = [StarterKit.configure({
  code: false, codeBlock: false, horizontalRule: false, trailingNode: false, heading: { levels: [1, 2, 3] },
  link: { openOnClick: false, autolink: true, defaultProtocol: "https", isAllowedUri: canLeadTo },
})];

export interface MailWriterProps {
  id: string;
  label: string;
  /** HTML of a new draft, or the document left behind. */
  start: Content;
  autoFocus: boolean;
  /** While the message is on its way, nothing in it changes. */
  locked: boolean;
  /** `opening`: what the window started with, before anything was typed. */
  onChange: (words: Words, opening?: true) => void;
  onFiles: (files: FileList) => void;
  onSend: () => void;
  penRef: RefObject<Pen | null>;
  /** What someone asked for aloud, to begin with. */
  say?: string;
}

export function MailWriter({ id, label, start, autoFocus, locked, onChange, onFiles, onSend, penRef, say }: MailWriterProps) {
  const t = useT(), page = usePageT();
  const latest = useRef({ onChange, onFiles, onSend });
  latest.current = { onChange, onFiles, onSend };
  const [linking, setLinking] = useState(false);
  const editorProps = useMemo(() => ({
    attributes: { id, "aria-label": label, "aria-multiline": "true", role: "textbox" },
    handleKeyDown: (_view: unknown, event: KeyboardEvent) => {
      if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return false;
      latest.current.onSend();
      return true;
    },
    // A copied picture is a file. Words copied from a document can bring a picture of themselves along, and stay words.
    handlePaste: (_view: unknown, { clipboardData }: ClipboardEvent) => {
      if (!clipboardData?.files.length || clipboardData.types.includes("text/plain")) return false;
      latest.current.onFiles(clipboardData.files);
      return true;
    },
    handleDrop: (_view: unknown, { dataTransfer }: DragEvent) => !!dataTransfer?.files.length,
  }), [id, label]);
  const editor = useEditor({
    immediatelyRender: false, extensions: EXTENSIONS, content: start, editorProps, autofocus: autoFocus ? "start" : false,
    onCreate: ({ editor: now }) => latest.current.onChange(now.getJSON(), true),
    onUpdate: ({ editor: now }) => latest.current.onChange(now.getJSON()),
  });
  usePen(editor, penRef, say);
  useEffect(() => { editor?.setEditable(!locked, false); }, [editor, locked]);
  const on = useEditorState({ editor, selector: ({ editor: now }) => ({
    bold: !!now?.isActive("bold"), italic: !!now?.isActive("italic"), underline: !!now?.isActive("underline"), link: !!now?.isActive("link"),
    list: !!now?.isActive("bulletList"), numbers: !!now?.isActive("orderedList"), quote: !!now?.isActive("blockquote"), undo: !!now?.can().undo(), redo: !!now?.can().redo(),
  }) });
  if (!editor) return <div className="mail-words" aria-hidden />;

  const run = () => editor.chain().focus();
  const tools = [
    [t("notes.fmtBold"), Bold, on?.bold, () => run().toggleBold().run()],
    [t("notes.fmtItalic"), Italic, on?.italic, () => run().toggleItalic().run()],
    [page("write.underline"), Underline, on?.underline, () => run().toggleUnderline().run()],
    [t("notes.fmtLink"), Link2, on?.link || linking, () => setLinking(open => !open)],
    [t("notes.fmtList"), List, on?.list, () => run().toggleBulletList().run()],
    [t("notes.fmtOrderedList"), ListOrdered, on?.numbers, () => run().toggleOrderedList().run()],
    [t("notes.fmtQuote"), Quote, on?.quote, () => run().toggleBlockquote().run()],
    [t("common.undo"), Undo2, undefined, () => run().undo().run(), !on?.undo],
    [t("notes.fmtRedo"), Redo2, undefined, () => run().redo().run(), !on?.redo],
  ] as const;
  return (
    <div className="mail-words">
      <div className="flex flex-wrap items-center gap-0.5 border-b border-line px-1.5 py-1" role="group" aria-label={page("write.formatting")}>
        {tools.map(([name, Icon, active, act, disabled]) => (
          <IconButton key={name} label={name} size="sm" active={active} disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={act}><Icon className="size-4" aria-hidden /></IconButton>
        ))}
      </div>
      {linking && <LinkForm editor={editor} linked={!!on?.link} className="border-b border-line px-2.5 py-2" onClose={() => setLinking(false)} />}
      <EditorContent editor={editor} />
    </div>
  );
}

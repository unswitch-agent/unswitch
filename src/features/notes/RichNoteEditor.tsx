import { isOutsideLink as isSafeNoteLink } from "../../lib/outside-link";
import { Button, IconButton, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { TextSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { createNoteEditorExtensions } from "./noteEditorExtensions";
import {
  Bold,
  CheckSquare,
  Code,
  FileCode2,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  Link2,
  List,
  ListOrdered,
  Minus,
  Quote,
  Redo2,
  Strikethrough,
  Undo2,
  Unlink,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

export interface RichNoteEditorProps {
  /** Unique key for the currently open note (e.g. relative file path). */
  noteKey: string;
  /** Canonical Markdown string from disk / state. */
  value: string;
  /** Monotonic counter bumped only when external content (disk load, create, SSE reload) replaces `value`. */
  externalRevision?: number;
  placeholder: string;
  ariaLabel: string;
  onChange: (markdown: string) => void;
  onSaveNow: () => void;
  onBlurSave: () => void;
}

/**
 * Rich WYSIWYG Markdown editor powered by TipTap v3 + @tiptap/markdown.
 * Users edit headings, bold/italic, bullet/numbered lists, clickable checkboxes,
 * quotes, code blocks, links, and tables directly while files stay plain `.md` on disk.
 */
export function RichNoteEditor({
  noteKey,
  value,
  externalRevision = 0,
  placeholder,
  ariaLabel,
  onChange,
  onSaveNow,
  onBlurSave,
}: RichNoteEditorProps) {
  const t = useT();
  const initialContentRef = useRef(value);
  const lastKeyRef = useRef<string>(noteKey);
  const lastExternalRevRef = useRef<number>(externalRevision);
  /** The Markdown last loaded or reported, so a change that writes nothing new, such as an added empty line, isn't saved. */
  const markdownRef = useRef<string | null>(null);
  const pointerDownBackdropRef = useRef<{ x: number; y: number } | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveNowRef = useRef(onSaveNow);
  const onBlurSaveRef = useRef(onBlurSave);

  onChangeRef.current = onChange;
  onSaveNowRef.current = onSaveNow;
  onBlurSaveRef.current = onBlurSave;

  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkError, setLinkError] = useState(false);

  const extensions = useMemo(() => createNoteEditorExtensions(placeholder), [placeholder]);
  const editorProps = useMemo(
    () => ({
      attributes: {
        "aria-label": ariaLabel,
        class: "min-h-full outline-none",
      },
      handleKeyDown: (_view: unknown, event: KeyboardEvent) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          onSaveNowRef.current();
          return true;
        }
        return false;
      },
    }),
    [ariaLabel],
  );

  const editor = useEditor({
    immediatelyRender: false,
    extensions,
    content: initialContentRef.current,
    contentType: "markdown",
    editorProps,
    onCreate: ({ editor: ed }) => {
      markdownRef.current = ed.getMarkdown();
    },
    onUpdate: ({ editor: ed }) => {
      const markdown = ed.getMarkdown();
      if (markdown === markdownRef.current) return;
      markdownRef.current = markdown;
      onChangeRef.current(markdown);
    },
    onBlur: () => {
      onBlurSaveRef.current();
    },
  });

  // Sync only genuine external updates (switching notes, mode changes, or external SSE reloads),
  // never stale React prop commits during fast typing/backspacing.
  useEffect(() => {
    if (!editor) return;
    const keyChanged = noteKey !== lastKeyRef.current;
    const revChanged = externalRevision !== lastExternalRevRef.current;
    if (!keyChanged && !revChanged) return;
    lastKeyRef.current = noteKey;
    lastExternalRevRef.current = externalRevision;
    if (keyChanged) setLinkOpen(false);
    if (!keyChanged && value === editor.getMarkdown()) return;
    const wasFocused = !keyChanged && editor.isFocused;
    const prevFrom = editor.state.selection.from;
    editor.commands.setContent(value, { contentType: "markdown", emitUpdate: false });
    markdownRef.current = editor.getMarkdown();
    if (wasFocused) {
      const clampedPos = Math.max(0, Math.min(prevFrom, editor.state.doc.content.size));
      const tr = editor.state.tr.setSelection(TextSelection.near(editor.state.doc.resolve(clampedPos)));
      editor.view.dispatch(tr);
    }
  }, [editor, noteKey, value, externalRevision]);

  const active = useEditorState({
    editor,
    selector: (ctx) => {
      const ed = ctx.editor;
      if (!ed) {
        return {
          h1: false,
          h2: false,
          h3: false,
          bold: false,
          italic: false,
          strike: false,
          code: false,
          taskList: false,
          bulletList: false,
          orderedList: false,
          blockquote: false,
          codeBlock: false,
          link: false,
          canUndo: false,
          canRedo: false,
        };
      }
      return {
        h1: ed.isActive("heading", { level: 1 }),
        h2: ed.isActive("heading", { level: 2 }),
        h3: ed.isActive("heading", { level: 3 }),
        bold: ed.isActive("bold"),
        italic: ed.isActive("italic"),
        strike: ed.isActive("strike"),
        code: ed.isActive("code"),
        taskList: ed.isActive("taskList"),
        bulletList: ed.isActive("bulletList"),
        orderedList: ed.isActive("orderedList"),
        blockquote: ed.isActive("blockquote"),
        codeBlock: ed.isActive("codeBlock"),
        link: ed.isActive("link"),
        canUndo: ed.can().undo(),
        canRedo: ed.can().redo(),
      };
    },
  });

  const openLinkEditor = () => {
    if (!editor) return;
    const existing = String(editor.getAttributes("link").href ?? "");
    setLinkUrl(existing || "https://");
    setLinkError(false);
    setLinkOpen((v) => !v);
  };

  const applyLink = () => {
    if (!editor) return;
    const trimmed = linkUrl.trim();
    if (!trimmed || trimmed === "https://") {
      editor.chain().focus().unsetLink().run();
      setLinkError(false);
      setLinkOpen(false);
      return;
    }
    const safeUrl = /^https?:\/\/|^mailto:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
    if (!isSafeNoteLink(safeUrl)) {
      setLinkError(true);
      return;
    }
    editor.chain().focus().extendMarkRange("link").setLink({ href: safeUrl }).run();
    setLinkError(false);
    setLinkOpen(false);
  };

  const removeLink = () => {
    if (!editor) return;
    editor.chain().focus().extendMarkRange("link").unsetLink().run();
    setLinkOpen(false);
  };

  if (!editor) return null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Formatting toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-line bg-bg/30 px-3 py-1.5 sm:px-5">
        <IconButton
          label={t("notes.fmtH1")}
          size="sm"
          active={active?.h1}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
        >
          <Heading1 className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtH2")}
          size="sm"
          active={active?.h2}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
        >
          <Heading2 className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtH3")}
          size="sm"
          active={active?.h3}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
        >
          <Heading3 className="size-4" />
        </IconButton>

        <span className="mx-1 h-4 w-px bg-line" aria-hidden />

        <IconButton
          label={t("notes.fmtBold")}
          size="sm"
          active={active?.bold}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleBold().run()}
        >
          <Bold className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtItalic")}
          size="sm"
          active={active?.italic}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleItalic().run()}
        >
          <Italic className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtStrike")}
          size="sm"
          active={active?.strike}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleStrike().run()}
        >
          <Strikethrough className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtCode")}
          size="sm"
          active={active?.code}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleCode().run()}
        >
          <Code className="size-4" />
        </IconButton>

        <span className="mx-1 h-4 w-px bg-line" aria-hidden />

        <IconButton
          label={t("notes.fmtTodo")}
          size="sm"
          active={active?.taskList}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleTaskList().run()}
        >
          <CheckSquare className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtList")}
          size="sm"
          active={active?.bulletList}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleBulletList().run()}
        >
          <List className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtOrderedList")}
          size="sm"
          active={active?.orderedList}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleOrderedList().run()}
        >
          <ListOrdered className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtQuote")}
          size="sm"
          active={active?.blockquote}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleBlockquote().run()}
        >
          <Quote className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtCodeBlock")}
          size="sm"
          active={active?.codeBlock}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleCodeBlock().run()}
        >
          <FileCode2 className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtDivider")}
          size="sm"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().setHorizontalRule().run()}
        >
          <Minus className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtLink")}
          size="sm"
          active={active?.link || linkOpen}
          onMouseDown={(e) => e.preventDefault()}
          onClick={openLinkEditor}
        >
          <Link2 className="size-4" />
        </IconButton>

        <span className="mx-1 h-4 w-px bg-line" aria-hidden />

        <IconButton
          label={t("common.undo")}
          size="sm"
          disabled={!active?.canUndo}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().undo().run()}
        >
          <Undo2 className="size-4" />
        </IconButton>
        <IconButton
          label={t("notes.fmtRedo")}
          size="sm"
          disabled={!active?.canRedo}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().redo().run()}
        >
          <Redo2 className="size-4" />
        </IconButton>
      </div>

      {/* Inline link editor popover */}
      {linkOpen && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            applyLink();
          }}
          className="flex flex-wrap items-center gap-2 border-b border-line bg-sunken/70 px-3 py-2 sm:px-5"
        >
          <TextInput
            value={linkUrl}
            onChange={(e) => {
              setLinkUrl(e.target.value);
              if (linkError) setLinkError(false);
            }}
            placeholder="https://example.com"
            aria-label={t("notes.linkUrlLabel")}
            aria-invalid={linkError || undefined}
            autoFocus
            className="h-8 max-w-sm flex-1 text-xs"
          />
          <Button type="submit" size="sm" variant="primary">
            {t("common.save")}
          </Button>
          {active?.link && (
            <Button size="sm" variant="ghost" icon={<Unlink className="size-3.5" />} onClick={removeLink}>
              {t("common.remove")}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => { setLinkError(false); setLinkOpen(false); }}>
            {t("common.cancel")}
          </Button>
          {linkError && (
            <p role="alert" className="w-full text-xs text-bad">
              {t("notes.linkInvalid")}
            </p>
          )}
        </form>
      )}

      {/* Rich editable canvas */}
      <div
        className="min-h-0 flex-1 cursor-text overflow-y-auto"
        onMouseDown={(e) => {
          pointerDownBackdropRef.current = e.target === e.currentTarget ? { x: e.clientX, y: e.clientY } : null;
        }}
        onClick={(e) => {
          const down = pointerDownBackdropRef.current;
          pointerDownBackdropRef.current = null;
          if (e.target !== e.currentTarget || !down) return;
          if (Math.hypot(e.clientX - down.x, e.clientY - down.y) >= 4) return;
          if (!editor.state.selection.empty) return;
          const domSel = window.getSelection();
          if (domSel && !domSel.isCollapsed) return;
          editor.commands.focus("end");
        }}
      >
        <div className="prose-u notes-editor min-h-full">
          <EditorContent editor={editor} className="flex min-h-full flex-1 flex-col" />
        </div>
      </div>
    </div>
  );
}

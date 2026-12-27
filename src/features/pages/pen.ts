// Writes into the mail editor for someone who speaks.
import { closeHistory } from "@tiptap/pm/history";
import type { Editor } from "@tiptap/react";
import { type RefObject, useEffect, useRef } from "react";
import type { Dictation } from "@/lib/screenParts";

/** Words go in as plain text, where the cursor is. */
export interface Pen extends Omit<Dictation, "subject"> {
  /** Puts these words in place of everything above the message that is answered or forwarded. */
  write: (words: string) => void;
}
const paragraphs = (words: string) => words.split(/\r?\n/).map(line => ({ type: "paragraph", ...(line ? { content: [{ type: "text", text: line }] } : {}) }));

/** Where the other person's words start: the line above the quote, or the line that opens a forwarded message. */
function quoteAt({ state: { doc } }: Editor): number {
  let end = doc.content.size;
  doc.forEach((node, offset, index) => {
    const next = index + 1 < doc.childCount ? doc.child(index + 1) : undefined;
    if (offset < end && (node.type.name === "blockquote" || next?.type.name === "blockquote" || node.textContent.startsWith("----------"))) end = offset;
  });
  return end;
}

function penOf(editor: Editor): Pen {
  /** Someone who dictates can still hold the pen while the message is on its way. */
  const free = <T extends unknown[]>(act: (...words: T) => void) => (...words: T) => { if (editor.isEditable) act(...words); };
  /** The editor takes back quick changes together. Someone who dictates takes back one sentence at a time. */
  const apart = () => editor.view.dispatch(closeHistory(editor.state.tr));
  return {
    add: free((words: string) => {
      apart();
      const { $from, from } = editor.state.selection, before = $from.parent.textBetween(0, $from.parentOffset, undefined, " ");
      const text = `${before && !/\s$/.test(before) && !/^[,.;:!?…)]/.test(words) ? " " : ""}${words}`;
      editor.chain().insertContentAt(from, { type: "text", text }).scrollIntoView().run();
    }),
    skip: free((whole?: true) => { apart(); const chain = editor.chain().splitBlock(); (whole ? chain.splitBlock() : chain).scrollIntoView().run(); }),
    takeBack: free(() => { editor.commands.undo(); }),
    write: free((words: string) => { apart(); editor.chain().insertContentAt({ from: 0, to: quoteAt(editor) }, [...paragraphs(words), { type: "paragraph" }]).run(); }),
  };
}

/** Hands out the pen for as long as the editor is there. `say`: what someone asked for aloud, to begin with. */
export function usePen(editor: Editor | null, penRef: RefObject<Pen | null>, say: string | undefined) {
  const first = useRef(say);
  useEffect(() => {
    if (!editor) return;
    const mine = penOf(editor);
    penRef.current = mine;
    if (first.current) mine.write(first.current);
    first.current = undefined;
    return () => { penRef.current = null; };
  }, [editor, penRef]);
}

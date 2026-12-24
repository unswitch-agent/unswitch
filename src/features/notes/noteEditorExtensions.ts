import { isOutsideLink as isSafeNoteLink } from "../../lib/outside-link";
import { Extension, InputRule, type Editor, parseIndentedBlocks, renderNestedMarkdownContent } from "@tiptap/core";
import { ListItem, listHelpers, OrderedList } from "@tiptap/extension-list";
import Paragraph from "@tiptap/extension-paragraph";
import Placeholder from "@tiptap/extension-placeholder";
import { TableKit } from "@tiptap/extension-table";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { Fragment, type Node as PMNode, type ResolvedPos } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import { canJoin } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { noteSourceExtensions } from "./noteSource";

const LIST_ITEM_NAMES = new Set(["taskItem", "listItem"]);
const LIST_WRAPPER_NAMES = new Set(["taskList", "bulletList", "orderedList"]);

// Allow `[ ]` / `[x]` at end-of-line without a trailing space (common in saved Markdown tasks), and the
// symbols Obsidian uses for other states, such as `[/]`. Letters and digits stay text, as in `[1]`.
const TASK_LIST_START_RE = /^\s*[-+*]\s+\[([ xX]|[^\][\s\p{L}\p{N}])\](?:\s|$)/u;
const TASK_LIST_LINE_RE = /^(\s*)([-+*])\s+\[([ xX]|[^\][\s\p{L}\p{N}])\](?:[ \t]+(.*)|())$/u;
const BULLET_TO_TASK_INPUT_RE = /^\[([ xX])?\]\s$/;

interface EnclosingListItem {
  itemDepth: number;
  itemNode: PMNode;
  itemName: string;
  listDepth: number;
  listNode: PMNode;
  listName: string;
}

function findEnclosingListItem($pos: ResolvedPos): EnclosingListItem | null {
  for (let depth = $pos.depth; depth >= 2; depth--) {
    const itemNode = $pos.node(depth);
    if (!LIST_ITEM_NAMES.has(itemNode.type.name)) continue;
    const listDepth = depth - 1;
    const listNode = $pos.node(listDepth);
    if (!LIST_WRAPPER_NAMES.has(listNode.type.name)) continue;
    return {
      itemDepth: depth,
      itemNode,
      itemName: itemNode.type.name,
      listDepth,
      listNode,
      listName: listNode.type.name,
    };
  }
  return null;
}

/** Finds the end position inside the deepest trailing textblock of `containerNode`. */
function deepestLastTextblockEnd(
  containerStart: number,
  containerNode: PMNode,
): { pos: number; node: PMNode } | null {
  let pos = containerStart;
  let node = containerNode;
  while (!node.isTextblock) {
    if (node.childCount === 0) return null;
    let childPos = pos + 1;
    for (let i = 0; i < node.childCount - 1; i++) {
      childPos += node.child(i).nodeSize;
    }
    pos = childPos;
    node = node.lastChild!;
  }
  return { pos: pos + node.nodeSize - 1, node };
}

/** Joins two adjacent list wrappers of the same type at `pos` when schema-valid. */
function joinAdjacentSameLists(tr: Transaction, pos: number): boolean {
  if (pos <= 0 || pos >= tr.doc.content.size) return false;
  const $pos = tr.doc.resolve(pos);
  const { nodeBefore, nodeAfter } = $pos;
  if (!nodeBefore || !nodeAfter) return false;
  if (nodeBefore.type !== nodeAfter.type) return false;
  if (!LIST_WRAPPER_NAMES.has(nodeBefore.type.name)) return false;
  if (!canJoin(tr.doc, pos)) return false;
  tr.join(pos);
  return true;
}

/** Inserts inline content into `target`, falling back to plain text if marks/attrs don't fit (e.g. codeBlock). */
function insertInlineSafely(tr: Transaction, targetPos: number, targetNode: PMNode, sourceBlock: PMNode): void {
  if (sourceBlock.content.size === 0) return;
  if (targetNode.type.validContent(targetNode.content.append(sourceBlock.content))) {
    tr.insert(targetPos, sourceBlock.content);
    return;
  }
  const plain = sourceBlock.textContent;
  if (!plain) return;
  const textNode = tr.doc.type.schema.text(plain);
  if (targetNode.type.validContent(targetNode.content.append(Fragment.from(textNode)))) {
    tr.insert(targetPos, textNode);
  }
}

function handleListBackspace(editor: Editor): boolean {
  if (editor.commands.undoInputRule()) return true;
  const { state, view } = editor;
  const { selection, doc } = state;
  if (!selection.empty) return false;
  const { $from } = selection;
  if (!$from.parent.isTextblock || $from.parentOffset > 0) return false;

  const enclosing = findEnclosingListItem($from);
  if (enclosing) {
    const { itemDepth, itemNode, itemName, listDepth } = enclosing;
    // Let ProseMirror handle joining a second paragraph inside the same list item back to the first.
    if ($from.index(itemDepth) !== 0) return false;

    const firstBlock = $from.parent;
    const isEmpty = firstBlock.content.size === 0;
    const hasExtra = itemNode.childCount > 1;
    const indexInList = $from.index(listDepth);
    const listNode = $from.node(listDepth);
    const itemStart = $from.before(itemDepth);
    const itemEnd = $from.after(itemDepth);

    // Branch A1: has a preceding sibling item in the same list — delete/merge directly into its end
    // without splitting the list into a bare paragraph or nesting siblings below.
    if (indexInList > 0) {
      const prevItem = listNode.child(indexInList - 1);
      const prevItemStart = itemStart - prevItem.nodeSize;
      const prevItemEnd = itemStart - 1;
      const target = deepestLastTextblockEnd(prevItemStart, prevItem);
      if (!target) return false;

      const extraChildren = hasExtra ? itemNode.content.cut(firstBlock.nodeSize) : null;
      const tr = state.tr;
      tr.delete(itemStart, itemEnd);
      if (extraChildren && extraChildren.size > 0 && prevItem.canReplace(prevItem.childCount, prevItem.childCount, extraChildren)) {
        const insertPos = tr.mapping.map(prevItemEnd, -1);
        tr.insert(insertPos, extraChildren);
        joinAdjacentSameLists(tr, insertPos);
      }
      const mergePos = tr.mapping.map(target.pos, -1);
      insertInlineSafely(tr, mergePos, target.node, firstBlock);
      tr.setSelection(TextSelection.create(tr.doc, mergePos)).scrollIntoView();
      view.dispatch(tr);
      return true;
    }

    // Branch A2: first item of a nested list inside an enclosing list item.
    if (listDepth >= 2 && LIST_ITEM_NAMES.has($from.node(listDepth - 1).type.name)) {
      const outerItemDepth = listDepth - 1;
      const outerItem = $from.node(outerItemDepth);
      const nestedIndex = $from.index(outerItemDepth);
      const listStart = $from.before(listDepth);
      const listEnd = $from.after(listDepth);
      const prevBlock = nestedIndex > 0 ? outerItem.child(nestedIndex - 1) : null;
      const target = prevBlock ? deepestLastTextblockEnd(listStart - prevBlock.nodeSize, prevBlock) : null;

      if (isEmpty && !hasExtra && target) {
        const tr = state.tr;
        if (listNode.childCount === 1) {
          tr.delete(listStart, listEnd);
        } else {
          tr.delete(itemStart, itemEnd);
        }
        tr.setSelection(TextSelection.create(tr.doc, target.pos)).scrollIntoView();
        view.dispatch(tr);
        return true;
      }

      // A sole nested child can safely lift to the outer list level without indenting any siblings.
      if (!isEmpty && listNode.childCount === 1 && !hasExtra) {
        return editor.commands.liftListItem(itemName);
      }

      if (target) {
        const extraChildren = hasExtra ? itemNode.content.cut(firstBlock.nodeSize) : null;
        const splicedItems: PMNode[] = [];
        const otherBlocks: PMNode[] = [];
        if (extraChildren && extraChildren.size > 0) {
          for (let i = 0; i < extraChildren.childCount; i++) {
            const child = extraChildren.child(i);
            if (child.type === listNode.type) {
              for (let j = 0; j < child.childCount; j++) splicedItems.push(child.child(j));
            } else {
              otherBlocks.push(child);
            }
          }
        }
        const tr = state.tr;
        if (listNode.childCount === 1 && splicedItems.length === 0) {
          if (otherBlocks.length > 0 && outerItem.canReplace(nestedIndex, nestedIndex + 1, Fragment.from(otherBlocks))) {
            tr.replaceWith(listStart, listEnd, otherBlocks);
          } else {
            tr.delete(listStart, listEnd);
          }
        } else {
          if (splicedItems.length > 0 && listNode.type.validContent(listNode.content.append(Fragment.from(splicedItems)))) {
            tr.replaceWith(itemStart, itemEnd, splicedItems);
          } else {
            tr.delete(itemStart, itemEnd);
          }
          if (otherBlocks.length > 0 && outerItem.canReplace(nestedIndex, nestedIndex, Fragment.from(otherBlocks))) {
            tr.insert(tr.mapping.map(listStart, -1), otherBlocks);
          }
        }
        const mergePos = tr.mapping.map(target.pos, -1);
        insertInlineSafely(tr, mergePos, target.node, firstBlock);
        tr.setSelection(TextSelection.create(tr.doc, mergePos)).scrollIntoView();
        view.dispatch(tr);
        return true;
      }
    }

    // Branch A3: first item of a top-level list — cleanly lift out while leaving siblings untouched.
    return editor.commands.liftListItem(itemName);
  }

  // Branch B: outside a list item, cursor at start of a block right after a list — merge back into
  // the last item of that list and join any same-type list that followed.
  if ($from.depth < 1) return false;
  const blockBefore = $from.before();
  const blockAfter = $from.after();
  const prevNode = doc.resolve(blockBefore).nodeBefore;
  if (!prevNode || !LIST_WRAPPER_NAMES.has(prevNode.type.name)) return false;

  const target = deepestLastTextblockEnd(blockBefore - prevNode.nodeSize, prevNode);
  if (!target) return false;

  const tr = state.tr;
  tr.delete(blockBefore, blockAfter);
  const joinPos = tr.mapping.map(blockBefore);
  joinAdjacentSameLists(tr, joinPos);
  const mergePos = tr.mapping.map(target.pos, -1);
  insertInlineSafely(tr, mergePos, target.node, $from.parent);
  tr.setSelection(TextSelection.create(tr.doc, mergePos)).scrollIntoView();
  view.dispatch(tr);
  return true;
}

/** TaskList with tolerant GFM tokenizer for empty `- [ ]` lines without trailing whitespace. */
export const NoteTaskList = TaskList.extend({
  markdownTokenizer: {
    name: "taskList",
    level: "block",
    start(src: string) {
      const index = src.match(TASK_LIST_START_RE)?.index;
      return index !== undefined ? index : -1;
    },
    tokenize(src: string, _tokens: unknown, lexer: Parameters<typeof parseIndentedBlocks>[2]) {
      const parseTaskBlock = (content: string) =>
        parseIndentedBlocks(
          content,
          {
            itemPattern: TASK_LIST_LINE_RE,
            extractItemData: (match) => ({
              indentLevel: match[1].length,
              mainContent: match[4] ?? "",
              checked: match[3].toLowerCase() === "x",
              // `[ ]` and `[x]` need no memory. Anything else is written back as it was.
              state: match[3] === " " || match[3] === "x" ? null : match[3],
            }),
            createToken: (data, nestedTokens) => ({
              type: "taskItem",
              raw: "",
              mainContent: data.mainContent,
              indentLevel: data.indentLevel,
              checked: data.checked,
              state: data.state,
              text: data.mainContent,
              tokens: lexer.inlineTokens(data.mainContent),
              nestedTokens,
            }),
            customNestedParser: parseNestedTaskList,
          },
          lexer,
        );

      function parseNestedTaskList(content: string) {
        const nestedResult = parseTaskBlock(content);
        if (nestedResult) {
          const taskListToken = {
            type: "taskList",
            raw: nestedResult.raw,
            items: nestedResult.items,
          };
          const remainder = content.slice(nestedResult.raw.length);
          if (remainder.trim()) {
            return [taskListToken, ...lexer.blockTokens(remainder)];
          }
          return [taskListToken];
        }
        return lexer.blockTokens(content);
      }

      const result = parseTaskBlock(src);
      if (!result) return undefined;
      return {
        type: "taskList",
        raw: result.raw,
        items: result.items,
      };
    },
  },
});

/** Paragraph that serializes empty paragraphs as plain blank lines instead of `&nbsp;`. */
export const NoteParagraph = Paragraph.extend({
  renderMarkdown(node, h) {
    if (!node) return "";
    const content = Array.isArray(node.content) ? node.content : [];
    if (content.length === 0) return "";
    return h.renderChildren(content);
  },
});

/** Handles Enter uniformly across checklist and bullet/ordered items without losing or indenting siblings. */
function handleListItemEnter(editor: Editor, itemTypeName: string): boolean {
  const { state, view } = editor;
  const { selection } = state;
  if (selection.empty) {
    const { $from } = selection;
    if (
      $from.depth >= 2 &&
      $from.parent.type.name === "paragraph" &&
      $from.node(-1).type.name === itemTypeName &&
      $from.index(-1) === 0
    ) {
      const itemDepth = $from.depth - 1;
      const itemNode = $from.node(itemDepth);

      // Pressing Enter at the end of a parent item with nested list children inserts an empty child
      // at the top of its nested list rather than splitting children onto a new sibling item.
      if (
        $from.parentOffset === $from.parent.content.size &&
        $from.parent.content.size > 0 &&
        itemNode.childCount > 1 &&
        LIST_WRAPPER_NAMES.has(itemNode.child(1).type.name)
      ) {
        const nestedList = itemNode.child(1);
        const childItemTypeName = nestedList.type.name === "taskList" ? "taskItem" : "listItem";
        const childItemType = state.schema.nodes[childItemTypeName];
        const emptyChild = childItemType?.createAndFill(childItemTypeName === "taskItem" ? { checked: false } : undefined);
        if (emptyChild) {
          const nestedListPos = $from.after();
          const tr = state.tr.insert(nestedListPos + 1, emptyChild);
          tr.setSelection(TextSelection.near(tr.doc.resolve(nestedListPos + 3))).scrollIntoView();
          view.dispatch(tr);
          return true;
        }
      }

      // Pressing Enter inside an empty nested item exits one level without indenting
      // following nested siblings underneath it.
      if ($from.parent.content.size === 0 && itemNode.childCount === 1) {
        const listDepth = itemDepth - 1;
        const listNode = $from.node(listDepth);
        const indexInList = $from.index(listDepth);
        if (listDepth >= 2 && LIST_ITEM_NAMES.has($from.node(listDepth - 1).type.name) && indexInList < listNode.childCount - 1) {
          const outerItemType = $from.node(listDepth - 1).type;
          const outerAttrs = outerItemType.name === "taskItem" ? { checked: false } : undefined;
          const newOuterItem = outerItemType.createAndFill(outerAttrs);
          if (newOuterItem) {
            const outerItemEnd = $from.after(listDepth - 1);
            const tr = state.tr.delete($from.before(itemDepth), $from.after(itemDepth));
            const mappedEnd = tr.mapping.map(outerItemEnd);
            tr.insert(mappedEnd, newOuterItem);
            tr.setSelection(TextSelection.near(tr.doc.resolve(mappedEnd + 2))).scrollIntoView();
            view.dispatch(tr);
            return true;
          }
        }
        return editor.commands.liftListItem(itemTypeName);
      }
    }
  }
  return editor.commands.splitListItem(itemTypeName);
}

/** ListItem with non-disruptive nested Enter handling matching NoteTaskItem. */
export const NoteListItem = ListItem.extend({
  renderMarkdown(node, h, ctx) {
    const number = ctx.parentType === "orderedList" ? String((ctx.meta?.parentAttrs?.start ?? 1) + (ctx.index ?? 0)).length + 1 : 1;
    // `renderChildren` writes the item's own text. Its wrapped lines belong under it, not at the margin.
    const renderChildren: typeof h.renderChildren = (nodes, separator) =>
      h.renderChildren(nodes, separator).replace(/\n(?=.)/g, `\n${" ".repeat(number + 1)}`);
    return this.parent?.(node, { ...h, renderChildren }, ctx) ?? "";
  },

  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      Enter: () => handleListItemEnter(this.editor, this.name),
    };
  },
});

const letteredLists = OrderedList.config.markdownTokenizer;

/** Numbered list read by Marked. TipTap's own reader leaves wrapped lines and code in items indented by a space. */
export const NoteOrderedList = OrderedList.extend({
  markdownTokenizer: {
    name: "orderedList",
    level: "block",
    start: () => -1,
    tokenize: (src, tokens, lexer) => (/^ *\d/.test(src) ? undefined : letteredLists?.tokenize(src, tokens, lexer)),
  },
});

/** TaskItem with non-disruptive nested Enter handling and `- [ ] ` bullet-to-task input rule. */
export const NoteTaskItem = TaskItem.configure({ nested: true }).extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      /** The character in the file's checkbox when it isn't a space or `x`, such as `/` for in progress. */
      state: {
        default: null,
        keepOnSplit: false,
        parseHTML: (element: HTMLElement) => element.getAttribute("data-state"),
        renderHTML: ({ state, checked }: { state?: string | null; checked?: boolean }) => (state && !checked ? { "data-state": state } : {}),
      },
    };
  },

  parseMarkdown(token, h) {
    const item = this.parent?.(token, h);
    return item && "type" in item && token.state ? { ...item, attrs: { ...item.attrs, state: token.state } } : item ?? [];
  },

  renderMarkdown(node, h) {
    const checked = Boolean(node.attrs?.checked);
    const state = String(node.attrs?.state ?? " ");
    // Ticking a box replaces its state. Clearing it brings the state back.
    const box = checked === (state === "X") ? state : checked ? "x" : " ";
    return renderNestedMarkdownContent(node, h, `- [${box}] `, undefined, { indentMainContent: true });
  },

  addKeyboardShortcuts() {
    const typeName = this.name;
    return {
      Enter: () => handleListItemEnter(this.editor, typeName),
      "Shift-Tab": () => this.editor.commands.liftListItem(typeName),
      Tab: () => this.editor.commands.sinkListItem(typeName),
    };
  },

  addInputRules() {
    const inherited = this.parent?.() ?? [];
    const taskItemTypeName = this.name;
    const taskListTypeName = this.options.taskListTypeName;
    const bulletToTaskRule = new InputRule({
      find: BULLET_TO_TASK_INPUT_RE,
      handler: ({ state, range, match }) => {
        const $from = state.doc.resolve(range.from);
        if ($from.depth < 3 || $from.parent.type.name !== "paragraph") return null;
        const itemDepth = $from.depth - 1;
        const listDepth = $from.depth - 2;
        if ($from.index(itemDepth) !== 0) return null;
        const listItem = $from.node(itemDepth);
        const bulletList = $from.node(listDepth);
        if (listItem.type.name !== "listItem" || bulletList.type.name !== "bulletList") return null;

        const taskListType = state.schema.nodes[taskListTypeName];
        const taskItemType = state.schema.nodes[taskItemTypeName];
        const paragraphType = state.schema.nodes.paragraph;
        if (!taskListType || !taskItemType || !paragraphType) return null;

        const checked = (match[1] ?? "").toLowerCase() === "x";
        const tr = state.tr;
        tr.delete(range.from, range.to);

        const mappedItemStart = tr.mapping.map($from.before(itemDepth));
        const $item = tr.doc.resolve(mappedItemStart);
        const currentBullet = $item.node(listDepth);
        const currentIndex = $item.index(listDepth);
        const currentItem = currentBullet.child(currentIndex);

        const taskParagraph = currentItem.firstChild ?? paragraphType.create();
        const extraBlocks: PMNode[] = [];
        for (let i = 1; i < currentItem.childCount; i++) {
          extraBlocks.push(currentItem.child(i));
        }
        const newTaskItem = taskItemType.createAndFill({ checked }, [taskParagraph, ...extraBlocks]);
        if (!newTaskItem) return null;
        const newTaskList = taskListType.create(null, newTaskItem);

        const beforeItems: PMNode[] = [];
        for (let i = 0; i < currentIndex; i++) beforeItems.push(currentBullet.child(i));
        const afterItems: PMNode[] = [];
        for (let i = currentIndex + 1; i < currentBullet.childCount; i++) afterItems.push(currentBullet.child(i));

        const replacement: PMNode[] = [];
        if (beforeItems.length > 0) replacement.push(bulletList.type.create(bulletList.attrs, beforeItems));
        replacement.push(newTaskList);
        if (afterItems.length > 0) replacement.push(bulletList.type.create(bulletList.attrs, afterItems));

        const bulletStart = $item.before(listDepth);
        const bulletEnd = $item.after(listDepth);
        tr.replaceWith(bulletStart, bulletEnd, replacement);

        const taskListPos = bulletStart + (beforeItems.length > 0 ? replacement[0].nodeSize : 0);
        const taskListEndPos = taskListPos + newTaskList.nodeSize;
        tr.setSelection(TextSelection.create(tr.doc, taskListPos + 3));

        joinAdjacentSameLists(tr, taskListEndPos);
        joinAdjacentSameLists(tr, taskListPos);
      },
    });
    return [...inherited, bulletToTaskRule];
  },
});

const LIST_DELETE_TYPES = ["listItem", "taskItem"] as const;
const LIST_TAB_TYPES = [
  { itemName: "listItem", wrapperNames: ["bulletList", "orderedList"] },
  { itemName: "taskItem", wrapperNames: ["taskList"] },
] as const;

/** Custom list keymap with single-step Backspace deletion and safe nested-list boundaries. */
export const NoteListKeymap = Extension.create({
  name: "noteListKeymap",
  priority: 105,

  addKeyboardShortcuts() {
    const onBackspace = ({ editor }: { editor: Editor }) => handleListBackspace(editor);
    const onDelete = ({ editor }: { editor: Editor }) => {
      for (const itemName of LIST_DELETE_TYPES) {
        if (!editor.state.schema.nodes[itemName]) continue;
        if (listHelpers.handleDelete(editor, itemName)) return true;
      }
      return false;
    };

    return {
      Backspace: onBackspace,
      "Shift-Backspace": onBackspace,
      "Mod-Backspace": onBackspace,
      "Alt-Backspace": onBackspace,
      "Ctrl-h": onBackspace,
      Delete: onDelete,
      "Mod-Delete": onDelete,
      Tab: ({ editor }) => {
        for (const { itemName, wrapperNames } of LIST_TAB_TYPES) {
          if (!editor.state.schema.nodes[itemName]) continue;
          if (listHelpers.handleTab(editor, itemName, [...wrapperNames])) return true;
        }
        return false;
      },
    };
  },
});

const INTERACTIVE_POINTER_SELECTOR = 'input, label, a, button, select, textarea, table, hr, [contenteditable="false"]';

function textblockBounds(view: EditorView, el: HTMLElement): { start: number; end: number } | null {
  try {
    const rawPos = view.posAtDOM(el, 0);
    const safePos = Math.max(0, Math.min(rawPos, view.state.doc.content.size));
    const $pos = view.state.doc.resolve(safePos);
    if ($pos.parent.isTextblock) {
      return { start: $pos.start(), end: $pos.end() };
    }
    if ($pos.nodeAfter?.isTextblock) {
      return { start: safePos + 1, end: safePos + 1 + $pos.nodeAfter.content.size };
    }
    const near = TextSelection.near($pos, 1);
    if (near.$from.parent.isTextblock) {
      return { start: near.$from.start(), end: near.$from.end() };
    }
  } catch {
    return null;
  }
  return null;
}

function safeCoordsAtPos(view: EditorView, pos: number): { left: number; right: number; top: number; bottom: number } | null {
  try {
    return view.coordsAtPos(pos);
  } catch {
    return null;
  }
}

/**
 * Resolves pointer coordinates to an exact textblock offset inside `view.dom`, clamping horizontal
 * gutters and inter-paragraph margins so drags cannot jump to the document bounds or merge blocks.
 */
export function resolveClampedTextPos(
  view: EditorView,
  clientX: number,
  clientY: number,
  anchorBlock: HTMLElement | null,
): { pos: number; blockEl: HTMLElement; blockStart: number; blockEnd: number } | null {
  const blocks = Array.from(view.dom.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6, p, pre"))
    .filter((el) => !el.closest("table"))
    .map((el) => ({ el, rect: el.getBoundingClientRect() }))
    .filter(({ rect }) => rect.width > 0 || rect.height > 0);
  if (blocks.length === 0) return null;

  let target = blocks.find(({ rect }) => clientY >= rect.top && clientY <= rect.bottom) ?? null;
  let forceBoundary: "start" | "end" | null = null;

  if (!target) {
    const first = blocks[0];
    const last = blocks[blocks.length - 1];
    if (clientY < first.rect.top) {
      target = first;
      forceBoundary = "start";
    } else if (clientY > last.rect.bottom) {
      target = last;
      forceBoundary = "end";
    } else {
      let above: (typeof blocks)[number] | null = null;
      let below: (typeof blocks)[number] | null = null;
      for (const entry of blocks) {
        if (entry.rect.bottom < clientY) above = entry;
        else if (entry.rect.top > clientY && !below) below = entry;
      }
      if (anchorBlock && above && anchorBlock === above.el && (clientX <= above.rect.left || clientX >= above.rect.right)) {
        target = above;
      } else if (anchorBlock && below && anchorBlock === below.el && (clientX <= below.rect.left || clientX >= below.rect.right)) {
        target = below;
      } else if (above && below) {
        target = clientY - above.rect.bottom <= below.rect.top - clientY ? above : below;
      } else {
        target = above ?? below ?? first;
      }
    }
  }

  const bounds = textblockBounds(view, target.el);
  if (!bounds) return null;
  if (forceBoundary === "start") {
    return { pos: bounds.start, blockEl: target.el, blockStart: bounds.start, blockEnd: bounds.end };
  }
  if (forceBoundary === "end") {
    return { pos: bounds.end, blockEl: target.el, blockStart: bounds.start, blockEnd: bounds.end };
  }

  const clampedX = Math.max(target.rect.left + 0.5, Math.min(clientX, target.rect.right - 0.5));
  const clampedY = Math.max(target.rect.top + 2, Math.min(clientY, target.rect.bottom - 2));
  const raw = view.posAtCoords({ left: clampedX, top: clampedY });
  let pos = raw ? Math.max(bounds.start, Math.min(bounds.end, raw.pos)) : (clientX <= target.rect.left ? bounds.start : bounds.end);

  // Snap to the exact visual line start/end when the pointer sits in the left/right padding.
  if (clientX <= target.rect.left && pos > bounds.start) {
    let cur = safeCoordsAtPos(view, pos);
    while (pos > bounds.start && cur) {
      const prev = safeCoordsAtPos(view, pos - 1);
      if (!prev || Math.abs(prev.top - cur.top) >= 4 || Math.abs(prev.left - cur.left) <= 0.5) break;
      pos -= 1;
      cur = prev;
    }
  } else if (clientX >= target.rect.right && pos < bounds.end) {
    let cur = safeCoordsAtPos(view, pos);
    while (pos < bounds.end && cur) {
      const next = safeCoordsAtPos(view, pos + 1);
      if (!next || Math.abs(next.top - cur.top) >= 4 || Math.abs(next.left - cur.left) <= 0.5) break;
      pos += 1;
      cur = next;
    }
  }

  return { pos, blockEl: target.el, blockStart: bounds.start, blockEnd: bounds.end };
}

type WordSegment = { segment: string; index: number; isWordLike?: boolean };
type SegmenterCtor = new (locale: string | undefined, opts: { granularity: "word" }) => {
  segment(input: string): Iterable<WordSegment>;
};

function wordRangeAtPos(doc: PMNode, pos: number, blockStart: number, blockEnd: number): { from: number; to: number } {
  const safePos = Math.max(blockStart, Math.min(blockEnd, pos));
  const $pos = doc.resolve(safePos);
  const parent = $pos.parent;
  if (!parent.isTextblock) return { from: safePos, to: safePos };

  // Collect only the contiguous inline text run containing `safePos` so words never cross hard breaks.
  let runStart = blockStart;
  let runText = "";
  let childPos = blockStart;
  let matchedRun = false;
  for (let i = 0; i < parent.childCount; i++) {
    const child = parent.child(i);
    const nextPos = childPos + child.nodeSize;
    if (child.isText) {
      runText += child.text ?? "";
    } else {
      if (safePos >= runStart && safePos <= childPos) {
        matchedRun = true;
        break;
      }
      runStart = nextPos;
      runText = "";
    }
    childPos = nextPos;
  }
  if (!matchedRun && safePos < runStart) {
    return { from: safePos, to: safePos };
  }
  if (!runText) return { from: safePos, to: safePos };

  const rel = Math.max(0, Math.min(runText.length, safePos - runStart));
  const Segmenter = (Intl as { Segmenter?: SegmenterCtor }).Segmenter;
  if (Segmenter) {
    const segments = [...new Segmenter(undefined, { granularity: "word" }).segment(runText)];
    for (const seg of segments) {
      const end = seg.index + seg.segment.length;
      if (seg.isWordLike && seg.index <= rel && rel < end) {
        return { from: runStart + seg.index, to: runStart + end };
      }
    }
    for (const seg of segments) {
      const end = seg.index + seg.segment.length;
      if (seg.isWordLike && seg.index < rel && rel <= end) {
        return { from: runStart + seg.index, to: runStart + end };
      }
    }
    for (const seg of segments) {
      const end = seg.index + seg.segment.length;
      if (seg.index <= rel && rel < end) {
        return { from: runStart + seg.index, to: runStart + end };
      }
    }
  }

  const wordRe = /[\p{L}\p{N}_]+/gu;
  for (const match of runText.matchAll(wordRe)) {
    const idx = match.index ?? 0;
    const end = idx + match[0].length;
    if (idx <= rel && rel <= end) {
      return { from: runStart + idx, to: runStart + end };
    }
  }
  const spaceRe = /\s+/gu;
  for (const match of runText.matchAll(spaceRe)) {
    const idx = match.index ?? 0;
    const end = idx + match[0].length;
    if (idx <= rel && rel < end) {
      return { from: runStart + idx, to: runStart + end };
    }
  }
  return { from: safePos, to: safePos };
}

function selectionRangeForHit(
  doc: PMNode,
  hit: { pos: number; blockStart: number; blockEnd: number },
  clickMode: number,
): { from: number; to: number } {
  if (clickMode === 2) return wordRangeAtPos(doc, hit.pos, hit.blockStart, hit.blockEnd);
  if (clickMode >= 3) return { from: hit.blockStart, to: hit.blockEnd };
  return { from: hit.pos, to: hit.pos };
}

function extendedSelectionBetween(
  doc: PMNode,
  anchorRange: { from: number; to: number },
  targetRange: { from: number; to: number },
): TextSelection {
  const maxPos = doc.content.size;
  const aFrom = Math.max(0, Math.min(anchorRange.from, maxPos));
  const aTo = Math.max(0, Math.min(anchorRange.to, maxPos));
  const tFrom = Math.max(0, Math.min(targetRange.from, maxPos));
  const tTo = Math.max(0, Math.min(targetRange.to, maxPos));
  if (tTo <= aFrom) return TextSelection.create(doc, aTo, tFrom);
  if (tFrom >= aTo) return TextSelection.create(doc, aFrom, tTo);
  return TextSelection.create(doc, Math.min(aFrom, tFrom), Math.max(aTo, tTo));
}

function isPointInCurrentSelection(view: EditorView, x: number, y: number): boolean {
  if (view.state.selection.empty) return false;
  const domSel = view.dom.ownerDocument.defaultView?.getSelection?.();
  if (!domSel || domSel.rangeCount === 0) return false;
  const rects = domSel.getRangeAt(0).getClientRects?.() ?? [];
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
  }
  return false;
}

function findScrollContainer(el: HTMLElement): HTMLElement | null {
  for (let cur = el.parentElement; cur; cur = cur.parentElement) {
    const style = cur.ownerDocument.defaultView?.getComputedStyle?.(cur);
    if (style && /(auto|scroll)/.test(style.overflowY)) return cur;
  }
  return null;
}

const pointerSelectionKey = new PluginKey("notePointerSelection");

/**
 * Replaces ProseMirror 1.43's `MouseDown` coordinate handling for primary clicks and drags inside
 * prose blocks so wide desktop margins, inter-paragraph gaps, double/triple clicks, and out-of-bounds
 * releases never jump or merge blocks.
 */
export const NotePointerSelection = Extension.create({
  name: "notePointerSelection",
  priority: 110,

  addProseMirrorPlugins() {
    let lastTouchAt = 0;
    let lastClick = { time: 0, x: 0, y: 0, count: 0 };
    let stopActiveDrag: (() => void) | null = null;

    return [
      new Plugin({
        key: pointerSelectionKey,
        view() {
          return {
            destroy() {
              stopActiveDrag?.();
              stopActiveDrag = null;
            },
          };
        },
        props: {
          handleDOMEvents: {
            touchstart() {
              lastTouchAt = Date.now();
              return false;
            },
            mousedown(view, event) {
              if (!view.editable || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey) {
                return false;
              }
              if (Date.now() - lastTouchAt < 500) return false;
              if (event.target instanceof Element && event.target.closest(INTERACTIVE_POINTER_SELECTOR)) {
                return false;
              }

              const now = Date.now();
              const isRapidRepeat =
                now - lastClick.time < 500 && Math.hypot(event.clientX - lastClick.x, event.clientY - lastClick.y) < 10;
              const trackedCount = isRapidRepeat ? (lastClick.count % 3) + 1 : 1;
              const clickCount = event.detail > 0 ? ((event.detail - 1) % 3) + 1 : trackedCount;
              lastClick = { time: now, x: event.clientX, y: event.clientY, count: clickCount };

              if (clickCount === 1 && !event.shiftKey && isPointInCurrentSelection(view, event.clientX, event.clientY)) {
                return false;
              }

              const startHit = resolveClampedTextPos(view, event.clientX, event.clientY, null);
              if (!startHit) return false;

              stopActiveDrag?.();
              event.preventDefault();
              if (!view.hasFocus()) {
                view.dom.focus({ preventScroll: true });
              }

              const doc = view.state.doc;
              const startRange = selectionRangeForHit(doc, startHit, clickCount);
              const curAnchor = Math.max(0, Math.min(view.state.selection.anchor, doc.content.size));
              const anchorRange = event.shiftKey ? { from: curAnchor, to: curAnchor } : startRange;
              const initialSel = extendedSelectionBetween(doc, anchorRange, startRange);
              if (!initialSel.eq(view.state.selection)) {
                view.dispatch(view.state.tr.setSelection(initialSel).setMeta("pointer", true));
              }

              const win = view.dom.ownerDocument.defaultView;
              if (!win) return true;

              let didMove = false;
              const downX = event.clientX;
              const downY = event.clientY;
              const anchorBlock = startHit.blockEl;
              const scrollContainer = findScrollContainer(view.dom);

              const cleanup = () => {
                win.removeEventListener("mousemove", onMove, true);
                win.removeEventListener("mouseup", onUp, true);
                win.removeEventListener("blur", cleanup);
                if (stopActiveDrag === cleanup) stopActiveDrag = null;
              };

              const onMove = (moveEvent: MouseEvent) => {
                if ((moveEvent.buttons & 1) === 0) {
                  cleanup();
                  return;
                }
                if (!didMove && Math.hypot(moveEvent.clientX - downX, moveEvent.clientY - downY) >= 3) {
                  didMove = true;
                }
                const hit = resolveClampedTextPos(view, moveEvent.clientX, moveEvent.clientY, anchorBlock);
                if (hit) {
                  const hitRange = selectionRangeForHit(view.state.doc, hit, clickCount);
                  const nextSel = extendedSelectionBetween(view.state.doc, anchorRange, hitRange);
                  if (!nextSel.eq(view.state.selection)) {
                    const tr = view.state.tr.setSelection(nextSel).setMeta("pointer", true);
                    if (scrollContainer) {
                      const sRect = scrollContainer.getBoundingClientRect();
                      if (moveEvent.clientY < sRect.top + 28 || moveEvent.clientY > sRect.bottom - 28) {
                        tr.scrollIntoView();
                      }
                    }
                    view.dispatch(tr);
                  }
                }
                moveEvent.preventDefault();
              };

              const onUp = (upEvent: MouseEvent) => {
                cleanup();
                if (didMove || clickCount >= 2) upEvent.preventDefault();
              };

              stopActiveDrag = cleanup;
              win.addEventListener("mousemove", onMove, true);
              win.addEventListener("mouseup", onUp, true);
              win.addEventListener("blur", cleanup);
              return true;
            },
          },
        },
      }),
    ];
  },
});

/** Builds the configured TipTap extension stack for RichNoteEditor and unit tests. */
export function createNoteEditorExtensions(placeholder = "") {
  return [
    ...noteSourceExtensions(),
    StarterKit.configure({
      code: false,
      document: false,
      paragraph: false,
      listItem: false,
      listKeymap: false,
      orderedList: false,
      trailingNode: {
        node: "paragraph",
        notAfter: ["heading", "taskList", "bulletList", "orderedList", "blockquote"],
      },
      link: {
        openOnClick: false,
        autolink: true,
        defaultProtocol: "https",
        isAllowedUri: (url) => isSafeNoteLink(url),
        HTMLAttributes: { target: "_blank", rel: "noreferrer noopener" },
      },
    }),
    NoteParagraph,
    NoteListItem,
    NoteOrderedList,
    NoteTaskList,
    NoteTaskItem,
    NoteListKeymap,
    NotePointerSelection,
    TableKit,
    Placeholder.configure({ placeholder }),
  ];
}

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { JSDOM } from "jsdom";

const DOM_GLOBALS = [
  "window",
  "document",
  "EventTarget",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "HTMLFormElement",
  "HTMLButtonElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "DOMParser",
  "Text",
  "DocumentFragment",
  "MutationObserver",
  "CustomEvent",
  "Event",
  "KeyboardEvent",
  "MouseEvent",
  "Range",
  "Selection",
  "getComputedStyle",
  "localStorage",
];

function setupDom(t) {
  const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div><div id="ed"></div></body></html>', {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const saved = new Map();
  for (const key of DOM_GLOBALS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (key in window) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: window[key] });
    }
  }
  const pendingRafs = new Set();
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    const id = setTimeout(() => {
      pendingRafs.delete(id);
      cb(Date.now());
    }, 0);
    pendingRafs.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    pendingRafs.delete(id);
    clearTimeout(id);
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.scrollBy = () => {};
  window.scrollTo = () => {};
  if (!window.HTMLElement.prototype.scrollIntoView) {
    window.HTMLElement.prototype.scrollIntoView = () => {};
  }
  const fakeRect = { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, x: 0, y: 0, toJSON() { return this; } };
  if (!window.document.elementFromPoint) {
    window.document.elementFromPoint = () => null;
  }
  if (window.Range && !window.Range.prototype.getClientRects) {
    window.Range.prototype.getClientRects = () => [fakeRect];
    window.Range.prototype.getBoundingClientRect = () => fakeRect;
  }
  if (!window.HTMLElement.prototype.getClientRects) {
    window.HTMLElement.prototype.getClientRects = () => [fakeRect];
  }

  t.after(() => {
    for (const id of pendingRafs) clearTimeout(id);
    pendingRafs.clear();
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
    window.close();
  });
  return window;
}

function pressKey(editor, window, key, opts = {}) {
  const ev = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts });
  return Boolean(editor.view.someProp("handleKeyDown", (fn) => fn(editor.view, ev)));
}

function pressBackspace(editor, window) {
  if (pressKey(editor, window, "Backspace")) return true;
  const { $from, empty } = editor.state.selection;
  if (empty && $from.parentOffset > 0) {
    editor.view.dispatch(editor.state.tr.delete($from.pos - 1, $from.pos));
    return true;
  }
  return false;
}

function typeText(editor, text) {
  for (const ch of text) {
    const { from, to } = editor.state.selection;
    const handled = editor.view.someProp("handleTextInput", (fn) => fn(editor.view, from, to, ch));
    if (!handled) {
      editor.view.dispatch(editor.state.tr.insertText(ch, from, to));
    }
  }
}

function findTextRange(doc, needle) {
  let found = null;
  doc.descendants((node, pos) => {
    if (found || !node.isText || !node.text) return;
    const idx = node.text.indexOf(needle);
    if (idx !== -1) {
      found = { from: pos + idx, to: pos + idx + needle.length };
    }
  });
  assert.ok(found, `expected to find text "${needle}" in ${doc.toString()}`);
  return found;
}

function editorSelectionSliceText(editor) {
  const { from, to } = editor.state.selection;
  return editor.state.doc.textBetween(from, to, "\n");
}

describe("Markdown Notes editor (TipTap checklists, lists, drag selection, sync)", () => {
  it("keeps drag selection intact on mouse release into margins/backdrop and preserves empty-backdrop click focus across desktop & mobile", async (t) => {
    const window = setupDom(t);
    const { act, createElement: el } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { Tooltip } = await import("radix-ui");
    const { useApp } = await import("../src/lib/store.ts");
    const { RichNoteEditor } = await import("../src/features/notes/RichNoteEditor.tsx");

    const prevSettings = useApp.getState().settings;
    t.after(() => {
      useApp.setState({ settings: prevSettings });
    });

    const sampleMd = [
      "# Heading",
      "",
      "First paragraph here.",
      "",
      "Second paragraph here.",
      "",
      "Third paragraph here.",
    ].join("\n");

    let editorInstance = null;
    // Capture editor via DOM ProseMirror view reference or custom wrapper hook
    for (const width of [1280, 360]) {
      window.innerWidth = width;
      const root = createRoot(document.querySelector("#root"));
      let onChangeCalls = [];
      let currentValue = sampleMd;

      await act(async () => {
        useApp.setState({ settings: { ...prevSettings, locale: "en" } });
        root.render(
          el(
            Tooltip.Provider,
            null,
            el(RichNoteEditor, {
              noteKey: "drag-test.md",
              value: currentValue,
              externalRevision: 0,
              placeholder: "Write...",
              ariaLabel: "Notes editor",
              onChange: (md) => {
                onChangeCalls.push(md);
                currentValue = md;
              },
              onSaveNow: () => {},
              onBlurSave: () => {},
            }),
          ),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });

      const notesWrapper = document.querySelector(".notes-editor");
      assert.ok(notesWrapper, `expected .notes-editor wrapper at width ${width}`);
      assert.equal(notesWrapper.className.includes("max-w-3xl"), false, "horizontal gutters belong on .tiptap so margins remain editable");

      const tiptapEl = document.querySelector(".notes-editor .tiptap");
      assert.ok(tiptapEl, `expected .tiptap element at width ${width}`);
      const pmView = tiptapEl.editor?.view ?? editorInstance;
      assert.ok(pmView, "expected live ProseMirror EditorView on .tiptap");
      editorInstance = pmView;

      const backdropEl = notesWrapper.parentElement;
      assert.ok(backdropEl);

      // Bug #1: Simulate right-to-left drag selection over "Second paragraph here." ending over the outer backdrop
      const range = findTextRange(pmView.state.doc, "Second paragraph here.");
      await act(async () => {
        pmView.dispatch(pmView.state.tr.setSelection(TextSelection.create(pmView.state.doc, range.to, range.from)));
      });
      assert.equal(pmView.state.doc.textBetween(pmView.state.selection.from, pmView.state.selection.to), "Second paragraph here.");

      await act(async () => {
        tiptapEl.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, clientX: 400, clientY: 120 }));
        backdropEl.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, clientX: 8, clientY: 120 }));
        backdropEl.dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 8, clientY: 120 }));
      });

      assert.equal(
        pmView.state.doc.textBetween(pmView.state.selection.from, pmView.state.selection.to),
        "Second paragraph here.",
        `drag release on backdrop must NOT jump cursor to top or bottom at width ${width}`,
      );
      assert.notEqual(pmView.state.selection.from, 1);
      assert.notEqual(pmView.state.selection.from, pmView.state.doc.content.size);

      // Genuine stationary click on empty backdrop with collapsed selection should still focus end
      await act(async () => {
        pmView.dispatch(pmView.state.tr.setSelection(TextSelection.create(pmView.state.doc, range.from)));
        const sel = window.getSelection();
        sel?.removeAllRanges();
        backdropEl.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, clientX: 120, clientY: 320 }));
        backdropEl.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, clientX: 120, clientY: 320 }));
        backdropEl.dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientX: 120, clientY: 320 }));
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(pmView.state.selection.to, findTextRange(pmView.state.doc, "Third paragraph here.").to);

      // Link popover opens and closes cleanly on both desktop and mobile
      const linkBtn = document.querySelector('button[aria-label="Link"]');
      assert.ok(linkBtn);
      await act(async () => {
        linkBtn.click();
      });
      const urlInput = document.querySelector('input[placeholder="https://example.com"]');
      assert.ok(urlInput, `expected inline link input at width ${width}`);
      const cancelBtn = [...document.querySelectorAll("form button")].find((b) => b.textContent?.trim() === "Cancel");
      assert.ok(cancelBtn);
      await act(async () => {
        cancelBtn.click();
      });
      assert.equal(document.querySelector('input[placeholder="https://example.com"]'), null);

      await act(async () => root.unmount());
      await new Promise((r) => setTimeout(r, 25));
      document.querySelector("#root").innerHTML = "";
    }
  });

  it("ignores stale value props during fast edits and skips self-save SSE echo reloads while applying real external edits", async (t) => {
    const window = setupDom(t);
    const { act, createElement: el } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { Tooltip } = await import("radix-ui");
    const { MemoryRouter } = await import("react-router");
    const { api } = await import("../src/lib/api.ts");
    const { useApp } = await import("../src/lib/store.ts");
    const { RichNoteEditor } = await import("../src/features/notes/RichNoteEditor.tsx");
    const { NotesPage } = await import("../src/features/notes/NotesPage.tsx");

    const prevSettings = useApp.getState().settings;
    const prevVersion = useApp.getState().notesVersion;
    t.after(() => {
      useApp.setState({ settings: prevSettings, notesVersion: prevVersion });
    });

    // Part A: RichNoteEditor ignores stale value prop at unchanged externalRevision
    const root = createRoot(document.querySelector("#root"));
    let latestMd = "- [ ] Buy milk";
    await act(async () => {
      root.render(
        el(
          Tooltip.Provider,
          null,
          el(RichNoteEditor, {
            noteKey: "todo.md",
            value: "- [ ] Buy milk",
            externalRevision: 0,
            placeholder: "Write...",
            ariaLabel: "Notes",
            onChange: (md) => {
              latestMd = md;
            },
            onSaveNow: () => {},
            onBlurSave: () => {},
          }),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const pmView = document.querySelector(".notes-editor .tiptap")?.editor?.view;
    assert.ok(pmView);
    const endPos = findTextRange(pmView.state.doc, "Buy milk").to;
    await act(async () => {
      pmView.dispatch(pmView.state.tr.setSelection(TextSelection.create(pmView.state.doc, endPos)));
      pmView.someProp("handleKeyDown", (fn) => fn(pmView, new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    });
    assert.match(latestMd, /- \[ \] Buy milk\n- \[ \]/);

    // Simulate out-of-order stale React commit with old value while externalRevision is unchanged (0)
    await act(async () => {
      root.render(
        el(
          Tooltip.Provider,
          null,
          el(RichNoteEditor, {
            noteKey: "todo.md",
            value: "- [ ] Buy milk",
            externalRevision: 0,
            placeholder: "Write...",
            ariaLabel: "Notes",
            onChange: (md) => {
              latestMd = md;
            },
            onSaveNow: () => {},
            onBlurSave: () => {},
          }),
        ),
      );
    });
    assert.equal(pmView.state.doc.firstChild.childCount, 2, "stale prop must not clobber rapid Enter/Backspace state");

    // External revision bump DOES update editor content cleanly
    await act(async () => {
      root.render(
        el(
          Tooltip.Provider,
          null,
          el(RichNoteEditor, {
            noteKey: "todo.md",
            value: "- [ ] External note item",
            externalRevision: 1,
            placeholder: "Write...",
            ariaLabel: "Notes",
            onChange: (md) => {
              latestMd = md;
            },
            onSaveNow: () => {},
            onBlurSave: () => {},
          }),
        ),
      );
    });
    assert.match(pmView.state.doc.textContent, /External note item/);
    await act(async () => root.unmount());
    document.querySelector("#root").innerHTML = "";

    // Part B: NotesPage skips self-save SSE reload when content matches disk, applies real external change
    let diskContent = "# Plan\n\nAlpha paragraph.\n\nBeta paragraph.";
    const workspace = {
      provider: "builtin",
      rootPath: "/tmp/notes",
      tree: [{ kind: "note", name: "plan", path: "plan.md", updatedAt: 1 }],
    };
    const getNotesSpy = t.mock.method(api, "getNotes", async () => ({ config: { provider: "builtin" }, workspace }));
    const readNoteSpy = t.mock.method(api, "readNote", async (path) => ({ path, name: "plan", content: diskContent, updatedAt: 2 }));
    const writeNoteSpy = t.mock.method(api, "writeNote", async (path, body) => {
      diskContent = body;
      return { note: { path, name: "plan", content: body, updatedAt: 3 }, workspace };
    });
    t.after(() => {
      getNotesSpy.mock.restore();
      readNoteSpy.mock.restore();
      writeNoteSpy.mock.restore();
    });

    const pageRoot = createRoot(document.querySelector("#root"));
    await act(async () => {
      useApp.setState({ settings: { ...prevSettings, locale: "en" }, notesVersion: 0 });
      pageRoot.render(el(Tooltip.Provider, null, el(MemoryRouter, null, el(NotesPage))));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });

    const pageView = document.querySelector(".notes-editor .tiptap")?.editor?.view;
    assert.ok(pageView, "expected NotesPage to mount RichNoteEditor");
    const betaRange = findTextRange(pageView.state.doc, "Beta paragraph.");
    await act(async () => {
      pageView.dispatch(pageView.state.tr.insertText(" Edited", betaRange.to));
      const updatedBeta = findTextRange(pageView.state.doc, "Beta paragraph. Edited");
      pageView.dispatch(pageView.state.tr.setSelection(TextSelection.create(pageView.state.doc, updatedBeta.from, updatedBeta.to)));
      // Trigger Cmd+S immediate save and wait for api.writeNote -> diskContent update
      pageView.someProp("handleKeyDown", (fn) =>
        fn(pageView, new window.KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true })),
      );
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(writeNoteSpy.mock.callCount(), 1);
    assert.equal(
      pageView.state.doc.textBetween(pageView.state.selection.from, pageView.state.selection.to),
      "Beta paragraph. Edited",
    );

    // Simulate self-save SSE ping with identical content -> selection must NOT reset!
    await act(async () => {
      useApp.setState((s) => ({ notesVersion: s.notesVersion + 1 }));
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(
      pageView.state.doc.textBetween(pageView.state.selection.from, pageView.state.selection.to),
      "Beta paragraph. Edited",
    );

    // Now simulate an actual assistant write modifying disk -> NotesPage updates content!
    diskContent = "# Plan\n\nAssistant updated content.";
    await act(async () => {
      useApp.setState((s) => ({ notesVersion: s.notesVersion + 1 }));
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.match(pageView.state.doc.textContent, /Assistant updated content/);

    await act(async () => pageRoot.unmount());
    await new Promise((r) => setTimeout(r, 25));
  });

  it("keeps both versions until the person chooses when a note changes during an edit", async (t) => {
    const window = setupDom(t);
    const { act, createElement: el } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { api, ApiError } = await import("../src/lib/api.ts");
    const { useApp } = await import("../src/lib/store.ts");
    const { useNote } = await import("../src/features/notes/useNote.ts");

    // Behaves like the notes route: a save names the version it started from, or is refused.
    const disk = new Map([["a.md", "one"], ["b.md", "other"]]);
    const doc = (path) => ({ path, name: path, content: disk.get(path), updatedAt: 1, version: `v:${disk.get(path)}` });
    const refuse = (path) => { throw new ApiError("changed", 409, "note-changed", { note: disk.has(path) ? doc(path) : null }); };
    t.mock.method(api, "readNote", async (path) => { if (!disk.has(path)) throw new ApiError("missing", 404); return doc(path); });
    const writes = t.mock.method(api, "writeNote", async (path, content, version) => {
      if (version !== undefined && disk.get(path) !== content && (!disk.has(path) || version !== `v:${disk.get(path)}`)) refuse(path);
      disk.set(path, content);
      return { note: doc(path), workspace: null };
    });

    let note;
    const Probe = ({ path }) => { note = useNote(path); return null; };
    const root = createRoot(document.querySelector("#root"));
    const settle = (ms = 10) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
    const open = async (path) => { await act(async () => root.render(el(Probe, { path }))); await settle(); };
    const type = async (text) => { await act(async () => note.edit(text)); };
    const elsewhere = async (path, text) => {
      if (text === null) disk.delete(path); else disk.set(path, text);
      await act(async () => useApp.setState((s) => ({ notesVersion: s.notesVersion + 1 })));
      await settle();
    };

    await open("a.md");
    assert.deepEqual([note.status, note.content, note.save], ["ready", "one", "saved"]);

    // An untouched note follows changes made elsewhere.
    await elsewhere("a.md", "two");
    assert.deepEqual([note.content, note.save], ["two", "saved"]);

    // Two saves in a row do not conflict with each other.
    await type("two mine");
    await act(async () => { void note.saveNow(); note.edit("two mine more"); await note.saveNow(); });
    assert.deepEqual([disk.get("a.md"), note.save], ["two mine more", "saved"]);

    // Someone else changes the note while this edit is unsaved.
    await type("my draft");
    await elsewhere("a.md", "their text");
    await settle(650);
    assert.deepEqual([disk.get("a.md"), note.content, note.save], ["their text", "my draft", "conflict"]);

    // Typing on does not save over it, and neither does leaving the note.
    const refused = writes.mock.callCount();
    await type("my draft, longer");
    await settle(650);
    await open("b.md");
    assert.equal(note.content, "other");
    assert.deepEqual([writes.mock.callCount(), disk.get("a.md")], [refused, "their text"]);
    await open("a.md");
    assert.deepEqual([note.content, note.save], ["my draft, longer", "conflict"]);

    // If it changes again before the person answers, they are asked again.
    disk.set("a.md", "their newer text");
    await act(async () => note.resolve("mine"));
    await settle();
    assert.deepEqual([disk.get("a.md"), note.save], ["their newer text", "conflict"]);
    await act(async () => note.resolve("mine"));
    await settle();
    assert.deepEqual([disk.get("a.md"), note.save], ["my draft, longer", "saved"]);

    await type("not wanted");
    await elsewhere("a.md", "theirs again");
    await act(async () => { await note.saveNow(); });
    await act(async () => note.resolve("theirs"));
    assert.deepEqual([disk.get("a.md"), note.content, note.save], ["theirs again", "theirs again", "saved"]);

    // A note deleted elsewhere stays deleted until the person asks for their text back.
    await type("still writing");
    await elsewhere("a.md", null);
    await act(async () => { await note.saveNow(); });
    assert.deepEqual([disk.has("a.md"), note.save, note.gone], [false, "conflict", true]);
    await act(async () => note.resolve("mine"));
    await settle();
    assert.deepEqual([disk.get("a.md"), note.save], ["still writing", "saved"]);

    // Leaving with an unsaved edit saves it.
    await type("last words");
    await open("b.md");
    assert.equal(disk.get("a.md"), "last words");
    await act(async () => root.unmount());
    window.document.querySelector("#root").innerHTML = "";
  });

  it("handles checklist Enter and Backspace without flashing, `&nbsp;`, or indenting items below (Bugs #2 & #3)", async (t) => {
    const window = setupDom(t);
    const { createNoteEditorExtensions: buildExtensions } = await import("../src/features/notes/noteEditorExtensions.ts");
    const makeEd = (md) =>
      new Editor({
        element: document.querySelector("#ed"),
        extensions: buildExtensions("Write..."),
        content: md,
        contentType: "markdown",
      });

      // 1. Bug #2: Single checklist -> Enter -> Backspace removes checkbox cleanly and lets Backspace edit prior line
      {
        const ed = makeEd("- [ ] Buy milk");
        const end = findTextRange(ed.state.doc, "Buy milk").to;
        ed.commands.setTextSelection(end);
        assert.equal(pressKey(ed, window, "Enter"), true);
        assert.equal(ed.state.doc.firstChild.childCount, 2);

        // First Backspace immediately deletes the new empty checkbox and returns to "Buy milk|"
        assert.equal(pressBackspace(ed, window), true);
        assert.equal(ed.state.doc.firstChild.type.name, "taskList");
        assert.equal(ed.state.doc.firstChild.childCount, 1);
        assert.equal(ed.state.selection.from, findTextRange(ed.state.doc, "Buy milk").to);

        // Continuing to hold Backspace smoothly deletes characters of "Buy milk"
        for (let i = 0; i < 4; i++) pressBackspace(ed, window);
        assert.equal(ed.getMarkdown().trim(), "- [ ] Buy");
        assert.equal(ed.getMarkdown().includes("&nbsp;"), false);
        ed.destroy();
      }

      // 2. Bug #2 (double Enter): exits task list cleanly into plain paragraph with zero `&nbsp;`
      {
        const ed = makeEd("- [ ] Buy milk");
        ed.commands.setTextSelection(findTextRange(ed.state.doc, "Buy milk").to);
        assert.equal(pressKey(ed, window, "Enter"), true);
        assert.equal(pressKey(ed, window, "Enter"), true);
        assert.equal(ed.state.doc.childCount, 2);
        assert.equal(ed.state.doc.child(0).type.name, "taskList");
        assert.equal(ed.state.doc.child(1).type.name, "paragraph");
        assert.equal(ed.getMarkdown().includes("&nbsp;"), false);
        ed.destroy();
      }

      // 3. Bug #3 (flat checklist middle): Enter after First -> Backspace leaves single flat taskList with zero indents
      {
        const ed = makeEd("- [ ] First\n- [ ] Second\n- [ ] Third");
        ed.commands.setTextSelection(findTextRange(ed.state.doc, "First").to);
        pressKey(ed, window, "Enter");
        assert.equal(ed.state.doc.firstChild.childCount, 4);
        assert.equal(pressBackspace(ed, window), true);
        assert.equal(ed.state.doc.childCount, 1, "expected one contiguous taskList");
        assert.equal(ed.state.doc.firstChild.childCount, 3);
        assert.equal(ed.state.selection.from, findTextRange(ed.state.doc, "First").to);
        assert.equal(ed.getMarkdown().trim(), "- [ ] First\n- [ ] Second\n- [ ] Third");
        ed.destroy();
      }

      // 4. Bug #3 (nested checklist middle): Enter after Child 1 -> Backspace must NOT indent Child 2 or Child 3!
      {
        const md = ["- [ ] Parent", "  - [ ] Child 1", "  - [ ] Child 2", "  - [ ] Child 3"].join("\n");
        const ed = makeEd(md);
        ed.commands.setTextSelection(findTextRange(ed.state.doc, "Child 1").to);
        pressKey(ed, window, "Enter");
        assert.equal(pressBackspace(ed, window), true);
        assert.equal(ed.state.selection.from, findTextRange(ed.state.doc, "Child 1").to);
        assert.equal(ed.getMarkdown().trim(), md);
        ed.destroy();
      }

      // 5. Bug #3 (parent with nested children): Enter at end of Parent -> inserts child cleanly; Backspace removes it
      {
        const md = ["- [ ] Parent", "  - [ ] Child 1", "  - [ ] Child 2"].join("\n");
        const ed = makeEd(md);
        ed.commands.setTextSelection(findTextRange(ed.state.doc, "Parent").to);
        assert.equal(pressKey(ed, window, "Enter"), true);
        // Should be nested at index 0 before Child 1, keeping Child 1 & Child 2 under Parent!
        assert.equal(pressBackspace(ed, window), true);
        assert.equal(ed.state.selection.from, findTextRange(ed.state.doc, "Parent").to);
        assert.equal(ed.getMarkdown().trim(), md);
        ed.destroy();
      }

      // 6. Nested checklist double-Enter in middle: exits cleanly to outer sibling without indenting Child 2 under empty item
      {
        const md = ["- [ ] Parent", "  - [ ] Child 1", "  - [ ] Child 2"].join("\n");
        const ed = makeEd(md);
        ed.commands.setTextSelection(findTextRange(ed.state.doc, "Child 1").to);
        pressKey(ed, window, "Enter");
        pressKey(ed, window, "Enter");
        assert.equal(
          ed.getMarkdown().trim(),
          ["- [ ] Parent", "  - [ ] Child 1", "  - [ ] Child 2", "- [ ]"].join("\n").replace(/- \[ \]$/, "- [ ] ") .trimEnd(),
        );
        // More specifically verify structure directly: Parent keeps Child 1 & Child 2, outer list has empty 2nd taskItem
        const outerList = ed.state.doc.firstChild;
        assert.equal(outerList.childCount, 2);
        assert.equal(outerList.child(0).child(1).childCount, 2, "Parent keeps both Child 1 and Child 2");
        assert.equal(outerList.child(1).textContent, "");
        ed.destroy();
      }

      // 7. Non-empty item Backspace merge & first-item uncheck
      {
        const ed = makeEd("- [ ] First\n- [ ] Second\n- [ ] Third");
        ed.commands.setTextSelection(findTextRange(ed.state.doc, "Second").from);
        assert.equal(pressBackspace(ed, window), true);
        assert.equal(ed.getMarkdown().trim(), "- [ ] FirstSecond\n- [ ] Third");

        ed.commands.setTextSelection(findTextRange(ed.state.doc, "FirstSecond").from);
        assert.equal(pressBackspace(ed, window), true);
        assert.equal(ed.state.doc.child(0).type.name, "paragraph");
        assert.equal(ed.state.doc.child(0).textContent, "FirstSecond");
        assert.equal(ed.state.doc.child(1).type.name, "taskList");
        ed.destroy();
      }

      // 8. Nested bullet list parity: Enter after Child 1 -> Backspace keeps Child 2 un-indented
      {
        const md = ["- Parent", "  - Child 1", "  - Child 2"].join("\n");
        const ed = makeEd(md);
        ed.commands.setTextSelection(findTextRange(ed.state.doc, "Child 1").to);
        pressKey(ed, window, "Enter");
        assert.equal(pressBackspace(ed, window), true);
        assert.equal(ed.state.selection.from, findTextRange(ed.state.doc, "Child 1").to);
        assert.equal(ed.getMarkdown().trim(), md);
        ed.destroy();
      }

      // 9. Sole nested item with grandchild: Backspace at start of Child merges into Parent and promotes Grandchild
      {
        const md = ["- [ ] Parent", "  - [ ] Child", "    - [ ] Grandchild"].join("\n");
        const ed = makeEd(md);
        ed.commands.setTextSelection(findTextRange(ed.state.doc, "Child").from);
        assert.equal(pressBackspace(ed, window), true);
        assert.equal(ed.getMarkdown().trim(), ["- [ ] ParentChild", "  - [ ] Grandchild"].join("\n"));
        ed.destroy();
      }
  });

  it("supports `- [ ] ` / `- [x] ` markdown typing rules and empty `- [ ]` parsing without escaping", async (t) => {
    const window = setupDom(t);
    const { createNoteEditorExtensions } = await import("../src/features/notes/noteEditorExtensions.ts");

    const ed = new Editor({
      element: document.querySelector("#ed"),
      extensions: createNoteEditorExtensions("Write..."),
      content: "",
      contentType: "markdown",
    });

    // Typing "- [ ] Walk dog", Enter, then "[x] Ship fix" (actually "- [x] " works even as 2nd line when converted)
    ed.commands.setTextSelection(1);
    typeText(ed, "- [ ] Walk dog");
    assert.equal(ed.state.doc.firstChild.type.name, "taskList");
    assert.equal(ed.state.doc.firstChild.child(0).attrs.checked, false);

    pressKey(ed, window, "Enter");
    typeText(ed, "Ship fix");
    assert.match(ed.getMarkdown(), /- \[ \] Walk dog\n- \[ \] Ship fix/);

    // Typing "- Bullet", Enter, then "[ ] Task" converts only line 2 into a task item
    ed.commands.setContent("", { contentType: "markdown" });
    ed.commands.setTextSelection(1);
    typeText(ed, "- Bullet");
    pressKey(ed, window, "Enter");
    typeText(ed, "[x] Task");
    assert.equal(ed.state.doc.child(0).type.name, "bulletList");
    assert.equal(ed.state.doc.child(1).type.name, "taskList");
    assert.equal(ed.state.doc.child(1).child(0).attrs.checked, true);
    assert.equal(ed.getMarkdown().trim(), "- Bullet\n\n- [x] Task");

    // Parsing "- [ ] First\n- [ ]\n- [ ] Second" produces 3 clean task items
    ed.commands.setContent("- [ ] First\n- [ ]\n- [ ] Second", { contentType: "markdown" });
    assert.equal(ed.state.doc.firstChild.type.name, "taskList");
    assert.equal(ed.state.doc.firstChild.childCount, 3);
    assert.equal(ed.state.doc.firstChild.child(1).textContent, "");
    assert.equal(ed.getMarkdown().includes("\\["), false);

    ed.destroy();
  });

  it("clamps right/left gutter and margin-gap drags inside the target block and preserves interactive targets & memoized editorProps (Bug #1)", async (t) => {
    const window = setupDom(t);
    const { act, createElement: el } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { Tooltip } = await import("radix-ui");
    const { useApp } = await import("../src/lib/store.ts");
    const { RichNoteEditor } = await import("../src/features/notes/RichNoteEditor.tsx");

    const prevSettings = useApp.getState().settings;
    t.after(() => {
      useApp.setState({ settings: prevSettings });
    });

    const rect = (left, top, width, height) => ({
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
      toJSON() { return this; },
    });

    const sampleMd = [
      "# Heading",
      "",
      "First paragraph here.",
      "",
      "Second paragraph here.",
      "",
      "Third paragraph here.",
      "",
      "- [ ] First task item",
      "- [ ] Second task item",
      "- [ ] Third task item",
    ].join("\n");

    for (const width of [1280, 360]) {
      window.innerWidth = width;
      const gutter = width >= 1024 ? 200 : 24;
      const contentWidth = width - gutter * 2;
      const root = createRoot(document.querySelector("#root"));
      let latestMd = sampleMd;

      try {
        await act(async () => {
          useApp.setState({ settings: { ...prevSettings, locale: "en" } });
          root.render(
            el(
              Tooltip.Provider,
              null,
              el(RichNoteEditor, {
                noteKey: "pointer-clamping.md",
                value: latestMd,
                externalRevision: 0,
                placeholder: "Write...",
                ariaLabel: "Notes editor",
                onChange: (md) => { latestMd = md; },
                onSaveNow: () => {},
                onBlurSave: () => {},
              }),
            ),
          );
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 30));
        });

        const tiptapEl = document.querySelector(".notes-editor .tiptap");
        const pmView = tiptapEl?.editor?.view;
        assert.ok(pmView, `expected ProseMirror view at width ${width}`);

        // Verify RichNoteEditor re-renders do not call pmView.setProps (options are memoized)
        let setPropsCalls = 0;
        const origSetProps = pmView.setProps.bind(pmView);
        pmView.setProps = (...args) => {
          setPropsCalls += 1;
          return origSetProps(...args);
        };
        await act(async () => {
          root.render(
            el(
              Tooltip.Provider,
              null,
              el(RichNoteEditor, {
                noteKey: "pointer-clamping.md",
                value: `${latestMd}\n\nStale update`,
                externalRevision: 0,
                placeholder: "Write...",
                ariaLabel: "Notes editor",
                onChange: (md) => { latestMd = md; },
                onSaveNow: () => {},
                onBlurSave: () => {},
              }),
            ),
          );
        });
        assert.equal(setPropsCalls, 0, `re-render at unchanged revision must not call view.setProps at width ${width}`);

        // Assign realistic geometry to every heading and paragraph block
        const h1 = tiptapEl.querySelector("h1");
        const allPs = [...tiptapEl.querySelectorAll("p")];
        assert.equal(allPs.length, 6, "expected 3 top paragraphs + 3 task paragraphs");
        const p1 = allPs[0];
        const p2 = allPs[1];
        const p3 = allPs[2];
        const t1 = allPs[3];
        const t2 = allPs[4];
        const t3 = allPs[5];

        const blockGeometry = [
          { el: h1, needle: "Heading", r: rect(gutter, 120, contentWidth, 34) },
          { el: p1, needle: "First paragraph here.", r: rect(gutter, 174, contentWidth, 26) },
          { el: p2, needle: "Second paragraph here.", r: rect(gutter, 220, contentWidth, 26) },
          { el: p3, needle: "Third paragraph here.", r: rect(gutter, 266, contentWidth, 26) },
          { el: t1, needle: "First task item", r: rect(gutter + 28, 312, contentWidth - 28, 26) },
          { el: t2, needle: "Second task item", r: rect(gutter + 28, 344, contentWidth - 28, 26) },
          { el: t3, needle: "Third task item", r: rect(gutter + 28, 376, contentWidth - 28, 26) },
        ].map((b) => ({ ...b, range: findTextRange(pmView.state.doc, b.needle) }));

        for (const b of blockGeometry) {
          b.el.getBoundingClientRect = () => b.r;
        }
        tiptapEl.getBoundingClientRect = () => rect(0, 100, width, 600);

        // Geometry-aware posAtCoords & coordsAtPos reproducing Chromium padding snaps if coordinates weren't clamped
        pmView.posAtCoords = ({ left, top }) => {
          const hit = blockGeometry.find((b) => top >= b.r.top && top <= b.r.bottom);
          if (!hit) return { pos: 0, inside: -1 };
          if (left < hit.r.left) return { pos: 0, inside: -1 };
          if (left > hit.r.right) return { pos: hit.range.to + 1, inside: -1 };
          const ratio = Math.max(0, Math.min(1, (left - hit.r.left) / hit.r.width));
          const pos = Math.round(hit.range.from + ratio * (hit.range.to - hit.range.from));
          return { pos, inside: hit.range.from - 1 };
        };
        pmView.coordsAtPos = (pos) => {
          const b = blockGeometry.find((entry) => pos >= entry.range.from && pos <= entry.range.to);
          if (!b) return rect(gutter, 120, 1, 20);
          const len = Math.max(1, b.range.to - b.range.from);
          const x = b.r.left + ((pos - b.range.from) / len) * b.r.width;
          return rect(x, b.r.top, 2, b.r.height);
        };

        const dispatchDrag = async (startX, startY, endX, endY, target = tiptapEl) => {
          await act(async () => {
            target.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: startX, clientY: startY }));
            window.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, cancelable: true, buttons: 1, clientX: (startX + endX) / 2, clientY: (startY + endY) / 2 }));
            window.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, cancelable: true, buttons: 1, clientX: endX, clientY: endY }));
            window.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0, clientX: endX, clientY: endY }));
          });
        };

        // Trial 1G: right padding -> left padding on middle paragraph
        await dispatchDrag(width - 4, 232, 6, 232);
        assert.equal(
          editorSelectionSliceText(tiptapEl.editor),
          "Second paragraph here.",
          `right-to-left gutter drag must select only middle paragraph at width ${width}`,
        );

        // Trial 1C / B3: right edge -> left padding 6px BELOW middle paragraph (in margin gap above p3)
        await dispatchDrag(gutter + contentWidth - 2, 232, 6, 252);
        assert.equal(
          editorSelectionSliceText(tiptapEl.editor),
          "Second paragraph here.",
          `margin-gap drag release below paragraph must stay within p2 and never cross into p3 at width ${width}`,
        );

        // Trial 1E / Sidebar: right edge -> outside editor to far left (x = 1)
        await dispatchDrag(gutter + contentWidth - 2, 232, 1, 232);
        assert.equal(
          editorSelectionSliceText(tiptapEl.editor),
          "Second paragraph here.",
          `out-of-bounds left drag release must remain intact at width ${width}`,
        );

        // Trial A3: right padding -> left padding across checkbox item
        await dispatchDrag(width - 4, 356, 6, 356);
        assert.equal(
          editorSelectionSliceText(tiptapEl.editor),
          "Second task item",
          `checkbox gutter drag must select only target task item at width ${width}`,
        );

        // Double-click word selection, double-click-and-drag, and triple-click paragraph selection
        const pointerPlugin = pmView.state.plugins.find((p) => p.spec?.key?.key?.startsWith("notePointerSelection"));
        assert.ok(pointerPlugin, "expected notePointerSelection ProseMirror plugin");

        const paragraphHit = blockGeometry.find((b) => b.needle === "Second paragraph here.");
        assert.ok(paragraphHit);
        const paragraphLen = paragraphHit.needle.length;
        const xForOffset = (off) => paragraphHit.r.left + (off / paragraphLen) * paragraphHit.r.width;
        const wordX = xForOffset("Second para".length);
        const secondWordX = xForOffset("Sec".length);

        await act(async () => {
          tiptapEl.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 2, clientX: wordX, clientY: 232 }));
          window.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0, clientX: wordX, clientY: 232 }));
        });
        assert.equal(editorSelectionSliceText(tiptapEl.editor), "paragraph", `double-click must select exact word at width ${width}`);

        // Double-click + drag leftward onto "Second" extends selection to "Second paragraph"
        await act(async () => {
          tiptapEl.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 2, clientX: wordX, clientY: 232 }));
          window.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, cancelable: true, buttons: 1, clientX: secondWordX, clientY: 232 }));
          window.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0, clientX: secondWordX, clientY: 232 }));
        });
        assert.equal(editorSelectionSliceText(tiptapEl.editor), "Second paragraph", `double-click drag must extend by word at width ${width}`);

        // Triple-click right after double-click must select full paragraph (must NOT bail out via isPointInCurrentSelection)
        await act(async () => {
          tiptapEl.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 3, clientX: wordX, clientY: 232 }));
          window.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0, clientX: wordX, clientY: 232 }));
        });
        assert.equal(editorSelectionSliceText(tiptapEl.editor), "Second paragraph here.", `triple-click must select full paragraph at width ${width}`);

        // Interactive targets (checkbox <input>) are ignored by NotePointerSelection so TaskItem handles them natively
        const checkboxInput = tiptapEl.querySelector('ul[data-type="taskList"] input[type="checkbox"]');
        assert.ok(checkboxInput);
        const beforeSel = { from: pmView.state.selection.from, to: pmView.state.selection.to };
        const cbEv = new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: gutter + 6, clientY: 320 });
        Object.defineProperty(cbEv, "target", { value: checkboxInput });
        assert.equal(pointerPlugin.props.handleDOMEvents.mousedown(pmView, cbEv), false, "NotePointerSelection must bail on checkbox mousedown");
        assert.equal(pmView.state.selection.from, beforeSel.from);
        assert.equal(pmView.state.selection.to, beforeSel.to);
      } finally {
        await act(async () => root.unmount());
        await new Promise((r) => setTimeout(r, 25));
        document.querySelector("#root").innerHTML = "";
      }
    }
  });

  it("handles macOS Backspace modifiers, mixed nested bullet/task lists, and omits `&nbsp;` in blank paragraphs", async (t) => {
    const window = setupDom(t);
    const { createNoteEditorExtensions } = await import("../src/features/notes/noteEditorExtensions.ts");
    const makeEd = (md) =>
      new Editor({
        element: document.querySelector("#ed"),
        extensions: createNoteEditorExtensions("Write..."),
        content: md,
        contentType: "markdown",
      });

    // 1. Shift-Backspace, Alt-Backspace, and Ctrl-h delete empty checkboxes cleanly without nesting or extra paragraphs
    for (const [label, opts] of [
      ["Shift-Backspace", { shiftKey: true }],
      ["Alt-Backspace", { altKey: true }],
      ["Ctrl-h", { ctrlKey: true, overrideKey: "h" }],
    ]) {
      const ed = makeEd("- [ ] Alpha\n- [ ] \n- [ ] Beta");
      const emptyTaskParagraph = ed.state.doc.firstChild.child(1);
      assert.equal(emptyTaskParagraph.textContent, "");
      const emptyPos = findTextRange(ed.state.doc, "Alpha").to + 4;
      ed.commands.setTextSelection(emptyPos);
      assert.equal(pressKey(ed, window, opts.overrideKey ?? "Backspace", opts), true, `${label} should be handled cleanly`);
      assert.equal(ed.state.doc.childCount, 1);
      assert.equal(ed.state.doc.firstChild.childCount, 2, `${label} should remove empty item cleanly`);
      assert.equal(ed.getMarkdown().trim(), "- [ ] Alpha\n- [ ] Beta");
      ed.destroy();
    }

    // 2. Alt-Backspace with text before cursor does NOT hijack line/word deletion
    {
      const ed = makeEd("- [ ] Alpha beta");
      ed.commands.setTextSelection(findTextRange(ed.state.doc, "Alpha beta").to);
      assert.equal(pressKey(ed, window, "Backspace", { altKey: true }), false);
      ed.destroy();
    }

    // 3. Enter at end of checkbox with nested bulletList keeps nested bullets under parent, Backspace restores
    {
      const md = ["- [ ] Parent task", "  - Sub bullet 1", "  - Sub bullet 2"].join("\n");
      const ed = makeEd(md);
      ed.commands.setTextSelection(findTextRange(ed.state.doc, "Parent task").to);
      assert.equal(pressKey(ed, window, "Enter"), true);
      const parentItem = ed.state.doc.firstChild.child(0);
      assert.equal(parentItem.child(1).type.name, "bulletList");
      assert.equal(parentItem.child(1).childCount, 3, "new child goes at top of nested bulletList under Parent task");
      assert.equal(pressBackspace(ed, window), true);
      assert.equal(ed.getMarkdown().trim(), md);
      ed.destroy();
    }

    // 4. Enter at end of bullet with nested taskList keeps nested tasks under parent bullet, Backspace restores
    {
      const md = ["- Category", "  - [ ] Task 1", "  - [ ] Task 2"].join("\n");
      const ed = makeEd(md);
      ed.commands.setTextSelection(findTextRange(ed.state.doc, "Category").to);
      assert.equal(pressKey(ed, window, "Enter"), true);
      const categoryItem = ed.state.doc.firstChild.child(0);
      assert.equal(categoryItem.child(1).type.name, "taskList");
      assert.equal(categoryItem.child(1).childCount, 3, "new task goes at top of nested taskList under Category");
      assert.equal(pressBackspace(ed, window), true);
      assert.equal(ed.getMarkdown().trim(), md);
      ed.destroy();
    }

    // 5. Multiple blank paragraphs omit `&nbsp;`, while legacy `&nbsp;` still parses into empty paragraphs
    {
      const ed = makeEd("# Title\n\n&nbsp;\n\n&nbsp;\n\nParagraph");
      assert.equal(ed.state.doc.childCount, 4);
      assert.equal(ed.state.doc.child(1).type.name, "paragraph");
      assert.equal(ed.state.doc.child(1).content.size, 0);
      assert.equal(ed.state.doc.child(2).type.name, "paragraph");
      assert.equal(ed.state.doc.child(2).content.size, 0);
      assert.equal(ed.getMarkdown().includes("&nbsp;"), false);
      assert.equal(ed.getMarkdown().includes("\u00a0"), false);

      // Creating consecutive empty paragraphs interactively also produces zero `&nbsp;`
      ed.commands.setContent("First line", { contentType: "markdown" });
      ed.commands.setTextSelection(findTextRange(ed.state.doc, "First line").to);
      pressKey(ed, window, "Enter");
      pressKey(ed, window, "Enter");
      pressKey(ed, window, "Enter");
      typeText(ed, "Later line");
      assert.equal(ed.getMarkdown().includes("&nbsp;"), false);
      assert.equal(ed.getMarkdown().includes("\u00a0"), false);
      ed.destroy();
    }
  });

  it("disables the Notes tab, Command Palette entry, and /notes editor while Notion is active and re-enables them on switch", async (t) => {
    const window = setupDom(t);
    const prevResize = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
    const prevPointer = Object.getOwnPropertyDescriptor(globalThis, "PointerEvent");
    const prevFetch = globalThis.fetch;
    class ShimPointerEvent extends window.MouseEvent {
      constructor(type, params = {}) {
        super(type, params);
        this.pointerType = params.pointerType ?? "mouse";
        this.pointerId = params.pointerId ?? 1;
      }
    }
    Object.defineProperty(window, "PointerEvent", { configurable: true, value: ShimPointerEvent });
    Object.defineProperty(globalThis, "PointerEvent", { configurable: true, value: ShimPointerEvent });
    window.requestAnimationFrame = globalThis.requestAnimationFrame;
    window.cancelAnimationFrame = globalThis.cancelAnimationFrame;
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      value: class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    });
    window.matchMedia = () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    });
    let notesFetches = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/notes/file")) {
        return new Response(
          JSON.stringify({ path: "To-Do.md", content: "# To-Do\n\n- [ ] Ship feature\n", updatedAt: 1 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/notes")) {
        notesFetches++;
        return new Response(
          JSON.stringify({
            config: { provider: "builtin" },
            workspace: {
              provider: "builtin",
              rootPath: "/Users/alice/Notes",
              tree: [{ kind: "note", name: "To-Do.md", path: "To-Do.md" }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    };
    t.after(() => {
      globalThis.fetch = prevFetch;
      if (prevResize) Object.defineProperty(globalThis, "ResizeObserver", prevResize);
      else delete globalThis.ResizeObserver;
      if (prevPointer) Object.defineProperty(globalThis, "PointerEvent", prevPointer);
      else delete globalThis.PointerEvent;
    });

    const { act, createElement: el } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { MemoryRouter, Route, Routes, useLocation } = await import("react-router");
    const { Tooltip } = await import("radix-ui");
    const { useApp } = await import("../src/lib/store.ts");
    const { Shell } = await import("../src/app/Shell.tsx");
    const { CommandPalette } = await import("../src/app/CommandPalette.tsx");
    const { NotesPage } = await import("../src/features/notes/NotesPage.tsx");

    const prevState = useApp.getState();
    t.after(() => {
      useApp.setState({
        settings: prevState.settings,
        navOpen: prevState.navOpen,
        navCollapsed: prevState.navCollapsed,
        paletteOpen: prevState.paletteOpen,
      });
    });

    const setNotesProvider = async (notes) => {
      await act(async () => {
        useApp.setState((s) => ({ settings: { ...s.settings, locale: "en", notes } }));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    };

    function PathMarker() {
      const loc = useLocation();
      return el("div", { "data-testid": "current-path" }, `${loc.pathname}${loc.search}`);
    }

    const container = window.document.getElementById("root");
    const root = createRoot(container);
    let directContainer = null;
    let directRoot = null;
    try {
      await act(async () => {
        useApp.setState((s) => ({
          settings: { ...s.settings, locale: "en", notes: { provider: "builtin" } },
          navOpen: false,
          navCollapsed: false,
          paletteOpen: false,
        }));
        root.render(
          el(
            Tooltip.Provider,
            { delayDuration: 0, skipDelayDuration: 0 },
            el(
              MemoryRouter,
              { initialEntries: ["/"] },
              el(
                Routes,
                null,
                el(
                  Route,
                  { element: el(Shell) },
                  el(Route, { index: true, element: el(PathMarker) }),
                  el(Route, { path: "notes", element: el("div", null, el(PathMarker), el(NotesPage)) }),
                  el(Route, { path: "settings", element: el(PathMarker) }),
                ),
              ),
              el(CommandPalette),
            ),
          ),
        );
      });

      // 1. Default (built-in Notes): Notes tab is an active link in the sidebar.
      assert.ok(window.document.querySelector('a[href="/notes"]'), "Notes tab should be an enabled link for built-in Notes");
      assert.equal(
        window.document.querySelector('button[disabled][aria-label*="Notes"]'),
        null,
        "Notes tab should not be disabled for built-in Notes",
      );

      // 2. Switch to Notion: Notes tab becomes disabled in BOTH desktop sidebar and mobile drawer.
      await setNotesProvider({ provider: "notion" });
      await act(async () => {
        useApp.setState({ navOpen: true });
      });
      assert.equal(window.document.querySelector('a[href="/notes"]'), null, "Notes link must not render while Notion is active");
      const disabledBtns = [...window.document.querySelectorAll('button[disabled][aria-disabled="true"]')].filter((b) =>
        b.textContent?.includes("Notes"),
      );
      assert.equal(disabledBtns.length, 2, "Both desktop sidebar and mobile drawer should render a disabled Notes button");
      for (const btn of disabledBtns) {
        assert.ok(btn.textContent?.includes("Notion"), "Disabled Notes button should show the Notion badge");
        assert.match(btn.getAttribute("aria-label") ?? "", /disabled while Notion/i);
      }
      await act(async () => {
        disabledBtns[0].click();
      });
      assert.equal(window.document.querySelector('[data-testid="current-path"]')?.textContent, "/");

      // 3. Command Palette omits Notes while Notion is active, and restores it for Obsidian / Built-in.
      await act(async () => {
        useApp.setState({ navOpen: false, paletteOpen: true });
      });
      const paletteInput = window.document.querySelector('input[placeholder]');
      assert.ok(paletteInput, "Command palette input should be open");
      const setInputValue = (input, value) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        setter.call(input, value);
        input.dispatchEvent(new window.Event("input", { bubbles: true }));
      };
      await act(async () => {
        setInputValue(paletteInput, "Notes");
      });
      const paletteButtonsNotion = [...window.document.querySelectorAll('[role="dialog"] button')].map((b) => b.textContent ?? "");
      assert.equal(paletteButtonsNotion.some((txt) => txt.trim() === "Notes"), false, "Command palette must omit Notes while Notion is active");

      // 4. Switch to Obsidian: Notes tab and Command Palette entry immediately re-enable.
      await setNotesProvider({ provider: "obsidian", path: "/Users/alice/Vault" });
      assert.ok(window.document.querySelector('a[href="/notes"]'), "Notes tab must re-enable when switching to Obsidian");
      const paletteButtonsObsidian = [...window.document.querySelectorAll('[role="dialog"] button')].map((b) => b.textContent ?? "");
      assert.equal(paletteButtonsObsidian.some((txt) => txt.trim() === "Notes"), true, "Command palette must restore Notes for Obsidian");
      await act(async () => {
        useApp.setState({ paletteOpen: false });
      });

      // 5. Direct /notes route under Notion shows disabled notice with Settings link and skips GET /notes; switching back to Built-in loads editor.
      await setNotesProvider({ provider: "notion" });
      directContainer = window.document.createElement("div");
      window.document.body.appendChild(directContainer);
      directRoot = createRoot(directContainer);
      notesFetches = 0;
      await act(async () => {
        directRoot.render(
          el(
            Tooltip.Provider,
            { delayDuration: 0, skipDelayDuration: 0 },
            el(
              MemoryRouter,
              { initialEntries: ["/notes"] },
              el(
                Routes,
                null,
                el(Route, { path: "/notes", element: el(NotesPage) }),
                el(Route, { path: "/settings", element: el(PathMarker) }),
              ),
            ),
          ),
        );
      });
      assert.equal(notesFetches, 0, "NotesPage must not fetch local notes while Notion is active");
      assert.ok(directContainer.textContent?.includes("Notes editor is unavailable with Notion"));
      assert.ok(directContainer.querySelector('a[href="/settings?section=notes"]'), "Disabled page should link to Notes settings");
      assert.equal(directContainer.querySelector('aside[aria-label="Notes folders and files"]'), null, "Editor tree must not mount while Notion is active");

      // Switch back to Built-in Notes: NotesPage immediately loads and re-enables the editor.
      await setNotesProvider({ provider: "builtin" });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.ok(notesFetches >= 1, "NotesPage should fetch notes once switched back to Built-in Notes");
      assert.ok(directContainer.querySelector('aside[aria-label="Notes folders and files"]'), "Notes editor tree should mount once re-enabled");
    } finally {
      await act(async () => {
        directRoot?.unmount();
        root.unmount();
      });
      // Drain any pending TipTap / Radix microtasks or timers before setupDom tears down globalThis.window.
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      directContainer?.remove();
    }
  });

  // A note as another app might write it. Each part is something the editor has no formatting button for.
  const FOREIGN_NOTE = [
    "---",
    "open: panorama",
    "tile: wide",
    "---",
    "# Launch plan",
    "Read [[launch]] first, then [[road_map|the road map]] and ![[diagram.png]].",
    "",
    "<!-- tile: wide -->",
    "",
    "- [ ] one",
    "- [/] two",
    "- [x] three",
    "",
    "````markdown",
    "```chart line months",
    "Jan 4",
    "```",
    "````",
    "",
    "```chart line months",
    "Feb 6",
    "```",
    "",
    "Keep \\[\\[these\\]\\] literal, and [these] and snake_case & 2 * 3 too.",
    "",
    "Last line.",
    "",
  ].join("\n");

  function openInEditor(createNoteEditorExtensions, markdown) {
    return new Editor({
      element: document.querySelector("#ed"),
      extensions: createNoteEditorExtensions("Write..."),
      content: markdown,
      contentType: "markdown",
    });
  }

  function typeAfter(view, needle, text) {
    const { to } = findTextRange(view.state.doc, needle);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, to)));
    typeText({ view, get state() { return view.state; } }, text);
  }

  it("autosaves one typed character without rewriting Markdown from other apps", async (t) => {
    setupDom(t);
    const { act, createElement: el } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { Tooltip } = await import("radix-ui");
    const { MemoryRouter } = await import("react-router");
    const { api } = await import("../src/lib/api.ts");
    const { useApp } = await import("../src/lib/store.ts");
    const { NotesPage } = await import("../src/features/notes/NotesPage.tsx");
    const prevSettings = useApp.getState().settings;

    let disk = FOREIGN_NOTE;
    const workspace = { provider: "obsidian", rootPath: "/tmp/notes", tree: [{ kind: "note", name: "plan.md", path: "plan.md", updatedAt: 1 }] };
    t.mock.method(api, "getNotes", async () => ({ config: { provider: "obsidian" }, workspace }));
    t.mock.method(api, "readNote", async (path) => ({ path, name: "plan", content: disk, updatedAt: 1 }));
    const writes = t.mock.method(api, "writeNote", async (path, content) => {
      disk = content;
      return { note: { path, name: "plan", content, updatedAt: 2 }, workspace };
    });

    // Two rounds of open, type, wait for autosave, close.
    let expected = FOREIGN_NOTE;
    for (const [round, line] of ["Last line.", "Last line.!"].entries()) {
      const root = createRoot(document.querySelector("#root"));
      await act(async () => {
        useApp.setState({ settings: { ...prevSettings, locale: "en" } });
        root.render(el(Tooltip.Provider, null, el(MemoryRouter, null, el(NotesPage))));
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      const view = document.querySelector(".notes-editor .tiptap")?.editor?.view;
      assert.ok(view, "the note opens in the rich editor");
      assert.equal(writes.mock.callCount(), round, "opening a note must not save it");
      await act(async () => {
        typeAfter(view, line, "!");
        await new Promise((r) => setTimeout(r, 700));
      });
      expected = expected.replace(line, `${line}!`);
      assert.equal(writes.mock.callCount(), round + 1);
      assert.equal(disk, expected, `round ${round + 1} changes only the typed character`);
      await act(async () => root.unmount());
      await new Promise((r) => setTimeout(r, 25));
    }
    useApp.setState({ settings: prevSettings });
  });

  it("keeps wikilinks, task states, comments, fences and front matter through edits beside and inside them", async (t) => {
    setupDom(t);
    const { createNoteEditorExtensions } = await import("../src/features/notes/noteEditorExtensions.ts");

    const edits = [
      // [type after this, this text, what the line says before, and after]
      ["Launch plan", "!", "# Launch plan", "# Launch plan!"],
      [" first, then ", "x", " then [[road_map", " then x[[road_map"],
      ["[[laun", "!", "[[launch]]", "[[laun!ch]]"],
      ["one", "!", "- [ ] one", "- [ ] one!"],
      ["two", "!", "- [/] two", "- [/] two!"],
      ["Jan 4", "!", "Jan 4", "Jan 4!"],
      ["Feb 6", "!", "Feb 6", "Feb 6!"],
      ["panorama", "!", "open: panorama", "open: panorama!"],
      ["<!-- tile", "!", "<!-- tile: wide -->", "<!-- tile!: wide -->"],
      [" literal, and ", "x", "literal, and [these]", "literal, and x[these]"],
      [" too.", "!", " too.", " too.!"],
    ];
    for (const [needle, typed, before, after] of edits) {
      const markdown = FOREIGN_NOTE.replace(before, after);
      const ed = openInEditor(createNoteEditorExtensions, FOREIGN_NOTE);
      typeAfter(ed.view, needle, typed);
      assert.equal(ed.getMarkdown(), markdown, `typing after "${needle}"`);
      ed.destroy();
      const again = openInEditor(createNoteEditorExtensions, markdown);
      assert.equal(again.getMarkdown(), markdown, `reopening after typing "${needle}"`);
      typeAfter(again.view, "Last line.", "?");
      assert.equal(again.getMarkdown(), markdown.replace("Last line.", "Last line.?"));
      again.destroy();
    }
  });

  it("reads back every kind of Markdown as it was written, and keeps it when a line below changes", async (t) => {
    setupDom(t);
    const { createNoteEditorExtensions } = await import("../src/features/notes/noteEditorExtensions.ts");
    const kept = [
      // Text and marks
      "Escaped \\[\\[launch\\]\\], \\*stars\\*, \\# hash and 1\\. dot",
      "snake_case, 2 * 3 < 7 & AT&amp;T, [draft], a footnote[^1] and #tag",
      "_under_ __strong__ *star* **strong** ~~gone~~ `` a ` b ``",
      "[`code`](https://example.com) and **`bold code`** and **[bold link](https://example.org)**",
      "<https://example.com> https://example.org/a_b_c [ref][1] ![alt](https://example.com/a.png \"t\")",
      "Wrapped\nline, hard  \nbreak and slash\\\nbreak",
      "Inline <kbd>K</kbd> %%hidden%% ==marked== $x_1$",
      // Blocks
      "[1]: https://example.com \"Title\"",
      "[^1]: The footnote",
      "<details>\n<summary>More</summary>\nText\n</details>",
      "> [!note] Callout\n> with [[link]]",
      "***",
      "Setext\n===",
      "    indented code",
      "~~~js\nlet a;\n~~~",
      "| a | b |\n|:--|--:|\n| [[x]] | `y` |",
      // Lists
      "* star\n* [ ] task\n    * four spaces\n\t* tab",
      "+ [>] moved\n+ [-] dropped\n+ [X] done",
      "1) paren\n2) two\n   wrapped",
      "1. one\n\n   ```js\n   let a;\n   ```\n1. one again",
      "- loose\n\n- list\n\n  second paragraph",
    ];
    for (const markdown of kept) {
      for (const eol of ["\n", "\r\n"]) {
        const note = `${markdown}\n\nLast line.\n`.replace(/\n/g, eol);
        const ed = openInEditor(createNoteEditorExtensions, note);
        assert.equal(ed.getMarkdown(), note);
        typeAfter(ed.view, "Last line.", "!");
        assert.equal(ed.getMarkdown(), note.replace("Last line.", "Last line.!"));
        ed.destroy();
      }
    }
  });

  it("keeps what the text means when an edit lands inside a block with unusual Markdown", async (t) => {
    setupDom(t);
    const { createNoteEditorExtensions } = await import("../src/features/notes/noteEditorExtensions.ts");
    const cases = [
      // [note, type after this, this text, the note afterwards]
      ["Keep \\[\\[these\\]\\] and \\& too", "too", "!", "Keep \\[\\[these\\]\\] and \\& too!"],
      ["See [`code`](https://example.com) now", "now", "!", "See [`code`](https://example.com) now!"],
      ["Wrapped\nline  \nbreak", "break", "!", "Wrapped\nline  \nbreak!"],
      ["1. one\n   wrapped\n2. two\n\n   ```js\n   let a;\n   ```", "two", "!", "1. one\n   wrapped\n2. two!\n   ```js\n   let a;\n   ```"],
      ["- one\n  wrapped [[x]]\n- two", "two", "!", "- one\n  wrapped [[x]]\n- two!"],
      ["| a | b |\n| --- | --- |\n| [[x]] | y |", "y", "!", /\| \[\[x\]\] +\| y! +\|/],
      ["> quote [[x]]\n> <kbd>K</kbd>", "quote ", "x", "> quote x[[x]]\n> <kbd>K</kbd>"],
      // Typed as text, so it must not turn the wikilink into an embed.
      ["Wow [[x]]", "Wow ", "!", "Wow \\![[x]]"],
      // Text typed beside a bracket from the file must not turn it into a link.
      ["Pick [this] now", "[this]", "(https://example.com)", "Pick \\[this\\](https://example.com) now"],
      // A comment turned into text must not run into the line below it.
      ["<!-- a -->\n# Next", "<!-- a --", "x", "<!-- a --x>\n\n# Next"],
    ];
    for (const [note, needle, typed, expected] of cases) {
      const ed = openInEditor(createNoteEditorExtensions, note);
      const { to } = needle === "[this]" ? { to: 12 } : findTextRange(ed.state.doc, needle);
      ed.commands.setTextSelection(to);
      typeText(ed, typed);
      if (expected instanceof RegExp) assert.match(ed.getMarkdown(), expected);
      else assert.equal(ed.getMarkdown(), expected);
      ed.destroy();
    }
  });

  it("ticks, clears and splits tasks that have a state from another app", async (t) => {
    const window = setupDom(t);
    const { createNoteEditorExtensions } = await import("../src/features/notes/noteEditorExtensions.ts");
    const ed = openInEditor(createNoteEditorExtensions, "- [/] two\n- [X] three");
    const [two, three] = document.querySelectorAll("#ed li");
    assert.equal(two.dataset.state, "/");
    const tick = (item) => {
      const box = item.querySelector("input");
      box.checked = !box.checked;
      box.dispatchEvent(new window.Event("change", { bubbles: true }));
    };
    tick(two);
    assert.equal(ed.getMarkdown(), "- [x] two\n- [X] three");
    assert.equal(two.dataset.state, undefined);
    tick(two);
    tick(three);
    assert.equal(ed.getMarkdown(), "- [/] two\n- [ ] three");
    ed.commands.setTextSelection(findTextRange(ed.state.doc, "two").to);
    pressKey(ed, window, "Enter");
    typeText(ed, "new");
    assert.equal(ed.getMarkdown(), "- [/] two\n- [ ] new\n- [ ] three");
    ed.destroy();
  });

  it("saves a typed or pasted wikilink as a wikilink", async (t) => {
    const window = setupDom(t);
    const { createNoteEditorExtensions } = await import("../src/features/notes/noteEditorExtensions.ts");
    const ed = openInEditor(createNoteEditorExtensions, "");
    typeText(ed, "See ![[done!.png]], [[road_map|the map]] and [draft]");
    assert.equal(ed.getMarkdown(), "See ![[done!.png]], [[road_map|the map]] and \\[draft\\]");
    ed.view.pasteText(" then [[pasted_note]]", new window.Event("paste"));
    assert.match(ed.getMarkdown(), /then \[\[pasted_note\]\]$/);
    // Dictation and autocomplete put in several characters at once.
    ed.view.dispatch(ed.state.tr.insertText(" or [[said_note]] here"));
    assert.match(ed.getMarkdown(), / or \[\[said_note\]\] here$/);
    ed.destroy();

    // Saved and reopened halfway through typing the link.
    const half = openInEditor(createNoteEditorExtensions, "Go \\[\\[road");
    half.commands.setTextSelection(half.state.doc.content.size - 1);
    typeText(half, "_map]]");
    assert.equal(half.getMarkdown(), "Go [[road_map]]");
    half.destroy();
    const literal = openInEditor(createNoteEditorExtensions, "Keep \\[\\[these\\]\\]");
    typeAfter(literal.view, "the", "x");
    assert.equal(literal.getMarkdown(), "Keep \\[\\[thexse\\]\\]");
    literal.destroy();

    // Copied inside the editor, escaped brackets stay escaped and code stays code.
    const copied = openInEditor(createNoteEditorExtensions, "\\[\\[these\\]\\] and `[[code]]` ");
    const { dom } = copied.view.serializeForClipboard(copied.state.doc.slice(0, copied.state.doc.content.size));
    copied.commands.setContent("");
    copied.view.pasteHTML(dom.innerHTML, new window.Event("paste"));
    assert.equal(copied.getMarkdown().trim(), "\\[\\[these\\]\\] and `[[code]]`");
    copied.destroy();
  });

  it("types below front matter in a note that has nothing else, and removes emptied source text", async (t) => {
    const window = setupDom(t);
    const { createNoteEditorExtensions } = await import("../src/features/notes/noteEditorExtensions.ts");
    for (const end of ["", "\n"]) {
      const note = `---\nopen: panorama\n---${end}`;
      const ed = openInEditor(createNoteEditorExtensions, note);
      assert.equal(ed.getMarkdown(), note);
      ed.commands.setTextSelection(ed.state.doc.content.size - 1);
      typeText(ed, "Hi");
      assert.equal(ed.getMarkdown(), `---\nopen: panorama\n---\n\nHi${end}`);
      ed.destroy();
    }
    const ed = openInEditor(createNoteEditorExtensions, "---\na: b\n---\nOne\n\n<!-- x -->\n\nTwo");
    for (const needle of ["<!-- x -->", "a: b"]) {
      const { from, to } = findTextRange(ed.state.doc, needle);
      ed.commands.deleteRange({ from, to });
      pressKey(ed, window, "Backspace");
    }
    assert.equal(ed.state.doc.child(0).type.name, "paragraph");
    assert.ok(!ed.getMarkdown().includes("---") && !ed.getMarkdown().includes("<!--"));
    ed.destroy();
  });

  it("doesn't report a change when a click only adds an empty line to type in", async (t) => {
    setupDom(t);
    const { act, createElement: el } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { Tooltip } = await import("radix-ui");
    const { RichNoteEditor } = await import("../src/features/notes/RichNoteEditor.tsx");
    const changes = [];
    const root = createRoot(document.querySelector("#root"));
    await act(async () => {
      root.render(el(Tooltip.Provider, null, el(RichNoteEditor, {
        noteKey: "a.md", value: "Text\n\n```js\nlet a;\n```\n", placeholder: "", ariaLabel: "Note",
        onChange: (markdown) => changes.push(markdown), onSaveNow() {}, onBlurSave() {},
      })));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    const ed = document.querySelector(".notes-editor .tiptap").editor;
    const before = ed.state.doc.childCount;
    await act(async () => { ed.commands.setTextSelection(2); });
    assert.equal(ed.state.doc.childCount, before + 1, "the editor adds a line below the code block");
    assert.deepEqual(changes, []);
    await act(async () => { typeText(ed, "!"); });
    assert.deepEqual(changes, ["T!ext\n\n```js\nlet a;\n```\n"]);
    await act(async () => root.unmount());
    await new Promise((r) => setTimeout(r, 50));
  });
});

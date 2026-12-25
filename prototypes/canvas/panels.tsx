import { Button } from "@/design/ui";
import { Conversation } from "@/features/chat/ChatPage";
import { RichNoteEditor } from "@/features/notes/RichNoteEditor";
import { api } from "@/lib/api";
import { useApp } from "@/lib/store";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useDock, type Panel } from "./dock-store.ts";
import { ADD_TO_NOTE } from "./fixture.ts";
import { evaluate, metricsOf, money, setValue, slidersOf } from "./recipe.ts";

/** One hook for one note path. The app had two copies of this logic then, and has since moved to one. */
function useNote(path: string) {
  const [content, setContent] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<"Saved" | "Saving" | "Not saved">("Saved");
  const changed = useApp(s => s.notesVersion);
  const draft = useRef<string | null>(null);
  const timer = useRef(0);
  useEffect(() => {
    let current = true;
    if (draft.current === null) void api.readNote(path).then(note => {
      if (!current || draft.current !== null) return;
      setContent(note.content);
      setRevision(value => value + 1);
    });
    return () => { current = false; };
  }, [path, changed]);
  const save = useCallback(async () => {
    window.clearTimeout(timer.current);
    const body = draft.current;
    if (body === null) return;
    setState("Saving");
    try {
      await api.writeNote(path, body);
      if (draft.current === body) { draft.current = null; setState("Saved"); }
    } catch { setState("Not saved"); }
  }, [path]);
  const edit = useCallback((next: string) => {
    draft.current = next;
    setState("Not saved");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void save(), 600);
  }, [save]);
  return { content, revision, state, edit, save };
}

function NotePanel({ path, title }: { path: string; title: string }) {
  const note = useNote(path);
  if (note.content === null) return null;
  return (
    <>
      <RichNoteEditor noteKey={path} value={note.content} externalRevision={note.revision} placeholder="Write here" ariaLabel={title}
        onChange={note.edit} onSaveNow={() => void note.save()} onBlurSave={() => void note.save()} />
      <p role="status" className="shrink-0 border-t border-line px-4 py-1.5 text-xs text-ink-3">{note.state}</p>
    </>
  );
}

function Slider({ panelId, controlId }: { panelId: string; controlId: string }) {
  const calculator = useDock(s => s.calculators[panelId]);
  const control = calculator && slidersOf(calculator.recipe).find(({ id }) => id === controlId);
  const saved = calculator?.values[controlId] ?? 0;
  // A value being dragged stays in this browser until it is released.
  const [preview, setPreview] = useState<number | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState("");
  if (!control) return null;
  const { label, min, max, step } = control.props;
  const commit = (value: number) => {
    setPreview(null);
    setTyped(null);
    try { useDock.getState().setControl(panelId, controlId, value); setError(""); }
    catch (problem) { setError(problem instanceof Error ? problem.message : "That value can't be used."); }
  };
  const release = () => { if (preview !== null) commit(preview); };
  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={`${panelId}-${controlId}`} className="text-sm font-medium text-ink">{label}</label>
        <input type="number" inputMode="numeric" aria-label={`${label}, exact number`} min={min} max={max} step={step}
          value={typed ?? preview ?? saved} onChange={e => setTyped(e.target.value)}
          onBlur={() => { if (typed !== null) commit(Number(typed)); }}
          onKeyDown={e => { if (e.key === "Enter" && typed !== null) commit(Number(typed)); }}
          className="h-11 w-20 rounded-xl border border-line-strong bg-surface px-3 text-right text-ink" />
      </div>
      <input id={`${panelId}-${controlId}`} type="range" min={min} max={max} step={step} value={preview ?? saved}
        onChange={e => setPreview(Number(e.target.value))} onPointerUp={release} onKeyUp={release} onBlur={release}
        className="mt-2 h-11 w-full accent-[var(--accent)]" />
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
      <Results panelId={panelId} preview={preview === null ? undefined : { [controlId]: preview }} />
    </div>
  );
}

function Results({ panelId, preview }: { panelId: string; preview?: Record<string, number> }) {
  const calculator = useDock(s => s.calculators[panelId]);
  if (!calculator) return null;
  const { recipe } = calculator;
  const values = Object.entries(preview ?? {}).reduce((all, [id, value]) => setValue(recipe, all, id, value), calculator.values);
  const { metrics } = evaluate(recipe, values);
  return (
    <dl className="mt-3 grid grid-cols-2 gap-3" aria-live="polite">
      {metricsOf(recipe).map(({ id, props }) => (
        <div key={id} className="rounded-xl bg-sunken px-4 py-3">
          <dt className="text-xs text-ink-3">{props.label}</dt>
          <dd className="text-xl font-semibold text-ink tabular-nums" data-metric={id}>{money(metrics[id] ?? 0, props.currency)}</dd>
        </div>
      ))}
    </dl>
  );
}

function CalculatorPanel({ id }: { id: string }) {
  const calculator = useDock(s => s.calculators[id]);
  if (!calculator) return null;
  return (
    <div className="h-full overflow-y-auto p-4">
      {slidersOf(calculator.recipe).map(control => <Slider key={control.id} panelId={id} controlId={control.id} />)}
      <Button className="mt-4" size="sm" onClick={() => void useApp.getState().send("chat_lisbon", ADD_TO_NOTE)}>Add to note</Button>
    </div>
  );
}

export const PanelBody = memo(function PanelBody({ panel }: { panel: Panel }) {
  switch (panel.kind) {
    case "chat": return <div className="min-h-0 flex-1"><Conversation chatId={panel.chatId} /></div>;
    case "note": return <NotePanel path={panel.path} title={panel.title} />;
    case "calculator": return <CalculatorPanel id={panel.id} />;
  }
});

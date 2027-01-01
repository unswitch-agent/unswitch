// Draws what an app says is on its page. Everything here is Unswitch's own, so an app looks like the rest in every theme.
import { TileView } from "@unswitch/cards/tiles/react";
import { type FormEvent, useId, useState } from "react";
import type { AppField, AppInput, AppPart } from "./types";
import { Button, cn, Field, Modal, Select, Switch, TabPanel, Tabs, TextArea, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useAppWords } from "./words";

export type Press = (action: string, input?: AppInput) => void;
interface Drawn { press: Press; busy: boolean }

const LOOKS = { title: "ui-heading text-ink", muted: "text-sm text-ink-3", good: "text-ok", warning: "text-warn" } as const;

type Values = Record<string, string | boolean>;
const startsWith = ({ kind, value, min, options, required }: AppField) => kind === "switch" ? value === true
  : value !== undefined ? String(value) : kind === "slider" ? String(min ?? 0) : kind === "choice" && required ? options?.[0]?.value ?? "" : "";

function Input({ field, id, value, onChange }: { field: AppField; id: string; value: string | boolean; onChange: (value: string | boolean) => void }) {
  const words = useAppWords();
  const { kind, label, options = [], min, max, step, required } = field;
  if (kind === "switch") return <div><Switch id={id} label={label} checked={value === true} onChange={onChange} /></div>;
  const text = String(value);
  if (kind === "choice") return (
    <Select id={id} value={text} onChange={onChange}>
      {!required && <option value="">{words("choose")}</option>}
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </Select>
  );
  if (kind === "long") return <TextArea id={id} value={text} required={required} maxLength={10_000} onChange={event => onChange(event.target.value)} />;
  const shared = { id, value: text, required, onChange: (event: { target: { value: string } }) => onChange(event.target.value) };
  if (kind === "slider") return <div className="flex items-center gap-3"><input type="range" {...shared} min={min ?? 0} max={max ?? 100} step={step ?? 1} className="h-11 min-w-0 flex-1 accent-accent" /><output htmlFor={id} className="min-w-8 text-right text-ink tabular-nums">{text}</output></div>;
  return <TextInput type={kind} {...shared} maxLength={kind === "text" ? 500 : undefined} {...(kind === "number" ? { min, max, step: step ?? "any", inputMode: "decimal" as const } : {})} />;
}

function Form({ part, press, busy }: Drawn & { part: Extract<AppPart, { type: "form" }> }) {
  const id = useId();
  const fresh = (): Values => Object.fromEntries(part.fields.map(field => [field.name, startsWith(field)]));
  const [values, setValues] = useState(fresh);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const typed = part.fields.map(({ name, kind }) => {
      const value = values[name] ?? "";
      return [name, kind === "number" || kind === "slider" ? value === "" ? null : Number(value) : value];
    });
    press(part.do, { ...part.input, ...Object.fromEntries(typed) });
    setValues(fresh());
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
      {part.fields.map(field => (
        <div key={field.name} className={cn("min-w-0", field.kind === "long" ? "basis-full" : field.kind === "switch" ? "" : "flex-1 basis-44")}>
          <Field label={field.label} htmlFor={`${id}-${field.name}`}>
            <Input field={field} id={`${id}-${field.name}`} value={values[field.name] ?? ""} onChange={value => setValues(all => ({ ...all, [field.name]: value }))} />
          </Field>
        </div>
      ))}
      <Button type="submit" variant="primary" className="h-11" disabled={busy}>{part.submit}</Button>
    </form>
  );
}

function PressButton({ part, press, busy }: Drawn & { part: Extract<AppPart, { type: "button" }> }) {
  const t = useT();
  const [asking, setAsking] = useState(false);
  const go = () => { setAsking(false); press(part.do, part.input); };
  return (
    <>
      <Button variant={part.look === "main" ? "primary" : part.look === "danger" ? "danger" : "secondary"} className="h-auto! min-h-11 py-2 whitespace-normal!" disabled={busy} onClick={() => part.ask ? setAsking(true) : go()}>{part.label}</Button>
      {asking && <Modal open onOpenChange={setAsking} title={part.label} description={part.ask} size="sm" footer={<>
        <Button variant="ghost" onClick={() => setAsking(false)}>{t("common.cancel")}</Button>
        <Button variant={part.look === "danger" ? "danger" : "primary"} onClick={go}>{part.label}</Button>
      </>} />}
    </>
  );
}

function TabsPart({ part, ...drawn }: Drawn & { part: Extract<AppPart, { type: "tabs" }> }) {
  const [open, setOpen] = useState("0");
  const shown = Number(open) < part.tabs.length ? open : "0";
  return (
    <Tabs label={part.tabs.map(tab => tab.label).join(", ")} value={shown} onChange={setOpen} tabs={part.tabs.map((tab, index) => ({ value: String(index), label: tab.label }))}>
      {part.tabs.map((tab, index) => <TabPanel key={tab.label} value={String(index)} className="pt-4"><AppParts parts={tab.parts} {...drawn} /></TabPanel>)}
    </Tabs>
  );
}

function Part({ part, ...drawn }: Drawn & { part: AppPart }) {
  const { press } = drawn;
  switch (part.type) {
    case "text": return <p className={cn("whitespace-pre-wrap [overflow-wrap:anywhere]", part.look ? LOOKS[part.look] : "text-ink-2")}>{part.text}</p>;
    case "show": {
      const { check, pick, content } = part;
      return <TileView content={content} onStatus={check === undefined ? undefined : ((id, status) => press(check, { id, done: status === "done" }))} onPick={pick === undefined ? undefined : (id => { if (id) press(pick, { id }); })} />;
    }
    case "table": return (
      <div className="overflow-x-auto bg-surface">
        <table className="w-full text-left text-sm text-ink-2">
          <thead><tr>{part.columns.map((column, index) => <th key={index} scope="col" className="px-4 py-3 font-medium text-ink-3">{column}</th>)}</tr></thead>
          <tbody>{part.rows.map((row, index) => <tr key={index} className="border-t border-line">{part.columns.map((_, cell) => cell
            ? <td key={cell} className="px-4 py-2.5 tabular-nums">{row[cell]}</td>
            : <th key={cell} scope="row" className="px-4 py-2.5 font-medium text-ink">{row[cell]}</th>)}</tr>)}</tbody>
        </table>
      </div>
    );
    case "button": return <div><PressButton part={part} {...drawn} /></div>;
    // A form whose fields changed is another form, so what was typed for the old one doesn't stay in it.
    case "form": return <Form key={JSON.stringify(part.fields)} part={part} {...drawn} />;
    case "row": return <div className="flex flex-wrap items-center gap-2">{part.parts.map((inner, index) => <div key={index} className={inner.type === "button" || inner.type === "text" ? "" : "min-w-0 flex-1 basis-64"}><Part part={inner} {...drawn} /></div>)}</div>;
    case "section": return <section><h2 className="mb-3 ui-heading text-ink">{part.title}</h2><AppParts parts={part.parts} {...drawn} /></section>;
    case "tabs": return <TabsPart part={part} {...drawn} />;
  }
}

export function AppParts({ parts, ...drawn }: Drawn & { parts: readonly AppPart[] }) {
  return <div className="space-y-5">{parts.map((part, index) => <Part key={`${index}-${part.type}`} part={part} {...drawn} />)}</div>;
}

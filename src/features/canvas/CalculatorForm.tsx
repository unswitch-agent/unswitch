import { MAX_CALCULATOR_ITEMS, MAX_CALCULATOR_OPTIONS, minorDigits, parseCalculator, type CostCalculator } from "@shared/cost-calculator";
import { Plus, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { Button, Field, IconButton, Modal, Select, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { setCalculator } from "./dock-store";
import { useEditing } from "./hooks";

interface ItemDraft { key: number; label: string; kind: "fixed" | "perUnit"; amount: string }
interface OptionDraft { key: number; id: string; label: string; items: ItemDraft[] }
let keys = 0;

const major = (minor: number, digits: number) => (minor / 10 ** digits).toFixed(digits);
/** Reads "12.50" or "12,50" without rounding, so what was typed is exactly what is saved. */
function toMinor(text: string, digits: number): number {
  const match = /^(\d+)(?:[.,](\d+))?$/.exec(text.trim());
  const decimals = match?.[2] ?? "";
  return match && decimals.length <= digits ? Number(`${match[1]}${decimals.padEnd(digits, "0")}`) : Number.NaN;
}

/** Edits the costs behind a calculator. The runtime checks the result again before it is saved. */
export function CalculatorForm({ panelId, calculator, onClose }: { panelId: string; calculator: CostCalculator; onClose: () => void }) {
  const t = useT();
  const id = useId();
  const digits = minorDigits(calculator.currency);
  const [title, setTitle] = useState(calculator.title);
  const [currency, setCurrency] = useState(calculator.currency);
  const [label, setLabel] = useState(calculator.quantity.label);
  const [min, setMin] = useState(String(calculator.quantity.min));
  const [max, setMax] = useState(String(calculator.quantity.max));
  const [budget, setBudget] = useState(calculator.budgetMinor === undefined ? "" : major(calculator.budgetMinor, digits));
  const [options, setOptions] = useState<OptionDraft[]>(() => calculator.options.map(option => ({ key: ++keys, id: option.id, label: option.label,
    items: option.items.map(item => ({ key: ++keys, label: item.label, kind: item.kind, amount: major(item.amountMinor, digits) })) })));
  const [error, setError] = useState("");
  useEditing(panelId, true);

  const change = (key: number, next: (option: OptionDraft) => OptionDraft) => setOptions(list => list.map(option => option.key === key ? next(option) : option));
  const newItem = (): ItemDraft => ({ key: ++keys, label: "", kind: "fixed", amount: "" });
  const addOption = () => setOptions(list => {
    let next = list.length + 1;
    while (list.some(option => option.id === `option-${next}`)) next++;
    return [...list, { key: ++keys, id: `option-${next}`, label: "", items: [newItem()] }];
  });

  const save = () => {
    const code = currency.trim().toUpperCase();
    try {
      if (!Intl.supportedValuesOf("currency").includes(code)) return setError(t("canvas.form.currencyError"));
      const places = minorDigits(code);
      const [from, to] = [Number(min), Number(max)];
      const { step, value } = calculator.quantity;
      if (![min, max].every(part => /^\d+$/.test(part.trim())) || to <= from) return setError(t("canvas.form.rangeError"));
      const stepped = (to - from) % step === 0 ? step : 1;
      const clamped = Math.min(to, Math.max(from, value));
      const read = options.map(option => ({ id: option.id, label: option.label, items: option.items.map(item => ({ label: item.label, kind: item.kind, amountMinor: toMinor(item.amount, places) })) }));
      const budgetMinor = budget.trim() ? toMinor(budget, places) : undefined;
      if (Number.isNaN(budgetMinor) || read.some(option => option.items.some(item => Number.isNaN(item.amountMinor)))) return setError(t("canvas.form.amountError"));
      if (!title.trim() || !label.trim() || read.some(option => !option.label.trim() || option.items.some(item => !item.label.trim()))) return setError(t("canvas.form.nameError"));
      setCalculator(panelId, { calculator: parseCalculator({
        title, currency: code, quantity: { label, min: from, max: to, step: stepped, value: from + Math.floor((clamped - from) / stepped) * stepped },
        ...(budgetMinor === undefined ? {} : { budgetMinor }),
        selected: read.some(option => option.id === calculator.selected) ? calculator.selected : read[0]?.id, options: read,
      }) });
      onClose();
    } catch {
      setError(t("canvas.form.error"));
    }
  };

  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} size="lg" title={t("canvas.calc.edit")} footer={<>
      {error && <p role="alert" className="mr-auto text-sm text-bad">{error}</p>}
      <Button className="min-h-11" onClick={onClose}>{t("common.cancel")}</Button>
      <Button className="min-h-11" variant="primary" onClick={save}>{t("common.save")}</Button>
    </>}>
      <div className="space-y-5">
        <div className="grid gap-4 sm:grid-cols-[1fr_7rem_9rem]">
          <Field htmlFor={`${id}-title`} label={t("canvas.form.title")}><TextInput id={`${id}-title`} value={title} maxLength={80} onChange={e => setTitle(e.target.value)} /></Field>
          <Field htmlFor={`${id}-currency`} label={t("canvas.form.currency")}><TextInput id={`${id}-currency`} value={currency} maxLength={3} autoCapitalize="characters" onChange={e => setCurrency(e.target.value)} /></Field>
          <Field htmlFor={`${id}-budget`} label={t("canvas.form.budget")}><TextInput id={`${id}-budget`} value={budget} inputMode="decimal" onChange={e => setBudget(e.target.value)} /></Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-[1fr_7rem_9rem]">
          <Field htmlFor={`${id}-label`} label={t("canvas.form.quantity")}><TextInput id={`${id}-label`} value={label} maxLength={80} onChange={e => setLabel(e.target.value)} /></Field>
          <Field htmlFor={`${id}-min`} label={t("canvas.form.min")}><TextInput id={`${id}-min`} value={min} inputMode="numeric" onChange={e => setMin(e.target.value)} /></Field>
          <Field htmlFor={`${id}-max`} label={t("canvas.form.max")}><TextInput id={`${id}-max`} value={max} inputMode="numeric" onChange={e => setMax(e.target.value)} /></Field>
        </div>
        {options.map((option, index) => (
          <fieldset key={option.key} className="space-y-3 rounded-2xl border border-line p-4">
            <legend className="px-1 text-sm font-medium text-ink">{t("canvas.form.option", { number: index + 1 })}</legend>
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <Field htmlFor={`${id}-${option.key}`} label={t("canvas.form.name")}>
                  <TextInput id={`${id}-${option.key}`} value={option.label} maxLength={80} onChange={e => change(option.key, before => ({ ...before, label: e.target.value }))} />
                </Field>
              </div>
              {options.length > 1 && <IconButton label={t("canvas.form.removeOption", { number: index + 1 })} tip={false} className="size-11" onClick={() => setOptions(list => list.filter(item => item.key !== option.key))}><Trash2 className="size-4" /></IconButton>}
            </div>
            {option.items.map((item, line) => {
              const patch = (part: Partial<ItemDraft>) => change(option.key, before => ({ ...before, items: before.items.map(entry => entry.key === item.key ? { ...entry, ...part } : entry) }));
              const name = (field: string) => t("canvas.form.costField", { field, number: line + 1 });
              return (
                <div key={item.key} role="group" aria-label={t("canvas.form.cost", { number: line + 1 })} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2.75rem] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_8rem_7rem_2.75rem]">
                  <div className="col-span-3 sm:col-span-1"><TextInput aria-label={name(t("canvas.form.name"))} placeholder={t("canvas.form.name")} value={item.label} maxLength={80} onChange={e => patch({ label: e.target.value })} /></div>
                  <Select aria-label={name(t("canvas.form.kind"))} value={item.kind} onChange={value => patch({ kind: value === "perUnit" ? "perUnit" : "fixed" })}>
                    <option value="fixed">{t("canvas.form.fixed")}</option>
                    <option value="perUnit">{t("canvas.form.perUnit")}</option>
                  </Select>
                  <TextInput aria-label={name(t("canvas.form.amount"))} placeholder={t("canvas.form.amount")} value={item.amount} inputMode="decimal" onChange={e => patch({ amount: e.target.value })} className="text-right" />
                  {option.items.length > 1 && <IconButton label={t("canvas.form.removeCost", { number: line + 1 })} tip={false} className="size-11" onClick={() => change(option.key, before => ({ ...before, items: before.items.filter(entry => entry.key !== item.key) }))}><Trash2 className="size-4" /></IconButton>}
                </div>
              );
            })}
            {option.items.length < MAX_CALCULATOR_ITEMS && <Button size="sm" className="min-h-11" variant="ghost" icon={<Plus className="size-4" aria-hidden />} onClick={() => change(option.key, before => ({ ...before, items: [...before.items, newItem()] }))}>{t("canvas.form.addCost")}</Button>}
          </fieldset>
        ))}
        {options.length < MAX_CALCULATOR_OPTIONS && <Button className="min-h-11" icon={<Plus className="size-4" aria-hidden />} onClick={addOption}>{t("canvas.form.addOption")}</Button>}
      </div>
    </Modal>
  );
}

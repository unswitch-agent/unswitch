import { checkQuantity, formatMinor, optionCosts, type CostCalculator } from "@shared/cost-calculator";
import type { Dock, DockPanel } from "@shared/docks";
import { NotebookPen, Pencil } from "lucide-react";
import { useId, useState } from "react";
import { Button, cn } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { CalculatorForm } from "./CalculatorForm";
import { setCalculator } from "./dock-store";
import { useEditing } from "./hooks";

function Quantity({ panelId, calculator, preview, onPreview }: { panelId: string; calculator: CostCalculator; preview: number | null; onPreview: (value: number | null) => void }) {
  const t = useT();
  const id = useId();
  const { label, min, max, step, value } = calculator.quantity;
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState(false);
  // The assistant waits while a value is being chosen.
  useEditing(panelId, preview !== null || typed !== null);

  const commit = (next: number) => {
    onPreview(null);
    setTyped(null);
    try {
      checkQuantity(calculator.quantity, next);
    } catch {
      return setError(true);
    }
    setError(false);
    if (next !== value) setCalculator(panelId, { quantity: next });
  };
  const release = () => { if (preview !== null) commit(preview); };
  const enter = () => { if (typed !== null) commit(typed.trim() ? Number(typed) : Number.NaN); };
  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={id} className="min-w-0 text-sm font-medium text-ink [overflow-wrap:anywhere]">{label}</label>
        <input type="number" inputMode="numeric" aria-label={t("canvas.calc.exact", { label })} aria-invalid={error || undefined} aria-describedby={error ? `${id}-error` : undefined}
          min={min} max={max} step={step} value={typed ?? preview ?? value} onChange={e => setTyped(e.target.value)} onBlur={enter}
          onKeyDown={e => { if (e.key === "Enter") enter(); if (e.key === "Escape") setTyped(null); }}
          className="h-11 w-24 shrink-0 rounded-xl border border-line-strong bg-surface px-3 text-right text-ink tabular-nums" />
      </div>
      <input id={id} type="range" min={min} max={max} step={step} value={preview ?? value} onChange={e => onPreview(Number(e.target.value))}
        onPointerUp={release} onKeyUp={release} onBlur={release} className="mt-1 h-11 w-full accent-[var(--accent)]" />
      {error && <p id={`${id}-error`} role="alert" className="text-sm text-bad">{t(step === 1 ? "canvas.calc.range" : "canvas.calc.rangeStep", { min, max, step })}</p>}
    </div>
  );
}

export function CalculatorPanel({ panel, dock }: { panel: Extract<DockPanel, { type: "calculator" }>; dock: Dock }) {
  const t = useT();
  const locale = useLocale();
  const { calculator } = panel;
  const [preview, setPreview] = useState<number | null>(null);
  const [editingCosts, setEditingCosts] = useState(false);
  const running = useApp(s => Boolean(s.chats.find(chat => chat.id === dock.chatId)?.running));
  const quantity = preview ?? calculator.quantity.value;
  const costs = optionCosts(calculator, quantity);
  const most = Math.max(...costs.map(({ totalMinor }) => totalMinor), calculator.budgetMinor ?? 0, 1);
  const money = (amount: number) => formatMinor(amount, calculator.currency, locale);
  const canAdd = dock.chatId && dock.panels.some(({ type, hidden }) => type === "note" && !hidden) && !panel.hidden;
  const heading = "px-2 py-1.5 text-left text-xs font-medium text-ink-3";
  return (
    <div className="@container h-full overflow-y-auto p-4">
      <Quantity panelId={panel.id} calculator={calculator} preview={preview} onPreview={setPreview} />
      <table className="mt-3 w-full border-collapse text-sm">
        <caption className="sr-only">{t("canvas.calc.caption", { title: calculator.title, label: calculator.quantity.label, value: quantity })}</caption>
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className={heading}>{t("canvas.calc.option")}</th>
            <th scope="col" className={cn(heading, "text-right")}>{t("canvas.calc.total")}</th>
            {calculator.budgetMinor !== undefined && <th scope="col" className={cn(heading, "hidden text-right @xs:table-cell")}>{t("canvas.calc.left")}</th>}
          </tr>
        </thead>
        <tbody>
          {costs.map(cost => {
            const chosen = cost.id === calculator.selected;
            return (
              <tr key={cost.id} className={cn("border-b border-line/70", chosen && "bg-accent-soft/50")}>
                <th scope="row" className="px-2 py-1 text-left font-normal">
                  <label className="flex min-h-11 cursor-pointer items-center gap-2.5">
                    <input type="radio" name={`${panel.id}-option`} checked={chosen} onChange={() => setCalculator(panel.id, { selected: cost.id })} className="size-4 shrink-0 accent-[var(--accent)]" />
                    <span className="min-w-0 flex-1">
                      <span className={cn("block text-ink [overflow-wrap:anywhere]", chosen && "font-semibold")}>{cost.label}</span>
                      <span aria-hidden className="mt-1 block h-1.5 overflow-hidden rounded-full bg-sunken">
                        <span className={cn("block h-full rounded-full", chosen ? "bg-accent" : "bg-line-strong")} style={{ width: `${Math.max(1, cost.totalMinor / most * 100)}%` }} />
                      </span>
                    </span>
                  </label>
                </th>
                <td className={cn("px-2 py-1 text-right text-ink tabular-nums", chosen && "font-semibold")}>
                  <span className="whitespace-nowrap">{money(cost.totalMinor)}</span>
                  {/* A slim panel has no room for a third column. */}
                  {cost.leftMinor !== undefined && <span className={cn("block text-xs font-normal @xs:hidden", cost.leftMinor < 0 ? "text-bad" : "text-ink-2")}>{t("canvas.calc.left")} <span className="whitespace-nowrap">{money(cost.leftMinor)}</span></span>}
                </td>
                {cost.leftMinor !== undefined && <td className={cn("hidden px-2 py-1 text-right whitespace-nowrap tabular-nums @xs:table-cell", cost.leftMinor < 0 ? "text-bad" : "text-ink-2")}>{money(cost.leftMinor)}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
      {calculator.budgetMinor !== undefined && <p className="mt-2 px-2 text-xs text-ink-3">{t("canvas.calc.budget", { amount: money(calculator.budgetMinor) })}</p>}
      <div className="mt-4 flex flex-wrap gap-2">
        {canAdd && (
          <Button className="min-h-11" icon={<NotebookPen className="size-4" aria-hidden />} disabled={running}
            onClick={() => void useApp.getState().send(dock.chatId, t("canvas.calc.addPrompt", { title: calculator.title }))}>
            {t("canvas.calc.add")}
          </Button>
        )}
        <Button className="min-h-11" variant="ghost" icon={<Pencil className="size-4" aria-hidden />} onClick={() => setEditingCosts(true)}>{t("canvas.calc.edit")}</Button>
      </div>
      {editingCosts && <CalculatorForm panelId={panel.id} calculator={calculator} onClose={() => setEditingCosts(false)} />}
    </div>
  );
}

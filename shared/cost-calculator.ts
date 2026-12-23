// The Cost calculator panel in Canvas. The page and the assistant's tools share this arithmetic, so
// the total on screen and the total written to a note always come from the same place.
import { isRecord } from "./record.ts";

export const MAX_CALCULATOR_OPTIONS = 6;
export const MAX_CALCULATOR_ITEMS = 12;
const MAX_LABEL = 80;

export interface CostItem { label: string; kind: "fixed" | "perUnit"; amountMinor: number }
export interface CostOption { id: string; label: string; items: CostItem[] }
export interface CostQuantity { label: string; min: number; max: number; step: number; value: number }
export interface CostCalculator {
  title: string;
  currency: string;
  quantity: CostQuantity;
  budgetMinor?: number;
  selected: string;
  options: CostOption[];
}

export interface OptionCost { id: string; label: string; totalMinor: number; leftMinor?: number }

const whole = (value: number) => {
  if (!Number.isSafeInteger(value)) throw new Error("These amounts are too large to add up.");
  return value;
};

export function optionCosts(calculator: CostCalculator, quantity = calculator.quantity.value): OptionCost[] {
  return calculator.options.map(({ id, label, items }) => {
    const totalMinor = items.reduce((sum, { kind, amountMinor }) =>
      whole(sum + whole(kind === "perUnit" ? amountMinor * quantity : amountMinor)), 0);
    return { id, label, totalMinor, ...(calculator.budgetMinor === undefined ? {} : { leftMinor: whole(calculator.budgetMinor - totalMinor) }) };
  });
}

export function selectedCost(calculator: CostCalculator, quantity?: number): OptionCost {
  const cost = optionCosts(calculator, quantity).find(({ id }) => id === calculator.selected);
  if (!cost) throw new Error("Choose an option in the calculator first.");
  return cost;
}

/** Throws unless the quantity is one the slider can show. */
export function checkQuantity({ label, min, max, step }: CostQuantity, value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max || (value - min) % step !== 0) {
    throw new Error(`${label} must be a whole number from ${min} to ${max}${step === 1 ? "" : ` in steps of ${step}`}.`);
  }
  return value;
}

export const minorDigits = (currency: string) =>
  new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;

export function formatMinor(amountMinor: number, currency: string, locale: string): string {
  const scale = 10 ** minorDigits(currency);
  return new Intl.NumberFormat(locale, { style: "currency", currency, ...(amountMinor % scale === 0 ? { minimumFractionDigits: 0 } : {}) })
    .format(amountMinor / scale);
}

function label(value: unknown, what: string): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text || text.length > MAX_LABEL) throw new Error(`${what} needs a name of up to ${MAX_LABEL} characters.`);
  return text;
}

function only(value: unknown, what: string, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${what} is missing.`);
  const extra = Object.keys(value).find(key => !keys.includes(key));
  if (extra) throw new Error(`${what} has an unknown field, ${extra.slice(0, 40)}.`);
  return value;
}

function amount(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${what} must be a whole number in the currency's smallest unit, such as cents.`);
  }
  return value;
}

/** Reads a calculator from a saved dock, the page or the assistant. Anything unexpected is refused. */
export function parseCalculator(value: unknown): CostCalculator {
  const raw = only(value, "The calculator", ["title", "currency", "quantity", "budgetMinor", "selected", "options"]);
  if (typeof raw.currency !== "string" || !Intl.supportedValuesOf("currency").includes(raw.currency)) {
    throw new Error("Use a three-letter currency code, such as EUR.");
  }
  const range = only(raw.quantity, "The quantity", ["label", "min", "max", "step", "value"]);
  const { min, max, step } = range;
  if (typeof min !== "number" || typeof max !== "number" || typeof step !== "number" || ![min, max, step].every(Number.isSafeInteger) ||
    min < 0 || max <= min || step < 1 || (max - min) % step !== 0) {
    throw new Error("The quantity needs whole numbers, with a maximum that whole steps from the minimum can reach.");
  }
  const quantity = { label: label(range.label, "The quantity"), min, max, step, value: 0 };
  quantity.value = checkQuantity(quantity, range.value);
  if (!Array.isArray(raw.options) || !raw.options.length || raw.options.length > MAX_CALCULATOR_OPTIONS) {
    throw new Error(`A calculator compares 1 to ${MAX_CALCULATOR_OPTIONS} options.`);
  }
  const options = raw.options.map((entry): CostOption => {
    const option = only(entry, "An option", ["id", "label", "items"]);
    if (typeof option.id !== "string" || !/^[\w-]{1,40}$/.test(option.id)) throw new Error("Each option needs a short ID of letters, digits, - or _.");
    if (!Array.isArray(option.items) || !option.items.length || option.items.length > MAX_CALCULATOR_ITEMS) {
      throw new Error(`Each option has 1 to ${MAX_CALCULATOR_ITEMS} costs.`);
    }
    return { id: option.id, label: label(option.label, "Each option"), items: option.items.map((line): CostItem => {
      const item = only(line, "A cost", ["label", "kind", "amountMinor"]);
      if (item.kind !== "fixed" && item.kind !== "perUnit") throw new Error('Each cost is either "fixed" or "perUnit".');
      return { label: label(item.label, "Each cost"), kind: item.kind, amountMinor: amount(item.amountMinor, "Each cost") };
    }) };
  });
  if (new Set(options.map(({ id }) => id)).size !== options.length) throw new Error("Two options have the same ID.");
  if (!options.some(({ id }) => id === raw.selected)) throw new Error("The chosen option is not in the calculator.");
  const calculator: CostCalculator = {
    title: label(raw.title, "The calculator"), currency: raw.currency, quantity,
    ...(raw.budgetMinor === undefined ? {} : { budgetMinor: amount(raw.budgetMinor, "The budget") }),
    selected: String(raw.selected), options,
  };
  // The largest quantity gives the largest totals, so the whole slider is known to be safe from here on.
  optionCosts(calculator, max);
  return calculator;
}

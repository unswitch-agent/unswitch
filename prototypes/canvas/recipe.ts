// The declarative calculator from docs/canvas-rev1.md, section 6. A recipe is data. It can only name
// controls, inputs and earlier results, and combine them with the operations listed here.

export interface SliderControl {
  id: string;
  type: "unswitch.number-slider@1.0.0";
  props: { label: string; min: number; max: number; step: number; defaultValue: number };
}
export interface MetricControl {
  id: string;
  type: "unswitch.money-metric@1.0.0";
  props: { label: string; currency: string };
}
export interface Recipe {
  contractVersion: 1;
  id: string;
  version: string;
  kind: "recipe";
  controls: (SliderControl | MetricControl)[];
  inputs: Record<string, { type: "integer"; default: number }>;
  derived: { id: string; op: keyof typeof OPERATIONS; args: string[] }[];
  bindings: { from: string; to: string; mode: "follow" }[];
  outputs: Record<string, { amountMinor: string; currency: string }>;
}

const OPERATIONS = {
  add: (values: number[]) => values.reduce((sum, value) => sum + value, 0),
  multiply: (values: number[]) => values.reduce((product, value) => product * value, 1),
  subtract: ([first = 0, ...rest]: number[]) => rest.reduce((left, value) => left - value, first),
};

export type ControlValues = Record<string, number>;

const isSlider = (control: Recipe["controls"][number]): control is SliderControl => control.type === "unswitch.number-slider@1.0.0";
export const slidersOf = (recipe: Recipe) => recipe.controls.filter(isSlider);
export const metricsOf = (recipe: Recipe) => recipe.controls.filter((control): control is MetricControl => !isSlider(control));

export function defaultValues(recipe: Recipe): ControlValues {
  return Object.fromEntries(slidersOf(recipe).map(({ id, props }) => [id, props.defaultValue]));
}

/** The only way to change a control, for pointer, keyboard and assistant alike. */
export function setValue(recipe: Recipe, values: ControlValues, controlId: string, value: number): ControlValues {
  const control = slidersOf(recipe).find(({ id }) => id === controlId);
  if (!control) throw new Error(`There is no control called ${controlId}.`);
  const { min, max, step } = control.props;
  if (!Number.isSafeInteger(value) || value < min || value > max || (value - min) % step !== 0) {
    throw new Error(`${control.props.label} must be from ${min} to ${max} in steps of ${step}.`);
  }
  return { ...values, [controlId]: value };
}

/** Works through the results in order, so a result can only use earlier ones and a cycle cannot be written. */
export function evaluate(recipe: Recipe, values: ControlValues) {
  const symbols = new Map<string, number>();
  const define = (name: string, value: number) => {
    if (symbols.has(name)) throw new Error(`${name} is defined twice.`);
    if (!Number.isSafeInteger(value)) throw new Error(`${name} is not a whole number in range.`);
    symbols.set(name, value);
  };
  const read = (name: string) => {
    const value = symbols.get(name);
    if (value === undefined) throw new Error(`${name} is not defined at this point.`);
    return value;
  };
  for (const { id } of slidersOf(recipe)) define(`${id}.value`, values[id] ?? Number.NaN);
  for (const [name, input] of Object.entries(recipe.inputs)) define(`inputs.${name}`, input.default);
  for (const { id, op, args } of recipe.derived) {
    if (!Object.hasOwn(OPERATIONS, op)) throw new Error(`${op} is not an allowed operation.`);
    define(`derived.${id}`, OPERATIONS[op](args.map(read)));
  }
  const metrics = Object.fromEntries(recipe.bindings.map(({ from, to }) => [to.replace(/\.amountMinor$/, ""), read(from)]));
  const outputs = Object.fromEntries(Object.entries(recipe.outputs)
    .map(([name, { amountMinor, currency }]) => [name, { amountMinor: read(amountMinor), currency }]));
  return { metrics, outputs };
}

export const money = (amountMinor: number, currency: string, locale = "en") =>
  new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: amountMinor % 100 === 0 ? 0 : 2 }).format(amountMinor / 100);

export const VENUE_COST: Recipe = {
  contractVersion: 1,
  id: "example.venue-cost",
  version: "1.0.0",
  kind: "recipe",
  controls: [
    { id: "guests", type: "unswitch.number-slider@1.0.0", props: { label: "Guests", min: 6, max: 36, step: 1, defaultValue: 18 } },
    { id: "amount", type: "unswitch.money-metric@1.0.0", props: { label: "Total", currency: "EUR" } },
    { id: "left", type: "unswitch.money-metric@1.0.0", props: { label: "Budget left", currency: "EUR" } },
  ],
  inputs: {
    roomMinor: { type: "integer", default: 48_000 },
    lunchMinor: { type: "integer", default: 2_600 },
    budgetMinor: { type: "integer", default: 120_000 },
  },
  derived: [
    { id: "food", op: "multiply", args: ["guests.value", "inputs.lunchMinor"] },
    { id: "cost", op: "add", args: ["inputs.roomMinor", "derived.food"] },
    { id: "remaining", op: "subtract", args: ["inputs.budgetMinor", "derived.cost"] },
  ],
  bindings: [
    { from: "derived.cost", to: "amount.amountMinor", mode: "follow" },
    { from: "derived.remaining", to: "left.amountMinor", mode: "follow" },
  ],
  outputs: { total: { amountMinor: "derived.cost", currency: "EUR" } },
};

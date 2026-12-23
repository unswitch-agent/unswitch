import type { CostCalculator } from "@shared/cost-calculator";
import type { useT } from "@/lib/i18n";

const CURRENCY: Record<string, string> = { BR: "BRL", US: "USD", GB: "GBP", CA: "CAD", AU: "AUD", CH: "CHF", JP: "JPY" };

/** A working example, so a new calculator shows what it does before anyone fills it in. */
export function starterCalculator(t: ReturnType<typeof useT>): CostCalculator {
  const region = navigator.language.split("-")[1]?.toUpperCase() ?? "";
  const currency = CURRENCY[region] ?? "EUR";
  const scale = currency === "JPY" ? 100 : 1;
  const option = (id: string, fixed: number, each: number) => ({ id, label: t("canvas.starter.option", { name: id.toUpperCase() }), items: [
    { label: t("canvas.starter.fixed"), kind: "fixed" as const, amountMinor: fixed / scale },
    { label: t("canvas.starter.each"), kind: "perUnit" as const, amountMinor: each / scale },
  ] });
  return { title: t("canvas.panel.calculator"), currency, quantity: { label: t("canvas.starter.quantity"), min: 1, max: 50, step: 1, value: 10 }, selected: "a", options: [option("a", 50_000, 2_000), option("b", 30_000, 3_500)] };
}

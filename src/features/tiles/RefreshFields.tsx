import { TILE_CATALOG, type TileRefresh, type TileType } from "@unswitch/cards/tiles";
import type { ReactNode } from "react";
import { Field, Select, TextInput } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";

/** When a tile is brought up to date, or `custom` for a schedule that only its task can show. */
export type Refresh = TileRefresh | "custom";

/** What was chosen, or what suits this type while nothing was, or when the type can't do it. */
export const refreshFor = (type: TileType, chosen?: Refresh): Refresh =>
  chosen && (chosen === "custom" || TILE_CATALOG[type].repeats.includes(chosen.every)) ? chosen : TILE_CATALOG[type].refresh;

/** A Sunday, to name the weekdays from. */
const SUNDAY = Date.UTC(2026, 0, 4);

/** How often a tile is brought up to date, with the choices its type has. The same everywhere a tile is made or changed. */
export function RefreshFields({ id, type, value, custom, hint, onChange }: { id: string; type: TileType; value: Refresh; custom?: boolean; hint?: ReactNode; onChange: (value: Refresh) => void }) {
  const t = useT();
  const day = new Intl.DateTimeFormat(useLocale(), { weekday: "long", timeZone: "UTC" });
  const { repeats, refresh } = TILE_CATALOG[type];
  const { every, at, on } = value === "custom" ? { every: value } : value;
  const choose = (name: string) => {
    const next = repeats.find(repeat => repeat === name);
    onChange(!next ? "custom" : next === "manual" || next === "hourly" ? { every: next }
      : { every: next, at: at ?? refresh.at ?? "07:00", ...(next === "weekly" ? { on: on ?? refresh.on ?? 1 } : {}) });
  };
  return (
    <div className="space-y-3">
      <Field label={t("tile.repeat")} hint={hint} htmlFor={id}>
        <Select id={id} value={every} onChange={choose}>
          {repeats.map(name => <option key={name} value={name}>{t(`tile.repeat.${name}`)}</option>)}
          {custom && <option value="custom">{t("tile.repeat.custom")}</option>}
        </Select>
      </Field>
      {value !== "custom" && at !== undefined && (
        <div className="flex flex-wrap gap-3">
          {on !== undefined && (
            <div className="min-w-44 flex-1">
              <Field label={t("tile.repeat.day")} htmlFor={`${id}-day`}>
                <Select id={`${id}-day`} value={String(on)} onChange={next => onChange({ ...value, on: Number(next) })}>
                  {[1, 2, 3, 4, 5, 6, 0].map(number => <option key={number} value={number}>{day.format(SUNDAY + number * 86_400_000)}</option>)}
                </Select>
              </Field>
            </div>
          )}
          <div className="max-w-1/2 min-w-32 flex-1">
            <Field label={t("tile.repeat.time")} htmlFor={`${id}-time`}>
              <TextInput id={`${id}-time`} type="time" value={at} onChange={event => onChange({ ...value, at: event.target.value })} />
            </Field>
          </div>
        </div>
      )}
    </div>
  );
}

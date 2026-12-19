import fs from "node:fs";
import path from "node:path";

export type ItfValue =
  | null
  | boolean
  | number
  | string
  | ItfValue[]
  | { [key: string]: ItfValue };

export interface ItfTrace<S extends Record<string, unknown> = Record<string, unknown>> {
  meta: Record<string, unknown>;
  vars: string[];
  states: S[];
}

export function decodeItfValue(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object") return raw;
  if (Array.isArray(raw)) return raw.map(decodeItfValue);
  const obj = raw as Record<string, unknown>;
  if ("#bigint" in obj && typeof obj["#bigint"] === "string") {
    return Number(obj["#bigint"]);
  }
  if ("#set" in obj && Array.isArray(obj["#set"])) {
    return new Set(obj["#set"].map(decodeItfValue));
  }
  if ("#map" in obj && Array.isArray(obj["#map"])) {
    const out = new Map<unknown, unknown>();
    for (const pair of obj["#map"]) {
      if (Array.isArray(pair) && pair.length === 2) {
        out.set(decodeItfValue(pair[0]), decodeItfValue(pair[1]));
      }
    }
    return out;
  }
  const decoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === "#meta") continue;
    decoded[key] = decodeItfValue(value);
  }
  return decoded;
}

export function loadQuintTraces<S extends Record<string, unknown>>(moduleName: string, count = 5): ItfTrace<S>[] {
  const dir = path.resolve("formal/quint/traces");
  const traces: ItfTrace<S>[] = [];
  const registry: { file: string; required: string[] }[] = JSON.parse(fs.readFileSync("formal/invariants.json", "utf8")).models;
  const spec = registry.find(entry => entry.file === moduleName + ".qnt");
  if (!spec) throw new Error("Missing replay specification for " + moduleName);
  for (const i of [...Array(count).keys(), ...spec.required]) {
    const file = path.join(dir, `${moduleName}_${i}.itf.json`);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      "#meta": Record<string, unknown>;
      vars: string[];
      states: Record<string, unknown>[];
    };
    if (parsed.states.length < 2) throw new Error("Empty trace " + file);
    traces.push({
      meta: parsed["#meta"],
      vars: parsed.vars,
      states: parsed.states.map((state) => decodeItfValue(state) as S),
    });
  }
  return traces;
}

export type Fields = Readonly<Record<string, string>>;
export type Shapes = Readonly<Record<string, Fields>>;

type FieldCheck = (type: string, value: unknown) => boolean | undefined;

export function matchesFields(shapes: Shapes, fields: Fields, value: unknown, depth: number, check?: FieldCheck): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 32) return false;
  let valid = true;
  for (const [key, item] of Object.entries(value)) {
    const expectedType = fields[key];
    if (!Object.hasOwn(fields, key) || expectedType === undefined || !matchesType(shapes, expectedType, item, depth + 1, check)) valid = false;
  }
  // Let the field declaration account for provider defaults on omitted fields.
  if (check) for (const [key, type] of Object.entries(fields)) {
    if (!Object.hasOwn(value, key)) check(type, undefined);
  }
  return valid;
}

export function matchesType(shapes: Shapes, type: string, value: unknown, depth: number, check?: FieldCheck): boolean {
  if (depth > 32) return false;
  const special = check?.(type, value);
  if (special !== undefined) return special;
  if (type.endsWith("[]")) return Array.isArray(value) && value.every(item => matchesType(shapes, type.slice(0, -2), item, depth, check));
  if (type.startsWith("map:")) return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every(item => matchesType(shapes, type.slice(4), item, depth, check));
  if (type.startsWith("(") && type.endsWith(")")) type = type.slice(1, -1);
  if (type.includes("|")) return type.split("|").some(t => matchesType(shapes, t, value, depth, check));
  if (type === "null") return value === null;
  if (type === "integer") return Number.isSafeInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "string" || type === "boolean") return typeof value === type;
  return Object.hasOwn(shapes, type) && Boolean(shapes[type]) && matchesFields(shapes, shapes[type]!, value, depth, check);
}


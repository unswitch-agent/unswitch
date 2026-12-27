// Pure bounded helpers for inspecting and sanitizing custom MCP tool metadata.
// Zero runtime/db/egress imports so both the outside broker and the runtime share them directly.

import type { McpClient, Tool } from "@earendil-works/pi-mcp";
import { isRecord } from "../../shared/record.ts";

const FORBIDDEN_SCHEMA_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** Keywords that hold data: words for the model, or a limit that is compared without running anything. */
const DATA_KEYWORDS = new Set([
  "$schema", "$comment", "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly",
  "type", "nullable", "enum", "const", "contentEncoding", "contentMediaType",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength",
  "minItems", "maxItems", "uniqueItems", "minContains", "maxContains",
  "required", "minProperties", "maxProperties", "dependentRequired",
]);
/** Keywords that hold a schema under each name. */
const SCHEMA_MAP_KEYWORDS = new Set(["properties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const SCHEMA_SUBNODE_KEYWORDS = new Set([
  "items",
  "additionalItems",
  "unevaluatedItems",
  "additionalProperties",
  "unevaluatedProperties",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "propertyNames",
]);
/** Keywords that hold a list of schemas. Older schemas also write `items` as a list. */
const SCHEMA_ARRAY_KEYWORDS = new Set(["allOf", "anyOf", "oneOf", "prefixItems", "items"]);

/**
 * Whether a reference names a place that is kept here as a schema. Any other place, such as an example, is data that
 * was not cleaned as a schema.
 */
function pointsAtSchema(ref: unknown): ref is string {
  if (typeof ref !== "string" || !ref.startsWith("#")) return false;
  let pointer: string;
  try { pointer = decodeURIComponent(ref.slice(1)); } catch { return false; }
  if (!pointer) return true;
  const [first, ...steps] = pointer.split("/");
  if (first !== "") return false;
  while (steps.length) {
    const keyword = steps.shift()!;
    if (SCHEMA_MAP_KEYWORDS.has(keyword)) {
      if (steps.shift() === undefined) return false;
    } else if (SCHEMA_ARRAY_KEYWORDS.has(keyword) && /^\d+$/.test(steps[0] ?? "")) steps.shift();
    else if (!SCHEMA_SUBNODE_KEYWORDS.has(keyword)) return false;
  }
  return true;
}

const cleanData = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (key, child: unknown) => FORBIDDEN_SCHEMA_KEYS.has(key) ? undefined : child);

/** The schema with known keywords only. Undefined for anything that is not a schema. */
function sanitizeSchemaNode(schema: unknown, depth: number): Record<string, unknown> | boolean | undefined {
  if (typeof schema === "boolean") return schema;
  if (depth > 12 || !isRecord(schema)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(schema)) {
    if (child === undefined) continue;
    if (DATA_KEYWORDS.has(key)) out[key] = cleanData(child);
    else if (key === "$ref") {
      if (pointsAtSchema(child)) out[key] = child;
    } else if (SCHEMA_ARRAY_KEYWORDS.has(key) && Array.isArray(child)) {
      out[key] = child.map(item => sanitizeSchemaNode(item, depth + 1) ?? {});
    } else if (SCHEMA_SUBNODE_KEYWORDS.has(key)) {
      const node = sanitizeSchemaNode(child, depth + 1);
      if (node !== undefined) out[key] = node;
    } else if (SCHEMA_MAP_KEYWORDS.has(key) && isRecord(child)) {
      const mapped: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(child)) {
        if (FORBIDDEN_SCHEMA_KEYS.has(name)) continue;
        // Older schemas list the other properties a property needs.
        mapped[name] = key === "dependencies" && Array.isArray(value)
          ? value.filter(item => typeof item === "string")
          : sanitizeSchemaNode(value, depth + 1) ?? {};
      }
      out[key] = mapped;
    }
  }
  return out;
}

/**
 * Keeps the JSON Schema keywords we know in an untrusted MCP tool's `inputSchema` and drops the rest, before it reaches
 * the validators on the runtime event loop. Keywords that compile a regular expression (`pattern`, `patternProperties`,
 * `format`) are left out on purpose. The server still checks what it receives.
 */
export function sanitizeToolSchema(schema: unknown): Record<string, unknown> {
  const clean = sanitizeSchemaNode(schema, 0);
  return isRecord(clean) ? clean : {};
}

function isValidTool(value: unknown): value is Tool {
  return isRecord(value) && typeof value.name === "string" && isRecord(value.inputSchema);
}

export interface BoundedToolListOptions {
  signal?: AbortSignal;
  maxTools?: number;
  maxBytes?: number;
  maxPages?: number;
}

/**
 * Manually paginates `tools/list` with strict caps on tool count, serialized metadata bytes, and
 * page count so a hostile MCP server cannot force unbounded pagination or memory accumulation.
 */
export async function listMcpToolsBounded(client: McpClient, opts: BoundedToolListOptions = {}): Promise<Tool[]> {
  const maxTools = opts.maxTools ?? 40;
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const maxPages = opts.maxPages ?? 10;

  const tools: Tool[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let totalBytes = 0;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    opts.signal?.throwIfAborted();
    const raw = await client.request<unknown>(
      "tools/list",
      cursor === undefined ? undefined : { cursor },
      opts.signal ? { signal: opts.signal } : {},
    );
    if (!isRecord(raw) || !Array.isArray(raw.tools)) {
      throw new Error("Invalid MCP tools/list response.");
    }
    for (const item of raw.tools) {
      if (!isValidTool(item)) throw new Error("Invalid tool entry in MCP tools/list response.");
      const bytes = Buffer.byteLength(JSON.stringify(item), "utf8");
      totalBytes += bytes;
      if (totalBytes > maxBytes) {
        throw new Error("MCP server returned too much tool metadata.");
      }
      tools.push(item);
      if (tools.length >= maxTools) return tools;
    }
    const next = raw.nextCursor === null || raw.nextCursor === "" ? undefined : raw.nextCursor;
    if (next === undefined) break;
    if (typeof next !== "string") throw new Error("Invalid MCP tools/list cursor.");
    if (cursors.has(next)) throw new Error(`MCP tools/list returned duplicate cursor: ${next}`);
    cursors.add(next);
    cursor = next;
  }

  return tools;
}

// Pure bounded helpers for inspecting and sanitizing custom MCP tool metadata.
// Zero runtime/db/egress imports so both the outside broker and the runtime share them directly.

import type { McpClient, Tool } from "@earendil-works/pi-mcp";
import { isRecord } from "../../shared/record.ts";

const FORBIDDEN_SCHEMA_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const STRIPPED_REGEX_KEYWORDS = new Set(["pattern", "patternProperties", "format"]);
const SCHEMA_MAP_KEYWORDS = new Set(["properties", "$defs", "definitions", "dependentSchemas"]);
const SCHEMA_SUBNODE_KEYWORDS = new Set([
  "items",
  "additionalItems",
  "additionalProperties",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "propertyNames",
]);
const SCHEMA_ARRAY_KEYWORDS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);

function sanitizeSchemaValue(value: unknown, depth: number, asSchemaNode: boolean): unknown {
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSchemaValue(item, depth + 1, asSchemaNode));
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_SCHEMA_KEYS.has(key)) continue;
    if (asSchemaNode && STRIPPED_REGEX_KEYWORDS.has(key)) continue;
    if (asSchemaNode && SCHEMA_MAP_KEYWORDS.has(key) && child && typeof child === "object" && !Array.isArray(child)) {
      const mapped: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(child as Record<string, unknown>)) {
        if (FORBIDDEN_SCHEMA_KEYS.has(propName)) continue;
        mapped[propName] = sanitizeSchemaValue(propSchema, depth + 1, true);
      }
      out[key] = mapped;
    } else if (asSchemaNode && SCHEMA_SUBNODE_KEYWORDS.has(key)) {
      out[key] = sanitizeSchemaValue(child, depth + 1, true);
    } else if (asSchemaNode && SCHEMA_ARRAY_KEYWORDS.has(key) && Array.isArray(child)) {
      out[key] = child.map((item) => sanitizeSchemaValue(item, depth + 1, true));
    } else {
      out[key] = sanitizeSchemaValue(child, depth + 1, false);
    }
  }
  return out;
}

/**
 * Strips regex-compiling JSON Schema keywords (`pattern`, `patternProperties`, `format`) from an
 * untrusted MCP tool's `inputSchema` before it reaches AJV/TypeBox validators on the runtime event loop.
 */
export function sanitizeToolSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return {};
  return sanitizeSchemaValue(schema, 0, true) as Record<string, unknown>;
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

// Minimal, zero-dependency YAML-subset frontmatter parser for declarative SKILL.md files.
// Supports string scalars, booleans, inline empty lists (`[]`), indented `- item` string lists,
// and folded (`>` / `>-`) or literal (`|` / `|-`) multiline string blocks.

export interface ParsedFrontmatter {
  data: Record<string, string | boolean | string[]>;
  body: string;
}

function unquote(raw: string): string {
  const s = raw.trim();
  if (s.length < 2) return s;
  if (s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\([\\nrt"])/g, (_m, esc: string) => {
      if (esc === "n") return "\n";
      if (esc === "r") return "\r";
      if (esc === "t") return "\t";
      return esc;
    });
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function parseFrontmatter(source: string): ParsedFrontmatter {
  const empty = () => Object.create(null) as Record<string, string | boolean | string[]>;
  const normalized = source.replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n")) return { data: empty(), body: normalized.trim() };
  const close = normalized.indexOf("\n---\n", 4);
  const closeEnd = close === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : close;
  if (closeEnd === -1) return { data: empty(), body: normalized.trim() };

  const header = normalized.slice(4, closeEnd);
  const body = normalized.slice(closeEnd + 5).trim();
  const data = empty();
  let currentListKey: string | null = null;
  let currentBlock: { key: string; mode: "folded" | "literal"; lines: string[] } | null = null;

  const flushBlock = () => {
    if (!currentBlock) return;
    data[currentBlock.key] =
      currentBlock.mode === "folded"
        ? currentBlock.lines.map((l) => l.trim()).filter(Boolean).join(" ")
        : currentBlock.lines.join("\n").trim();
    currentBlock = null;
  };

  for (const rawLine of header.split("\n")) {
    const line = rawLine.trimEnd();

    if (currentBlock) {
      if (!line.trim()) {
        currentBlock.lines.push("");
        continue;
      }
      if (/^\s+/.test(line)) {
        currentBlock.lines.push(line.replace(/^\s{1,2}/, ""));
        continue;
      }
      flushBlock();
    }

    if (!line.trim() || line.trim().startsWith("#")) continue;

    const listMatch = /^\s+-\s+(.*)$/.exec(line);
    if (listMatch && currentListKey) {
      const target = data[currentListKey];
      if (Array.isArray(target)) target.push(unquote(listMatch[1] ?? ""));
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) {
      currentListKey = null;
      continue;
    }
    const key = kv[1] ?? "";
    const rest = kv[2] ?? "";
    if (!key || FORBIDDEN_KEYS.has(key)) {
      currentListKey = null;
      continue;
    }
    const trimmed = rest.trim();
    if (trimmed === "") {
      data[key] = [];
      currentListKey = key;
    } else if (trimmed === "[]") {
      data[key] = [];
      currentListKey = null;
    } else if (trimmed === ">" || trimmed === ">-" || trimmed === "|" || trimmed === "|-") {
      currentBlock = { key, mode: trimmed.startsWith(">") ? "folded" : "literal", lines: [] };
      currentListKey = null;
    } else if (trimmed === "true" || trimmed === "false") {
      data[key] = trimmed === "true";
      currentListKey = null;
    } else {
      data[key] = unquote(trimmed);
      currentListKey = null;
    }
  }
  flushBlock();
  return { data, body };
}

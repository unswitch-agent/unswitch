/**
 * Validates Google Sheets `USER_ENTERED` cell values so safe local formulas,
 * cross-tab references, and static `HYPERLINK` formulas are allowed while
 * external fetch functions, dynamic URLs, custom Apps Script functions, and
 * external workbook references are rejected with actionable diagnostics.
 */

export interface SheetCellIssue {
  row: number;
  col: number;
  kind: "function" | "dynamic-hyperlink" | "external-ref" | "identifier" | "syntax" | "prefix" | "too-long";
  name?: string;
}

const MAX_FORMULA_LENGTH = 8192;
const MAX_PARSE_DEPTH = 64;

const LOCAL_SHEET_FUNCTIONS = new Set([
  // Math & statistics
  "SUM", "SUMIF", "SUMIFS", "SUMPRODUCT", "SUMSQ",
  "AVERAGE", "AVERAGEA", "AVERAGEIF", "AVERAGEIFS",
  "COUNT", "COUNTA", "COUNTBLANK", "COUNTIF", "COUNTIFS", "COUNTUNIQUE", "COUNTUNIQUEIFS",
  "MIN", "MINA", "MINIFS", "MAX", "MAXA", "MAXIFS",
  "MEDIAN", "MODE", "STDEV", "STDEVP", "STDEV.S", "STDEV.P",
  "VAR", "VARP", "VAR.S", "VAR.P",
  "PERCENTILE", "PERCENTILE.INC", "PERCENTILE.EXC", "QUARTILE", "LARGE", "SMALL",
  "RANK", "RANK.EQ", "RANK.AVG",
  "ABS", "ROUND", "ROUNDUP", "ROUNDDOWN", "MROUND", "CEILING", "FLOOR", "INT", "TRUNC",
  "MOD", "QUOTIENT", "POWER", "SQRT", "EXP", "LN", "LOG", "LOG10", "SIGN", "PI",
  "PRODUCT", "SUBTOTAL", "AGGREGATE", "RAND", "RANDBETWEEN",
  "SIN", "COS", "TAN", "ASIN", "ACOS", "ATAN", "ATAN2", "DEGREES", "RADIANS",
  // Logic & error handling
  "IF", "IFS", "IFERROR", "IFNA", "SWITCH", "AND", "OR", "NOT", "XOR",
  "TRUE", "FALSE",
  "ISBLANK", "ISERR", "ISERROR", "ISLOGICAL", "ISNA", "ISNONTEXT", "ISNUMBER",
  "ISTEXT", "ISDATE", "ISEVEN", "ISODD", "ISBETWEEN", "N", "NA", "TYPE",
  // Date & time
  "DATE", "DATEVALUE", "TIME", "TIMEVALUE", "TODAY", "NOW",
  "YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND",
  "WEEKDAY", "WEEKNUM", "ISOWEEKNUM", "EDATE", "EOMONTH",
  "DATEDIF", "DAYS", "DAYS360", "NETWORKDAYS", "NETWORKDAYS.INTL",
  "WORKDAY", "WORKDAY.INTL", "YEARFRAC", "EPOCHTODATE",
  // Text
  "CONCAT", "CONCATENATE", "TEXTJOIN", "JOIN", "TEXT", "VALUE",
  "TO_TEXT", "TO_DATE", "TO_DOLLARS", "TO_PERCENT", "TO_PURE_NUMBER",
  "LEFT", "RIGHT", "MID", "LEN", "FIND", "SEARCH", "SUBSTITUTE", "REPLACE",
  "TRIM", "CLEAN", "LOWER", "UPPER", "PROPER", "EXACT", "REPT", "SPLIT",
  "REGEXMATCH", "REGEXEXTRACT", "REGEXREPLACE",
  "CHAR", "CODE", "UNICODE", "UNICHAR", "FIXED", "DOLLAR", "T",
  "TEXTBEFORE", "TEXTAFTER", "TEXTSPLIT",
  // Lookup & local arrays
  "VLOOKUP", "HLOOKUP", "XLOOKUP", "XMATCH", "INDEX", "MATCH", "OFFSET", "CHOOSE",
  "ROW", "ROWS", "COLUMN", "COLUMNS",
  "FILTER", "SORT", "SORTN", "UNIQUE", "TRANSPOSE", "FLATTEN",
  "ARRAYFORMULA", "ARRAY_CONSTRAIN", "HSTACK", "VSTACK", "TOCOL", "TOROW",
  "WRAPCOLS", "WRAPROWS", "CHOOSEROWS", "CHOOSECOLS", "TAKE", "DROP", "EXPAND", "SEQUENCE",
  // Financial
  "PMT", "PPMT", "IPMT", "FV", "PV", "NPV", "XNPV", "IRR", "XIRR", "MIRR",
  "RATE", "NPER", "SLN", "DB", "DDB", "EFFECT", "NOMINAL",
]);

const EXTERNAL_OR_CODE_FUNCTIONS = new Set([
  "IMAGE", "IMPORTDATA", "IMPORTFEED", "IMPORTHTML", "IMPORTRANGE", "IMPORTXML",
  "GOOGLEFINANCE", "GOOGLETRANSLATE", "DETECTLANGUAGE",
  "INDIRECT", "QUERY", "LAMBDA", "LET", "MAP", "REDUCE", "SCAN", "BYROW", "BYCOL", "MAKEARRAY",
  "WEBSERVICE", "RTD", "CALL", "REGISTER.ID", "CELL", "INFO", "HYPERLINK",
]);

type Token =
  | { type: "string"; value: string }
  | { type: "number"; text: string; posInt: boolean }
  | { type: "sheet" }
  | { type: "rowref" }
  | { type: "ident"; text: string }
  | { type: "op"; text: string }
  | { type: "punct"; text: string };

const CELL_REF_RE = /^\$?[A-Za-z]{1,3}\$?[1-9]\d*$/;
const COL_REF_RE = /^\$?[A-Za-z]{1,3}$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const SAFE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.]{0,40}$/;

function sanitizeName(raw: string): string | undefined {
  const clean = raw.replace(/^\$/, "");
  return SAFE_NAME_RE.test(clean) ? clean : undefined;
}

type Issue = Omit<SheetCellIssue, "row" | "col">;

function tokenizeFormula(body: string): { tokens: Token[]; issue?: Issue } {
  const tokens: Token[] = [];
  let i = 0;

  while (i < body.length) {
    const ch = body[i];
    if (ch === undefined) break;
    if (/\s/u.test(ch)) {
      i++;
      continue;
    }
    if (ch === "[" || ch === "]") {
      return { tokens, issue: { kind: "external-ref" } };
    }
    if (ch === '"') {
      i++;
      let value = "";
      let closed = false;
      while (i < body.length) {
        if (body[i] === '"') {
          if (i + 1 < body.length && body[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        value += body[i++];
      }
      if (!closed) return { tokens, issue: { kind: "syntax" } };
      tokens.push({ type: "string", value });
      continue;
    }
    if (ch === "'") {
      i++;
      let name = "";
      let closed = false;
      while (i < body.length) {
        if (body[i] === "'") {
          if (i + 1 < body.length && body[i + 1] === "'") {
            name += "'";
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        name += body[i++];
      }
      if (!closed || body[i] !== "!" || !name || name.length > 255 || /\p{C}/u.test(name)) {
        return { tokens, issue: { kind: "syntax" } };
      }
      if (/[[\]]/.test(name) || /^(?:https?:|file:|\\\\)/i.test(name)) {
        return { tokens, issue: { kind: "external-ref" } };
      }
      i++; // consume '!'
      tokens.push({ type: "sheet" });
      continue;
    }

    const unquotedSheet = /^([\p{L}\p{N}_.]{1,255})!/u.exec(body.slice(i));
    if (unquotedSheet) {
      i += unquotedSheet[0].length;
      tokens.push({ type: "sheet" });
      continue;
    }

    const rowDollar = /^\$([1-9]\d*)(?![A-Za-z_.])/.exec(body.slice(i));
    if (rowDollar) {
      i += rowDollar[0].length;
      tokens.push({ type: "rowref" });
      continue;
    }

    const numMatch = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(body.slice(i));
    if (numMatch) {
      i += numMatch[0].length;
      tokens.push({ type: "number", text: numMatch[0], posInt: POSITIVE_INT_RE.test(numMatch[0]) });
      continue;
    }

    const identMatch = /^\$?[A-Za-z_][A-Za-z0-9_$.]*/.exec(body.slice(i));
    if (identMatch) {
      i += identMatch[0].length;
      tokens.push({ type: "ident", text: identMatch[0] });
      continue;
    }

    const twoOp = body.slice(i, i + 2);
    if (twoOp === "<=" || twoOp === ">=" || twoOp === "<>") {
      i += 2;
      tokens.push({ type: "op", text: twoOp });
      continue;
    }

    if ("+-*/^%&=<>" .includes(ch)) {
      i++;
      tokens.push({ type: "op", text: ch });
      continue;
    }

    if ("(),;:{}".includes(ch)) {
      i++;
      tokens.push({ type: "punct", text: ch });
      continue;
    }

    return { tokens, issue: { kind: "syntax" } };
  }

  return { tokens };
}

function isStaticHttpUrl(raw: string): boolean {
  if (!raw || /[\s\p{C}]/u.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function isArgSeparator(tok: Token | undefined): boolean {
  return tok?.type === "punct" && (tok.text === "," || tok.text === ";");
}

function isPunct(tok: Token | undefined, text: string): boolean {
  return tok?.type === "punct" && tok.text === text;
}

function isOp(tok: Token | undefined, text: string): boolean {
  return tok?.type === "op" && tok.text === text;
}

function isBinaryOp(tok: Token | undefined): boolean {
  return tok?.type === "op" && tok.text !== "%";
}

export function inspectSheetFormula(formula: string): Issue | undefined {
  if (!formula.startsWith("=")) return { kind: "syntax" };
  if (formula.length > MAX_FORMULA_LENGTH) return { kind: "too-long" };
  const body = formula.slice(1).trim();
  if (!body) return { kind: "syntax" };

  const { tokens, issue: lexIssue } = tokenizeFormula(body);
  if (lexIssue) return lexIssue;
  if (!tokens.length) return { kind: "syntax" };

  let pos = 0;
  const peek = (offset = 0): Token | undefined => tokens[pos + offset];

  type Endpoint = { ok: true; kind: "cell" | "col" | "row" } | { ok: false; issue: Issue };

  function parseEndpoint(allowSheet: boolean): Endpoint {
    if (allowSheet && peek()?.type === "sheet") pos++;
    const tok = peek();
    if (!tok) return { ok: false, issue: { kind: "syntax" } };
    if (tok.type === "rowref") {
      pos++;
      return { ok: true, kind: "row" };
    }
    if (tok.type === "number" && tok.posInt) {
      pos++;
      return { ok: true, kind: "row" };
    }
    if (tok.type === "ident") {
      if (CELL_REF_RE.test(tok.text)) {
        pos++;
        return { ok: true, kind: "cell" };
      }
      if (COL_REF_RE.test(tok.text)) {
        pos++;
        return { ok: true, kind: "col" };
      }
      return { ok: false, issue: { kind: "identifier", name: sanitizeName(tok.text) } };
    }
    return { ok: false, issue: { kind: "syntax" } };
  }

  function parseRangeOrRef(allowSheet: boolean): Issue | undefined {
    const lhs = parseEndpoint(allowSheet);
    if (!lhs.ok) return lhs.issue;
    if (isPunct(peek(), ":")) {
      pos++;
      const rhs = parseEndpoint(true);
      if (!rhs.ok) return rhs.issue;
      const validPair =
        (lhs.kind === "row" && rhs.kind === "row") ||
        ((lhs.kind === "cell" || lhs.kind === "col") && (rhs.kind === "cell" || rhs.kind === "col"));
      return validPair ? undefined : { kind: "syntax" };
    }
    // Standalone references outside a `:` range must be concrete A1 cells.
    return lhs.kind === "cell" ? undefined : { kind: "syntax" };
  }

  function parseHyperlinkCall(depth: number, allowHyperlink: boolean): Issue | undefined {
    if (!allowHyperlink) return { kind: "dynamic-hyperlink", name: "HYPERLINK" };
    pos++; // consume `(`
    const first = peek();
    if (first?.type !== "string" || !isStaticHttpUrl(first.value)) {
      return { kind: "dynamic-hyperlink", name: "HYPERLINK" };
    }
    pos++; // consume url string
    const afterUrl = peek();
    if (isPunct(afterUrl, ")")) {
      pos++;
      return undefined;
    }
    if (!isArgSeparator(afterUrl)) {
      return { kind: "dynamic-hyperlink", name: "HYPERLINK" };
    }
    pos++; // consume delimiter
    const afterDelim = peek();
    if (isPunct(afterDelim, ")") || isArgSeparator(afterDelim)) {
      return { kind: "dynamic-hyperlink", name: "HYPERLINK" };
    }
    const labelIssue = parseExpr(depth + 1, false);
    if (labelIssue) return labelIssue;
    if (!isPunct(peek(), ")")) {
      return { kind: "dynamic-hyperlink", name: "HYPERLINK" };
    }
    pos++;
    return undefined;
  }

  function parseCall(fnName: string, depth: number, allowHyperlink: boolean): Issue | undefined {
    const upper = fnName.toUpperCase();
    if (upper === "HYPERLINK") return parseHyperlinkCall(depth, allowHyperlink);
    if (!LOCAL_SHEET_FUNCTIONS.has(upper)) {
      return { kind: "function", name: sanitizeName(fnName) };
    }
    pos++; // consume `(`
    if (isPunct(peek(), ")")) {
      pos++;
      return undefined;
    }
    while (true) {
      if (!isArgSeparator(peek()) && !isPunct(peek(), ")")) {
        const argIssue = parseExpr(depth + 1, allowHyperlink);
        if (argIssue) return argIssue;
      }
      const sep = peek();
      if (isArgSeparator(sep)) {
        pos++;
        continue;
      }
      if (isPunct(sep, ")")) {
        pos++;
        return undefined;
      }
      return { kind: "syntax" };
    }
  }

  function parseArray(depth: number, allowHyperlink: boolean): Issue | undefined {
    pos++; // consume `{`
    if (isPunct(peek(), "}")) return { kind: "syntax" };
    while (true) {
      const elemIssue = parseExpr(depth + 1, allowHyperlink);
      if (elemIssue) return elemIssue;
      const sep = peek();
      if (isArgSeparator(sep)) {
        pos++;
        continue;
      }
      if (isPunct(sep, "}")) {
        pos++;
        return undefined;
      }
      return { kind: "syntax" };
    }
  }

  function parsePrimary(depth: number, allowHyperlink: boolean): Issue | undefined {
    if (depth > MAX_PARSE_DEPTH) return { kind: "too-long" };
    while (isOp(peek(), "+") || isOp(peek(), "-")) {
      pos++;
    }
    const tok = peek();
    if (!tok) return { kind: "syntax" };

    if (tok.type === "string") {
      pos++;
    } else if (tok.type === "number") {
      if (tok.posInt && isPunct(peek(1), ":")) {
        const rangeIssue = parseRangeOrRef(false);
        if (rangeIssue) return rangeIssue;
      } else {
        pos++;
      }
    } else if (tok.type === "sheet" || tok.type === "rowref") {
      const refIssue = parseRangeOrRef(true);
      if (refIssue) return refIssue;
    } else if (tok.type === "ident") {
      const next = peek(1);
      if (isPunct(next, "(")) {
        pos++; // consume function name ident
        const callIssue = parseCall(tok.text, depth, allowHyperlink);
        if (callIssue) return callIssue;
      } else {
        const upper = tok.text.toUpperCase();
        if ((upper === "TRUE" || upper === "FALSE") && !isPunct(next, ":")) {
          pos++;
        } else if (
          CELL_REF_RE.test(tok.text) ||
          (COL_REF_RE.test(tok.text) && isPunct(next, ":"))
        ) {
          const refIssue = parseRangeOrRef(false);
          if (refIssue) return refIssue;
        } else {
          return { kind: "identifier", name: sanitizeName(tok.text) };
        }
      }
    } else if (isPunct(tok, "(")) {
      pos++;
      const inner = parseExpr(depth + 1, allowHyperlink);
      if (inner) return inner;
      if (!isPunct(peek(), ")")) return { kind: "syntax" };
      pos++;
    } else if (isPunct(tok, "{")) {
      const arrIssue = parseArray(depth + 1, allowHyperlink);
      if (arrIssue) return arrIssue;
    } else {
      return { kind: "syntax" };
    }

    while (isOp(peek(), "%")) {
      pos++;
    }
    return undefined;
  }

  function parseExpr(depth: number, allowHyperlink: boolean): Issue | undefined {
    const firstIssue = parsePrimary(depth, allowHyperlink);
    if (firstIssue) return firstIssue;
    while (isBinaryOp(peek())) {
      pos++;
      const rhsIssue = parsePrimary(depth, allowHyperlink);
      if (rhsIssue) return rhsIssue;
    }
    return undefined;
  }

  const rootIssue = parseExpr(0, true);
  if (rootIssue) return rootIssue;
  if (pos < tokens.length) return { kind: "syntax" };
  return undefined;
}

const KNOWN_DANGEROUS_CALL_RE = new RegExp(
  `\\b(${[...EXTERNAL_OR_CODE_FUNCTIONS].join("|")})\\s*\\(`,
  "i",
);

const PREFIXED_FUNCTION_CALL_RE = /(?:^|[+\-*/&=,<>(:;@])\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\(|\b([A-Za-z_][A-Za-z0-9_.]*)\(/;

function inspectPrefixedText(trimmed: string): Issue | undefined {
  if (trimmed.startsWith("+") || trimmed.startsWith("-")) {
    const asFormula = inspectSheetFormula("=" + trimmed);
    if (!asFormula) return undefined;
    if (/[[\]]/.test(trimmed)) return { kind: "external-ref" };
    const dangerous = KNOWN_DANGEROUS_CALL_RE.exec(trimmed);
    if (dangerous) {
      const fnName = dangerous[1] ?? "";
      const fn = fnName.toUpperCase();
      return fn === "HYPERLINK"
        ? { kind: "dynamic-hyperlink", name: "HYPERLINK" }
        : { kind: "function", name: sanitizeName(fnName) };
    }
    const call = PREFIXED_FUNCTION_CALL_RE.exec(trimmed);
    if (call) {
      const callName = call[1] ?? call[2] ?? "";
      return LOCAL_SHEET_FUNCTIONS.has(callName.toUpperCase())
        ? asFormula
        : { kind: "function", name: sanitizeName(callName) };
    }
    // Plain leading-dash/plus prose such as "-", "--", "- follow up", "+1 (555) 123-4567", or "-$50.00".
    return undefined;
  }

  if (trimmed.startsWith("@")) {
    if (/[[\]]/.test(trimmed)) return { kind: "external-ref" };
    const dangerous = KNOWN_DANGEROUS_CALL_RE.exec(trimmed);
    if (dangerous) {
      const fnName = dangerous[1] ?? "";
      const fn = fnName.toUpperCase();
      return fn === "HYPERLINK"
        ? { kind: "dynamic-hyperlink", name: "HYPERLINK" }
        : { kind: "function", name: sanitizeName(fnName) };
    }
    const call = PREFIXED_FUNCTION_CALL_RE.exec(trimmed);
    if (call) {
      const callName = call[1] ?? call[2] ?? "";
      return LOCAL_SHEET_FUNCTIONS.has(callName.toUpperCase())
        ? { kind: "prefix" }
        : { kind: "function", name: sanitizeName(callName) };
    }
    return undefined;
  }

  return undefined;
}

/**
 * Inspects `GOOGLESHEETS_VALUES_UPDATE` cell inputs when `value_input_option !== "RAW"`.
 * Returns the first disallowed cell with its 1-based row/column coordinates and reason kind.
 */
export function inspectSheetValues(args: Record<string, unknown>): SheetCellIssue | undefined {
  if (args.value_input_option === "RAW" || !Array.isArray(args.values)) return undefined;
  for (let r = 0; r < args.values.length; r++) {
    const row = args.values[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < row.length; c++) {
      const cell = row[c];
      if (typeof cell !== "string") continue;
      const trimmed = cell.trimStart();
      if (!trimmed) continue;
      if (trimmed.startsWith("=")) {
        const issue = inspectSheetFormula(trimmed);
        if (issue) return { row: r + 1, col: c + 1, ...issue };
        continue;
      }
      if (trimmed.startsWith("+") || trimmed.startsWith("-") || trimmed.startsWith("@")) {
        const issue = inspectPrefixedText(trimmed);
        if (issue) return { row: r + 1, col: c + 1, ...issue };
      }
    }
  }
  return undefined;
}

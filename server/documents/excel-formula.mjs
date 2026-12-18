// Only built-in functions that operate on values in the workbook. Argument counts
// are [minimum, maximum, step], with a step of two for range/criterion pairs.
const FUNCTIONS = {
  SUM: [1, 255], AVERAGE: [1, 255], PRODUCT: [1, 255], SUMPRODUCT: [1, 255],
  MIN: [1, 255], MAX: [1, 255], MEDIAN: [1, 255], COUNT: [1, 255], COUNTA: [1, 255], COUNTBLANK: [1, 1],
  SUMIF: [2, 3], AVERAGEIF: [2, 3], COUNTIF: [2, 2],
  SUMIFS: [3, 255, 2], AVERAGEIFS: [3, 255, 2], COUNTIFS: [2, 254, 2],
  ABS: [1, 1], INT: [1, 1], SQRT: [1, 1], MOD: [2, 2], POWER: [2, 2], SIGN: [1, 1],
  ROUND: [2, 2], ROUNDUP: [2, 2], ROUNDDOWN: [2, 2], TRUNC: [1, 2],
  IF: [2, 3], IFERROR: [2, 2], AND: [1, 255], OR: [1, 255], NOT: [1, 1],
  ISBLANK: [1, 1], ISERROR: [1, 1], ISNUMBER: [1, 1], ISTEXT: [1, 1], TRUE: [0, 0], FALSE: [0, 0],
  DATE: [3, 3], YEAR: [1, 1], MONTH: [1, 1], DAY: [1, 1], TODAY: [0, 0], NOW: [0, 0],
};
const BINARY = new Set(["+", "-", "*", "/", "^", "&", "=", "<>", "<", ">", "<=", ">="]);

function invalid() {
  throw new Error("Invalid Excel formula. Use references on this sheet, numbers, quoted text and supported functions.");
}

function checkCell(token) {
  const ref = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/.exec(token);
  if (!ref || (ref[1].length === 3 && ref[1] > "XFD") || Number(ref[2]) > 1048576) {
    throw new Error("Use cell references from A1 to XFD1048576 on this sheet in Excel formulas.");
  }
}

/** Validate an explicit formula and return its OOXML spelling, without evaluating it. */
export function excelFormula(value) {
  if (typeof value !== "string" || value.length > 8192) throw new Error("Use an Excel formula of up to 8,192 characters.");
  // Reject control characters and Office escapes that could change tokens after serialization.
  if (/[\p{Cc}\p{Cf}\p{Cs}\ufffe\uffff]|_x[0-9a-f]{4}_/iu.test(value)) invalid();
  const lexer = / +|"(?:[^"]|"")*"|(?:\d+(?:\.\d+)?|\.\d+)(?:[Ee][+-]?\d+)?|\$?[A-Za-z]+\$?\d*|<>|<=|>=|[-+*/^%&=<>(),:]/y;
  const tokens = [];
  while (lexer.lastIndex < value.length) {
    const match = lexer.exec(value);
    if (!match) invalid();
    const token = match[0];
    if (token.startsWith(" ")) continue;
    if (token.startsWith('"') && token.slice(1, -1).replaceAll('""', '"').length > 255) {
      throw new Error("Keep quoted text in Excel formulas to 255 characters or fewer.");
    }
    tokens.push(token.startsWith('"') ? token : token.toUpperCase());
  }

  let index = 0;
  const take = (token) => {
    if (tokens[index] !== token) return false;
    index++;
    return true;
  };
  function operand(depth) {
    if (depth > 64) throw new Error("Keep Excel formulas to 64 levels of nesting or fewer.");
    if (take("-") || take("+")) return operand(depth + 1);
    const token = tokens[index++];
    if (!token) invalid();
    if (token === "(") {
      expression(depth + 1);
      if (!take(")")) invalid();
    } else if (take("(")) {
      if (!Object.hasOwn(FUNCTIONS, token)) throw new Error("Unsupported function in Excel formula. Use a local calculation such as SUM or IF.");
      const [min, max, step = 1] = FUNCTIONS[token];
      let count = 0;
      if (!take(")")) {
        do {
          expression(depth + 1);
          count++;
        } while (take(","));
        if (!take(")")) invalid();
      }
      if (count < min || count > max || (count - min) % step) {
        throw new Error(`Check the number of arguments to ${token} in the Excel formula.`);
      }
    } else if (!token.startsWith('"') && token !== "TRUE" && token !== "FALSE" && !Number.isFinite(Number(token))) {
      checkCell(token);
      if (take(":")) checkCell(tokens[index++]);
    }
  }
  // Preserve Excel's operator order. Only validate that each operator has operands.
  function expression(depth) {
    operand(depth);
    take("%");
    while (BINARY.has(tokens[index])) {
      index++;
      operand(depth);
      take("%");
    }
  }
  take("=");
  const start = index;
  expression(0);
  if (index !== tokens.length) invalid();
  return tokens.slice(start).join("");
}

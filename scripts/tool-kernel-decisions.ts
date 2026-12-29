import fs from "node:fs";
import { Session } from "node:inspector";
import { findSourceMap } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { API, SymbolFlags, type Symbol as TsSymbol } from "typescript/sync";

/** Kernel exports that decide whether one tool action may run. Session-wide exports are left out: every tool passes those. */
const DECISIONS = new Set([
  "wasmEvaluateWebRules",
  "wasmIsPrivateOrReservedIp",
  "wasmIsSecretFile",
  "wasmIsAutoRunOrScript",
  "wasmDecideHostWrite",
  "wasmResolveActionEffect",
  "wasmEvaluateBuiltinConnector",
  "wasmEvaluateOtherApp",
  "wasmEvaluateBrowserReview",
  "wasmEvaluateDesktopCommit",
]);

export type SourceLocation = { file: string; line: number; column: number };
type Reach = { decisions: Set<string>; dynamic: boolean };

/** Finds where each function was written, through the loader's source maps. */
export function locateFunctions(fns: readonly unknown[]): SourceLocation[] {
  const session = new Session();
  session.connect();
  const urls = new Map<string, string>();
  session.on("Debugger.scriptParsed", ({ params }) => urls.set(params.scriptId, params.url));
  session.post("Debugger.enable");
  const holder = "__unswitchReviewFunctions";
  Object.defineProperty(globalThis, holder, { value: fns, configurable: true });
  try {
    return fns.map((_, index) => {
      let found: SourceLocation | undefined;
      session.post("Runtime.evaluate", { expression: `globalThis.${holder}[${index}]` }, (err, evaluated) => {
        if (err || !evaluated.result.objectId) return;
        session.post("Runtime.getProperties", { objectId: evaluated.result.objectId, ownProperties: true }, (error, props) => {
          const at = props?.internalProperties?.find(p => p.name === "[[FunctionLocation]]")?.value?.value as
            { scriptId: string; lineNumber: number; columnNumber: number } | undefined;
          const url = at && urls.get(at.scriptId);
          if (error || !at || !url?.startsWith("file:")) return;
          const file = fileURLToPath(url.split("?")[0] ?? url);
          const entry = findSourceMap(file)?.findEntry(at.lineNumber, at.columnNumber);
          found = entry && "originalLine" in entry
            ? { file, line: entry.originalLine, column: entry.originalColumn }
            : { file, line: at.lineNumber, column: at.columnNumber };
        });
      });
      if (!found) throw new Error("Could not locate a tool review function in the source.");
      return found;
    });
  } finally {
    Reflect.deleteProperty(globalThis, holder);
    session.disconnect();
  }
}

/** Decisions behind each function of a plain `.mjs` module, whose types come from a body-less `.d.mts` file. */
function moduleDecisions(file: string): (name: string) => readonly string[] {
  const bodies = new Map<string, string>();
  for (const part of fs.readFileSync(file, "utf8").split(/\n(?=(?:export )?(?:async )?(?:function|const|let|class) )/)) {
    const name = /^(?:export )?(?:async )?(?:function\*?|const|let|class) ([\w$]+)/.exec(part)?.[1];
    if (name) bodies.set(name, part);
  }
  return name => {
    const seen = new Set([name]);
    const found = new Set<string>();
    for (const current of seen) {
      for (const word of bodies.get(current)?.match(/[\w$]+/g) ?? []) {
        if (DECISIONS.has(word)) found.add(word);
        else if (bodies.has(word)) seen.add(word);
      }
    }
    return [...found];
  };
}

const isFunction = (node: ts.Node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node) ||
  ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);

/** Declarations that name a function without giving its body. */
const INJECTED = new Set([ts.SyntaxKind.PropertySignature, ts.SyntaxKind.MethodSignature, ts.SyntaxKind.Parameter, ts.SyntaxKind.BindingElement]);

const isCallee = (id: ts.Identifier) => {
  const callee = ts.isPropertyAccessExpression(id.parent) && id.parent.name === id ? id.parent : id;
  return ts.isCallExpression(callee.parent) && callee.parent.expression === callee;
};

/**
 * For each tool review function, lists the kernel decisions its code can reach in this process.
 * Calls are followed by symbol through imports. A review passed in as a value cannot be
 * followed, so it is reported as "dynamic" instead of being guessed. The broker and the file
 * worker run in their own processes and decide again: see the call sites in invariants.json.
 */
export function kernelDecisions(rootDir: string, reviews: readonly unknown[]): string[][] {
  const locations = locateFunctions(reviews);
  const config = path.join(rootDir, "tsconfig.server.json");
  const api = new API();
  try {
    const project = api.createSnapshot({ openProjects: [config] }).getConfiguredProject(config);
    if (!project) throw new Error("Could not open tsconfig.server.json.");
    const { program, checker } = project;
    const callees = new Map<ts.Node, { decisions: Set<string>; dynamic: boolean; next: Set<ts.Node> }>();

    const modules = new Map<string, ReturnType<typeof moduleDecisions>>();

    const resolve = (id: ts.Identifier): TsSymbol | undefined => {
      const symbol = ts.isShorthandPropertyAssignment(id.parent)
        ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
      return symbol && symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    };
    const direct = (fn: ts.Node) => {
      const cached = callees.get(fn);
      if (cached) return cached;
      const found = { decisions: new Set<string>(), dynamic: false, next: new Set<ts.Node>() };
      callees.set(fn, found);
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) {
          if (DECISIONS.has(node.text)) found.decisions.add(node.text);
          else for (const handle of resolve(node)?.declarations ?? []) {
            const declaration = handle.resolve();
            const file = declaration?.getSourceFile().fileName;
            if (!declaration || !file || file.includes("/node_modules/")) continue;
            const target = ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration) ? declaration.initializer : declaration;
            if (file.endsWith(".d.mts")) {
              const source = file.replace(/\.d\.mts$/, ".mjs");
              let decide = modules.get(source);
              if (!decide) modules.set(source, decide = moduleDecisions(source));
              for (const name of decide(node.text)) found.decisions.add(name);
            } else if (target && isFunction(target)) found.next.add(target);
            else if (node.text.startsWith("review") && isCallee(node) && INJECTED.has(declaration.kind)) {
              found.dynamic = true;
            }
          }
        }
        node.forEachChild(visit);
      };
      fn.forEachChild(visit);
      return found;
    };
    const reach = (start: ts.Node): Reach => {
      const out: Reach = { decisions: new Set(), dynamic: false };
      const seen = new Set([start]);
      for (const fn of seen) {
        const { decisions, dynamic, next } = direct(fn);
        for (const name of decisions) out.decisions.add(name);
        out.dynamic ||= dynamic;
        for (const callee of next) seen.add(callee);
      }
      return out;
    };
    return locations.map(({ file, line, column }) => {
      const source = program.getSourceFile(file);
      if (!source) throw new Error(`Not in tsconfig.server.json: ${path.relative(rootDir, file)}`);
      const offset = source.getPositionOfLineAndCharacter(line, column);
      let best: ts.Node | undefined;
      const visit = (node: ts.Node): void => {
        if (isFunction(node) && node.getStart() <= offset && offset < node.end && (!best || node.getStart() > best.getStart())) best = node;
        node.forEachChild(visit);
      };
      visit(source);
      if (!best) throw new Error(`No function at ${path.relative(rootDir, file)}:${line + 1}`);
      const { decisions, dynamic } = reach(best);
      return [...[...decisions].sort(), ...(dynamic ? ["dynamic"] : [])];
    });
  } finally {
    api.close();
  }
}

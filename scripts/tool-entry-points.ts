import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript/ast";
import { API, SymbolFlags } from "typescript/sync";
import type { SourceLocation } from "./tool-kernel-decisions.ts";

/**
 * Who decides whether each of these may run, as `file#name`, in the order they are asked. Internal calls are never
 * offered to a model, so every one of them needs an owner. Among the tools a model sees, only `run_code` has no review.
 * tests/tool-entry-points.test.ts holds an allowed and a refused example for each.
 */
export const POLICY_OWNERS: { readonly tools: Readonly<Record<string, string[]>>; readonly internalCalls: Readonly<Record<string, string[]>> } = {
  tools: {
    run_code: ["server/schedules/connectors.ts#canScheduleTool"],
  },
  internalCalls: {
    files_commit: ["server/files/rules.mjs#decideHostWrite"],
    notes_write: ["server/files/rules.mjs#decideHostWrite"],
    slack_channel_owner_reply: ["plugins/slack-channel/chat.ts#SlackDmChat.replySpec", "server/broker/transaction.ts#TransactionReview.confirm"],
    telebee_inbound_lookup_reply: ["plugins/telebee/inbound-chat.ts#TelebeeInboundMonitor.replySpec", "server/broker/transaction.ts#TransactionReview.confirm"],
    telegram_owner_reply: ["plugins/telegram/chat.ts#TelegramChat.reply", "server/broker/transaction.ts#TransactionReview.confirm"],
  },
};

/** One object in the source that defines a tool, or copies one for a call the app makes itself. */
interface Registration {
  file: string;
  line: number;
  start: number;
  end: number;
  /** Passed to `callAdapter`, so no model can ask for it. */
  internal: boolean;
  /** The broker operations its code sends. */
  operations: string[];
}
interface Registrations {
  found: Registration[];
  /** Operations whose final text the broker shows to a person before it sends it. */
  reviewedReplies: string[];
  offset: (at: SourceLocation) => number;
}
/** A tool as the running code built it, and where its functions were written. */
export interface EntryPoint { name: string; internal: boolean; at: readonly SourceLocation[] }

const keyOf = (property: ts.ObjectLiteralElementLike) =>
  !ts.isSpreadAssignment(property) && "text" in property.name ? String(property.name.text) : undefined;

/** One name for a file. On Windows the compiler writes `D:/a` where the running code says `D:\a`. */
const nameIn = (rootDir: string, file: string) => path.relative(rootDir, file).replaceAll("\\", "/");

/** Finds every tool in the source without asking the code that lists them. */
export function toolRegistrations(rootDir: string): Registrations {
  const config = path.join(rootDir, "tsconfig.server.json");
  const api = new API();
  try {
    const project = api.createSnapshot({ openProjects: [config] }).getConfiguredProject(config);
    if (!project) throw new Error("Could not open tsconfig.server.json.");
    const { program, checker } = project;
    const found = new Map<ts.Node, Registration>();
    const reviewedReplies = new Set<string>();
    const starts = new Map<string, readonly number[]>();

    const place = (node: ts.Node) => {
      const source = node.getSourceFile();
      return { file: nameIn(rootDir, source.fileName), line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 };
    };
    const register = (node: ts.ObjectLiteralExpression, internal: boolean) => {
      const operations = new Set<string>();
      const visit = (child: ts.Node): void => {
        if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression) && child.expression.name.text === "call" &&
            ts.isCallExpression(child.expression.expression) && child.expression.expression.expression.getText() === "getBrokerClient") {
          const [operation] = child.arguments;
          if (operation && ts.isStringLiteral(operation)) operations.add(operation.text);
        }
        child.forEachChild(visit);
      };
      visit(node);
      found.set(node, { ...place(node), start: node.getStart(), end: node.end, operations: [...operations].sort(), internal: internal || found.get(node)?.internal === true });
    };
    /** The objects behind the tool passed to `callAdapter`: a constant, or what a function returns. */
    const passed = (argument: ts.Expression | undefined, call: ts.Node) => {
      const callee = argument && ts.isCallExpression(argument) ? argument.expression : argument;
      const name = callee && ts.isPropertyAccessExpression(callee) ? callee.name : callee;
      const symbol = name && ts.isIdentifier(name) ? checker.getSymbolAtLocation(name) : undefined;
      const target = symbol && symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      let tools = 0;
      const visit = (node: ts.Node): void => {
        if (ts.isObjectLiteralExpression(node) && node.properties.some(property => keyOf(property) === "run")) {
          tools++;
          register(node, true);
        } else node.forEachChild(visit);
      };
      for (const handle of target?.declarations ?? []) {
        const declaration = handle.resolve();
        if (declaration) visit(declaration);
      }
      if (!tools) throw new Error(`${place(call).file}:${place(call).line} passes callAdapter a tool this check cannot follow. Pass a constant, or call the function that builds it.`);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const keys = new Set(node.properties.map(keyOf));
        if (keys.has("name") && keys.has("run") && (keys.has("running") || node.properties.some(ts.isSpreadAssignment))) register(node, false);
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "callAdapter") {
        passed(node.arguments[0], node);
      } else if (ts.isCaseBlock(node)) {
        let labels: string[] = [];
        for (const clause of node.clauses) {
          if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) labels.push(clause.expression.text);
          if (!clause.statements.length) continue;
          if (clause.statements.some(statement => /\breplyReview\b/.test(statement.getText()))) for (const label of labels) reviewedReplies.add(label);
          labels = [];
        }
      }
      node.forEachChild(visit);
    };
    for (const file of program.getSourceFileNames()) {
      if (!/^(?:server|plugins|shared)\//.test(nameIn(rootDir, file)) || file.endsWith(".d.mts")) continue;
      const source = program.getSourceFile(file);
      if (!source || !/\brun\b|\bcallAdapter\b|\breplyReview\b/.test(source.text)) continue;
      starts.set(nameIn(rootDir, file), source.getLineStarts());
      visit(source);
    }
    return {
      found: [...found.values()].sort((a, b) => a.file.localeCompare(b.file) || a.start - b.start),
      reviewedReplies: [...reviewedReplies].sort(),
      offset: ({ file, line, column }) => (starts.get(nameIn(rootDir, file))?.[line] ?? NaN) + column,
    };
  } finally {
    api.close();
  }
}

/**
 * Compares the tools the running code built with the ones in the source, in both directions. A file in `dynamic` builds
 * its tools from what a server offers, so its one registration stands for all of them.
 */
export function compareEntryPoints(rootDir: string, { found, reviewedReplies, offset }: Registrations, entries: readonly EntryPoint[], dynamic: readonly string[] = []) {
  const problems: string[] = [];
  const operations = new Map<string, string>();
  const listed = new Set<Registration>();
  for (const { name, internal, at } of entries) {
    const claimed = new Set(at.flatMap(place => {
      const file = nameIn(rootDir, place.file);
      const position = offset(place);
      // The innermost one, since a tool can be built inside another tool's code.
      return found.filter(item => item.file === file && item.start <= position && position < item.end).toSorted((a, b) => b.start - a.start).slice(0, 1);
    }));
    const matching = [...claimed].filter(item => item.internal === internal);
    for (const item of matching) listed.add(item);
    if (internal && !matching.length) problems.push(`${name} is listed as an internal call, but the source never passes it to callAdapter.`);
    else if (!claimed.size) problems.push(`${name} is in the manifest, but no registration in the source defines it.`);
    else if (!matching.length) problems.push(`${name} is listed as a tool the model sees, but the source passes it to callAdapter. List it under internalCalls.`);
    if (!internal) continue;
    for (const operation of matching.flatMap(item => item.operations)) {
      operations.set(name, operation);
      if (!reviewedReplies.includes(operation)) problems.push(`${name} sends ${operation}, but the broker does not review that reply.`);
    }
  }
  for (const file of dynamic) {
    const [only, ...others] = found.filter(item => item.file === file && !item.internal);
    if (only && !others.length) listed.add(only);
    else problems.push(`${file} is listed as a dynamic provider, but registers ${only ? "more than one tool" : "no tool"}.`);
  }
  for (const item of found) {
    if (!listed.has(item)) problems.push(`${item.file}:${item.line} registers ${item.internal ? "an internal call" : "a tool"} that is not in the manifest. Add it to scripts/generate-tool-policy-manifest.mjs.`);
  }
  const sent = new Set(operations.values());
  for (const operation of reviewedReplies) {
    if (!sent.has(operation)) problems.push(`The broker reviews replies for ${operation}, but no internal call in the manifest sends one.`);
  }
  return { problems, operations };
}

/** The owners that are not where the manifest says they are. */
export function missingOwners(rootDir: string, owners: readonly string[]): string[] {
  return owners.filter(owner => {
    const [file = "", name = ""] = owner.split("#");
    const full = path.join(rootDir, file);
    if (!fs.existsSync(full)) return true;
    const [outer, method] = name.split(".");
    const text = fs.readFileSync(full, "utf8");
    const start = text.search(new RegExp(`^(?:export )?(?:async )?(?:function|const|class) ${outer}\\b`, "m"));
    if (start < 0) return true;
    // A class ends at the first closing brace that is not indented.
    return method !== undefined && !new RegExp(`^ {2}(?:private |async )*${method}\\(`, "m").test(text.slice(start).split(/^\}/m)[0] ?? "");
  });
}

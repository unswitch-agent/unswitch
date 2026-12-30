// The manifest is compared with the source in both directions. Each kind of mistake is planted in a small project of its own.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { compareEntryPoints, missingOwners, toolRegistrations, type EntryPoint } from "../scripts/tool-entry-points.ts";

const FILES = {
  "tsconfig.server.json": JSON.stringify({ compilerOptions: { strict: true, module: "NodeNext", moduleResolution: "NodeNext", target: "ES2023", types: [], noEmit: true }, include: ["server", "plugins"] }),
  "server/session.ts": `export interface Tool { name: string; review?: () => string; running: () => string; run: () => string }
export class Session { async callAdapter(tool: Tool) { return tool.run(); } }
`,
  "server/tools.ts": `import { Session, type Tool } from "./session.ts";
const base = { running: () => "Working" };
export const read: Tool = {
  name: "read",
  running: () => "Reading",
  run: () => "read",
};
export const list: Tool = {
  ...base, name: "list",
  run: () => "listed",
};
export const reviewed = (tool: Tool): Tool => ({
  ...tool,
  review: () => "ask",
});
export const append = (tool: Tool): Tool => ({
  ...tool,
  run: () => "appended",
});
export const settings = { run: () => "not a tool" };
export const appendNow = (session: Session) => session.callAdapter(append(read));
`,
  "server/save.ts": `import { Session, type Tool } from "./session.ts";
export function save(session: Session) {
  const adapter: Tool = {
    name: "save",
    running: () => "Saving",
    run: () => "saved",
  };
  return session.callAdapter(adapter);
}
`,
  "server/remote.ts": `import type { Tool } from "./session.ts";
export const remote = (offered: string[]): Tool[] => offered.map(name => ({
  name,
  running: () => "Asking the server",
  run: () => "answered",
}));
`,
  "server/rpc.ts": `export function rpc(method: string, ctx: { replyReview?: () => void }) {
  switch (method) {
    case "chat.poll": return 1;
    case "chat.reply":
      if (!ctx.replyReview) throw new Error("Missing review.");
      return 2;
    default: return 0;
  }
}
`,
  "plugins/chat.ts": `import { Session, type Tool } from "../server/session.ts";
declare function getBrokerClient(): { call(method: string): string };
export class Chat {
  private reply(): Tool {
    return {
      name: "chat_reply",
      running: () => "Replying",
      run: () => getBrokerClient().call("chat.reply"),
    };
  }
  send(session: Session) { return session.callAdapter(this.reply()); }
}
`,
};

function project(t: { after: (work: () => void) => void }, changes: Record<string, (text: string) => string> = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "unswitch-registrations-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(FILES)) {
    const changed = changes[name]?.(text) ?? text;
    if (changes[name]) assert.notEqual(changed, text, "the change must apply");
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), changed);
  }
  /** Where the runtime found a function: the line of a text that appears once in the file. */
  const at = (file: string, ...texts: string[]) => texts.map(text => {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    assert.equal(source.split(text).length, 2, text);
    const lines = source.slice(0, source.indexOf(text)).split("\n");
    return { file: path.join(root, file), line: lines.length - 1, column: lines.at(-1)!.length };
  });
  const entries: EntryPoint[] = [
    { name: "read", internal: false, at: at("server/tools.ts", '() => "Reading"', '() => "read"') },
    { name: "list", internal: false, at: at("server/tools.ts", '() => "Working"', '() => "listed"') },
    { name: "read", internal: true, at: at("server/tools.ts", '() => "Reading"', '() => "appended"') },
    { name: "save", internal: true, at: at("server/save.ts", '() => "Saving"', '() => "saved"') },
    { name: "chat_reply", internal: true, at: at("plugins/chat.ts", '() => "Replying"', "() => getBrokerClient()") },
  ];
  return { root, entries, at };
}
const REMOTE = ["server/remote.ts"];
const compare = (root: string, entries: EntryPoint[], dynamic = REMOTE) => compareEntryPoints(root, toolRegistrations(root), entries, dynamic).problems;

test("a manifest that lists every tool and internal call once has nothing to report", t => {
  const { root, entries } = project(t);
  const { problems, operations } = compareEntryPoints(root, toolRegistrations(root), entries, REMOTE);
  assert.deepEqual(problems, []);
  assert.deepEqual([...operations], [["chat_reply", "chat.reply"]]);
});

test("a tool or internal call left out of the manifest is named, with its place in the source", t => {
  const { root, entries } = project(t);
  for (const [left, place] of [[0, "server/tools.ts:3"], [1, "server/tools.ts:8"], [3, "server/save.ts:3"], [4, "plugins/chat.ts:5"]] as const) {
    const [problem, ...others] = compare(root, entries.toSpliced(left, 1));
    // A reply is missed twice: in the source, and by the broker that reviews it.
    assert.deepEqual(others, left === 4 ? ["The broker reviews replies for chat.reply, but no internal call in the manifest sends one."] : []);
    assert.match(problem ?? "", new RegExp(`^${place} .*not in the manifest`));
  }
  // The copy of another tool that only the app calls.
  assert.match(compare(root, entries.toSpliced(2, 1)).join("\n"), /^server\/tools\.ts:16 .*not in the manifest[^\n]*$/);
});

test("an entry whose registration is gone, or no longer sent as an internal call, is named", t => {
  const { root, entries } = project(t);
  const gone = { name: "old_tool", internal: false, at: [{ file: path.join(root, "server/tools.ts"), line: 1, column: 25 }] };
  assert.deepEqual(compare(root, [...entries, gone]), ["old_tool is in the manifest, but no registration in the source defines it."]);
  assert.deepEqual(compare(root, [...entries, { ...gone, internal: true }]), ["old_tool is listed as an internal call, but the source never passes it to callAdapter."]);
});

test("a tool the model sees and an internal call cannot stand in for each other", t => {
  const { root, entries } = project(t);
  const swapped = (index: number) => entries.map((entry, i) => i === index ? { ...entry, internal: !entry.internal } : entry);
  assert.match(compare(root, swapped(3)).join("\n"), /save is listed as a tool the model sees, but the source passes it to callAdapter/);
  assert.match(compare(root, swapped(1)).join("\n"), /list is listed as an internal call, but the source never passes it to callAdapter/);
});

test("a reply the broker reviews needs an internal call, and an internal call needs that review", t => {
  const added = project(t, { "server/rpc.ts": text => text.replace('case "chat.reply":', 'case "mail.reply":\n    case "chat.reply":') });
  assert.deepEqual(compare(added.root, added.entries), ["The broker reviews replies for mail.reply, but no internal call in the manifest sends one."]);
  const unreviewed = project(t, { "server/rpc.ts": text => text.replace(/ +if \(!ctx\.replyReview\).*\n/, "") });
  assert.deepEqual(compare(unreviewed.root, unreviewed.entries), ["chat_reply sends chat.reply, but the broker does not review that reply."]);
});

test("a dynamic provider stands for its one registration, and must have it", t => {
  const { root, entries } = project(t);
  assert.match(compare(root, entries, []).join("\n"), /^server\/remote\.ts:2 registers a tool that is not in the manifest[^\n]*$/);
  assert.deepEqual(compare(root, entries, [...REMOTE, "server/save.ts"]), ["server/save.ts is listed as a dynamic provider, but registers no tool."]);
  assert.deepEqual(compare(root, entries, [...REMOTE, "server/tools.ts"]), ["server/tools.ts is listed as a dynamic provider, but registers more than one tool."]);
});

test("an internal call the scan cannot follow stops the check", t => {
  const { root } = project(t, { "server/save.ts": text => text.replace("callAdapter(adapter)", "callAdapter([adapter][0]!)") });
  assert.throws(() => toolRegistrations(root), /server\/save\.ts:8 .*callAdapter/);
});

test("an owner must still exist where the manifest says it is", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  assert.deepEqual(missingOwners(root, ["server/files/rules.mjs#decideHostWrite", "server/broker/transaction.ts#TransactionReview.confirm"]), []);
  const wrong = ["server/files/rules.mjs#decideHost", "server/broker/transaction.ts#TransactionReview.approve", "server/broker/transactions.ts#TransactionReview.confirm"];
  assert.deepEqual(missingOwners(root, wrong), wrong);
});

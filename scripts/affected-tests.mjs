// Finds the tests a change can affect, so that a pull request can run only those. The merge queue runs every test
// before anything reaches main, so a test missed here delays a merge and cannot break main.
// A test is affected by the files it imports, directly or through others, and by the files and folders it names.
// Any change that this cannot place runs every test.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

const CODE = /\.(?:ts|tsx|mts|mjs|js)$/;
export const isTest = file => /^tests\/[^/]+\.test\.(?:ts|mjs)$/.test(file);
/** Shared by every test, or read by tools that no import shows. */
const EVERY_TEST = [
  "package.json", "package-lock.json", ".npmrc", ".gitattributes", ".github/actions/", ".github/workflows/ci.yml",
  "scripts/affected-tests.mjs", "scripts/ci-pull-request.mjs", "scripts/run-tests.mjs", "tests/disposable-keyring.mjs", "tests/setup-env.mjs",
];
const isShared = file => /^tsconfig[^/]*\.json$/.test(file) || EVERY_TEST.some(entry => file === entry || (entry.endsWith("/") && file.startsWith(entry)));
/** Reads every file in the repository. */
const ALWAYS = "tests/static-invariants.test.ts";
/** Text and pictures for people. A test that names one still runs. */
const FOR_PEOPLE = /\.(?:md|png|jpg|svg|webp|gif)$|^(?:docs|prototypes|\.github\/ISSUE_TEMPLATE)\/|^(?:LICENSE|CODEOWNERS|\.github\/CODEOWNERS)$/;
/**
 * Data that the server loads by folder when it starts, and the module that reads it. Most server tests load it in
 * passing, so a change to it runs only the tests that name the folder or import that module themselves.
 */
const DATA = [
  { reader: "server/core/skills.ts", holds: file => file.startsWith("skills/") },
  { reader: "server/core/plugin-locales.ts", holds: file => /^plugins\/[^/]+\/locales\//.test(file) },
];
const ALIASES = { "@/": "src/", "@shared/": "shared/", "@plugins/": "plugins/", "/": "" }; // See tsconfig.json. Vite serves "/".
// Types are gone when the code runs, so importing one is no reason to run a test. The type checker covers them.
const TYPE_IMPORT = /^\s*(?:import|export)\s+type\s+(?:[\w$]+|\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*["'][^"'\n]+["']/gm;
const isNear = path => /^\.{1,2}\//.test(path);
const COMMENT_LINE = /^\s*(?:\/\/|\*|\/\*).*$/gm;

/** For each tracked file, the tracked files it uses. */
export function fileGraph(cwd = process.cwd()) {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  const known = new Set(files);
  const named = new Map(), folders = new Map();
  for (const file of files) {
    const name = posix.basename(file);
    named.set(name, [...named.get(name) ?? [], file]);
    for (let folder = posix.dirname(file); folder !== "."; folder = posix.dirname(folder)) {
      if (!folders.has(folder)) folders.set(folder, []);
      folders.get(folder).push(file);
    }
  }
  const find = path => ["", ".ts", ".tsx", ".mjs", ".js", "/index.ts", "/index.tsx"].map(end => path + end).find(name => known.has(name));
  const fromRoot = path => {
    const alias = Object.keys(ALIASES).find(start => path.startsWith(start));
    return alias ? ALIASES[alias] + path.slice(alias.length) : path;
  };
  const graph = new Map();
  for (const file of files) {
    const uses = new Set();
    graph.set(file, uses);
    const code = CODE.test(file);
    // Tests and scripts also open, list and start files by name, and so do shell scripts and style sheets. The guest
    // checks name the files a guest is built from, and the invariants name the tests that prove them.
    const names = /^(?:tests|scripts|server\/guest)\/.*\.(?:ts|tsx|mjs|js)$|\.(?:sh|ps1|css|html)$|^formal\/invariants\.json$/.test(file);
    if (!code && !names) continue;
    let text = readFileSync(join(cwd, file), "utf8");
    if (code) text = text.replace(TYPE_IMPORT, "").replace(COMMENT_LINE, "");
    const near = path => posix.normalize(posix.join(posix.dirname(file), path));
    for (const [, path] of text.matchAll(/["'`]((?:\.{0,2}\/|@)[^"'`\s]+|\w[^"'`\s]*[./][^"'`\s]*)["'`]/g)) {
      // App code lists other files' paths as plain data, as the consent registry does. Those are not dependencies.
      const hit = isNear(path) ? find(near(path)) : (names || path.startsWith("@")) && find(fromRoot(path));
      if (hit) uses.add(hit);
    }
    if (names) {
      for (const [token] of text.matchAll(/[@\w./-]{4,}/g)) {
        const path = token.replace(/\/+$/, "");
        const full = isNear(path) ? near(path) : fromRoot(path);
        const hit = find(full) ?? find(posix.normalize(path).replace(/^(?:\.\.\/)+/, ""));
        if (hit) uses.add(hit);
        else if (full.includes("/")) for (const inside of folders.get(full) ?? []) uses.add(inside);
        else if (path.includes(".") && named.get(path)?.length <= 3) for (const same of named.get(path)) uses.add(same);
      }
      if (/\b(?:readdirSync|readdir|globSync|ls-files)\b/.test(text)) {
        for (const [, folder] of text.matchAll(/["'`](\w+)(?:\/\*[^"'`]*)?["'`]/g)) for (const inside of folders.get(folder) ?? []) uses.add(inside);
      }
    }
    uses.delete(file);
  }
  return graph;
}

/** The files a test can reach. */
export function reach(graph, test) {
  const seen = new Set([test]);
  for (const file of seen) for (const used of graph.get(file) ?? []) seen.add(used);
  return seen;
}

/** The tests these changed files can affect, or the reason to run every test. */
export function affectedTests(changed, graph) {
  const shared = changed.find(isShared);
  if (shared) return { reason: `${shared} can affect every test` };
  const reached = new Map([...graph.keys()].filter(isTest).map(test => [test, reach(graph, test)]));
  const tests = new Set(reached.has(ALWAYS) ? [ALWAYS] : []);
  for (const file of changed) {
    const { reader } = DATA.find(({ holds }) => holds(file)) ?? {};
    const hits = [...reached.keys()].filter(test => reached.get(test).has(file) || graph.get(test).has(reader));
    // Whatever used a deleted module had to change too, and is in this list itself.
    if (!hits.length && !FOR_PEOPLE.test(file) && (graph.has(file) || !CODE.test(file))) return { reason: `no test is known to use ${file}` };
    for (const test of hits) tests.add(test);
  }
  return tests.size ? { tests: [...tests].sort() } : { reason: "no test is known to use these files" };
}

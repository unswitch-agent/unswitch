// What `npm run build` adds beside the web app: compressed assets and the server as JavaScript.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { compileServer, compressAssets } from "../scripts/build-output.ts";
import { registerProductionStatic } from "../server/static-spa.ts";

const app = fileURLToPath(new URL("../", import.meta.url));

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "build-output-")));
  const write = (file: string, text: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); };
  for (const dir of ["shared", "plugins", "skills", "node_modules"]) mkdirSync(join(root, dir));
  write("server/compiled.mjs", readFileSync(join(app, "server/compiled.mjs"), "utf8"));
  write("server/greet.ts", "export class Greeter {\n  constructor(private readonly name: string) {}\n  hello(): string { return `hello ${this.name}`; }\n}\nexport const where: string = import.meta.url;\n");
  write("server/entry.ts", "import { Greeter, where } from \"./greet.ts\";\ninterface Unused { a: string }\nexport const result = [new Greeter(\"alice\").hello(), where];\nexport const fail = (): never => {\n  throw new Error(\"line five\");\n};\n");
  write("server/build/skip.ts", "this is not TypeScript");
  write("boot.mjs", `import { loadCompiledServer } from "./server/compiled.mjs";
    const used = loadCompiledServer();
    if (!used) { console.log(JSON.stringify({ used })); process.exit(0); }
    const { result, fail } = await import("./server/entry.ts");
    let stack = ""; try { fail(); } catch (error) { stack = error.stack; }
    console.log(JSON.stringify({ used, result, stack }));`);
  const run = () => JSON.parse(execFileSync(process.execPath, ["boot.mjs"], { cwd: root, encoding: "utf8" })) as { used: boolean; result?: string[]; stack?: string };
  return { root, write, run };
}

test("the compiled server is used only while every source is the one that was compiled", async () => {
  const { root, write, run } = project();
  assert.deepEqual(run(), { used: false }, "not built yet");
  assert.equal(await compileServer(root, join(root, "dist")), 2);
  const built = run();
  assert.deepEqual(built.result, ["hello alice", pathToFileURL(join(root, "server/greet.ts")).href], "a file still knows its own place");
  assert.match(built.stack!, /build-output-\w+[\\/]server[\\/]entry\.ts:5:/, "errors name the line in the source");

  const source = readFileSync(join(root, "server/greet.ts"), "utf8");
  write("server/greet.ts", source.replace("hello $", "hi $"));
  assert.deepEqual(run(), { used: false }, "an edited file");
  write("server/greet.ts", source);
  assert.equal(run().used, true);
  write("dist/server/manifest.json", "{");
  assert.deepEqual(run(), { used: false }, "a damaged list");
  write("dist/server/manifest.json", "{}");
  assert.deepEqual(run(), { used: false }, "an empty list");
});

test("server files import each other by their full names, because only tsx guesses extensions", () => {
  const sources = (dir: string): string[] => readdirSync(join(app, dir), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? entry.name === "build" ? [] : sources(`${dir}/${entry.name}`) : /\.(?:ts|mjs)$/.test(entry.name) ? [`${dir}/${entry.name}`] : []);
  const unknown = ["server", "shared"].flatMap(sources).flatMap(file =>
    [...readFileSync(join(app, file), "utf8").matchAll(/^(?:import|export)\s(?:[^"';]*?\sfrom\s)?"(\.[^"]+)"|\bimport\("(\.[^"]+)"\)/gm)]
      .map(match => match[1] ?? match[2]!)
      .filter(name => !/\.(?:ts|mts|mjs|js|json)$/.test(name) || (name.endsWith(".ts") && !existsSync(resolve(app, dirname(file), name))))
      .map(name => `${file}: ${name}`));
  assert.deepEqual(unknown, []);
});

test("assets are sent compressed to browsers that accept it, and the compiled server is not a page", async () => {
  const dist = mkdtempSync(join(tmpdir(), "build-assets-"));
  mkdirSync(join(dist, "assets"));
  mkdirSync(join(dist, "server"));
  const script = "console.log('a line that repeats');\n".repeat(200);
  writeFileSync(join(dist, "index.html"), "<title>App</title>");
  writeFileSync(join(dist, "assets/app.js"), script);
  writeFileSync(join(dist, "assets/tiny.js"), "1");
  writeFileSync(join(dist, "assets/photo.png"), script);
  writeFileSync(join(dist, "server/manifest.json"), "{}");
  assert.equal(await compressAssets(dist), 1);
  assert.deepEqual(readdirSync(join(dist, "assets")).sort(), ["app.js", "app.js.br", "app.js.gz", "photo.png", "tiny.js"]);

  const server = new Hono();
  assert.equal(registerProductionStatic(server, dist), true);
  const get = (path: string, accept = "") => server.request(path, { headers: accept ? { "Accept-Encoding": accept } : {} });
  for (const [accept, encoding, open] of [["gzip, deflate, br", "br", brotliDecompressSync], ["gzip", "gzip", gunzipSync], ["", null, null]] as const) {
    const res = await get("/assets/app.js", accept);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(res.headers.get("content-encoding"), encoding);
    assert.match(res.headers.get("content-type")!, /javascript/);
    assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
    if (encoding) assert.equal(res.headers.get("vary"), "Accept-Encoding");
    assert.equal((open ? open(body) : body).toString(), script);
  }
  for (const path of ["/server/manifest.json", "/server/index.ts.js"]) {
    const res = await get(path);
    assert.deepEqual([res.status, await res.text()], [404, "Not found."]);
  }
  assert.equal((await get("/settings")).status, 200);

  const pinned = await get("/app/notes/manifest.webmanifest?name=Notes&icon=notes");
  assert.deepEqual([pinned.status, pinned.headers.get("content-type"), pinned.headers.get("cache-control")], [200, "application/manifest+json", "no-store"]);
  assert.equal((await pinned.json()).start_url, "/app/notes/");
  assert.equal((await get("/app/other/manifest.webmanifest")).status, 404);
  assert.match(await (await get("/app/notes/chat/c1")).text(), /<title>App/, "every address of a pinned view is the app");

  const form = new FormData();
  form.append("files", new File(["private"], "photo.jpg"));
  const shared = await server.request("/app/start/shared", { method: "POST", body: form });
  assert.deepEqual([shared.status, shared.headers.get("location"), await shared.text()], [303, "/app/start/#shared=lost", ""], "without the worker, the window asks to share again");
});
